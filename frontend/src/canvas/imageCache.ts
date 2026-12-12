import type { CanvasClient } from "../services/canvasClient";

export interface DecodedImageEntry {
  key: string;
  dataUrl: string;
  image: HTMLImageElement | null;
  original: boolean;
  bytes: number;
  lastUsed: number;
  status: "loading" | "ready" | "error";
  retryAfter?: number;
}

/**
 * Thumbnail-first + near-zoom original image decode cache with:
 * - Strict byte-budget LRU eviction (originals evicted before thumbnails)
 * - Bounded decode/read concurrency across distinct images
 * - Error cooldown preventing infinite retry/redraw loops on persistent read failures
 */
export class CanvasImageCache {
  private entries = new Map<string, DecodedImageEntry>();
  private inFlight = new Map<string, Promise<DecodedImageEntry>>();
  private totalBytes = 0;
  private tick = 0;
  private activeLoads = 0;
  private pendingQueue: Array<() => void> = [];
  private readonly maxBytes: number;
  private readonly maxConcurrent: number;
  private readonly errorCooldownMs: number;
  private readonly awaitImageDecode: boolean;
  private readonly onUpdate?: () => void;

  constructor(
    maxBytes = 64 * 1024 * 1024,
    onUpdate?: () => void,
    maxConcurrent = 4,
    errorCooldownMs = 30_000,
    awaitImageDecode = !(
      typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent)
    ),
  ) {
    this.maxBytes = maxBytes;
    this.onUpdate = onUpdate;
    this.maxConcurrent = Math.max(1, maxConcurrent);
    this.errorCooldownMs = errorCooldownMs;
    this.awaitImageDecode = awaitImageDecode;
  }

  getTotalBytes(): number {
    return this.totalBytes;
  }

  getEntryCount(): number {
    return this.entries.size;
  }

  private acquireSlot(): Promise<void> {
    if (this.activeLoads < this.maxConcurrent) {
      this.activeLoads += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.pendingQueue.push(() => {
        this.activeLoads += 1;
        resolve();
      });
    });
  }

  private releaseSlot(): void {
    this.activeLoads = Math.max(0, this.activeLoads - 1);
    const next = this.pendingQueue.shift();
    if (next) next();
  }

  private cacheKey(
    canvasId: string,
    elementId: string,
    hash: string,
    original: boolean,
  ): string {
    return `${canvasId}:${elementId}:${hash}:${original ? "orig" : "thumb"}`;
  }

  /**
   * Returns best currently cached image (prefers original if requested & ready,
   * otherwise falls back to thumbnail while original loads).
   */
  peek(
    canvasId: string,
    elementId: string,
    hash: string,
    wantOriginal: boolean,
  ): DecodedImageEntry | null {
    const origKey = this.cacheKey(canvasId, elementId, hash, true);
    const thumbKey = this.cacheKey(canvasId, elementId, hash, false);
    const orig = this.entries.get(origKey);
    if (wantOriginal && orig?.status === "ready") {
      orig.lastUsed = ++this.tick;
      return orig;
    }
    const thumb = this.entries.get(thumbKey);
    if (thumb?.status === "ready") {
      thumb.lastUsed = ++this.tick;
      return thumb;
    }
    if (orig?.status === "ready") {
      orig.lastUsed = ++this.tick;
      return orig;
    }
    return null;
  }

  request(
    client: CanvasClient,
    canvasId: string,
    elementId: string,
    hash: string,
    original: boolean,
  ): Promise<DecodedImageEntry> {
    const key = this.cacheKey(canvasId, elementId, hash, original);
    const existing = this.entries.get(key);
    if (existing) {
      if (existing.status === "ready") {
        existing.lastUsed = ++this.tick;
        return Promise.resolve(existing);
      }
      if (
        existing.status === "error" &&
        existing.retryAfter !== undefined &&
        Date.now() < existing.retryAfter
      ) {
        // Respect cooldown without re-requesting or triggering redraw loop
        return Promise.resolve(existing);
      }
    }
    const pending = this.inFlight.get(key);
    if (pending) return pending;

    const entry: DecodedImageEntry = {
      key,
      dataUrl: "",
      image: null,
      original,
      bytes: 0,
      lastUsed: ++this.tick,
      status: "loading",
    };
    this.entries.set(key, entry);

    const promise = this.acquireSlot()
      .then(() => client.readImage(canvasId, elementId, original))
      .then(async (dataUrl) => {
        entry.dataUrl = dataUrl;
        let decodedBytes = Math.max(4096, Math.floor(dataUrl.length * 0.75));
        let img: HTMLImageElement | null = null;

        if (typeof Image !== "undefined" && this.awaitImageDecode) {
          img = new Image();
          img.decoding = "async";
          await new Promise<void>((resolve, reject) => {
            if (!img) {
              resolve();
              return;
            }
            const onDone = () => {
              if (img && img.naturalWidth > 0 && img.naturalHeight > 0) {
                decodedBytes = img.naturalWidth * img.naturalHeight * 4;
              }
              resolve();
            };
            img.onload = onDone;
            img.onerror = () => reject(new Error("image_decode_failed"));
            img.src = dataUrl;
            if (img.complete && img.naturalWidth > 0) {
              onDone();
            }
          });
        } else if (typeof Image !== "undefined") {
          img = new Image();
          img.src = dataUrl;
        }

        entry.image = img;
        entry.bytes = decodedBytes;
        entry.status = "ready";
        entry.retryAfter = undefined;
        entry.lastUsed = ++this.tick;
        this.totalBytes += decodedBytes;
        this.evictIfNeeded(key);
        this.onUpdate?.();
        return entry;
      })
      .catch(() => {
        entry.status = "error";
        entry.retryAfter = Date.now() + this.errorCooldownMs;
        // Keep cooled-down error entry and do NOT trigger onUpdate() to prevent retry loops
        return entry;
      })
      .finally(() => {
        this.releaseSlot();
        this.inFlight.delete(key);
      });

    this.inFlight.set(key, promise);
    return promise;
  }

  private evictIfNeeded(protectedKey: string): void {
    if (this.totalBytes <= this.maxBytes) return;
    // Evict LRU originals first, then LRU thumbnails.
    const candidates = Array.from(this.entries.values())
      .filter((e) => e.key !== protectedKey && e.status === "ready")
      .sort((a, b) => {
        if (a.original !== b.original) return a.original ? -1 : 1;
        return a.lastUsed - b.lastUsed;
      });
    for (const c of candidates) {
      if (this.totalBytes <= this.maxBytes) break;
      this.entries.delete(c.key);
      this.totalBytes = Math.max(0, this.totalBytes - c.bytes);
    }
  }

  clear(): void {
    this.entries.clear();
    this.inFlight.clear();
    this.totalBytes = 0;
  }
}
