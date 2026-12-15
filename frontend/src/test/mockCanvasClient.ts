import jpeg from "jpeg-js";
import { vi } from "vitest";
import type { Item as WorkItem } from "../../bindings/github.com/iiishop/CoDesk/internal/workitem/models";
import type {
  Commitment,
  Document as WorkspaceDocument,
  Entity,
  Ref,
} from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import {
  BUILTIN_WIDGET_PRESETS,
  validateWidgetTree,
  type WidgetQueryId,
} from "../canvas/widgetTypes";
import {
  base64ToBytes,
  bytesToBase64,
  CANVAS_MAX_IMAGE_BYTES,
  CANVAS_MAX_IMAGE_DIM,
  CANVAS_MAX_IMAGE_PIXELS,
  CANVAS_STROKE_ALGORITHM,
  type Acceptance,
  type Action,
  type Answer,
  type AskRequest,
  type Asset,
  type Board,
  type Box,
  type CanvasClient,
  type CanvasElement,
  type Command,
  type Difference,
  type Hit,
  type Placement,
  type Point,
  type Preview,
  type Row,
  type Selection,
  type Snapshot,
  type Subscription,
  type Summary,
  type WidgetVersion,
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

const PROPOSAL_PREFIX = "agent_proposal_";

function boxIntersect(a: Box, b: Box): Box {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  return {
    x,
    y,
    w: Math.min(a.x + a.w, b.x + b.w) - x,
    h: Math.min(a.y + a.h, b.y + b.h) - y,
  };
}

function boxExpand(b: Box, r: number): Box {
  return { x: b.x - r, y: b.y - r, w: b.w + 2 * r, h: b.h + 2 * r };
}

function projectBox(b: Box, r: Box): Box {
  return { x: b.x + b.w * r.x, y: b.y + b.h * r.y, w: b.w * r.w, h: b.h * r.h };
}

function normalizeBox(b: Box, r: Box): Box {
  return {
    x: (r.x - b.x) / b.w,
    y: (r.y - b.y) / b.h,
    w: r.w / b.w,
    h: r.h / b.h,
  };
}

function clipPathToBox(path: Point[], b: Box, closed: boolean): Point[] {
  let cur = path;
  const dists: Array<(p: Point) => number> = [
    (p) => p.x - b.x,
    (p) => b.x + b.w - p.x,
    (p) => p.y - b.y,
    (p) => b.y + b.h - p.y,
  ];
  for (const dist of dists) {
    if (cur.length === 0) return [];
    const out: Point[] = [];
    let prev = cur[cur.length - 1];
    for (let i = 0; i < cur.length; i += 1) {
      const p = cur[i];
      const a = dist(prev);
      const c = dist(p);
      if ((closed || i !== 0) && (a < 0) !== (c < 0)) {
        const t = a / (a - c);
        out.push({ x: prev.x + t * (p.x - prev.x), y: prev.y + t * (p.y - prev.y) });
      }
      if (c >= 0) out.push(p);
      prev = p;
    }
    cur = out;
  }
  return cur;
}

function pathIntersectsBox(
  path: Point[],
  b: Box,
  closed: boolean,
  r: number,
): boolean {
  if (closed) {
    const poly = clipPathToBox(path, b, true);
    let area = 0;
    for (let i = 0; i < poly.length; i += 1) {
      const p = poly[i];
      const q = poly[(i + 1) % poly.length];
      area += p.x * q.y - p.y * q.x;
    }
    return Math.abs(area) > 1e-9;
  }
  const expanded = boxExpand(b, r);
  for (let i = 1; i < path.length; i += 1) {
    if (clipPathToBox([path[i - 1], path[i]], expanded, false).length > 0) {
      return true;
    }
  }
  return false;
}

function subtractVisibleParts(parts: Box[], cover: Box): Box[] {
  const out: Box[] = [];
  for (const b of parts) {
    const c = boxIntersect(b, cover);
    if (!boxValid(c)) {
      out.push(b);
      continue;
    }
    const splits: Box[] = [
      { x: b.x, y: b.y, w: b.w, h: c.y - b.y },
      { x: b.x, y: c.y + c.h, w: b.w, h: b.y + b.h - c.y - c.h },
      { x: b.x, y: c.y, w: c.x - b.x, h: c.h },
      { x: c.x + c.w, y: c.y, w: b.x + b.w - c.x - c.w, h: c.h },
    ];
    for (const v of splits) {
      if (boxValid(v)) out.push(v);
    }
  }
  return out;
}

function adler32(data: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length; i += 1) {
    a = (a + data[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function encodePngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crc = crc32(out.subarray(4, 8 + data.length));
  view.setUint32(8 + data.length, crc, false);
  return out;
}

/**
 * Encodes a freshly cropped & mask-baked RGBA PNG from real decoded source pixels,
 * using Go `internal/canvas/crop.go` outward-rounding pixel bounds and solid black masks.
 */
function encodeBakedCropPng(
  asset: { w: number; h: number; rgba: Uint8Array },
  crop: Box,
  masks: Box[],
): { png: string; crop: Box } {
  const pixelRect = (b: Box) => {
    const x0 = Math.max(0, Math.floor(b.x * asset.w));
    const y0 = Math.max(0, Math.floor(b.y * asset.h));
    const x1 = Math.min(asset.w, Math.ceil((b.x + b.w) * asset.w));
    const y1 = Math.min(asset.h, Math.ceil((b.y + b.h) * asset.h));
    return { x0, y0, x1, y1 };
  };

  const rect = pixelRect(crop);
  const pxW = rect.x1 - rect.x0;
  const pxH = rect.y1 - rect.y0;
  if (pxW <= 0 || pxH <= 0) {
    throw new Error("invalid_canvas_input");
  }

  const rowBytes = 1 + pxW * 4;
  const raw = new Uint8Array(pxH * rowBytes);
  for (let y = 0; y < pxH; y += 1) {
    const srcY = rect.y0 + y;
    const rowOff = y * rowBytes;
    raw[rowOff] = 0; // filter None
    for (let x = 0; x < pxW; x += 1) {
      const srcX = rect.x0 + x;
      const srcOff = (srcY * asset.w + srcX) * 4;
      const dstOff = rowOff + 1 + x * 4;
      raw[dstOff] = asset.rgba[srcOff] ?? 0;
      raw[dstOff + 1] = asset.rgba[srcOff + 1] ?? 0;
      raw[dstOff + 2] = asset.rgba[srcOff + 2] ?? 0;
      raw[dstOff + 3] = asset.rgba[srcOff + 3] ?? 255;
    }
  }

  // Paint Go-parity outward-rounded black masks (image.Black = RGBA 0,0,0,255)
  for (const m of masks) {
    const mr = pixelRect(m);
    const ix0 = Math.max(rect.x0, mr.x0);
    const iy0 = Math.max(rect.y0, mr.y0);
    const ix1 = Math.min(rect.x1, mr.x1);
    const iy1 = Math.min(rect.y1, mr.y1);
    for (let sy = iy0; sy < iy1; sy += 1) {
      const rowOff = (sy - rect.y0) * rowBytes;
      for (let sx = ix0; sx < ix1; sx += 1) {
        const dstOff = rowOff + 1 + (sx - rect.x0) * 4;
        raw[dstOff] = 0;
        raw[dstOff + 1] = 0;
        raw[dstOff + 2] = 0;
        raw[dstOff + 3] = 255;
      }
    }
  }

  // Zlib stored block(s)
  const blocks: Uint8Array[] = [new Uint8Array([0x78, 0x01])];
  let pos = 0;
  while (pos < raw.length) {
    const len = Math.min(65535, raw.length - pos);
    const isFinal = pos + len >= raw.length ? 1 : 0;
    const hdr = new Uint8Array(5);
    hdr[0] = isFinal;
    hdr[1] = len & 0xff;
    hdr[2] = (len >>> 8) & 0xff;
    const nlen = (~len) & 0xffff;
    hdr[3] = nlen & 0xff;
    hdr[4] = (nlen >>> 8) & 0xff;
    blocks.push(hdr, raw.subarray(pos, pos + len));
    pos += len;
  }
  const adler = new Uint8Array(4);
  new DataView(adler.buffer).setUint32(0, adler32(raw), false);
  blocks.push(adler);
  const zLen = blocks.reduce((s, b) => s + b.length, 0);
  const zlib = new Uint8Array(zLen);
  let zPos = 0;
  for (const blk of blocks) {
    zlib.set(blk, zPos);
    zPos += blk.length;
  }

  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = new Uint8Array(13);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, pxW, false);
  iv.setUint32(4, pxH, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const chunks = [
    sig,
    encodePngChunk("IHDR", ihdr),
    encodePngChunk("IDAT", zlib),
    encodePngChunk("IEND", new Uint8Array(0)),
  ];
  const total = chunks.reduce((s, c) => s + c.length, 0);
  const png = new Uint8Array(total);
  let p = 0;
  for (const ch of chunks) {
    png.set(ch, p);
    p += ch.length;
  }
  return {
    png: `data:image/png;base64,${bytesToBase64(png)}`,
    crop: {
      x: rect.x0 / asset.w,
      y: rect.y0 / asset.h,
      w: pxW / asset.w,
      h: pxH / asset.h,
    },
  };
}

function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

const MAX_COMMAND_BYTES = 16 << 20;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256Hex(bytes: Uint8Array): string {
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const s0 =
        ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^
        ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^
        (w[i - 15] >>> 3);
      const s1 =
        ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^
        ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^
        (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((v) => v.toString(16).padStart(8, "0"))
    .join("");
}

function goJsonEscapeHtml(json: string): string {
  // Go's encoding/json.Marshal escapes <, >, & as \u003c, \u003e, \u0026.
  return json
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026");
}

function canonicalPoint(p: { x: number; y: number; pressure?: number }) {
  const out: Record<string, unknown> = { x: p.x, y: p.y };
  if (p.pressure) out.pressure = p.pressure;
  return out;
}

function canonicalEnd(e: { nodeId?: string; portId?: string; x: number; y: number }) {
  const out: Record<string, unknown> = {};
  if (e.nodeId) out.nodeId = e.nodeId;
  if (e.portId) out.portId = e.portId;
  out.x = e.x;
  out.y = e.y;
  return out;
}

function canonicalElement(e: CanvasElement): Record<string, unknown> {
  // Matches Go's internal/canvas/types.go Element JSON field order & omitempty tags.
  const out: Record<string, unknown> = {};
  if (e.anchor) {
    out.anchor = {
      frameId: e.anchor.frameId,
      ref: {
        kind: e.anchor.ref.kind,
        id: e.anchor.ref.id,
        revision: e.anchor.ref.revision,
      },
      elementKey: e.anchor.elementKey,
      region: { ...e.anchor.region },
    };
  }
  if (e.widgetRev) out.widgetRev = e.widgetRev;
  out.id = e.id;
  out.kind = e.kind;
  out.bounds = { x: e.bounds.x, y: e.bounds.y, w: e.bounds.w, h: e.bounds.h };
  out.z = e.z;
  if (e.parentId) out.parentId = e.parentId;
  if (e.label) out.label = e.label;
  if (e.role) out.role = e.role;
  if (e.token) out.token = e.token;
  if (e.stencilId) out.stencilId = e.stencilId;
  if (e.version) out.version = e.version;
  if (e.ports && e.ports.length > 0) {
    out.ports = e.ports.map((p) => ({
      id: p.id,
      x: p.x,
      y: p.y,
      direction: p.direction,
    }));
  }
  if (e.edge) {
    out.edge = {
      from: canonicalEnd(e.edge.from),
      to: canonicalEnd(e.edge.to),
      bends: e.edge.bends ? e.edge.bends.map(canonicalPoint) : null,
    };
  }
  if (e.stroke) {
    out.stroke = {
      width: e.stroke.width,
      algorithm: e.stroke.algorithm,
      points: e.stroke.points ? e.stroke.points.map(canonicalPoint) : null,
    };
  }
  if (e.hash) out.hash = e.hash;
  if (e.frame) {
    out.frame = {
      mode: e.frame.mode,
      source: {
        kind: e.frame.source.kind,
        id: e.frame.source.id,
        revision: e.frame.source.revision,
      },
      viewport: {
        x: e.frame.viewport.x,
        y: e.frame.viewport.y,
        w: e.frame.viewport.w,
        h: e.frame.viewport.h,
      },
      scroll: e.frame.scroll,
      layoutRev: e.frame.layoutRev,
      themeRev: e.frame.themeRev,
      pixelRatio: e.frame.pixelRatio,
      hits: e.frame.hits
        ? e.frame.hits.map((h) => {
            const hitOut: Record<string, unknown> = {
              elementKey: h.elementKey,
              entityRef: {
                kind: h.entityRef.kind,
                id: h.entityRef.id,
                revision: h.entityRef.revision,
              },
              role: h.role,
              localBounds: { ...h.localBounds },
              rects: h.rects ? h.rects.map((r) => ({ ...r })) : null,
              z: h.z,
              clip: { ...h.clip },
              excerpt: h.excerpt,
            };
            if (h.textRange) {
              hitOut.textRange = {
                start: h.textRange.start,
                end: h.textRange.end,
              };
            }
            return hitOut;
          })
        : null,
    };
  }
  if (e.missing) out.missing = true;
  if (e.hidden) out.hidden = true;
  if (e.stale) out.stale = true;
  return out;
}

function canonicalCommandPayload(c: Command): string {
  // Matches Go's json.Marshal(Command) with omitempty on nested fields + HTML escaping.
  const out: Record<string, unknown> = {
    opId: c.opId,
    canvasId: c.canvasId,
    baseRevision: c.baseRevision,
    action: c.action,
  };
  if (c.title) out.title = c.title;
  if (c.put && c.put.length > 0) out.put = c.put.map(canonicalElement);
  if (c.remove && c.remove.length > 0) out.remove = c.remove;
  return goJsonEscapeHtml(JSON.stringify(out));
}

async function inflateZlib(bytes: Uint8Array): Promise<Uint8Array> {
  if (bytes.length < 6) {
    throw new Error("zlib invalid header");
  }
  // Check zlib header CMF/FLG checksum ((CMF*256 + FLG) % 31 === 0) and CM === 8 (DEFLATE)
  const cmf = bytes[0];
  const flg = bytes[1];
  if ((cmf & 0x0f) !== 8 || (cmf >>> 4) > 7 || ((cmf << 8) | flg) % 31 !== 0) {
    throw new Error("zlib invalid header");
  }
  if (
    typeof DecompressionStream !== "undefined" &&
    typeof ReadableStream !== "undefined"
  ) {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }).pipeThrough(new DecompressionStream("deflate") as unknown as ReadableWritablePair<Uint8Array, Uint8Array>);
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        total += value.byteLength;
      }
    }
    const out = new Uint8Array(total);
    let pos = 0;
    for (const c of chunks) {
      out.set(c, pos);
      pos += c.byteLength;
    }
    return out;
  }
  throw new Error("zlib decoder unavailable");
}

function pngChannelsForColorType(colorType: number): number {
  switch (colorType) {
    case 0:
      return 1; // Grayscale
    case 2:
      return 3; // RGB
    case 3:
      return 1; // Indexed
    case 4:
      return 2; // Grayscale + Alpha
    case 6:
      return 4; // RGBA
    default:
      return 0;
  }
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

const ADAM7_PASSES: ReadonlyArray<readonly [number, number, number, number]> = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
];

function isValidPngBitDepth(colorType: number, bitDepth: number): boolean {
  switch (colorType) {
    case 0:
      return bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8 || bitDepth === 16;
    case 2:
    case 4:
    case 6:
      return bitDepth === 8 || bitDepth === 16;
    case 3:
      return bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8;
    default:
      return false;
  }
}

function decodePngPassPixels(
  decoded: Uint8Array,
  startOffset: number,
  passW: number,
  passH: number,
  x0: number,
  y0: number,
  dx: number,
  dy: number,
  fullW: number,
  rgba: Uint8Array,
  channels: number,
  colorType: number,
  bitDepth: number,
  plte: Uint8Array | null,
  trns: Uint8Array | null,
): number {
  const bppBytes = Math.max(1, Math.ceil((channels * bitDepth) / 8));
  const stride = Math.ceil((passW * channels * bitDepth) / 8);
  const rowBytes = 1 + stride;
  const endOffset = startOffset + passH * rowBytes;
  if (endOffset > decoded.length) {
    throw new Error("expected PNG or JPEG within canvas image budget");
  }

  const prev = new Uint8Array(stride);
  const cur = new Uint8Array(stride);
  const trnsGray16 =
    colorType === 0 && trns && trns.length >= 2 ? (trns[0] << 8) | trns[1] : -1;
  const trnsRgb16 =
    colorType === 2 && trns && trns.length >= 6
      ? [(trns[0] << 8) | trns[1], (trns[2] << 8) | trns[3], (trns[4] << 8) | trns[5]]
      : null;

  for (let py = 0; py < passH; py += 1) {
    const rowOff = startOffset + py * rowBytes;
    const filter = decoded[rowOff];
    if (filter > 4) {
      throw new Error("expected PNG or JPEG within canvas image budget");
    }
    for (let i = 0; i < stride; i += 1) {
      const x = decoded[rowOff + 1 + i];
      const a = i >= bppBytes ? cur[i - bppBytes] : 0;
      const b = prev[i];
      const c = i >= bppBytes ? prev[i - bppBytes] : 0;
      switch (filter) {
        case 0:
          cur[i] = x;
          break;
        case 1:
          cur[i] = (x + a) & 0xff;
          break;
        case 2:
          cur[i] = (x + b) & 0xff;
          break;
        case 3:
          cur[i] = (x + ((a + b) >>> 1)) & 0xff;
          break;
        case 4:
          cur[i] = (x + paethPredictor(a, b, c)) & 0xff;
          break;
      }
    }

    const dstY = y0 + py * dy;
    for (let px = 0; px < passW; px += 1) {
      const dstX = x0 + px * dx;
      const dst = (dstY * fullW + dstX) * 4;

      if (bitDepth === 16) {
        const src = px * channels * 2;
        if (colorType === 6) {
          rgba[dst] = cur[src];
          rgba[dst + 1] = cur[src + 2];
          rgba[dst + 2] = cur[src + 4];
          rgba[dst + 3] = cur[src + 6];
        } else if (colorType === 2) {
          const r16 = (cur[src] << 8) | cur[src + 1];
          const g16 = (cur[src + 2] << 8) | cur[src + 3];
          const b16 = (cur[src + 4] << 8) | cur[src + 5];
          rgba[dst] = cur[src];
          rgba[dst + 1] = cur[src + 2];
          rgba[dst + 2] = cur[src + 4];
          rgba[dst + 3] =
            trnsRgb16 &&
            r16 === trnsRgb16[0] &&
            g16 === trnsRgb16[1] &&
            b16 === trnsRgb16[2]
              ? 0
              : 255;
        } else if (colorType === 4) {
          const g = cur[src];
          rgba[dst] = g;
          rgba[dst + 1] = g;
          rgba[dst + 2] = g;
          rgba[dst + 3] = cur[src + 2];
        } else {
          const g16 = (cur[src] << 8) | cur[src + 1];
          const g = cur[src];
          rgba[dst] = g;
          rgba[dst + 1] = g;
          rgba[dst + 2] = g;
          rgba[dst + 3] = trnsGray16 >= 0 && g16 === trnsGray16 ? 0 : 255;
        }
      } else if (bitDepth === 8) {
        const src = px * channels;
        if (colorType === 6) {
          rgba[dst] = cur[src];
          rgba[dst + 1] = cur[src + 1];
          rgba[dst + 2] = cur[src + 2];
          rgba[dst + 3] = cur[src + 3];
        } else if (colorType === 2) {
          const r = cur[src];
          const g = cur[src + 1];
          const b = cur[src + 2];
          rgba[dst] = r;
          rgba[dst + 1] = g;
          rgba[dst + 2] = b;
          rgba[dst + 3] =
            trnsRgb16 &&
            r === trnsRgb16[0] &&
            g === trnsRgb16[1] &&
            b === trnsRgb16[2]
              ? 0
              : 255;
        } else if (colorType === 4) {
          const g = cur[src];
          rgba[dst] = g;
          rgba[dst + 1] = g;
          rgba[dst + 2] = g;
          rgba[dst + 3] = cur[src + 1];
        } else if (colorType === 3) {
          const idx = cur[src];
          if (!plte || idx * 3 + 2 >= plte.length) {
            throw new Error("expected PNG or JPEG within canvas image budget");
          }
          rgba[dst] = plte[idx * 3];
          rgba[dst + 1] = plte[idx * 3 + 1];
          rgba[dst + 2] = plte[idx * 3 + 2];
          rgba[dst + 3] = trns && idx < trns.length ? trns[idx] : 255;
        } else {
          const g = cur[src];
          rgba[dst] = g;
          rgba[dst + 1] = g;
          rgba[dst + 2] = g;
          rgba[dst + 3] = trnsGray16 >= 0 && g === trnsGray16 ? 0 : 255;
        }
      } else {
        // Sub-byte bit depths: 1, 2, 4 (colorType 0 grayscale or 3 indexed)
        const bitPos = px * bitDepth;
        const byteIdx = bitPos >>> 3;
        const shift = 8 - bitDepth - (bitPos & 7);
        const mask = (1 << bitDepth) - 1;
        const val = (cur[byteIdx] >>> shift) & mask;
        if (colorType === 3) {
          if (!plte || val * 3 + 2 >= plte.length) {
            throw new Error("expected PNG or JPEG within canvas image budget");
          }
          rgba[dst] = plte[val * 3];
          rgba[dst + 1] = plte[val * 3 + 1];
          rgba[dst + 2] = plte[val * 3 + 2];
          rgba[dst + 3] = trns && val < trns.length ? trns[val] : 255;
        } else {
          const scaled = Math.round((val * 255) / mask);
          rgba[dst] = scaled;
          rgba[dst + 1] = scaled;
          rgba[dst + 2] = scaled;
          rgba[dst + 3] = trnsGray16 >= 0 && val === trnsGray16 ? 0 : 255;
        }
      }
    }
    prev.set(cur);
  }
  return endOffset;
}

function unfilterPngToRgba(
  decoded: Uint8Array,
  w: number,
  h: number,
  channels: number,
  colorType: number,
  bitDepth: number,
  interlace: number,
  plte: Uint8Array | null,
  trns: Uint8Array | null,
): Uint8Array {
  const rgba = new Uint8Array(w * h * 4);
  if (interlace === 0) {
    const consumed = decodePngPassPixels(
      decoded,
      0,
      w,
      h,
      0,
      0,
      1,
      1,
      w,
      rgba,
      channels,
      colorType,
      bitDepth,
      plte,
      trns,
    );
    if (consumed !== decoded.length) {
      throw new Error("expected PNG or JPEG within canvas image budget");
    }
    return rgba;
  }
  if (interlace === 1) {
    let offset = 0;
    for (const [x0, y0, dx, dy] of ADAM7_PASSES) {
      const passW = Math.ceil((w - x0) / dx);
      const passH = Math.ceil((h - y0) / dy);
      if (passW <= 0 || passH <= 0) continue;
      offset = decodePngPassPixels(
        decoded,
        offset,
        passW,
        passH,
        x0,
        y0,
        dx,
        dy,
        w,
        rgba,
        channels,
        colorType,
        bitDepth,
        plte,
        trns,
      );
    }
    if (offset !== decoded.length) {
      throw new Error("expected PNG or JPEG within canvas image budget");
    }
    return rgba;
  }
  throw new Error("expected PNG or JPEG within canvas image budget");
}

export async function decodeImageFull(bytes: Uint8Array): Promise<{
  mime: "image/png" | "image/jpeg";
  w: number;
  h: number;
  rgba: Uint8Array;
}> {
  // PNG: signature + full chunk walk with CRC32, IHDR, real zlib IDAT decode, and IEND
  if (
    bytes.length >= 33 &&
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
    let offset = 8;
    let w = 0;
    let h = 0;
    let bitDepth = 0;
    let colorType = 0;
    let compression = 0;
    let filterMethod = 0;
    let interlace = 0;
    let sawIhdr = false;
    let sawIend = false;
    let plte: Uint8Array | null = null;
    let trns: Uint8Array | null = null;
    const idatChunks: Uint8Array[] = [];
    let idatTotal = 0;

    while (offset + 12 <= bytes.length) {
      const chunkLen = view.getUint32(offset, false);
      const chunkEnd = offset + 12 + chunkLen;
      if (chunkEnd > bytes.length) {
        throw new Error("expected PNG or JPEG within canvas image budget");
      }
      const type = String.fromCharCode(
        bytes[offset + 4],
        bytes[offset + 5],
        bytes[offset + 6],
        bytes[offset + 7],
      );
      const expectedCrc = view.getUint32(offset + 8 + chunkLen, false);
      const actualCrc = crc32(bytes.subarray(offset + 4, offset + 8 + chunkLen));
      if (actualCrc !== expectedCrc) {
        throw new Error("expected PNG or JPEG within canvas image budget");
      }
      if (type === "IHDR") {
        if (chunkLen !== 13 || sawIhdr) {
          throw new Error("expected PNG or JPEG within canvas image budget");
        }
        w = view.getUint32(offset + 8, false);
        h = view.getUint32(offset + 12, false);
        bitDepth = bytes[offset + 16];
        colorType = bytes[offset + 17];
        compression = bytes[offset + 18];
        filterMethod = bytes[offset + 19];
        interlace = bytes[offset + 20];
        if (compression !== 0 || filterMethod !== 0) {
          throw new Error("expected PNG or JPEG within canvas image budget");
        }
        sawIhdr = true;
      } else if (type === "PLTE") {
        if (!sawIhdr || chunkLen === 0 || chunkLen % 3 !== 0 || chunkLen > 768) {
          throw new Error("expected PNG or JPEG within canvas image budget");
        }
        plte = bytes.subarray(offset + 8, offset + 8 + chunkLen);
      } else if (type === "tRNS") {
        if (!sawIhdr || idatChunks.length > 0 || trns !== null) {
          throw new Error("expected PNG or JPEG within canvas image budget");
        }
        if (colorType === 4 || colorType === 6) {
          throw new Error("expected PNG or JPEG within canvas image budget");
        }
        if (colorType === 0 && chunkLen !== 2) {
          throw new Error("expected PNG or JPEG within canvas image budget");
        }
        if (colorType === 2 && chunkLen !== 6) {
          throw new Error("expected PNG or JPEG within canvas image budget");
        }
        if (colorType === 3 && (!plte || chunkLen > plte.length / 3)) {
          throw new Error("expected PNG or JPEG within canvas image budget");
        }
        trns = bytes.subarray(offset + 8, offset + 8 + chunkLen);
      } else if (type === "IDAT") {
        if (!sawIhdr || chunkLen === 0) {
          throw new Error("expected PNG or JPEG within canvas image budget");
        }
        const chunkData = bytes.subarray(offset + 8, offset + 8 + chunkLen);
        idatChunks.push(chunkData);
        idatTotal += chunkLen;
      } else if (type === "IEND") {
        if (chunkLen !== 0) {
          throw new Error("expected PNG or JPEG within canvas image budget");
        }
        sawIend = true;
        offset = chunkEnd;
        break;
      }
      offset = chunkEnd;
    }

    const channels = pngChannelsForColorType(colorType);
    if (
      !sawIhdr ||
      idatChunks.length === 0 ||
      !sawIend ||
      channels === 0 ||
      !isValidPngBitDepth(colorType, bitDepth) ||
      (colorType === 3 && !plte) ||
      (interlace !== 0 && interlace !== 1) ||
      w < 1 ||
      h < 1 ||
      w > CANVAS_MAX_IMAGE_DIM ||
      h > CANVAS_MAX_IMAGE_DIM ||
      w * h > CANVAS_MAX_IMAGE_PIXELS
    ) {
      throw new Error("expected PNG or JPEG within canvas image budget");
    }

    // Actually decompress IDAT zlib stream & decode all passes (0=none, 1=Adam7)
    const combinedIdat = new Uint8Array(idatTotal);
    let pos = 0;
    for (const c of idatChunks) {
      combinedIdat.set(c, pos);
      pos += c.length;
    }
    let decoded: Uint8Array;
    try {
      decoded = await inflateZlib(combinedIdat);
    } catch {
      throw new Error("expected PNG or JPEG within canvas image budget");
    }
    const rgba = unfilterPngToRgba(
      decoded,
      w,
      h,
      channels,
      colorType,
      bitDepth,
      interlace,
      plte,
      trns,
    );
    return { mime: "image/png", w, h, rgba };
  }

  // JPEG: real Huffman/MCU entropy decode via pure-JS jpeg-js (no header-only heuristics)
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let decoded: { width: number; height: number; data: Uint8Array };
    try {
      decoded = jpeg.decode(bytes, {
        useTArray: true,
        tolerantDecoding: false,
        maxResolutionInMP: Math.ceil(CANVAS_MAX_IMAGE_PIXELS / 1_000_000) + 1,
        maxMemoryUsageInMB: 128,
      });
    } catch {
      throw new Error("expected PNG or JPEG within canvas image budget");
    }
    const w = decoded.width;
    const h = decoded.height;
    // Also verify EOI (FF D9) terminator exists and dimensions stay strictly within Go budget
    const hasEoi =
      bytes[bytes.length - 2] === 0xff && bytes[bytes.length - 1] === 0xd9;
    if (
      !hasEoi ||
      w < 1 ||
      h < 1 ||
      w > CANVAS_MAX_IMAGE_DIM ||
      h > CANVAS_MAX_IMAGE_DIM ||
      w * h > CANVAS_MAX_IMAGE_PIXELS ||
      decoded.data.length !== w * h * 4
    ) {
      throw new Error("expected PNG or JPEG within canvas image budget");
    }
    return { mime: "image/jpeg", w, h, rgba: decoded.data };
  }

  throw new Error("expected PNG or JPEG within canvas image budget");
}

export interface MockAgentConfig {
  state?: "ready" | "needs_model" | "needs_runtime";
  model?: string;
  provider?: string;
  baseUrl?: string;
  vision?: boolean;
  supportsVision?: boolean;
  hostEpoch?: string;
}

export interface MockCanvasSourceProvider {
  entities?: Entity[];
  documents?: WorkspaceDocument[];
  commitments?: Commitment[];
  workItems?: WorkItem[];
  agent?: MockAgentConfig;
  onAsk?: (
    q: Selection,
    keys: string[],
    preview: Preview,
    req: AskRequest,
  ) => Answer | Promise<Answer>;
  onEvidence?: (query: string) => {
    mode: string;
    citations: Array<{
      chunkId: string;
      doc: string;
      rev: number;
      section: string;
      start: number;
      end: number;
      quoteHash: string;
      body: string;
      score: number;
    }>;
    objects: Array<{ ref: Ref; title: string; snippet: string }>;
  };
}

interface StoredAsset extends Asset {
  bytesData: Uint8Array;
  rgba: Uint8Array;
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

  // M2b session, turns, widget history, live subscriptions & action proposals
  const agentConfig: MockAgentConfig = { ...(sources.agent ?? {}) };
  let activeBoard = "";
  let activeEpoch = "";
  let epochSeq = 0;
  const turns = new Map<
    string,
    {
      q: Selection;
      frame: CanvasElement | null;
      preview: Preview;
      targetKey: string;
      hostEpoch: string;
      until: number;
      used: boolean;
      result: CanvasElement[];
    }
  >();

  function currentTargetKey(): string {
    return JSON.stringify({
      state: agentConfig.state ?? "ready",
      model: agentConfig.model ?? "gpt-4.1-mini",
      provider: agentConfig.provider ?? "openai",
      baseUrl: agentConfig.baseUrl ?? "https://api.openai.com/v1",
      vision: agentConfig.vision ?? true,
    });
  }

  function currentHostEpoch(): string {
    return agentConfig.hostEpoch ?? "host_epoch_1";
  }
  const acceptOps = new Map<string, { digest: string; revision: number }>();
  let allowProposalApply = false;
  const widgetHistoryStore = new Map<string, WidgetVersion[]>();
  interface StoredLease {
    q: Subscription;
    current: Snapshot;
    until: number;
  }
  const subscriptions = new Map<string, StoredLease>();
  const proposals = new Map<
    string,
    { action: Action; diff: Difference; until: number }
  >();
  const actionReceiptsByReq = new Set<string>();
  const actionReceiptsByTicket = new Map<string, string>();
  const widgetListeners = new Set<(snap: Snapshot) => void>();

  function dropSubscription(id: string): void {
    subscriptions.delete(id);
    for (const [k, p] of proposals.entries()) {
      if (p.action.subscriptionId === id) {
        proposals.delete(k);
      }
    }
  }

  function evaluateQuery(queryId: WidgetQueryId): Row[] {
    const out: Row[] = [];
    switch (queryId) {
      case "openWork":
        for (const w of sources.workItems ?? []) {
          if (w.status !== "done" && w.status !== "cancelled") {
            out.push({
              ref: { ...w.ref },
              title: w.title,
              status: w.status,
            });
          }
        }
        break;
      case "people":
        for (const e of sources.entities ?? []) {
          if (!e.redirectTo) {
            out.push({
              ref: { ...e.ref },
              title: e.name,
              status: e.kind,
            });
          }
        }
        break;
      case "documents":
        for (const d of sources.documents ?? []) {
          out.push({
            ref: { ...d.ref },
            title: d.title,
            status: "",
          });
        }
        break;
      case "openCommitments":
        for (const c of sources.commitments ?? []) {
          if (c.status === "tentative" || c.status === "agreed") {
            out.push({
              ref: { ...c.ref },
              title: c.body,
              status: c.status,
            });
          }
        }
        break;
      case "dueCommitments": {
        const now = Date.now();
        for (const c of sources.commitments ?? []) {
          if (
            (c.status === "tentative" || c.status === "agreed") &&
            c.dueAt &&
            Date.parse(c.dueAt) <= now
          ) {
            out.push({
              ref: { ...c.ref },
              title: c.body,
              status: c.status,
            });
          }
        }
        break;
      }
    }
    return out.slice(0, 20);
  }

  function readLeaseRows(lease: StoredLease): Row[] {
    if (
      lease.q.workspace !== "local" ||
      lease.q.canvasId !== activeBoard ||
      activeBoard === "" ||
      lease.q.epoch !== activeEpoch ||
      Date.now() > lease.until
    ) {
      throw new Error("invalid_canvas_input");
    }
    const b = boards.get(activeBoard);
    const el = b?.elements.get(lease.q.widgetId);
    if (!el || el.kind !== "widget" || el.widgetRev !== lease.q.widgetRev) {
      throw new Error("object_not_found");
    }
    const versions =
      widgetHistoryStore.get(`${activeBoard}:${lease.q.widgetId}`) ?? [];
    const matched = versions.find((v) => v.widgetRev === lease.q.widgetRev);
    if (!matched) throw new Error("object_not_found");
    const validated = validateWidgetTree(matched.tree);
    if (
      !validated ||
      !validated.queries.includes(lease.q.queryId as WidgetQueryId)
    ) {
      throw new Error("invalid_canvas_input");
    }
    return evaluateQuery(lease.q.queryId as WidgetQueryId);
  }

  function refreshLease(lease: StoredLease): Snapshot {
    const nextRows = readLeaseRows(lease);
    if (
      lease.current.seq === 0 ||
      !deepEqual(lease.current.rows ?? [], nextRows)
    ) {
      lease.current = {
        ...lease.current,
        seq: lease.current.seq + 1,
        dataRev: lease.current.dataRev + 1,
        rows: nextRows,
      };
    }
    return structuredClone(lease.current);
  }

  function buildDelta(before: Snapshot, after: Snapshot): Snapshot {
    const prevRows = before.rows ?? [];
    const nextRows = after.rows ?? [];
    const order = nextRows.map((r) => r.ref.id);
    const changed = nextRows.filter(
      (r) => !prevRows.some((p) => deepEqual(p, r)),
    );
    return {
      ...after,
      rows: changed,
      order,
    };
  }

  function notifyDataChanged(): void {
    for (const [id, lease] of Array.from(subscriptions.entries())) {
      const old = structuredClone(lease.current);
      try {
        const next = refreshLease(lease);
        if (next.seq !== old.seq) {
          const ev = buildDelta(old, next);
          for (const listener of widgetListeners) {
            listener(structuredClone(ev));
          }
        }
      } catch {
        dropSubscription(id);
        const revEvent: Snapshot = {
          canvasId: lease.q.canvasId,
          elementId: lease.q.widgetId,
          subscriptionId: id,
          epoch: lease.q.epoch,
          seq: old.seq + 1,
          dataRev: old.dataRev + 1,
          rows: [],
          revoked: true,
        };
        for (const listener of widgetListeners) {
          listener(structuredClone(revEvent));
        }
      }
    }
  }

  function resolveActionTarget(a: Action): Row {
    const lease = subscriptions.get(a.subscriptionId);
    if (
      !lease ||
      lease.q.queryId !== "openWork" ||
      a.epoch !== activeEpoch ||
      a.actionId !== "complete" ||
      a.params.status !== "done" ||
      !KEY_RE.test(a.requestId) ||
      a.expectedRevision !== a.targetRef.revision
    ) {
      throw new Error("invalid_canvas_input");
    }
    const rows = readLeaseRows(lease);
    const versions =
      widgetHistoryStore.get(`${activeBoard}:${lease.q.widgetId}`) ?? [];
    const matched = versions.find((v) => v.widgetRev === lease.q.widgetRev);
    const validated = matched ? validateWidgetTree(matched.tree) : null;
    if (!validated || !validated.canComplete) {
      throw new Error("invalid_canvas_input");
    }
    const found = rows.find((r) => deepEqual(r.ref, a.targetRef));
    if (!found) throw new Error("revision_conflict");
    return found;
  }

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
      (!old && e.id.startsWith(PROPOSAL_PREFIX) && !allowProposalApply) ||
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
      case "widget":
        if (!e.widgetRev || e.widgetRev < 1) {
          throw new Error("invalid_canvas_input");
        }
        break;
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
    chatCanvasReceipt: vi.fn(async () => null),
    chatCanvasFocus: vi.fn(async () => null),
    previewChatCanvas: vi.fn(async () => { throw Error("unavailable"); }),
    confirmChatCanvas: vi.fn(async () => { throw Error("unavailable"); }),
    discardChatCanvas: vi.fn(async () => {}),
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
      const payloadStr = canonicalCommandPayload(c);
      const payloadBytes = utf8.encode(payloadStr);
      if (payloadBytes.length > MAX_COMMAND_BYTES) {
        throw new Error("invalid_canvas_input");
      }
      const digest = sha256Hex(payloadBytes);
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

        const { mime, w, h, rgba } = await decodeImageFull(raw);
        const hash = sha256Hex(raw);
        const stored: StoredAsset = {
          hash,
          mime,
          w,
          h,
          bytes: raw.length,
          bytesData: raw,
          rgba,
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

    activate: vi.fn(async (boardId: string): Promise<string> => {
      turns.clear();
      subscriptions.clear();
      proposals.clear();
      activeBoard = "";
      epochSeq += 1;
      activeEpoch = `epoch_${epochSeq}_${Math.random().toString(36).slice(2, 8)}`;
      if (boardId !== "") {
        if (!boards.has(boardId)) {
          throw new Error("canvas_not_found");
        }
        activeBoard = boardId;
      }
      return activeEpoch;
    }),

    prepare: vi.fn(async (q: Selection): Promise<Preview> => {
      if (
        !activeEpoch ||
        q.epoch !== activeEpoch ||
        q.canvasId !== activeBoard ||
        q.version !== "selection.v1" ||
        q.workspace !== "local" ||
        !KEY_RE.test(q.requestId) ||
        !textValid(q.question, 4096) ||
        q.baseRevision < 1
      ) {
        throw new Error("invalid_canvas_input");
      }
      const b = boards.get(q.canvasId);
      if (!b) throw new Error("canvas_not_found");
      if (b.revision !== q.baseRevision) {
        throw new Error("revision_conflict");
      }

      const preview: Preview = {
        hostEpoch: "",
        question: q.question,
        questionDigest: sha256Hex(utf8.encode(q.question)),
        cropDigest: "",
        ticket: "",
        state: "ready",
        message: "",
        model: agentConfig.model ?? "gpt-4.1-mini",
        provider: agentConfig.provider ?? "openai",
        baseUrl: agentConfig.baseUrl ?? "https://api.openai.com/v1",
        vision: false,
        candidates: [],
        paths: [],
        crop: { x: 0, y: 0, w: 1, h: 1 },
        png: "",
      };

      const path = q.path ?? [];
      const masks = q.masks ?? [];
      let targetEl: CanvasElement | null = null;

      const isFramelessWidget =
        q.frameId === "" &&
        q.intent === "widget" &&
        path.length === 0 &&
        masks.length === 0;
      const isFreeSpace = q.frameId === "";

      if (isFreeSpace) {
        if (masks.length > 0 || (q.search && q.search.length > 256)) {
          throw new Error("invalid_canvas_input");
        }
        const c = q.camera;
        let region: Box = { x: 0, y: 0, w: 640, h: 400 };
        let worldPts: Point[] = [];
        let rWorld = 0;
        if (path.length > 0) {
          if (
            !xyValid(c.x, c.y) ||
            !(c.zoom > 0 && c.zoom <= 1024) ||
            !(q.width > 0 && q.width <= 512) ||
            path.length > 1024
          ) {
            throw new Error("invalid_canvas_input");
          }
          worldPts = path.map((p) => ({
            x: (p.x - c.x) / c.zoom,
            y: (p.y - c.y) / c.zoom,
          }));
          rWorld = q.width / (2 * c.zoom);
          let minX = worldPts[0].x;
          let minY = worldPts[0].y;
          let maxX = worldPts[0].x;
          let maxY = worldPts[0].y;
          for (const pt of worldPts) {
            minX = Math.min(minX, pt.x);
            minY = Math.min(minY, pt.y);
            maxX = Math.max(maxX, pt.x);
            maxY = Math.max(maxY, pt.y);
          }
          region = boxExpand({ x: minX, y: minY, w: Math.max(1, maxX - minX), h: Math.max(1, maxY - minY) }, rWorld);
        }
        if (q.placement && boxValid(q.placement)) {
          region = { ...q.placement };
        }
        preview.crop = { x: 0, y: 0, w: 1, h: 1 };
        preview.region = region;
        const drawing: NonNullable<Preview["drawing"]> = [];
        if (worldPts.length > 0) {
          for (const el of b.elements.values()) {
            const inspected = inspectElement(el);
            if (inspected.hidden || inspected.stale || inspected.missing) continue;
            if (!["shape", "text", "note", "edge", "pen", "highlighter"].includes(inspected.kind)) {
              continue;
            }
            if (pathIntersectsBox(worldPts, inspected.bounds, q.closed, rWorld)) {
              drawing.push({
                id: inspected.id,
                kind: inspected.kind,
                stencil: inspected.stencilId,
                label: inspected.label,
                parent: inspected.parentId,
                from: inspected.edge?.from.nodeId,
                to: inspected.edge?.to.nodeId,
                bounds: normalizeBox(region, inspected.bounds),
              });
            }
          }
        }
        preview.drawing = drawing;
        if (drawing.length === 0 && !isFramelessWidget) {
          const queryText = (q.search ?? "").trim();
          preview.evidence = queryText && sources.onEvidence
            ? sources.onEvidence(queryText)
            : {
                mode: "hybrid",
                citations: [],
                objects: [],
              };
        }
        targetEl = {
          id: "",
          kind: "free",
          bounds: region,
          z: 0,
        };
      } else {
        const c = q.camera;
        if (
          (q.intent !== "annotate" && q.intent !== "widget") ||
          !xyValid(c.x, c.y) ||
          !(c.zoom > 0 && c.zoom <= 1024) ||
          !(q.width > 0 && q.width <= 512) ||
          path.length < 2 ||
          (q.closed && path.length < 3) ||
          path.length > 1024 ||
          masks.length > 64
        ) {
          throw new Error("invalid_canvas_input");
        }

        const rawEl = b.elements.get(q.frameId);
        if (!rawEl) throw new Error("invalid_canvas_input");
        const inspected = inspectElement(rawEl);
        if (
          inspected.hidden ||
          inspected.stale ||
          inspected.missing ||
          (inspected.kind !== "image" && inspected.kind !== "frame")
        ) {
          throw new Error("invalid_canvas_input");
        }
        targetEl = inspected;

        // Collect higher-z occluding elements (matching Go internal/canvas/selection.go)
        const covers: Box[] = [];
        for (const item of b.elements.values()) {
          if (item.id === inspected.id) continue;
          if (
            item.z > inspected.z &&
            boxValid(item.bounds) &&
            !item.stroke &&
            !item.edge
          ) {
            const cov = boxIntersect(inspected.bounds, item.bounds);
            if (boxValid(cov)) covers.push(cov);
          }
        }

        const worldPts: Point[] = path.map((p) => {
          const wx = (p.x - c.x) / c.zoom;
          const wy = (p.y - c.y) / c.zoom;
          if (!xyValid(wx, wy)) throw new Error("invalid_canvas_input");
          return { x: wx, y: wy };
        });

        const rWorld = q.width / (2 * c.zoom);
        const eb = inspected.bounds;
        if (!pathIntersectsBox(worldPts, eb, q.closed, rWorld)) {
          throw new Error("invalid_canvas_input");
        }

        let left = 1;
        let top = 1;
        let right = 0;
        let bottom = 0;
        const addClippedLine = (line: Point[]) => {
          if (line.length === 0) return;
          const normLine = line.map((pt) => {
            const ux = Math.max(0, Math.min(1, (pt.x - eb.x) / eb.w));
            const uy = Math.max(0, Math.min(1, (pt.y - eb.y) / eb.h));
            left = Math.min(left, ux);
            top = Math.min(top, uy);
            right = Math.max(right, ux);
            bottom = Math.max(bottom, uy);
            return { x: ux, y: uy };
          });
          preview.paths = [...(preview.paths ?? []), normLine];
        };

        if (q.closed) {
          addClippedLine(clipPathToBox(worldPts, eb, true));
        } else {
          const expandedEb = boxExpand(eb, rWorld);
          for (let i = 1; i < worldPts.length; i += 1) {
            addClippedLine(clipPathToBox([worldPts[i - 1], worldPts[i]], expandedEb, false));
          }
          left -= rWorld / eb.w;
          top -= rWorld / eb.h;
          right += rWorld / eb.w;
          bottom += rWorld / eb.h;
        }
        preview.crop = boxIntersect(
          { x: 0, y: 0, w: 1, h: 1 },
          { x: left, y: top, w: right - left, h: bottom - top },
        );
        if (!boxValid(preview.crop)) {
          throw new Error("invalid_canvas_input");
        }

        if (inspected.kind === "image") {
          const allMasks: Box[] = [];
          for (const m of masks) {
            if (!boxContains({ x: 0, y: 0, w: 1, h: 1 }, m)) {
              throw new Error("invalid_canvas_input");
            }
            allMasks.push(m);
          }
          for (const cov of covers) {
            allMasks.push(normalizeBox(eb, cov));
          }
          const asset = inspected.hash ? assets.get(inspected.hash) : undefined;
          if (!asset || asset.state !== "ready") {
            throw new Error("canvas_image_missing");
          }
          // Genuinely re-encode cropped & mask-baked PNG from real source pixels
          const baked = encodeBakedCropPng(asset, preview.crop, allMasks);
          preview.png = baked.png;
          preview.crop = baked.crop;
          preview.cropDigest = sha256Hex(utf8.encode(preview.png));
        } else if (inspected.frame) {
          if (masks.length > 0) throw new Error("invalid_canvas_input");
          const allowedRoles = new Set([
            "title",
            "heading",
            "badge",
            "commitment",
            "status",
            "goal",
            "acceptance",
          ]);
          const vp = inspected.frame.viewport;
          const allHits = inspected.frame.hits ?? [];
          const matched: Hit[] = [];
          for (const h of allHits) {
            if (
              !allowedRoles.has(h.role) &&
              !(h.role === "paragraph" && h.entityRef.kind === "document" && h.textRange)
            ) {
              continue;
            }
            let hit = false;
            for (const rect of h.rects ?? [h.localBounds]) {
              let parts: Box[] = [projectBox(eb, normalizeBox(vp, rect))];
              for (const cov of covers) {
                parts = subtractVisibleParts(parts, cov);
              }
              for (const other of allHits) {
                if (other.z > h.z) {
                  parts = subtractVisibleParts(
                    parts,
                    projectBox(eb, normalizeBox(vp, other.localBounds)),
                  );
                }
              }
              if (parts.some((p) => pathIntersectsBox(worldPts, p, q.closed, rWorld))) {
                hit = true;
                break;
              }
            }
            if (hit) {
              matched.push(structuredClone(h));
            }
          }
          if (matched.length === 0) {
            throw new Error("invalid_canvas_input");
          }
          preview.candidates = matched;
        }
      }

      const mode = agentConfig.state ?? "ready";
      if (mode === "needs_model") {
        preview.state = "needs_model";
        preview.message = "请先配置模型，当前仅在本机预览";
      } else if (mode === "needs_runtime") {
        preview.state = "needs_runtime";
        preview.message = "Agent 暂不可用，仍可在本机预览";
      } else {
        preview.state = "ready";
        if (preview.png !== "") {
          const officialOpenAI =
            preview.provider === "openai" &&
            preview.baseUrl === "https://api.openai.com/v1";
          preview.vision =
            agentConfig.supportsVision !== undefined
              ? Boolean(agentConfig.supportsVision)
              : officialOpenAI && (agentConfig.vision ?? true);
          if (!preview.vision) {
            preview.message = "当前模型看不到截图，请补一句说明或切换视觉模型";
          }
        }
        if (turns.size >= 24) throw new Error("invalid_canvas_input");
        preview.ticket = `tkt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
        preview.hostEpoch = currentHostEpoch();
        turns.set(preview.ticket, {
          q: structuredClone(q),
          frame: targetEl,
          preview: structuredClone(preview),
          targetKey: currentTargetKey(),
          hostEpoch: preview.hostEpoch,
          until: Date.now() + 120_000,
          used: false,
          result: [],
        });
      }

      return preview;
    }),

    ask: vi.fn(async (req: AskRequest): Promise<Answer> => {
      const t = turns.get(req.ticketId);
      const keyList = req.keys ?? [];
      if (
        !req.confirmed ||
        !t ||
        t.used ||
        t.q.epoch !== activeEpoch ||
        t.hostEpoch !== currentHostEpoch() ||
        t.targetKey !== currentTargetKey() ||
        Date.now() > t.until ||
        req.ticketId !== t.preview.ticket ||
        req.questionDigest !== t.preview.questionDigest ||
        req.cropDigest !== t.preview.cropDigest ||
        keyList.length > 20
      ) {
        throw new Error("invalid_canvas_input");
      }
      if (req.mode === "text_only") {
        if (req.supplement && !textValid(req.supplement, 4096)) {
          throw new Error("invalid_canvas_input");
        }
      } else if (req.mode === "image") {
        if (
          !t.preview.vision ||
          t.preview.png === "" ||
          t.preview.cropDigest !== sha256Hex(utf8.encode(t.preview.png)) ||
          Boolean(req.supplement)
        ) {
          throw new Error("invalid_canvas_input");
        }
      } else {
        throw new Error("invalid_canvas_input");
      }

      const b = boards.get(t.q.canvasId);
      if (!b || b.revision !== t.q.baseRevision) {
        throw new Error("revision_conflict");
      }
      const candidates = t.preview.candidates ?? [];
      const chosenMap = new Map<string, Hit>();
      for (const k of keyList) {
        if (chosenMap.has(k)) throw new Error("invalid_canvas_input");
        const hit = candidates.find((c) => c.elementKey === k);
        if (!hit) throw new Error("invalid_canvas_input");
        chosenMap.set(k, hit);
      }
      if (candidates.length > 0 && chosenMap.size === 0) {
        throw new Error("invalid_canvas_input");
      }
      t.used = true;

      if (sources.onAsk) {
        const custom = await sources.onAsk(t.q, keyList, t.preview, req);
        if (t.q.intent === "widget") {
          if (!validateWidgetTree(custom.tree)) {
            throw new Error("invalid_canvas_input");
          }
          turns.delete(req.ticketId);
          return { elements: [], tree: custom.tree };
        }
        t.result = structuredClone(custom.elements ?? []);
        return { elements: structuredClone(t.result), tree: "" };
      }

      if (t.q.intent === "widget") {
        const treeStr = JSON.stringify(BUILTIN_WIDGET_PRESETS[0].tree);
        turns.delete(req.ticketId);
        return { elements: [], tree: treeStr };
      }

      const frame = t.frame;
      if (!frame) throw new Error("invalid_canvas_input");
      const firstHit = keyList.length > 0 ? chosenMap.get(keyList[0]) : undefined;
      const anchorRegion: Box =
        firstHit && frame.frame
          ? {
              x: firstHit.localBounds.x / frame.frame.viewport.w,
              y: firstHit.localBounds.y / frame.frame.viewport.h,
              w: firstHit.localBounds.w / frame.frame.viewport.w,
              h: firstHit.localBounds.h / frame.frame.viewport.h,
            }
          : t.preview.crop;
      const regionWorld: Box = {
        x: frame.bounds.x + frame.bounds.w * anchorRegion.x,
        y: frame.bounds.y + frame.bounds.h * anchorRegion.y,
        w: frame.bounds.w * anchorRegion.w,
        h: frame.bounds.h * anchorRegion.h,
      };
      const anchor = {
        frameId: frame.id,
        ref: firstHit?.entityRef ?? { kind: "", id: "", revision: 0 },
        elementKey: firstHit?.elementKey ?? "crop",
        region: anchorRegion,
      };
      const baseZ = Math.min(frame.z + 1, 1_000_000);
      const generated: CanvasElement[] = [
        {
          id: `${PROPOSAL_PREFIX}box_${Math.random().toString(36).slice(2, 8)}`,
          kind: "shape",
          stencilId: "rect",
          version: 1,
          bounds: {
            x: regionWorld.x + regionWorld.w * 0.05,
            y: regionWorld.y + regionWorld.h * 0.05,
            w: Math.max(48, regionWorld.w * 0.9),
            h: Math.max(32, regionWorld.h * 0.85),
          },
          z: baseZ,
          label: "重点关注区域",
          anchor,
        },
        {
          id: `${PROPOSAL_PREFIX}arrow_${Math.random().toString(36).slice(2, 8)}`,
          kind: "edge",
          bounds: { x: 0, y: 0, w: 0, h: 0 },
          z: baseZ,
          label: "需优先复核",
          anchor,
          edge: {
            from: {
              x: regionWorld.x + regionWorld.w * 0.95,
              y: regionWorld.y + regionWorld.h * 0.5,
            },
            to: {
              x: regionWorld.x + regionWorld.w + 42,
              y: regionWorld.y + regionWorld.h * 0.35,
            },
            bends: [],
          },
        },
        {
          id: `${PROPOSAL_PREFIX}note_${Math.random().toString(36).slice(2, 8)}`,
          kind: "note",
          bounds: {
            x: regionWorld.x + regionWorld.w + 46,
            y: regionWorld.y,
            w: 220,
            h: 96,
          },
          z: baseZ,
          label: `针对「${t.q.question.slice(0, 24)}」的建议：请确认当前交付节点与负责人边界。`,
          anchor,
        },
      ];
      t.result = generated;
      return { elements: structuredClone(generated), tree: "" };
    }),

    accept: vi.fn(async (a: Acceptance): Promise<number> => {
      if (!KEY_RE.test(a.opId)) throw new Error("invalid_canvas_input");
      const acceptDigest = sha256Hex(utf8.encode(JSON.stringify(a)));
      const prevAccept = acceptOps.get(a.opId);
      if (prevAccept) {
        if (prevAccept.digest !== acceptDigest) {
          throw new Error("operation_id_reused");
        }
        return prevAccept.revision;
      }

      const items = a.items ?? [];
      if (items.length === 0 || items.length > 24) {
        throw new Error("invalid_canvas_input");
      }
      const seenTickets = new Set<string>();
      const keptIds = new Set<string>();
      const putAll: CanvasElement[] = [];

      for (const item of items) {
        const t = turns.get(item.ticketId);
        const keepList = item.keepProposalIds ?? [];
        if (
          seenTickets.has(item.ticketId) ||
          !t ||
          t.q.epoch !== activeEpoch ||
          t.hostEpoch !== currentHostEpoch() ||
          t.hostEpoch !== a.hostEpoch ||
          t.targetKey !== currentTargetKey() ||
          Date.now() > t.until ||
          t.q.canvasId !== a.canvasId ||
          t.q.baseRevision !== a.baseRevision ||
          t.result.length === 0 ||
          keepList.length > t.result.length
        ) {
          throw new Error("invalid_canvas_input");
        }
        seenTickets.add(item.ticketId);
        const authMap = new Map(t.result.map((e) => [e.id, e]));
        for (const id of keepList) {
          const el = authMap.get(id);
          if (!el || keptIds.has(id)) {
            throw new Error("invalid_canvas_input");
          }
          keptIds.add(id);
          putAll.push(structuredClone(el));
        }
      }
      if (putAll.length === 0) {
        throw new Error("invalid_canvas_input");
      }

      allowProposalApply = true;
      let rev: number;
      try {
        rev = await client.apply({
          opId: a.opId,
          canvasId: a.canvasId,
          baseRevision: a.baseRevision,
          action: "edit",
          put: putAll,
        });
      } finally {
        allowProposalApply = false;
      }

      for (const item of items) {
        turns.delete(item.ticketId);
      }
      acceptOps.set(a.opId, { digest: acceptDigest, revision: rev });
      return rev;
    }),

    discard: vi.fn(async (ticket: string): Promise<void> => {
      turns.delete(ticket);
    }),

    design: vi.fn(async (): Promise<string> => {
      return "# CoDesk v2-b · Tier 1\n";
    }),

    validateWidget: vi.fn(async (tree: string): Promise<void> => {
      if (!validateWidgetTree(tree)) {
        throw new Error("invalid_canvas_input");
      }
    }),

    placeWidget: vi.fn(async (p: Placement): Promise<number> => {
      if (
        !p.confirmed ||
        p.restoreRev < 0 ||
        (p.tree === "") !== (p.restoreRev > 0)
      ) {
        throw new Error("invalid_canvas_input");
      }
      let tree = p.tree;
      const histKey = `${p.canvasId}:${p.widgetId}`;
      const versions = widgetHistoryStore.get(histKey) ?? [];
      if (p.restoreRev > 0) {
        const found = versions.find((v) => v.widgetRev === p.restoreRev);
        if (!found) throw new Error("object_not_found");
        tree = found.tree;
      }
      if (!validateWidgetTree(tree)) {
        throw new Error("invalid_canvas_input");
      }
      const widgetRev = p.baseRevision + 1;
      const rev = await client.apply({
        opId: p.opId,
        canvasId: p.canvasId,
        baseRevision: p.baseRevision,
        action: "edit",
        put: [
          {
            id: p.widgetId,
            kind: "widget",
            bounds: p.bounds,
            z: 10,
            widgetRev,
          },
        ],
      });
      if (!versions.some((v) => v.widgetRev === widgetRev)) {
        versions.push({ widgetRev, tree });
        versions.sort((a, b) => b.widgetRev - a.widgetRev);
        widgetHistoryStore.set(histKey, versions);
      }
      return rev;
    }),

    widgetHistory: vi.fn(
      async (boardId: string, id: string): Promise<WidgetVersion[]> => {
        const versions = widgetHistoryStore.get(`${boardId}:${id}`) ?? [];
        return structuredClone(versions);
      },
    ),

    subscribe: vi.fn(async (q: Subscription): Promise<Snapshot> => {
      if (
        !KEY_RE.test(q.requestId) ||
        q.epoch !== activeEpoch ||
        q.workspace !== "local" ||
        q.canvasId !== activeBoard
      ) {
        throw new Error("invalid_canvas_input");
      }
      for (const l of subscriptions.values()) {
        if (l.q.requestId === q.requestId) {
          if (!deepEqual(l.q, q)) throw new Error("invalid_canvas_input");
          return refreshLease(l);
        }
      }
      if (subscriptions.size >= 128) throw new Error("invalid_canvas_input");
      const subId = `sub_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      const lease: StoredLease = {
        q: structuredClone(q),
        current: {
          canvasId: q.canvasId,
          elementId: q.widgetId,
          subscriptionId: subId,
          epoch: q.epoch,
          seq: 0,
          dataRev: 0,
          rows: [],
          revoked: false,
        },
        until: Date.now() + 120_000,
      };
      const snap = refreshLease(lease);
      subscriptions.set(subId, lease);
      return snap;
    }),

    snapshot: vi.fn(async (id: string, epoch: string): Promise<Snapshot> => {
      const lease = subscriptions.get(id);
      if (!lease || lease.q.epoch !== epoch) {
        throw new Error("invalid_canvas_input");
      }
      try {
        const snap = refreshLease(lease);
        lease.until = Date.now() + 120_000;
        return snap;
      } catch (err) {
        dropSubscription(id);
        throw err;
      }
    }),

    unsubscribe: vi.fn(async (id: string): Promise<void> => {
      dropSubscription(id);
    }),

    proposeAction: vi.fn(async (a: Action): Promise<Difference> => {
      if (actionReceiptsByReq.has(a.requestId)) {
        throw new Error("invalid_canvas_input");
      }
      const targetRow = resolveActionTarget(a);
      for (const p of proposals.values()) {
        if (p.action.requestId === a.requestId) {
          if (!deepEqual(p.action, a) || Date.now() > p.until) {
            throw new Error("invalid_canvas_input");
          }
          return structuredClone(p.diff);
        }
      }
      if (proposals.size >= 64) throw new Error("invalid_canvas_input");
      const ticket = `act_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      const diff: Difference = {
        ticket,
        before: structuredClone(targetRow),
        after: "done",
      };
      proposals.set(ticket, {
        action: structuredClone(a),
        diff,
        until: Date.now() + 120_000,
      });
      return structuredClone(diff);
    }),

    confirmAction: vi.fn(
      async (ticket: string, confirmed: boolean): Promise<void> => {
        const p = proposals.get(ticket);
        if (!confirmed) {
          proposals.delete(ticket);
          return;
        }
        if (actionReceiptsByTicket.has(ticket)) {
          return;
        }
        if (!p || Date.now() > p.until) {
          throw new Error("invalid_canvas_input");
        }
        const currentRow = resolveActionTarget(p.action);
        if (!deepEqual(currentRow, p.diff.before)) {
          throw new Error("revision_conflict");
        }
        const target = (sources.workItems ?? []).find(
          (w) => w.ref.id === p.action.targetRef.id,
        );
        if (!target) throw new Error("object_not_found");
        target.status = "done";
        target.ref = { ...target.ref, revision: target.ref.revision + 1 };
        actionReceiptsByTicket.set(ticket, p.action.requestId);
        actionReceiptsByReq.add(p.action.requestId);
        proposals.delete(ticket);
        notifyDataChanged();
      },
    ),

    onWidgetEvent(
      handler: (snapshot: Snapshot) => void,
    ): () => void {
      widgetListeners.add(handler);
      return () => {
        widgetListeners.delete(handler);
      };
    },
  };

  return {
    client,
    boards,
    assets,
    markAssetMissing(hash: string) {
      const a = assets.get(hash);
      if (a) a.state = "missing";
    },
    setAgentConfig(next: MockAgentConfig) {
      Object.assign(agentConfig, next);
    },
    notifyDataChanged,
    emitRawWidgetEvent(snap: Snapshot) {
      for (const listener of widgetListeners) {
        listener(structuredClone(snap));
      }
    },
    revokeSubscription(subId: string) {
      const lease = subscriptions.get(subId);
      if (!lease) return;
      const prev = lease.current;
      dropSubscription(subId);
      const revEvent: Snapshot = {
        canvasId: lease.q.canvasId,
        elementId: lease.q.widgetId,
        subscriptionId: subId,
        epoch: lease.q.epoch,
        seq: prev.seq + 1,
        dataRev: prev.dataRev + 1,
        rows: [],
        revoked: true,
      };
      for (const listener of widgetListeners) {
        listener(structuredClone(revEvent));
      }
    },
  };
}
