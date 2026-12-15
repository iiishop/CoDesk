import { Events } from "@wailsio/runtime";
import type {
  Acceptance,
  Action,
  Answer,
  AskRequest,
  Asset,
  Board,
  Command,
  Difference,
  Element as CanvasElement,
  Placement,
  Preview,
  Selection,
  Snapshot,
  Subscription,
  Summary,
  WidgetVersion,
} from "../../bindings/github.com/iiishop/CoDesk/internal/canvas/models";
import {
  Accept,
  ChatCanvasReceipt, ChatCanvasFocus, PreviewChatCanvas, ConfirmChatCanvas, DiscardChatCanvas,
  Activate,
  Apply,
  Ask,
  ConfirmAction,
  Design,
  Discard,
  Get,
  List,
  PlaceWidget,
  Prepare,
  ProposeAction,
  ReadImage,
  Snapshot as SnapshotCall,
  Subscribe,
  Unsubscribe,
  Upload,
  ValidateWidget,
  WidgetHistory,
} from "../../bindings/github.com/iiishop/CoDesk/internal/canvas/service";

export type {
  Acceptance,
  Action,
  Anchor,
  Answer,
  AskRequest,
  Asset,
  Board,
  Box,
  Camera,
  Command,
  Difference,
  DrawingPart,
  Edge,
  Element as CanvasElement,
  End,
  Frame,
  Hit,
  Params,
  Placement,
  Point,
  Port,
  Preview,
  Retention,
  Row,
  Selection,
  Snapshot,
  Stroke,
  Subscription,
  Summary,
  TextRange,
  WidgetVersion,
} from "../../bindings/github.com/iiishop/CoDesk/internal/canvas/models";

export const CANVAS_MAX_IMAGE_BYTES = 32 * 1024 * 1024;
export const CANVAS_MAX_UPLOAD_CHUNK = 512 * 1024;
export const CANVAS_MAX_IMAGE_PIXELS = 16 * 1024 * 1024;
export const CANVAS_MAX_IMAGE_DIM = 8192;
export const CANVAS_STROKE_ALGORITHM = "perfect-freehand@1.2.2";

export interface CanvasClient {
  chatCanvasReceipt(task: string): Promise<Awaited<ReturnType<typeof ChatCanvasReceipt>>>;
  chatCanvasFocus(...args: Parameters<typeof ChatCanvasFocus>): Promise<Awaited<ReturnType<typeof ChatCanvasFocus>>>;
  previewChatCanvas(task: string, target: string): Promise<Awaited<ReturnType<typeof PreviewChatCanvas>>>;
  confirmChatCanvas(approval: Parameters<typeof ConfirmChatCanvas>[0]): Promise<Awaited<ReturnType<typeof ConfirmChatCanvas>>>;
  discardChatCanvas(token: string): Promise<void>;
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
  // M2b: session, selection, annotation, widget, live subscription & action
  activate(board: string): Promise<string>;
  prepare(q: Selection): Promise<Preview>;
  ask(request: AskRequest): Promise<Answer>;
  accept(acceptance: Acceptance): Promise<number>;
  discard(ticket: string): Promise<void>;
  design(): Promise<string>;
  validateWidget(tree: string): Promise<void>;
  placeWidget(p: Placement): Promise<number>;
  widgetHistory(board: string, id: string): Promise<WidgetVersion[]>;
  subscribe(q: Subscription): Promise<Snapshot>;
  snapshot(id: string, epoch: string): Promise<Snapshot>;
  unsubscribe(id: string): Promise<void>;
  proposeAction(a: Action): Promise<Difference>;
  confirmAction(ticket: string, confirmed: boolean): Promise<void>;
  onWidgetEvent(
    handler: (snapshot: Snapshot) => void,
    onError?: (err: unknown) => void,
  ): () => void;
}

function normalizeBoard(board: Board): Board {
  return {
    ...board,
    elements: board.elements ?? [],
  };
}

function normalizePreview(p: Preview): Preview {
  return {
    ...p,
    candidates: p.candidates ?? [],
    paths: p.paths ?? [],
    drawing: p.drawing ?? [],
    evidence: p.evidence
      ? {
          mode: p.evidence.mode ?? "keyword",
          citations: p.evidence.citations ?? [],
          objects: p.evidence.objects ?? [],
        }
      : null,
  };
}

function normalizeAnswer(a: Answer): Answer {
  return {
    ...a,
    elements: a.elements ?? [],
  };
}

function normalizeSnapshot(s: Snapshot): Snapshot {
  return {
    ...s,
    rows: s.rows ?? [],
    ...(s.order !== undefined ? { order: s.order ?? [] } : {}),
  };
}

function extractWidgetEventPayload(data: unknown): Snapshot | null {
  const raw = Array.isArray(data) ? data[0] : data;
  if (!raw || typeof raw !== "object") return null;
  const s = raw as Partial<Snapshot>;
  if (typeof s.subscriptionId !== "string" || typeof s.epoch !== "string") {
    return null;
  }
  return normalizeSnapshot({
    canvasId: typeof s.canvasId === "string" ? s.canvasId : "",
    elementId: typeof s.elementId === "string" ? s.elementId : "",
    subscriptionId: s.subscriptionId,
    epoch: s.epoch,
    seq: typeof s.seq === "number" ? s.seq : 0,
    dataRev: typeof s.dataRev === "number" ? s.dataRev : 0,
    rows: Array.isArray(s.rows) ? s.rows : [],
    ...(s.order !== undefined ? { order: Array.isArray(s.order) ? s.order : [] } : {}),
    revoked: Boolean(s.revoked),
  });
}

const KNOWN_SAFE_ERROR_CODES = new Set([
  "invalid_canvas_input",
  "revision_conflict",
  "operation_id_reused",
  "canvas_not_found",
  "canvas_image_missing",
  "canvas_history_missing",
  "object_not_found",
  "permission_denied",
  "unsubscribe_io_fail",
]);

/**
 * Formats an error for structured diagnostics while strictly stripping any
 * potentially sensitive payloads: Data URLs, standalone base64 blobs,
 * unprefixed random Go tickets, and file paths.
 */
export function sanitizeDiagnosticError(err: unknown): string {
  const raw = (err instanceof Error ? err.message : String(err)).trim();
  if (!raw) return "unknown_error";
  if (KNOWN_SAFE_ERROR_CODES.has(raw)) return raw;
  for (const code of KNOWN_SAFE_ERROR_CODES) {
    if (raw.startsWith(`${code}:`) || raw.startsWith(`${code} `)) {
      return code;
    }
  }
  return raw
    .replace(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g, "[redacted]")
    .replace(/(?:file:\/\/|\/(?:home|Users|tmp|var|etc)\/)\S+/g, "[redacted-path]")
    .replace(/\b[A-Za-z0-9+/=_-]{20,}\b/g, "[redacted-token]")
    .slice(0, 120);
}

export const wailsCanvasClient: CanvasClient = {
  chatCanvasReceipt: ChatCanvasReceipt,
  chatCanvasFocus: ChatCanvasFocus,
  previewChatCanvas: PreviewChatCanvas,
  confirmChatCanvas: ConfirmChatCanvas,
  discardChatCanvas: DiscardChatCanvas,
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
  async activate(board: string): Promise<string> {
    return await Activate(board);
  },
  async prepare(q: Selection): Promise<Preview> {
    return normalizePreview(await Prepare(q));
  },
  async ask(request: AskRequest): Promise<Answer> {
    return normalizeAnswer(await Ask(request));
  },
  async accept(acceptance: Acceptance): Promise<number> {
    return await Accept(acceptance);
  },
  async discard(ticket: string): Promise<void> {
    await Discard(ticket);
  },
  async design(): Promise<string> {
    return await Design();
  },
  async validateWidget(tree: string): Promise<void> {
    await ValidateWidget(tree);
  },
  async placeWidget(p: Placement): Promise<number> {
    return await PlaceWidget(p);
  },
  async widgetHistory(board: string, id: string): Promise<WidgetVersion[]> {
    return (await WidgetHistory(board, id)) ?? [];
  },
  async subscribe(q: Subscription): Promise<Snapshot> {
    return normalizeSnapshot(await Subscribe(q));
  },
  async snapshot(id: string, epoch: string): Promise<Snapshot> {
    return normalizeSnapshot(await SnapshotCall(id, epoch));
  },
  async unsubscribe(id: string): Promise<void> {
    await Unsubscribe(id);
  },
  async proposeAction(a: Action): Promise<Difference> {
    return await ProposeAction(a);
  },
  async confirmAction(ticket: string, confirmed: boolean): Promise<void> {
    await ConfirmAction(ticket, confirmed);
  },
  onWidgetEvent(
    handler: (snapshot: Snapshot) => void,
    onError?: (err: unknown) => void,
  ): () => void {
    const report = (err: unknown) => {
      if (onError) onError(err);
      else console.error("[CoDesk] widget event error:", err);
    };
    let off: (() => void) | null = null;
    try {
      off = Events.On("codesk:widget", (ev) => {
        const snap = extractWidgetEventPayload(ev?.data);
        if (snap) handler(snap);
      });
    } catch (err) {
      report(err);
    }
    return () => {
      if (off) {
        try {
          off();
        } catch (err) {
          report(err);
        }
      }
    };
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
  if (e.widgetRev) clean.widgetRev = e.widgetRev;
  if (e.anchor) {
    clean.anchor = {
      frameId: e.anchor.frameId,
      ref: { ...e.anchor.ref },
      elementKey: e.anchor.elementKey,
      region: { ...e.anchor.region },
    };
  }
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
