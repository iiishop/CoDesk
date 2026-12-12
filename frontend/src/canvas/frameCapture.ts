import type { Item as WorkItem } from "../../bindings/github.com/iiishop/CoDesk/internal/workitem/models";
import type {
  Commitment,
  Document as WorkspaceDocument,
  Entity,
  Ref,
} from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import type {
  Box,
  CanvasClient,
  CanvasElement,
  Frame,
  Hit,
} from "../services/canvasClient";
import { createCanvasKey, uploadImageBytes } from "../services/canvasClient";
import { defaultFourPorts } from "./geometry";

export type FrameCaptureMode = "projection" | "snapshot";

export interface EntityCapturePayload {
  kind: "entity";
  entity: Entity;
  relatedCommitments?: Commitment[];
  subtitle?: string;
}

export interface DocumentCapturePayload {
  kind: "document";
  document: WorkspaceDocument;
}

export interface CommitmentCapturePayload {
  kind: "commitment";
  primary: Commitment;
  all?: Commitment[];
  title?: string;
}

export interface WorkItemCapturePayload {
  kind: "work_item";
  workItem: WorkItem;
  assigneeName?: string;
}

export type InternalCapturePayload =
  | EntityCapturePayload
  | DocumentCapturePayload
  | CommitmentCapturePayload
  | WorkItemCapturePayload;

export interface FrameLayoutSection {
  key: string;
  entityRef: Ref;
  role: string;
  localBounds: Box;
  excerpt: string;
  displayText: string;
  textRange?: { start: number; end: number };
}

export interface FrameLayoutResult {
  title: string;
  source: Ref;
  viewport: Box;
  sections: FrameLayoutSection[];
  hits: Hit[];
}

const LAYOUT_REV = "m2a-v1";
const THEME_REV = "v2-b";

const utf8Encoder = new TextEncoder();

/**
 * Slices a string on full Unicode scalar value (code-point) boundaries so
 * multi-unit UTF-16 surrogate pairs (e.g. emoji like 😀) are NEVER split into
 * invalid UTF-8 sequences.
 */
export function sliceUnicodeCodePoints(
  text: string,
  maxCodePoints: number,
): string {
  if (maxCodePoints <= 0 || !text) return "";
  const chars = Array.from(text);
  if (chars.length <= maxCodePoints) return text;
  return chars.slice(0, maxCodePoints).join("");
}

function sliceUtf8Prefix(text: string, maxCodePoints: number): {
  excerpt: string;
  start: number;
  end: number;
} | null {
  const trimmedStart = text.search(/\S/);
  if (trimmedStart < 0) return null;
  const rest = text.slice(trimmedStart);
  const sliced = sliceUnicodeCodePoints(rest, maxCodePoints).trimEnd();
  if (!sliced) return null;
  const startBytes = utf8Encoder.encode(text.slice(0, trimmedStart)).length;
  const endBytes = startBytes + utf8Encoder.encode(sliced).length;
  return { excerpt: sliced, start: startBytes, end: endBytes };
}

/**
 * Single-layout generator: produces both structured Hit boxes and visual sections
 * from the exact same coordinate layout so snapshot pixels and hit boxes align 1:1.
 */
export function buildInternalFrameLayout(
  payload: InternalCapturePayload,
): FrameLayoutResult {
  const viewportW = 360;
  const padX = 16;
  const contentW = viewportW - padX * 2;
  let y = 16;
  const sections: FrameLayoutSection[] = [];

  const pushSection = (
    key: string,
    entityRef: Ref,
    role: string,
    excerpt: string,
    displayText: string,
    h: number,
    textRange?: { start: number; end: number },
  ) => {
    const safeExcerpt = excerpt.trim();
    if (!safeExcerpt) return;
    const localBounds: Box = { x: padX, y, w: contentW, h };
    sections.push({
      key,
      entityRef: { ...entityRef },
      role,
      localBounds,
      excerpt: safeExcerpt,
      displayText,
      ...(textRange ? { textRange } : {}),
    });
    y += h + 10;
  };

  let title = "工作台页面";
  let source: Ref;

  switch (payload.kind) {
    case "entity": {
      const { entity, relatedCommitments = [] } = payload;
      title = entity.name || "组织档案";
      source = { ...entity.ref };
      pushSection(
        `entity-title-${entity.ref.id}`,
        entity.ref,
        "heading",
        entity.name,
        entity.name,
        34,
      );
      pushSection(
        `entity-kind-${entity.ref.id}`,
        entity.ref,
        "badge",
        entity.kind,
        `类型：${entity.kind}`,
        26,
      );
      for (const comm of relatedCommitments.slice(0, 4)) {
        if (!comm.body.trim()) continue;
        pushSection(
          `comm-${comm.ref.id}`,
          comm.ref,
          "commitment",
          sliceUnicodeCodePoints(comm.body, 180),
          sliceUnicodeCodePoints(comm.body, 120),
          38,
        );
      }
      break;
    }
    case "document": {
      const { document: doc } = payload;
      title = doc.title || "本地文档";
      source = { ...doc.ref };
      pushSection(
        `doc-title-${doc.ref.id}`,
        doc.ref,
        "heading",
        doc.title,
        doc.title,
        36,
      );
      const mdRange = sliceUtf8Prefix(doc.markdown, 240);
      if (mdRange) {
        pushSection(
          `doc-body-${doc.ref.id}`,
          doc.ref,
          "paragraph",
          mdRange.excerpt,
          mdRange.excerpt,
          104,
          { start: mdRange.start, end: mdRange.end },
        );
      }
      break;
    }
    case "commitment": {
      const { primary, all = [] } = payload;
      title = payload.title || sliceUnicodeCodePoints(primary.body, 32) || "双向承诺";
      source = { ...primary.ref };
      const list = all.length > 0 ? all : [primary];
      const seen = new Set<string>();
      for (const item of list.slice(0, 6)) {
        if (seen.has(item.ref.id) || !item.body.trim()) continue;
        seen.add(item.ref.id);
        pushSection(
          `comm-${item.ref.id}`,
          item.ref,
          "commitment",
          sliceUnicodeCodePoints(item.body, 200),
          `${sliceUnicodeCodePoints(item.body, 120)}${item.dueAt ? ` · ${item.dueAt.slice(0, 10)}` : ""}`,
          44,
        );
      }
      if (sections.length === 0) {
        pushSection(
          `comm-status-${primary.ref.id}`,
          primary.ref,
          "status",
          primary.status,
          primary.status,
          32,
        );
      }
      break;
    }
    case "work_item": {
      const { workItem } = payload;
      title = workItem.title || "工作事项";
      source = { ...workItem.ref };
      pushSection(
        `wi-title-${workItem.ref.id}`,
        workItem.ref,
        "heading",
        workItem.title,
        workItem.title,
        36,
      );
      if (workItem.goal.trim()) {
        pushSection(
          `wi-goal-${workItem.ref.id}`,
          workItem.ref,
          "goal",
          sliceUnicodeCodePoints(workItem.goal, 200),
          `目标：${sliceUnicodeCodePoints(workItem.goal, 140)}`,
          56,
        );
      }
      if (workItem.acceptance.trim()) {
        pushSection(
          `wi-acc-${workItem.ref.id}`,
          workItem.ref,
          "acceptance",
          sliceUnicodeCodePoints(workItem.acceptance, 200),
          `验收：${sliceUnicodeCodePoints(workItem.acceptance, 140)}`,
          56,
        );
      }
      break;
    }
  }

  const viewportH = Math.max(168, y + 12);
  const viewport: Box = { x: 0, y: 0, w: viewportW, h: viewportH };

  const hits: Hit[] = sections.map((sec, idx) => ({
    elementKey: sec.key,
    entityRef: sec.entityRef,
    role: sec.role,
    localBounds: { ...sec.localBounds },
    rects: [{ ...sec.localBounds }],
    z: idx + 1,
    clip: { ...viewport },
    excerpt: sec.excerpt,
    ...(sec.textRange ? { textRange: { ...sec.textRange } } : {}),
  }));

  return { title, source, viewport, sections, hits };
}

// ===== Pure-JS Minimal Valid PNG Encoder (for jsdom / headless fallback) =====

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

function adler32(bytes: Uint8Array): number {
  let s1 = 1;
  let s2 = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    s1 = (s1 + bytes[i]) % 65521;
    s2 = (s2 + s1) % 65521;
  }
  return ((s2 << 16) | s1) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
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
 * Generates a valid RGB PNG image of exact width × height without requiring Canvas 2D.
 */
export function encodeSolidPng(
  width: number,
  height: number,
  rgb: readonly [number, number, number] = [255, 255, 255],
): Uint8Array {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  const rowBytes = 1 + w * 3;
  const raw = new Uint8Array(rowBytes * h);
  for (let y = 0; y < h; y += 1) {
    const rowStart = y * rowBytes;
    raw[rowStart] = 0; // filter None
    for (let x = 0; x < w; x += 1) {
      const px = rowStart + 1 + x * 3;
      raw[px] = rgb[0];
      raw[px + 1] = rgb[1];
      raw[px + 2] = rgb[2];
    }
  }

  // Wrap raw scanlines in uncompressed zlib stream (stored blocks of max 65535 bytes)
  const blockMax = 65535;
  const numBlocks = Math.ceil(raw.length / blockMax);
  const zlib = new Uint8Array(2 + raw.length + numBlocks * 5 + 4);
  zlib[0] = 0x78;
  zlib[1] = 0x01;
  let pos = 2;
  for (let offset = 0; offset < raw.length; offset += blockMax) {
    const len = Math.min(blockMax, raw.length - offset);
    const isLast = offset + len >= raw.length ? 1 : 0;
    zlib[pos++] = isLast;
    zlib[pos++] = len & 0xff;
    zlib[pos++] = (len >>> 8) & 0xff;
    const nlen = ~len & 0xffff;
    zlib[pos++] = nlen & 0xff;
    zlib[pos++] = (nlen >>> 8) & 0xff;
    zlib.set(raw.subarray(offset, offset + len), pos);
    pos += len;
  }
  const adler = adler32(raw);
  zlib[pos++] = (adler >>> 24) & 0xff;
  zlib[pos++] = (adler >>> 16) & 0xff;
  zlib[pos++] = (adler >>> 8) & 0xff;
  zlib[pos++] = adler & 0xff;

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, w, false);
  ihdrView.setUint32(4, h, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const c1 = pngChunk("IHDR", ihdr);
  const c2 = pngChunk("IDAT", zlib);
  const c3 = pngChunk("IEND", new Uint8Array(0));
  const full = new Uint8Array(sig.length + c1.length + c2.length + c3.length);
  let p = 0;
  full.set(sig, p);
  p += sig.length;
  full.set(c1, p);
  p += c1.length;
  full.set(c2, p);
  p += c2.length;
  full.set(c3, p);
  return full;
}

/**
 * Renders the single-layout frame to PNG bytes at `viewport * pixelRatio`.
 */
export async function renderFrameLayoutToPng(
  layout: FrameLayoutResult,
  pixelRatio = 1,
): Promise<Uint8Array> {
  const w = Math.max(1, Math.round(layout.viewport.w * pixelRatio));
  const h = Math.max(1, Math.round(layout.viewport.h * pixelRatio));

  if (typeof document !== "undefined") {
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = canvas.getContext("2d");
    } catch {
      ctx = null;
    }
    if (ctx) {
      ctx.save();
      ctx.scale(pixelRatio, pixelRatio);
      ctx.fillStyle = "#FFFFFF";
      ctx.fillRect(0, 0, layout.viewport.w, layout.viewport.h);

      for (const sec of layout.sections) {
        const b = sec.localBounds;
        ctx.fillStyle =
          sec.role === "heading"
            ? "#F4F7FF"
            : sec.role === "badge"
              ? "#EEF4FF"
              : "#FAFBFF";
        ctx.strokeStyle = "rgba(40, 51, 84, 0.08)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.roundRect(b.x, b.y, b.w, b.h, 8);
        ctx.fill();
        ctx.stroke();

        ctx.fillStyle =
          sec.role === "heading"
            ? "#283354"
            : sec.role === "badge"
              ? "#3A63E6"
              : "#59678E";
        ctx.font =
          sec.role === "heading"
            ? '600 14px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif'
            : '400 12.5px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
        ctx.textBaseline = "top";
        const text = sec.displayText.replace(/\s+/g, " ").slice(0, 80);
        ctx.fillText(text, b.x + 10, b.y + 8, b.w - 20);
      }
      ctx.restore();

      const dataUrl = canvas.toDataURL("image/png");
      const comma = dataUrl.indexOf(",");
      if (comma > 0) {
        const b64 = dataUrl.slice(comma + 1);
        const bin = atob(b64);
        const out = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
        return out;
      }
    }
  }

  return encodeSolidPng(w, h, [248, 250, 255]);
}

export async function createInternalFrameElement(
  canvasClient: CanvasClient,
  payload: InternalCapturePayload,
  mode: FrameCaptureMode,
  position: { x: number; y: number },
  z: number,
  pixelRatio = 1,
): Promise<CanvasElement> {
  const layout = buildInternalFrameLayout(payload);
  let hash = "";
  if (mode === "snapshot") {
    const pngBytes = await renderFrameLayoutToPng(layout, pixelRatio);
    const asset = await uploadImageBytes(canvasClient, pngBytes);
    hash = asset.hash;
  }

  const frame: Frame = {
    mode,
    source: layout.source,
    viewport: layout.viewport,
    scroll: 0,
    layoutRev: LAYOUT_REV,
    themeRev: THEME_REV,
    pixelRatio,
    hits: layout.hits,
  };

  return {
    id: createCanvasKey("frame"),
    kind: "frame",
    bounds: {
      x: position.x,
      y: position.y,
      w: layout.viewport.w,
      h: layout.viewport.h + 36, // 36px frame header
    },
    z,
    label: layout.title,
    ports: defaultFourPorts(),
    ...(hash ? { hash } : {}),
    frame,
  };
}

/**
 * Freezes an existing projection frame into an immutable snapshot, preserving
 * exact Frame metadata except `mode = "snapshot"` and `pixelRatio` as required by Go.
 */
export async function buildFreezeFrameElement(
  canvasClient: CanvasClient,
  existing: CanvasElement,
  pixelRatio = 1,
): Promise<CanvasElement> {
  if (!existing.frame || existing.frame.mode !== "projection") {
    throw new Error("仅实时投影帧可定格为快照");
  }
  const sections: FrameLayoutSection[] = (existing.frame.hits ?? []).map((h) => ({
    key: h.elementKey,
    entityRef: h.entityRef,
    role: h.role,
    localBounds: h.localBounds,
    excerpt: h.excerpt,
    displayText: h.excerpt,
    ...(h.textRange ? { textRange: h.textRange } : {}),
  }));
  const layout: FrameLayoutResult = {
    title: existing.label || "定格快照",
    source: existing.frame.source,
    viewport: existing.frame.viewport,
    sections,
    hits: existing.frame.hits ?? [],
  };
  const pngBytes = await renderFrameLayoutToPng(layout, pixelRatio);
  const asset = await uploadImageBytes(canvasClient, pngBytes);

  return {
    ...existing,
    hash: asset.hash,
    frame: {
      ...existing.frame,
      mode: "snapshot",
      pixelRatio,
    },
  };
}
