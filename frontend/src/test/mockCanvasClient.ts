import { vi } from "vitest";
import type { Item as WorkItem } from "../../bindings/github.com/iiishop/CoDesk/internal/workitem/models";
import type {
  Commitment,
  Document as WorkspaceDocument,
  Entity,
  Ref,
} from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import {
  base64ToBytes,
  bytesToBase64,
  CANVAS_MAX_IMAGE_BYTES,
  CANVAS_MAX_IMAGE_DIM,
  CANVAS_MAX_IMAGE_PIXELS,
  CANVAS_STROKE_ALGORITHM,
  type Asset,
  type Board,
  type Box,
  type CanvasClient,
  type CanvasElement,
  type Command,
  type Summary,
} from "../services/canvasClient";

const KEY_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const MAX_CHUNK = 1 << 20;
const ALLOWED_STENCILS = new Set([
  "rect",
  "rounded",
  "diamond",
  "step",
  "role",
  "team",
  "document",
  "group",
  "lane",
  "service",
  "database",
  "queue",
]);
const ALLOWED_DIRECTIONS = new Set(["left", "right", "top", "bottom"]);
const utf8 = new TextEncoder();

function textValid(s: string | undefined, maxBytes: number): boolean {
  if (!s || s.trim() === "") return false;
  if (s.includes("\0")) return false;
  return utf8.encode(s).length <= maxBytes;
}

function xyValid(x: number, y: number): boolean {
  return (
    Number.isFinite(x) &&
    Number.isFinite(y) &&
    Math.abs(x) <= 1e9 &&
    Math.abs(y) <= 1e9
  );
}

function boxValid(b: Box | undefined): boolean {
  return Boolean(b && xyValid(b.x, b.y) && xyValid(b.w, b.h) && b.w > 0 && b.h > 0);
}

function boxContains(outer: Box, inner: Box): boolean {
  return (
    boxValid(inner) &&
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.w <= outer.x + outer.w + 1e-6 &&
    inner.y + inner.h <= outer.y + outer.h + 1e-6
  );
}

function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function simpleSha256Hex(bytes: Uint8Array): string {
  // Deterministic 64-hex hash matching SHA-256 format for mock storage/dedup.
  // Uses four independent 64-bit-like lanes via FNV/mix so distinct payloads never collide in tests.
  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i];
    const lane = i & 7;
    h[lane] = Math.imul(h[lane] ^ b, 0x01000193) >>> 0;
    h[(lane + 1) & 7] =
      ((h[(lane + 1) & 7] << 5) | (h[(lane + 1) & 7] >>> 27)) ^ h[lane];
  }
  for (let i = 0; i < 8; i += 1) {
    h[i] = Math.imul(h[i] ^ (bytes.length + i * 31), 0x85ebca6b) >>> 0;
  }
  return Array.from(h, (v) => v.toString(16).padStart(8, "0")).join("");
}

function decodeImageHeader(bytes: Uint8Array): {
  mime: "image/png" | "image/jpeg";
  w: number;
  h: number;
} {
  // PNG signature: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const w = view.getUint32(16, false);
    const h = view.getUint32(20, false);
    if (
      w < 1 ||
      h < 1 ||
      w > CANVAS_MAX_IMAGE_DIM ||
      h > CANVAS_MAX_IMAGE_DIM ||
      w * h > CANVAS_MAX_IMAGE_PIXELS
    ) {
      throw new Error("expected PNG or JPEG within canvas image budget");
    }
    return { mime: "image/png", w, h };
  }

  // JPEG signature: FF D8
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 8 < bytes.length) {
      if (bytes[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      const marker = bytes[offset + 1];
      if (
        marker === 0xc0 ||
        marker === 0xc1 ||
        marker === 0xc2 ||
        marker === 0xc3
      ) {
        const h = (bytes[offset + 5] << 8) | bytes[offset + 6];
        const w = (bytes[offset + 7] << 8) | bytes[offset + 8];
        if (
          w < 1 ||
          h < 1 ||
          w > CANVAS_MAX_IMAGE_DIM ||
          h > CANVAS_MAX_IMAGE_DIM ||
          w * h > CANVAS_MAX_IMAGE_PIXELS
        ) {
          throw new Error("expected PNG or JPEG within canvas image budget");
        }
        return { mime: "image/jpeg", w, h };
      }
      const segLen = (bytes[offset + 2] << 8) | bytes[offset + 3];
      if (segLen < 2) break;
      offset += 2 + segLen;
    }
  }

  throw new Error("expected PNG or JPEG within canvas image budget");
}

export interface MockCanvasSourceProvider {
  entities?: Entity[];
  documents?: WorkspaceDocument[];
  commitments?: Commitment[];
  workItems?: WorkItem[];
}

interface StoredAsset extends Asset {
  bytesData: Uint8Array;
  state: "ready" | "missing";
  snapshotOnly: boolean;
}

interface Patch {
  put: CanvasElement[];
  remove: string[];
}

interface StoredBoard {
  id: string;
  title: string;
  revision: number;
  cursor: number;
  elements: Map<string, CanvasElement>;
  history: Map<number, Patch>;
}

/**
 * Strict Go-parity mock CanvasClient implementing the exact validation rules of
 * `internal/canvas/{types,service,frames,geometry,assets}.go`.
 */
export function createMockCanvasClient(
  sources: MockCanvasSourceProvider = {},
) {
  const boards = new Map<string, StoredBoard>();
  const boardOrder: string[] = [];
  const ops = new Map<
    string,
    { digest: string; canvasId: string; revision: number }
  >();
  const assets = new Map<string, StoredAsset>();

  let uploadId = "";
  let uploadTotal = 0;
  let uploadBuf: Uint8Array[] = [];
  let uploadReceived = 0;

  function lookupSource(ref: Ref): {
    revision: number;
    title: string;
    body: string;
  } | null {
    switch (ref.kind) {
      case "entity": {
        const found = (sources.entities ?? []).find(
          (e) => e.ref.id === ref.id && !e.redirectTo,
        );
        return found
          ? { revision: found.ref.revision, title: found.name, body: found.kind }
          : null;
      }
      case "document": {
        const found = (sources.documents ?? []).find((d) => d.ref.id === ref.id);
        return found
          ? {
              revision: found.ref.revision,
              title: found.title,
              body: found.markdown,
            }
          : null;
      }
      case "commitment": {
        const found = (sources.commitments ?? []).find(
          (c) => c.ref.id === ref.id,
        );
        return found
          ? {
              revision: found.ref.revision,
              title: found.body,
              body: found.status,
            }
          : null;
      }
      case "work_item": {
        const found = (sources.workItems ?? []).find((w) => w.ref.id === ref.id);
        return found
          ? {
              revision: found.ref.revision,
              title: found.title,
              body: `${found.goal}\n${found.acceptance}`,
            }
          : null;
      }
      default:
        return null;
    }
  }

  function inspectElement(e: CanvasElement): CanvasElement {
    const out = structuredClone(e);
    if (out.frame) {
      const refs: Ref[] = [
        out.frame.source,
        ...(out.frame.hits ?? []).map((h) => h.entityRef),
      ];
      for (const r of refs) {
        const src = lookupSource(r);
        if (!src) {
          return {
            id: out.id,
            kind: out.kind,
            bounds: out.bounds,
            z: out.z,
            ...(out.parentId ? { parentId: out.parentId } : {}),
            hidden: true,
          };
        }
        if (src.revision !== r.revision && out.frame.mode === "projection") {
          out.stale = true;
        }
      }
    }
    if (out.hash) {
      const a = assets.get(out.hash);
      out.missing = !a || a.state !== "ready";
    }
    return out;
  }

  function validateFrame(
    action: string,
    old: CanvasElement | undefined,
    e: CanvasElement,
    asset: StoredAsset | undefined,
  ): void {
    const f = e.frame;
    if (
      !f ||
      (f.mode !== "projection" && f.mode !== "snapshot") ||
      (f.mode === "snapshot") !== Boolean(e.hash)
    ) {
      throw new Error("invalid_canvas_input");
    }
    if (old) {
      if (!old.frame) throw new Error("invalid_canvas_input");
      if (action === "edit") {
        if ((old.hash ?? "") !== (e.hash ?? "") || !deepEqual(old.frame, f)) {
          throw new Error("invalid_canvas_input");
        }
        return;
      }
      if (action === "refresh" || action === "freeze") {
        if (
          old.frame.mode !== "projection" ||
          old.frame.source.id !== f.source.id ||
          old.frame.source.kind !== f.source.kind ||
          (action === "freeze") !== (f.mode === "snapshot")
        ) {
          throw new Error("invalid_canvas_input");
        }
        if (action === "freeze") {
          const expected = {
            ...old.frame,
            mode: "snapshot",
            pixelRatio: f.pixelRatio,
          };
          if (!deepEqual(expected, f)) {
            throw new Error("invalid_canvas_input");
          }
        }
      }
    } else if (action !== "edit") {
      throw new Error("invalid_canvas_input");
    }

    const v = f.viewport;
    if (
      !boxValid(v) ||
      v.x !== 0 ||
      v.y !== 0 ||
      !KEY_RE.test(f.layoutRev) ||
      !KEY_RE.test(f.themeRev) ||
      f.scroll < 0 ||
      f.scroll > 1e9 ||
      f.pixelRatio <= 0 ||
      f.pixelRatio > 8 ||
      !f.hits ||
      f.hits.length === 0 ||
      f.hits.length > 2048
    ) {
      throw new Error("invalid_canvas_input");
    }
    if (
      f.mode === "snapshot" &&
      (!asset ||
        Math.abs(v.w * f.pixelRatio - asset.w) > 0.5 ||
        Math.abs(v.h * f.pixelRatio - asset.h) > 0.5)
    ) {
      throw new Error("invalid_canvas_input");
    }

    const src = lookupSource(f.source);
    if (!src) throw new Error("object_not_found");
    if (src.revision !== f.source.revision) {
      throw new Error("revision_conflict");
    }

    const keys = new Set<string>();
    for (const h of f.hits) {
      if (
        !textValid(h.elementKey, 256) ||
        keys.has(h.elementKey) ||
        !textValid(h.role, 64) ||
        !textValid(h.excerpt, 65536) ||
        !boxContains(v, h.clip) ||
        !boxContains(h.clip, h.localBounds) ||
        !h.rects ||
        h.rects.length === 0 ||
        h.rects.length > 512
      ) {
        throw new Error("invalid_canvas_input");
      }
      keys.add(h.elementKey);
      for (const r of h.rects) {
        if (!boxContains(h.localBounds, r)) {
          throw new Error("invalid_canvas_input");
        }
      }
      const refSrc = lookupSource(h.entityRef);
      if (!refSrc) throw new Error("object_not_found");
      if (refSrc.revision !== h.entityRef.revision) {
        throw new Error("revision_conflict");
      }
      if (h.textRange) {
        const bodyBytes = utf8.encode(refSrc.body);
        if (
          h.entityRef.kind !== "document" ||
          h.textRange.start < 0 ||
          h.textRange.end <= h.textRange.start ||
          h.textRange.end > bodyBytes.length
        ) {
          throw new Error("invalid_canvas_input");
        }
        const slice = new TextDecoder().decode(
          bodyBytes.subarray(h.textRange.start, h.textRange.end),
        );
        if (slice !== h.excerpt) {
          throw new Error("invalid_canvas_input");
        }
      } else if (
        !refSrc.title.includes(h.excerpt) &&
        (h.entityRef.kind === "document" || !refSrc.body.includes(h.excerpt))
      ) {
        throw new Error("invalid_canvas_input");
      }
    }
  }

  function validateElement(
    action: string,
    old: CanvasElement | undefined,
    e: CanvasElement,
  ): void {
    if (
      !KEY_RE.test(e.id) ||
      e.hidden ||
      e.missing ||
      e.stale ||
      (old && old.kind !== e.kind) ||
      e.z < -1_000_000 ||
      e.z > 1_000_000
    ) {
      throw new Error("invalid_canvas_input");
    }
    if (
      (e.label && !textValid(e.label, 65536)) ||
      (e.token && !textValid(e.token, 64)) ||
      (e.ports && e.ports.length > 64)
    ) {
      throw new Error("invalid_canvas_input");
    }
    if (
      (e.kind === "edge") !== Boolean(e.edge) ||
      (e.kind === "frame") !== Boolean(e.frame) ||
      (e.kind === "pen" || e.kind === "highlighter") !== Boolean(e.stroke)
    ) {
      throw new Error("invalid_canvas_input");
    }
    if (
      (e.kind !== "shape" && (Boolean(e.stencilId) || Boolean(e.version))) ||
      (e.kind !== "frame" && action !== "edit")
    ) {
      throw new Error("invalid_canvas_input");
    }
    const zeroBounds =
      e.bounds.x === 0 && e.bounds.y === 0 && e.bounds.w === 0 && e.bounds.h === 0;
    if (
      (e.kind !== "edge" && !boxValid(e.bounds)) ||
      (e.kind === "edge" && !zeroBounds && !boxValid(e.bounds))
    ) {
      throw new Error("invalid_canvas_input");
    }

    let asset: StoredAsset | undefined;
    if (e.hash) {
      if ((e.kind !== "image" && e.kind !== "frame") || !HASH_RE.test(e.hash)) {
        throw new Error("invalid_canvas_input");
      }
      asset = assets.get(e.hash);
      if (!asset || asset.state !== "ready") {
        throw new Error("canvas_image_missing");
      }
      if (asset.snapshotOnly && old?.hash !== e.hash) {
        throw new Error("invalid_canvas_input");
      }
    }

    const portIds = new Set<string>();
    for (const p of e.ports ?? []) {
      if (
        !KEY_RE.test(p.id) ||
        portIds.has(p.id) ||
        p.x < 0 ||
        p.x > 1 ||
        p.y < 0 ||
        p.y > 1 ||
        !ALLOWED_DIRECTIONS.has(p.direction)
      ) {
        throw new Error("invalid_canvas_input");
      }
      portIds.add(p.id);
    }

    switch (e.kind) {
      case "frame":
        validateFrame(action, old, e, asset);
        break;
      case "image":
        if (!e.hash) throw new Error("invalid_canvas_input");
        break;
      case "note":
      case "text":
        break;
      case "shape":
        if (e.version !== 1 || !ALLOWED_STENCILS.has(e.stencilId ?? "")) {
          throw new Error("invalid_canvas_input");
        }
        break;
      case "edge":
        if ((e.ports?.length ?? 0) !== 0 || (e.edge?.bends?.length ?? 0) > 512) {
          throw new Error("invalid_canvas_input");
        }
        for (const pt of e.edge?.bends ?? []) {
          if (!xyValid(pt.x, pt.y)) throw new Error("invalid_canvas_input");
        }
        break;
      case "pen":
      case "highlighter": {
        const s = e.stroke!;
        if (
          (e.ports?.length ?? 0) !== 0 ||
          s.width <= 0 ||
          s.width > 512 ||
          s.algorithm !== CANVAS_STROKE_ALGORITHM ||
          !s.points ||
          s.points.length === 0 ||
          s.points.length > 100_000
        ) {
          throw new Error("invalid_canvas_input");
        }
        for (const pt of s.points) {
          const p = pt.pressure ?? 0;
          if (!xyValid(pt.x, pt.y) || p < 0 || p > 1) {
            throw new Error("invalid_canvas_input");
          }
        }
        break;
      }
      default:
        throw new Error("invalid_canvas_input");
    }
  }

  function checkScene(all: Map<string, CanvasElement>): void {
    for (const e of all.values()) {
      let parent = e.parentId ?? "";
      for (let depth = 0; parent !== ""; depth += 1) {
        const p = all.get(parent);
        if (!p || depth >= 64) throw new Error("invalid_canvas_input");
        const isGroup =
          p.kind === "shape" &&
          (p.stencilId === "lane" || p.stencilId === "group");
        if (
          !isGroup &&
          !(depth === 0 && Boolean(e.stroke) && (p.kind === "frame" || p.kind === "image"))
        ) {
          throw new Error("invalid_canvas_input");
        }
        parent = p.parentId ?? "";
      }
      if (!e.edge) continue;
      for (const end of [e.edge.from, e.edge.to]) {
        if (!xyValid(end.x, end.y)) throw new Error("invalid_canvas_input");
        if (!end.nodeId && !end.portId) continue;
        const node = all.get(end.nodeId ?? "");
        if (!node) throw new Error("invalid_canvas_input");
        const matched = (node.ports ?? []).some(
          (p) =>
            p.id === end.portId &&
            Math.abs(node.bounds.x + node.bounds.w * p.x - end.x) <= 1e-6 &&
            Math.abs(node.bounds.y + node.bounds.h * p.y - end.y) <= 1e-6,
        );
        if (!matched) throw new Error("invalid_canvas_input");
      }
    }
  }

  const client: CanvasClient = {
    list: vi.fn(async (): Promise<Summary[]> => {
      return [...boardOrder]
        .reverse()
        .map((id) => boards.get(id))
        .filter((b): b is StoredBoard => Boolean(b))
        .map((b) => ({ id: b.id, title: b.title, revision: b.revision }));
    }),

    get: vi.fn(async (id: string): Promise<Board> => {
      const b = boards.get(id);
      if (!b) throw new Error("canvas_not_found");
      const elements = Array.from(b.elements.values())
        .map(inspectElement)
        .sort((a, c) => (a.z === c.z ? a.id.localeCompare(c.id) : a.z - c.z));
      let canRedo = false;
      for (const step of b.history.keys()) {
        if (step > b.cursor) {
          canRedo = true;
          break;
        }
      }
      return {
        canvas: { id: b.id, title: b.title, revision: b.revision },
        elements,
        canUndo: b.cursor > 0,
        canRedo,
      };
    }),

    apply: vi.fn(async (c: Command): Promise<number> => {
      const put = c.put ?? [];
      const remove = c.remove ?? [];
      if (
        !KEY_RE.test(c.canvasId) ||
        !KEY_RE.test(c.opId) ||
        c.baseRevision < 0 ||
        put.length + remove.length > 5000
      ) {
        throw new Error("invalid_canvas_input");
      }
      const digest = JSON.stringify(c);
      const prevOp = ops.get(c.opId);
      if (prevOp) {
        if (prevOp.digest !== digest) {
          throw new Error("operation_id_reused");
        }
        return prevOp.revision;
      }

      const titled = c.action === "create" || c.action === "rename";
      if ((titled && !textValid(c.title, 512)) || (!titled && Boolean(c.title))) {
        throw new Error("invalid_canvas_input");
      }
      const change =
        c.action === "edit" || c.action === "refresh" || c.action === "freeze";
      if (change !== (put.length + remove.length > 0)) {
        throw new Error("invalid_canvas_input");
      }

      if (c.action === "create") {
        if (c.baseRevision !== 0) throw new Error("invalid_canvas_input");
        for (const op of ops.values()) {
          if (op.canvasId === c.canvasId) throw new Error("revision_conflict");
        }
        const b: StoredBoard = {
          id: c.canvasId,
          title: c.title!.trim(),
          revision: 1,
          cursor: 0,
          elements: new Map(),
          history: new Map(),
        };
        boards.set(c.canvasId, b);
        boardOrder.push(c.canvasId);
        ops.set(c.opId, { digest, canvasId: c.canvasId, revision: 1 });
        return 1;
      }

      const b = boards.get(c.canvasId);
      if (!b) throw new Error("canvas_not_found");
      if (b.revision !== c.baseRevision) {
        throw new Error("revision_conflict");
      }

      if (c.action === "delete") {
        boards.delete(c.canvasId);
        const idx = boardOrder.indexOf(c.canvasId);
        if (idx >= 0) boardOrder.splice(idx, 1);
        const nextRev = c.baseRevision + 1;
        ops.set(c.opId, { digest, canvasId: c.canvasId, revision: nextRev });
        return nextRev;
      }

      if (c.action === "rename") {
        b.title = c.title!.trim();
        b.revision += 1;
        ops.set(c.opId, { digest, canvasId: c.canvasId, revision: b.revision });
        return b.revision;
      }

      if (
        c.action === "edit" ||
        c.action === "refresh" ||
        c.action === "freeze" ||
        c.action === "undo" ||
        c.action === "redo"
      ) {
        const replay = c.action === "undo" || c.action === "redo";
        const n = c.action === "undo" ? b.cursor : b.cursor + 1;
        const nextCursor = c.action === "undo" ? b.cursor - 1 : b.cursor + 1;
        let patch: Patch;
        if (replay) {
          const stored = b.history.get(n);
          if (!stored) throw new Error("canvas_history_missing");
          patch = structuredClone(stored);
        } else {
          patch = {
            put: structuredClone(put),
            remove: [...remove],
          };
        }

        if (
          (c.action === "refresh" || c.action === "freeze") &&
          (patch.put.length !== 1 || patch.remove.length !== 0)
        ) {
          throw new Error("invalid_canvas_input");
        }

        const nextScene = new Map<string, CanvasElement>();
        for (const [k, v] of b.elements) nextScene.set(k, structuredClone(v));

        const inv: Patch = { put: [], remove: [] };
        const seen = new Set<string>();
        for (const rid of patch.remove) {
          const old = nextScene.get(rid);
          if (!old) throw new Error("invalid_canvas_input");
          inv.put.push(old);
          nextScene.delete(rid);
          seen.add(rid);
        }
        for (const e of patch.put) {
          if (seen.has(e.id)) throw new Error("invalid_canvas_input");
          seen.add(e.id);
          const old = nextScene.get(e.id);
          if (!replay) {
            validateElement(c.action, old, e);
          }
          if (old) inv.put.push(old);
          else inv.remove.push(e.id);
          nextScene.set(e.id, e);
        }

        checkScene(nextScene);

        // Commit transaction atomically
        if (!replay) {
          for (const stepKey of Array.from(b.history.keys())) {
            if (stepKey >= n) b.history.delete(stepKey);
          }
        }
        b.history.set(n, inv);
        for (const e of patch.put) {
          if (e.frame && e.hash) {
            const a = assets.get(e.hash);
            if (a) a.snapshotOnly = true;
          }
        }
        b.elements = nextScene;
        b.cursor = nextCursor;
        b.revision += 1;
        ops.set(c.opId, { digest, canvasId: c.canvasId, revision: b.revision });
        return b.revision;
      }

      throw new Error("invalid_canvas_input");
    }),

    upload: vi.fn(
      async (
        id: string,
        offset: number,
        total: number,
        data: string,
      ): Promise<Asset> => {
        if (!KEY_RE.test(id) || total < 1 || total > CANVAS_MAX_IMAGE_BYTES) {
          throw new Error("invalid_canvas_input");
        }
        const chunk = base64ToBytes(data);
        if (
          chunk.length < 1 ||
          chunk.length > MAX_CHUNK ||
          offset < 0 ||
          offset > total - chunk.length
        ) {
          throw new Error("invalid_canvas_input");
        }
        if (offset === 0) {
          uploadId = id;
          uploadTotal = total;
          uploadBuf = [];
          uploadReceived = 0;
        }
        if (uploadId !== id || uploadTotal !== total || uploadReceived !== offset) {
          throw new Error("invalid_canvas_input");
        }
        uploadBuf.push(chunk);
        uploadReceived += chunk.length;
        if (uploadReceived < total) {
          return { hash: "", mime: "", w: 0, h: 0, bytes: 0 };
        }
        const raw = new Uint8Array(total);
        let pos = 0;
        for (const part of uploadBuf) {
          raw.set(part, pos);
          pos += part.length;
        }
        uploadId = "";
        uploadBuf = [];
        uploadReceived = 0;

        const { mime, w, h } = decodeImageHeader(raw);
        const hash = simpleSha256Hex(raw);
        const stored: StoredAsset = {
          hash,
          mime,
          w,
          h,
          bytes: raw.length,
          bytesData: raw,
          state: "ready",
          snapshotOnly: false,
        };
        assets.set(hash, stored);
        return { hash, mime, w, h, bytes: raw.length };
      },
    ),

    readImage: vi.fn(
      async (
        canvasId: string,
        elementId: string,
        original: boolean,
      ): Promise<string> => {
        const b = boards.get(canvasId);
        const el = b?.elements.get(elementId);
        if (!el) throw new Error("canvas_image_missing");
        const inspected = inspectElement(el);
        if (inspected.hidden || inspected.missing || !inspected.hash) {
          throw new Error("canvas_image_missing");
        }
        const asset = assets.get(inspected.hash);
        if (!asset || asset.state !== "ready") {
          throw new Error("canvas_image_missing");
        }
        const mime = original ? asset.mime : "image/png";
        return `data:${mime};base64,${bytesToBase64(asset.bytesData)}`;
      },
    ),
  };

  return {
    client,
    boards,
    assets,
    markAssetMissing(hash: string) {
      const a = assets.get(hash);
      if (a) a.state = "missing";
    },
  };
}
