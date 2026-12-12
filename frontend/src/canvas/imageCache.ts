import type { CanvasClient } from "../services/canvasClient";

export interface DecodedImageEntry {
  key: string;
  dataUrl: string;
  image: HTMLImageElement | null;
  original: boolean;
  bytes: number;
  lastUsed: number;
  status: "loading" | "ready" | "error";
}

/**
 * Thumbnail-first + near-zoom original image decode cache with strict byte-budget LRU eviction.
 */
export class CanvasImageCache {
  private entries = new Map<string, DecodedImageEntry>();
  private inFlight = new Map<string, Promise<DecodedImageEntry>>();
  private totalBytes = 0;
  private tick = 0;
  private readonly maxBytes: number;
  private readonly onUpdate?: () => void;

  constructor(maxBytes = 64 * 1024 * 1024, onUpdate?: () => void) {
    this.maxBytes = maxBytes;
    this.onUpdate = onUpdate;
  }

  getTotalBytes(): number {
    return this.totalBytes;
  }

  getEntryCount(): number {
    return this.entries.size;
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
    if (existing && existing.status === "ready") {
      existing.lastUsed = ++this.tick;
      return Promise.resolve(existing);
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

    const promise = client
      .readImage(canvasId, elementId, original)
      .then((dataUrl) => {
        entry.dataUrl = dataUrl;
        const estimatedBytes = Math.max(4096, Math.floor(dataUrl.length * 0.75));
        entry.bytes = estimatedBytes;
        entry.status = "ready";
        entry.lastUsed = ++this.tick;
        this.totalBytes += estimatedBytes;
        this.evictIfNeeded(key);

        if (typeof Image !== "undefined") {
          const img = new Image();
          img.decoding = "async";
          img.onload = () => {
            if (this.entries.get(key) !== entry) return;
            if (img.naturalWidth > 0 && img.naturalHeight > 0) {
              const realBytes = img.naturalWidth * img.naturalHeight * 4;
              this.totalBytes = Math.max(
                0,
                this.totalBytes - entry.bytes + realBytes,
              );
              entry.bytes = realBytes;
              this.evictIfNeeded(key);
            }
            this.onUpdate?.();
          };
          img.src = dataUrl;
          entry.image = img;
        }

        this.onUpdate?.();
        return entry;
      })
      .catch(() => {
        entry.status = "error";
        this.entries.delete(key);
        this.onUpdate?.();
        return entry;
      })
      .finally(() => {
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
