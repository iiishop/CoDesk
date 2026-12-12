import type {
  Asset,
  Board,
  Command,
  Element as CanvasElement,
  Summary,
} from "../../bindings/github.com/iiishop/CoDesk/internal/canvas/models";
import {
  Apply,
  Get,
  List,
  ReadImage,
  Upload,
} from "../../bindings/github.com/iiishop/CoDesk/internal/canvas/service";

export type {
  Asset,
  Board,
  Box,
  Command,
  Edge,
  Element as CanvasElement,
  End,
  Frame,
  Hit,
  Point,
  Port,
  Stroke,
  Summary,
  TextRange,
} from "../../bindings/github.com/iiishop/CoDesk/internal/canvas/models";

export const CANVAS_MAX_IMAGE_BYTES = 32 * 1024 * 1024;
export const CANVAS_MAX_UPLOAD_CHUNK = 512 * 1024;
export const CANVAS_MAX_IMAGE_PIXELS = 16 * 1024 * 1024;
export const CANVAS_MAX_IMAGE_DIM = 8192;
export const CANVAS_STROKE_ALGORITHM = "perfect-freehand@1.2.2";

export interface CanvasClient {
  list(): Promise<Summary[]>;
  get(id: string): Promise<Board>;
  apply(command: Command): Promise<number>;
  upload(
    id: string,
    offset: number,
    total: number,
    data: string,
  ): Promise<Asset>;
  readImage(
    canvasId: string,
    elementId: string,
    original: boolean,
  ): Promise<string>;
}

function normalizeBoard(board: Board): Board {
  return {
    ...board,
    elements: board.elements ?? [],
  };
}

export const wailsCanvasClient: CanvasClient = {
  async list(): Promise<Summary[]> {
    return (await List()) ?? [];
  },
  async get(id: string): Promise<Board> {
    return normalizeBoard(await Get(id));
  },
  async apply(command: Command): Promise<number> {
    return await Apply(command);
  },
  async upload(
    id: string,
    offset: number,
    total: number,
    data: string,
  ): Promise<Asset> {
    return await Upload(id, offset, total, data);
  },
  async readImage(
    canvasId: string,
    elementId: string,
    original: boolean,
  ): Promise<string> {
    return await ReadImage(canvasId, elementId, original);
  },
};

let idCounter = 0;

export function createCanvasKey(prefix: string): string {
  idCounter += 1;
  const safePrefix = prefix.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 24) || "id";
  const rand = Math.random().toString(36).slice(2, 10);
  const stamp = Date.now().toString(36);
  return `${safePrefix}_${stamp}_${idCounter}_${rand}`.slice(0, 128);
}

/**
 * Strips server-derived output flags (hidden, missing, stale) before sending
 * an element back to Go's Apply command.
 */
export function sanitizeElementForApply(e: CanvasElement): CanvasElement {
  const clean: CanvasElement = {
    id: e.id,
    kind: e.kind,
    bounds: {
      x: e.bounds.x,
      y: e.bounds.y,
      w: e.bounds.w,
      h: e.bounds.h,
    },
    z: Math.round(e.z),
  };
  if (e.parentId) clean.parentId = e.parentId;
  if (e.label) clean.label = e.label;
  if (e.token) clean.token = e.token;
  if (e.stencilId) clean.stencilId = e.stencilId;
  if (e.version) clean.version = e.version;
  if (e.ports && e.ports.length > 0) {
    clean.ports = e.ports.map((p) => ({
      id: p.id,
      x: p.x,
      y: p.y,
      direction: p.direction,
    }));
  }
  if (e.edge) {
    clean.edge = {
      from: {
        ...(e.edge.from.nodeId ? { nodeId: e.edge.from.nodeId } : {}),
        ...(e.edge.from.portId ? { portId: e.edge.from.portId } : {}),
        x: e.edge.from.x,
        y: e.edge.from.y,
      },
      to: {
        ...(e.edge.to.nodeId ? { nodeId: e.edge.to.nodeId } : {}),
        ...(e.edge.to.portId ? { portId: e.edge.to.portId } : {}),
        x: e.edge.to.x,
        y: e.edge.to.y,
      },
      bends: (e.edge.bends ?? []).map((b) => ({ x: b.x, y: b.y })),
    };
  }
  if (e.stroke) {
    clean.stroke = {
      width: e.stroke.width,
      algorithm: e.stroke.algorithm,
      points: (e.stroke.points ?? []).map((pt) =>
        pt.pressure !== undefined
          ? { x: pt.x, y: pt.y, pressure: pt.pressure }
          : { x: pt.x, y: pt.y },
      ),
    };
  }
  if (e.hash) clean.hash = e.hash;
  if (e.frame) {
    clean.frame = {
      mode: e.frame.mode,
      source: { ...e.frame.source },
      viewport: { ...e.frame.viewport },
      scroll: e.frame.scroll,
      layoutRev: e.frame.layoutRev,
      themeRev: e.frame.themeRev,
      pixelRatio: e.frame.pixelRatio,
      hits: (e.frame.hits ?? []).map((h) => ({
        elementKey: h.elementKey,
        entityRef: { ...h.entityRef },
        role: h.role,
        localBounds: { ...h.localBounds },
        rects: (h.rects ?? []).map((r) => ({ ...r })),
        z: h.z,
        clip: { ...h.clip },
        excerpt: h.excerpt,
        ...(h.textRange ? { textRange: { ...h.textRange } } : {}),
      })),
    };
  }
  return clean;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    const slice = bytes.subarray(i, Math.min(i + step, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

/**
 * Serialized chunked upload matching Go's bounded single-stream Upload contract.
 */
let uploadQueue: Promise<unknown> = Promise.resolve();

export function uploadImageBytes(
  client: CanvasClient,
  bytes: Uint8Array,
  uploadId = createCanvasKey("up"),
): Promise<Asset> {
  const run = async (): Promise<Asset> => {
    if (bytes.length < 1 || bytes.length > CANVAS_MAX_IMAGE_BYTES) {
      throw new Error("图片尺寸超出画布上限");
    }
    let lastAsset: Asset = { hash: "", mime: "", w: 0, h: 0, bytes: 0 };
    for (let offset = 0; offset < bytes.length; offset += CANVAS_MAX_UPLOAD_CHUNK) {
      const end = Math.min(offset + CANVAS_MAX_UPLOAD_CHUNK, bytes.length);
      const chunk = bytes.subarray(offset, end);
      const b64 = bytesToBase64(chunk);
      lastAsset = await client.upload(uploadId, offset, bytes.length, b64);
    }
    return lastAsset;
  };
  const next = uploadQueue.then(run, run);
  uploadQueue = next.catch(() => undefined);
  return next;
}

export type ApplySyncStatus = "applied" | "replayed" | "conflict";

export interface ApplySyncResult {
  status: ApplySyncStatus;
  board: Board;
  revision: number;
}

/**
 * Applies a command and syncs the latest Board via Get.
 * Explicitly distinguishes applied vs idempotent replay vs revision conflict
 * so callers never misreport conflicts as success.
 */
export async function applyAndSyncBoard(
  client: CanvasClient,
  command: Command,
): Promise<ApplySyncResult> {
  try {
    const revision = await client.apply(command);
    const board = await client.get(command.canvasId);
    const isReplay =
      revision !== command.baseRevision + 1 ||
      board.canvas.revision !== revision;
    return {
      status: isReplay ? "replayed" : "applied",
      board,
      revision,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/conflict|revision/i.test(msg)) {
      const board = await client.get(command.canvasId);
      return {
        status: "conflict",
        board,
        revision: board.canvas.revision,
      };
    }
    throw err;
  }
}

export function classifyImageError(err: unknown): {
  title: string;
  detail: string;
  tone: "warn" | "error";
} {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  if (
    msg.includes("budget") ||
    msg.includes("exceed") ||
    msg.includes("too large") ||
    msg.includes("上限") ||
    msg.includes("invalid_canvas_input")
  ) {
    return {
      title: "图片尺寸超出画布上限",
      detail: "单张图片需不超过允许的尺寸与大小限制，请压缩后再试。",
      tone: "error",
    };
  }
  if (msg.includes("png") || msg.includes("jpeg") || msg.includes("format")) {
    return {
      title: "暂不支持此文件格式",
      detail: "请选择有效的 PNG 或 JPEG 图片文件。",
      tone: "error",
    };
  }
  return {
    title: "暂不支持此文件格式",
    detail: "请选择有效的 PNG 或 JPEG 图片文件。",
    tone: "error",
  };
}
