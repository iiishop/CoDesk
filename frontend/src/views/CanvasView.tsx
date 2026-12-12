import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import type { Item as WorkItem } from "../../bindings/github.com/iiishop/CoDesk/internal/workitem/models";
import type {
  Commitment,
  DocumentSummary,
  Entity,
} from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import {
  BoardSessionController,
  type BoardSessionSnapshot,
  type WriteOrigin,
} from "../canvas/boardSession";
import {
  buildFreezeFrameElement,
  buildInternalFrameLayout,
  createInternalFrameElement,
  type FrameCaptureMode,
  type InternalCapturePayload,
} from "../canvas/frameCapture";
import {
  bindStrokeToFrameOrWorld,
  buildMoveSubtreePatch,
  buildRemoveElementsPatch,
  buildResizeNodePatch,
  clampZoom,
  collectSubtreeIds,
  computeAlignmentSnap,
  decodeEdgeToken,
  defaultFourPorts,
  EDGE_COLORS,
  encodeEdgeToken,
  findEnclosingContainer,
  findNearestPort,
  getElementWorldBounds,
  getStrokeWorldPoints,
  resolvePortWorld,
  routeOrthogonalEdge,
  screenToWorld,
  SHAPE_TOKENS,
  STENCIL_DEFS,
  worldToScreen,
  zoomAtScreenPoint,
  type Camera,
  type EdgeArrowStyle,
  type EdgeColorKey,
  type EdgeLineStyle,
  type SnapGuide,
  type SnapPortMatch,
  type StencilDef,
} from "../canvas/geometry";
import {
  HIGHLIGHTER_DEFAULT_PENS,
  HighlighterTray,
} from "../canvas/HighlighterTray";
import { CanvasImageCache } from "../canvas/imageCache";
import {
  renderCanvasScene,
  renderDraftStrokeOverlay,
} from "../canvas/renderer";
import { CopyButton } from "../components/CopyButton";
import {
  BringForwardIcon,
  CanvasIcon,
  CanvasChevronDownIcon,
  CloseIcon,
  CommitmentIcon,
  ConnectorIcon,
  DocumentIcon,
  EditIcon,
  EraserIcon,
  ExternalLinkIcon,
  FreezeIcon,
  HandIcon,
  HighlighterIcon,
  ImageIcon,
  MinusIcon,
  MoreIcon,
  OrganizationIcon,
  PenIcon,
  PlusIcon,
  PointerIcon,
  RedoIcon,
  RefreshIcon,
  ShapesIcon,
  TextBoxIcon,
  UndoIcon,
  WorkItemsIcon,
} from "../components/Icons";
import type { ToastMessage } from "../components/ToastStack";
import {
  CANVAS_STROKE_ALGORITHM,
  classifyImageError,
  createCanvasKey,
  uploadImageBytes,
  type CanvasClient,
  type CanvasElement,
  type Point,
  type Summary,
} from "../services/canvasClient";
import type { WorkspaceClient } from "../services/workspaceClient";
import type {
  AppRoute,
  NavigateOptions,
  SystemSectionId,
} from "../state/router";

export type CanvasTool =
  | "select"
  | "pan"
  | "pen"
  | "highlighter"
  | "eraser"
  | "text"
  | "shape"
  | "edge"
  | "insert";

export interface CanvasViewProps {
  canvasClient: CanvasClient;
  workspaceClient: WorkspaceClient;
  params: URLSearchParams;
  platformOs?: string;
  onNavigate: (
    next: AppRoute,
    options?: NavigateOptions | SystemSectionId,
  ) => void;
  onToast: (toast: Omit<ToastMessage, "id">) => void;
}

const PEN_COLORS = [
  { hex: "#283354", label: "深靛" },
  { hex: "#3A63E6", label: "品牌蓝" },
  { hex: "#C43B5C", label: "玫红" },
  { hex: "#B05B0A", label: "琥珀" },
  { hex: "#168251", label: "森绿" },
] as const;

const PEN_WIDTHS = [2, 4, 7] as const;

function trySetPointerCapture(el: Element | null, pointerId: number): void {
  if (!el || typeof el.setPointerCapture !== "function") return;
  try {
    el.setPointerCapture(pointerId);
  } catch {
    // Synthetic or already-released pointers are not capturable; drag still proceeds.
  }
}

function pointToSegmentDist(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-6) return Math.hypot(p.x - a.x, p.y - a.y);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function hitTestStroke(
  el: CanvasElement,
  worldPt: Point,
  byId: Map<string, CanvasElement>,
  toleranceWorld: number,
): boolean {
  const pts = getStrokeWorldPoints(el, byId);
  if (pts.length === 0) return false;
  const rad = Math.max(toleranceWorld, (el.stroke?.width ?? 6) * 0.65);
  if (pts.length === 1) {
    return Math.hypot(pts[0].x - worldPt.x, pts[0].y - worldPt.y) <= rad;
  }
  for (let i = 0; i < pts.length - 1; i += 1) {
    if (pointToSegmentDist(worldPt, pts[i], pts[i + 1]) <= rad) return true;
  }
  return false;
}

function sourceKindLabel(kind: string): string {
  switch (kind) {
    case "entity":
      return "组织档案";
    case "document":
      return "本地文档";
    case "commitment":
      return "双向承诺";
    case "work_item":
      return "工作事项";
    default:
      return "工作台内容";
  }
}

function renderSourceMicroIcon(kind?: string) {
  switch (kind) {
    case "entity":
      return <OrganizationIcon size={14} style={{ color: "var(--cd-text-secondary)" }} />;
    case "document":
      return <DocumentIcon size={14} style={{ color: "var(--cd-text-secondary)" }} />;
    case "commitment":
      return <CommitmentIcon size={14} style={{ color: "var(--cd-text-secondary)" }} />;
    case "work_item":
      return <WorkItemsIcon size={14} style={{ color: "var(--cd-text-secondary)" }} />;
    default:
      return <CanvasIcon size={14} style={{ color: "var(--cd-text-secondary)" }} />;
  }
}

function StencilThumbSvg({ id }: { id: string }) {
  const props = {
    width: 22,
    height: 16,
    viewBox: "0 0 22 16",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.5,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true as const,
  };
  switch (id) {
    case "rect":
      return <svg {...props}><rect x="2" y="2.5" width="18" height="11" rx="1.5" /></svg>;
    case "rounded":
      return <svg {...props}><rect x="2" y="2.5" width="18" height="11" rx="4" /></svg>;
    case "diamond":
      return <svg {...props}><path d="M11 1.5L20 8L11 14.5L2 8L11 1.5Z" /></svg>;
    case "step":
      return <svg {...props}><rect x="2" y="3" width="18" height="10" rx="5" /></svg>;
    case "lane":
      return (
        <svg {...props}>
          <rect x="2" y="2" width="18" height="12" rx="2" />
          <path d="M2 5.8H20" />
        </svg>
      );
    case "role":
      return (
        <svg {...props}>
          <circle cx="11" cy="5.5" r="2.5" />
          <path d="M5.5 14C6.4 11.2 8.4 10 11 10C13.6 10 15.6 11.2 16.5 14" />
        </svg>
      );
    case "team":
      return (
        <svg {...props}>
          <circle cx="8" cy="5.5" r="2.2" />
          <circle cx="15" cy="6.2" r="1.8" />
          <path d="M3.5 14C4.2 11.5 6 10.2 8 10.2C10 10.2 11.8 11.5 12.5 14" />
          <path d="M13 10.6C15.2 10.6 17 11.8 17.8 14" />
        </svg>
      );
    case "document":
      return (
        <svg {...props}>
          <path d="M5 1.8H13.5L17 5.3V14.2H5V1.8Z" />
          <path d="M13.5 1.8V5.3H17" />
        </svg>
      );
    case "note":
      return (
        <svg {...props}>
          <path d="M4 2H18V10.5L14.5 14H4V2Z" />
          <path d="M14.5 10.5V14M14.5 10.5H18" />
        </svg>
      );
    case "database":
      return (
        <svg {...props}>
          <ellipse cx="11" cy="4.2" rx="6.5" ry="2.2" />
          <path d="M4.5 4.2V11.8C4.5 13 7.4 14 11 14C14.6 14 17.5 13 17.5 11.8V4.2" />
        </svg>
      );
    case "queue":
      return (
        <svg {...props}>
          <rect x="2.5" y="3.5" width="17" height="9" rx="2" />
          <path d="M8 3.5V12.5M13.5 3.5V12.5" />
        </svg>
      );
    case "group":
      return <svg {...props}><rect x="2" y="2" width="18" height="12" rx="2.5" strokeDasharray="3 2" /></svg>;
    default:
      return (
        <svg {...props}>
          <rect x="2.5" y="2.5" width="17" height="11" rx="2.5" />
          <circle cx="6.5" cy="8" r="1.2" fill="currentColor" stroke="none" />
          <path d="M10 8H16" />
        </svg>
      );
  }
}

export function CanvasView({
  canvasClient,
  workspaceClient,
  params,
  platformOs = "darwin",
  onNavigate,
  onToast,
}: CanvasViewProps) {
  const isMac = platformOs === "darwin";
  const modKey = isMac ? "⌘" : "Ctrl+";

  // Single authoritative session ownership controller (no direct setBoard/setBoards in CanvasView)
  const sessionRef = useRef<BoardSessionController | null>(null);
  if (!sessionRef.current) {
    sessionRef.current = new BoardSessionController(canvasClient);
  }
  const [sessionSnap, setSessionSnap] = useState<BoardSessionSnapshot>(() =>
    sessionRef.current!.getSnapshot(),
  );
  const lastSessionEpochRef = useRef<number | null>(null);
  const editingTextOriginRef = useRef<WriteOrigin | null>(null);
  const fadeRafIdsRef = useRef<Set<number>>(new Set());
  const boards = sessionSnap.boards;
  const board = sessionSnap.visible?.board ?? null;
  const loading = sessionSnap.loading;
  const recoveryError = sessionSnap.recoveryError;

  const [tool, setTool] = useState<CanvasTool>("select");
  const [spacePanning, setSpacePanning] = useState(false);
  const [camera, setCamera] = useState<Camera>({ panX: 0, panY: 0, zoom: 1 });
  const [stageSize, setStageSize] = useState({ w: 1200, h: 760 });
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [hoveredId, setHoveredId] = useState<string | null>(null);

  // Popovers & Modals
  const [boardMenuOpen, setBoardMenuOpen] = useState(false);
  const [renamingBoardId, setRenamingBoardId] = useState<string | null>(null);
  const renameCommitLockRef = useRef<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<Summary | null>(null);
  const [zoomMenuOpen, setZoomMenuOpen] = useState(false);
  const [shapeCategory, setShapeCategory] = useState<"office" | "tech">("office");
  const [frameMenuId, setFrameMenuId] = useState<string | null>(null);
  const [sourceInfoElement, setSourceInfoElement] = useState<CanvasElement | null>(
    null,
  );
  const [isDraggingFile, setIsDraggingFile] = useState(false);

  // Insert internal content popover state
  const [insertTab, setInsertTab] = useState<
    "entity" | "document" | "commitment" | "work_item"
  >("entity");
  const [insertMode, setInsertMode] = useState<FrameCaptureMode>("projection");
  const [insertEntities, setInsertEntities] = useState<Entity[]>([]);
  const [insertDocs, setInsertDocs] = useState<DocumentSummary[]>([]);
  const [insertCommitments, setInsertCommitments] = useState<Commitment[]>([]);
  const [insertWorkItems, setInsertWorkItems] = useState<WorkItem[]>([]);
  const [insertLoadError, setInsertLoadError] = useState<string | null>(null);
  const [insertReloadTick, setInsertReloadTick] = useState(0);

  // Drawing tool state
  const [penColor, setPenColor] = useState<string>(PEN_COLORS[0].hex);
  const [penWidth, setPenWidth] = useState<number>(4);
  const [hlPenId, setHlPenId] = useState<string>("yellow");
  const [hlPenColors, setHlPenColors] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      HIGHLIGHTER_DEFAULT_PENS.map((p) => [p.id, p.defaultColor]),
    ),
  );
  const [hlWidth, setHlWidth] = useState<number>(22);
  const [edgeColor, setEdgeColor] = useState<EdgeColorKey>("slate");
  const [edgeArrow, setEdgeArrow] = useState<EdgeArrowStyle>("arrow");
  const [edgeLine, setEdgeLine] = useState<EdgeLineStyle>("solid");

  // Transient interactive state
  const [previewElements, setPreviewElements] = useState<CanvasElement[] | null>(
    null,
  );
  const [snapGuides, setSnapGuides] = useState<SnapGuide[]>([]);
  const [activeDropLaneId, setActiveDropLaneId] = useState<string | null>(null);
  const [draftStroke, setDraftStroke] = useState<{
    kind: "pen" | "highlighter";
    color: string;
    width: number;
    points: Point[];
  } | null>(null);
  const [draftEdge, setDraftEdge] = useState<{
    from: { nodeId?: string; portId?: string; x: number; y: number };
    toWorld: Point;
    snapTo: SnapPortMatch | null;
  } | null>(null);
  const [hoverPortMatch, setHoverPortMatch] = useState<SnapPortMatch | null>(null);
  const [erasingStrokeIds, setErasingStrokeIds] = useState<Set<string>>(new Set());
  const [fadingStrokeOpacities, setFadingStrokeOpacities] = useState<
    Map<string, number>
  >(new Map());
  const [editingTextId, setEditingTextId] = useState<string | null>(null);
  const [editingTextValue, setEditingTextValue] = useState("");
  const [replaceImageElementId, setReplaceImageElementId] = useState<string | null>(
    null,
  );
  const [renderTick, setRenderTick] = useState(0);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const draftCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const imageCacheRef = useRef<CanvasImageCache | null>(null);
  if (!imageCacheRef.current) {
    imageCacheRef.current = new CanvasImageCache(64 * 1024 * 1024, () =>
      setRenderTick((n) => n + 1),
    );
  }

  // Pointer drag refs (origin MUST be frozen synchronously on pointerDown — NEVER lazily on pointerUp!)
  const dragRef = useRef<{
    mode:
      | "none"
      | "pan"
      | "move"
      | "resize"
      | "stroke"
      | "edge"
      | "erase"
      | "bend";
    origin: WriteOrigin | null;
    startScreen: Point;
    startWorld: Point;
    startCamera: Camera;
    moveIds: string[];
    resizeId?: string;
    resizeHandle?: string;
    origBounds?: { x: number; y: number; w: number; h: number };
    bendEdgeId?: string;
    bendIndex?: number;
  }>({
    mode: "none",
    origin: null,
    startScreen: { x: 0, y: 0 },
    startWorld: { x: 0, y: 0 },
    startCamera: { panX: 0, panY: 0, zoom: 1 },
    moveIds: [],
  });

  /**
   * Centralized transient interaction cleanup invoked synchronously whenever `visibleSessionEpoch`
   * changes (switch / create / delete) so in-flight gestures, previews, inline text editing,
   * and fade timers from the previous board cannot leak into or commit on the new board.
   */
  const resetTransientInteractionState = useCallback(() => {
    dragRef.current = {
      mode: "none",
      origin: null,
      startScreen: { x: 0, y: 0 },
      startWorld: { x: 0, y: 0 },
      startCamera: { panX: 0, panY: 0, zoom: 1 },
      moveIds: [],
    };
    editingTextOriginRef.current = null;
    for (const rafId of fadeRafIdsRef.current) {
      cancelAnimationFrame(rafId);
    }
    fadeRafIdsRef.current.clear();
    setDraftStroke(null);
    setDraftEdge(null);
    setHoverPortMatch(null);
    setErasingStrokeIds(new Set());
    setFadingStrokeOpacities(new Map());
    setPreviewElements(null);
    setSnapGuides([]);
    setActiveDropLaneId(null);
    setSelectedIds([]);
    setEditingTextId(null);
    setHoveredId(null);
    setFrameMenuId(null);
    setSourceInfoElement(null);
  }, []);

  useEffect(() => {
    const ctrl = new BoardSessionController(canvasClient);
    sessionRef.current = ctrl;
    lastSessionEpochRef.current = ctrl.getSnapshot().visible?.sessionEpoch ?? null;
    setSessionSnap(ctrl.getSnapshot());
    const unsub = ctrl.subscribe((snap) => {
      const nextEpoch = snap.visible?.sessionEpoch ?? null;
      if (nextEpoch !== lastSessionEpochRef.current) {
        lastSessionEpochRef.current = nextEpoch;
        resetTransientInteractionState();
      }
      setSessionSnap(snap);
    });
    return () => {
      unsub();
      resetTransientInteractionState();
    };
  }, [canvasClient, resetTransientInteractionState]);

  const elements = useMemo(
    () => previewElements ?? board?.elements ?? [],
    [previewElements, board],
  );

  const elementsById = useMemo(() => {
    const map = new Map<string, CanvasElement>();
    for (const el of elements) map.set(el.id, el);
    return map;
  }, [elements]);

  const maxZ = useMemo(
    () => elements.reduce((m, el) => Math.max(m, el.z), 0),
    [elements],
  );

  // Measure stage dimensions
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setStageSize({ w: rect.width, h: rect.height });
      }
    };
    update();
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(update);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);

  // Load boards list & open target or default board via BoardSessionController
  const paramBoardId = params.get("id") || "";
  const paramFocusId = params.get("focus") || "";

  const loadBoardById = useCallback(
    async (id: string) => {
      const ctrl = sessionRef.current;
      if (!ctrl) return null;
      const res = await ctrl.switchBoard(id);
      if (res.status === "opened") {
        setPreviewElements(null);
        setSelectedIds([]);
        setEditingTextId(null);
        return res.board;
      }
      if (res.status === "failed") {
        onToast({
          title: "切换画布失败",
          detail: res.message,
          tone: "error",
        });
      }
      // `superseded` silently dropped without touching active board or showing misleading toast
      return null;
    },
    [onToast],
  );

  useEffect(() => {
    const ctrl = sessionRef.current;
    if (!ctrl) return;
    let active = true;
    ctrl
      .initialize(paramBoardId)
      .then((loaded) => {
        if (!active || !loaded) return;
        setPreviewElements(null);
        setSelectedIds([]);
        setEditingTextId(null);
        if (paramFocusId) {
          const focusEl = (loaded.elements ?? []).find(
            (e) => e.id === paramFocusId,
          );
          if (focusEl) {
            setSelectedIds([focusEl.id]);
            setCamera({
              zoom: 1,
              panX: stageSize.w / 2 - (focusEl.bounds.x + focusEl.bounds.w / 2),
              panY: stageSize.h / 2 - (focusEl.bounds.y + focusEl.bounds.h / 2),
            });
          }
        }
      })
      .catch((err) => {
        if (active) {
          onToast({
            title: "加载画布失败",
            detail: err instanceof Error ? err.message : String(err),
            tone: "error",
          });
        }
      });
    return () => {
      active = false;
    };
  }, [canvasClient, paramBoardId, paramFocusId]);

  // Load workspace items when Insert panel is open (explicitly report read errors instead of silent empty)
  useEffect(() => {
    if (tool !== "insert") return;
    let active = true;
    setInsertLoadError(null);
    Promise.all([
      workspaceClient.listEntities(""),
      workspaceClient.listDocuments(),
      workspaceClient.listCommitments({
        personId: "",
        direction: "",
        openOnly: false,
        overdueAt: "",
      }),
      workspaceClient.listWorkItems(),
    ])
      .then(([ents, docs, comms, wis]) => {
        if (!active) return;
        setInsertEntities(ents);
        setInsertDocs(docs);
        setInsertCommitments(comms);
        setInsertWorkItems(wis);
      })
      .catch((err) => {
        if (!active) return;
        setInsertLoadError(
          err instanceof Error ? err.message : "读取工作台内容失败",
        );
      });
    return () => {
      active = false;
    };
  }, [tool, workspaceClient, insertReloadTick]);

  /**
   * Commits an edit anchored strictly to a pre-captured immutable `WriteOrigin`.
   * Never reads mutable board refs to decide target canvas or revision.
   */
  const commitEdit = useCallback(
    async (
      origin: WriteOrigin | null,
      put: CanvasElement[],
      remove: string[] = [],
      action: "edit" | "refresh" | "freeze" = "edit",
    ): Promise<"applied" | "replayed" | "conflict" | "cancelled" | "error"> => {
      const ctrl = sessionRef.current;
      if (!ctrl || !origin) return "cancelled";
      const res = await ctrl.commitEdit(origin, put, remove, action);
      if (res.status === "cancelled") {
        return "cancelled";
      }
      if (ctrl.isCurrentSession(origin)) {
        setPreviewElements(null);
      }
      if (res.status === "conflict") {
        if (ctrl.isCurrentSession(origin)) {
          onToast({
            title: "画布内容已变更，未能提交此次修改",
            detail: "已同步最新状态，请重试。",
            tone: "warn",
          });
        }
        return "conflict";
      }
      if (res.status === "error") {
        onToast({
          title: "保存画布操作失败",
          detail: res.message,
          tone: "error",
        });
        return "error";
      }
      return res.status;
    },
    [onToast],
  );

  const handleUndoRedo = useCallback(
    async (action: "undo" | "redo") => {
      const ctrl = sessionRef.current;
      const origin = ctrl?.captureOrigin() ?? null;
      const curBoard = ctrl?.getSnapshot().visible?.board ?? null;
      if (!ctrl || !origin || !curBoard) return;
      if (action === "undo" && !curBoard.canUndo) return;
      if (action === "redo" && !curBoard.canRedo) return;
      const res = await ctrl.undoRedo(origin, action);
      if (res.status === "cancelled") return;
      if (res.status === "error") {
        onToast({
          title: action === "undo" ? "撤销失败" : "重做失败",
          detail: res.message,
          tone: "error",
        });
        return;
      }
      if (ctrl.isCurrentSession(origin)) {
        setPreviewElements(null);
        setSelectedIds((prev) =>
          prev.filter((id) =>
            (res.board.elements ?? []).some((e) => e.id === id),
          ),
        );
        if (res.status === "conflict") {
          onToast({
            title:
              action === "undo"
                ? "撤销冲突，已同步最新画布"
                : "重做冲突，已同步最新画布",
            tone: "warn",
          });
        }
      }
    },
    [onToast],
  );

  // Canvas management actions (all routed through BoardSessionController)
  const handleCreateBoard = async () => {
    const ctrl = sessionRef.current;
    if (!ctrl) return;
    const res = await ctrl.createBoard();
    if (res.status === "opened") {
      setPreviewElements(null);
      setSelectedIds([]);
      setEditingTextId(null);
      setBoardMenuOpen(false);
    } else if (res.status === "created_open_failed") {
      onToast({
        title: `已新建画布「${res.title}」，但暂时未能打开，可从左上角画布列表重试打开`,
        detail: res.message,
        tone: "warn",
      });
    } else if (res.status === "create_failed") {
      onToast({
        title: "新建画布失败",
        detail: res.message,
        tone: "error",
      });
    }
  };

  const handleRenameBoard = async (summary: Summary, nextTitle: string) => {
    const ctrl = sessionRef.current;
    if (!ctrl) return;
    if (renameCommitLockRef.current === summary.id) return;
    renameCommitLockRef.current = summary.id;
    const originEpoch = ctrl.captureSessionEpoch();
    setRenamingBoardId(null);
    const res = await ctrl.renameBoard(summary, nextTitle, originEpoch);
    if (res.status === "cancelled" || !ctrl.isCurrentSessionEpoch(originEpoch)) {
      return;
    }
    if (res.status === "conflict") {
      onToast({
        title: "重命名冲突，已同步最新画布名称",
        tone: "warn",
      });
    } else if (res.status === "error") {
      onToast({
        title: "重命名画布失败",
        detail: res.message,
        tone: "error",
      });
    }
  };

  const handleConfirmDeleteBoard = async () => {
    const ctrl = sessionRef.current;
    if (!deleteTarget || !ctrl) return;
    const originEpoch = ctrl.captureSessionEpoch();
    const target = deleteTarget;
    setDeleteTarget(null);
    const res = await ctrl.deleteBoard(target, originEpoch);
    if (res.status === "cancelled") {
      return;
    }
    if (res.status === "deleted") {
      if (res.fallbackBoard) {
        setPreviewElements(null);
        setSelectedIds([]);
        setEditingTextId(null);
      }
      setBoardMenuOpen(false);
    } else if (res.status === "deleted_fallback_failed") {
      setPreviewElements(null);
      setSelectedIds([]);
      setEditingTextId(null);
      setBoardMenuOpen(false);
      onToast({
        title: "已删除画布，但暂时未能打开替代画布",
        detail: res.message,
        tone: "warn",
      });
    } else {
      onToast({
        title: "删除画布失败",
        detail: res.message,
        tone: "error",
      });
    }
  };

  // Image import (file picker, drag-drop, manual paste) — freezes origin BEFORE any await!
  const importImageFile = useCallback(
    async (file: File, replaceElementId?: string | null) => {
      const ctrl = sessionRef.current;
      const origin = ctrl?.captureOrigin() ?? null;
      if (!ctrl || !origin) return;
      const lowerName = file.name.toLowerCase();
      const mimeOk =
        file.type === "image/png" ||
        file.type === "image/jpeg" ||
        lowerName.endsWith(".png") ||
        lowerName.endsWith(".jpg") ||
        lowerName.endsWith(".jpeg");
      if (!mimeOk) {
        onToast({
          title: "暂不支持此文件格式",
          detail: "请选择有效的 PNG 或 JPEG 图片文件。",
          tone: "error",
          action: {
            label: "重新选择",
            onClick: () => fileInputRef.current?.click(),
          },
        });
        return;
      }

      try {
        const buf = await file.arrayBuffer();
        const bytes = new Uint8Array(buf);
        const asset = await uploadImageBytes(canvasClient, bytes);
        if (!ctrl.isCurrentSession(origin)) return;

        if (replaceElementId) {
          const existing = elements.find((e) => e.id === replaceElementId);
          if (existing) {
            await commitEdit(origin, [
              {
                ...existing,
                hash: asset.hash,
                label: file.name || existing.label,
              },
            ]);
            setReplaceImageElementId(null);
            return;
          }
        }

        const maxSide = 480;
        const scale = Math.min(1, maxSide / Math.max(asset.w, asset.h, 1));
        const w = Math.max(80, Math.round(asset.w * scale));
        const h = Math.max(60, Math.round(asset.h * scale));
        const center = screenToWorld(camera, {
          x: stageSize.w / 2,
          y: stageSize.h / 2,
        });
        const imgEl: CanvasElement = {
          id: createCanvasKey("img"),
          kind: "image",
          bounds: {
            x: Math.round(center.x - w / 2),
            y: Math.round(center.y - h / 2),
            w,
            h,
          },
          z: maxZ + 1,
          label: file.name || "粘贴的图片",
          ports: defaultFourPorts(),
          hash: asset.hash,
        };
        const status = await commitEdit(origin, [imgEl]);
        if (
          (status === "applied" || status === "replayed") &&
          ctrl.isCurrentSession(origin)
        ) {
          setSelectedIds([imgEl.id]);
        }
      } catch (err) {
        if (!ctrl.isCurrentSession(origin)) return;
        const info = classifyImageError(err);
        onToast({
          ...info,
          action: {
            label: "重新选择",
            onClick: () => fileInputRef.current?.click(),
          },
        });
      }
    },
    [camera, canvasClient, commitEdit, elements, maxZ, onToast, stageSize],
  );

  // Manual paste listener (strictly only when canvas stage has focus and not editing text)
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if (editingTextId || renamingBoardId) return;
      const activeEl = document.activeElement as HTMLElement | null;
      if (
        !stageRef.current ||
        !activeEl ||
        !stageRef.current.contains(activeEl) ||
        activeEl.tagName === "INPUT" ||
        activeEl.tagName === "TEXTAREA" ||
        activeEl.isContentEditable
      ) {
        return;
      }

      const items = e.clipboardData?.items;
      if (!items) return;
      for (const item of Array.from(items)) {
        if (item.kind === "file" && (item.type === "image/png" || item.type === "image/jpeg")) {
          const file = item.getAsFile();
          if (file) {
            e.preventDefault();
            void importImageFile(file);
            return;
          }
        }
      }

      // Clipboard had non-image content (HTML/URL/text) -> calm non-blocking toast with file fallback
      if (items.length > 0) {
        e.preventDefault();
        onToast({
          title: "未能从剪贴板读取图片",
          detail: "仅支持粘贴 PNG 或 JPEG 截图，可改用本地图片导入。",
          tone: "warn",
          action: {
            label: "导入本地图片",
            onClick: () => fileInputRef.current?.click(),
          },
        });
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [editingTextId, renamingBoardId, importImageFile, onToast]);

  // Keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        editingTextId ||
        renamingBoardId ||
        (target &&
          (target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.isContentEditable))
      ) {
        return;
      }
      if (e.code === "Space") {
        e.preventDefault();
        setSpacePanning(true);
        return;
      }
      const mod = e.metaKey || e.ctrlKey;
      const lower = e.key.toLowerCase();
      if (mod && lower === "z") {
        e.preventDefault();
        void handleUndoRedo(e.shiftKey ? "redo" : "undo");
        return;
      }
      if (mod && lower === "0") {
        e.preventDefault();
        setCamera((c) => ({ ...c, zoom: 1 }));
        return;
      }
      if (e.key === "Escape") {
        setSelectedIds([]);
        setBoardMenuOpen(false);
        setZoomMenuOpen(false);
        setFrameMenuId(null);
        setSourceInfoElement(null);
        setTool("select");
        return;
      }
      if ((e.key === "Delete" || e.key === "Backspace") && selectedIds.length > 0) {
        e.preventDefault();
        const origin = sessionRef.current?.captureOrigin() ?? null;
        const patch = buildRemoveElementsPatch(elements, selectedIds);
        setSelectedIds([]);
        void commitEdit(origin, patch.put, patch.remove);
        return;
      }
      if (!mod && !e.altKey) {
        const map: Record<string, CanvasTool> = {
          v: "select",
          h: "pan",
          p: "pen",
          m: "highlighter",
          e: "eraser",
          t: "text",
          s: "shape",
          l: "edge",
          i: "insert",
        };
        if (lower in map) {
          setTool(map[lower]);
        }
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === "Space") setSpacePanning(false);
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    };
  }, [
    editingTextId,
    renamingBoardId,
    selectedIds,
    elements,
    commitEdit,
    handleUndoRedo,
  ]);

  // Render base Canvas 2D layer (excludes draftStroke so dynamic strokes only redraw draft overlay)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !board) return;
    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = canvas.getContext("2d");
    } catch {
      ctx = null;
    }
    if (!ctx) return;

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const pixelW = Math.max(1, Math.round(stageSize.w * dpr));
    const pixelH = Math.max(1, Math.round(stageSize.h * dpr));
    if (canvas.width !== pixelW || canvas.height !== pixelH) {
      canvas.width = pixelW;
      canvas.height = pixelH;
    }

    renderCanvasScene({
      ctx,
      width: stageSize.w,
      height: stageSize.h,
      dpr,
      camera,
      canvasId: board.canvas.id,
      elements,
      imageCache: imageCacheRef.current!,
      canvasClient,
      activeDropLaneId,
      erasingStrokeIds,
      fadingStrokeOpacities,
    });
  }, [
    board,
    camera,
    stageSize,
    elements,
    canvasClient,
    activeDropLaneId,
    erasingStrokeIds,
    fadingStrokeOpacities,
    renderTick,
  ]);

  // Dedicated dynamic stroke overlay canvas (partial redraw on pointermove)
  useEffect(() => {
    const canvas = draftCanvasRef.current;
    if (!canvas) return;
    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = canvas.getContext("2d");
    } catch {
      ctx = null;
    }
    if (!ctx) return;

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const pixelW = Math.max(1, Math.round(stageSize.w * dpr));
    const pixelH = Math.max(1, Math.round(stageSize.h * dpr));
    if (canvas.width !== pixelW || canvas.height !== pixelH) {
      canvas.width = pixelW;
      canvas.height = pixelH;
    }

    renderDraftStrokeOverlay({
      ctx,
      width: stageSize.w,
      height: stageSize.h,
      dpr,
      camera,
      draftStroke,
    });
  }, [camera, stageSize, draftStroke]);

  // Add stencil shape or note to viewport center
  const handleAddStencil = async (def: StencilDef) => {
    const origin = sessionRef.current?.captureOrigin() ?? null;
    if (!origin) return;
    const center = screenToWorld(camera, {
      x: stageSize.w / 2,
      y: stageSize.h / 2,
    });
    const offset = (elements.length % 5) * 18;
    const el: CanvasElement = {
      id: createCanvasKey(def.kind === "note" ? "note" : def.id),
      kind: def.kind,
      bounds: {
        x: Math.round(center.x - def.w / 2 + offset),
        y: Math.round(center.y - def.h / 2 + offset),
        w: def.w,
        h: def.h,
      },
      z: def.stencilId === "lane" || def.stencilId === "group" ? Math.min(0, maxZ) : maxZ + 1,
      label: def.defaultLabel,
      token: def.defaultToken,
      ...(def.kind === "shape" ? { stencilId: def.stencilId, version: 1 } : {}),
      ports: defaultFourPorts(),
    };
    const status = await commitEdit(origin, [el]);
    if (
      (status === "applied" || status === "replayed") &&
      sessionRef.current?.isCurrentSession(origin)
    ) {
      setSelectedIds([el.id]);
      setTool("select");
    }
  };

  // Insert internal workspace page directly from canvas toolbar (origin MUST be captured synchronously by caller BEFORE any await!)
  const handleInsertInternalPayload = async (
    payload: InternalCapturePayload,
    origin: WriteOrigin | null,
  ) => {
    const ctrl = sessionRef.current;
    if (!ctrl || !origin || !ctrl.isCurrentSession(origin)) return;
    try {
      const center = screenToWorld(camera, {
        x: stageSize.w / 2,
        y: stageSize.h / 2,
      });
      const frameEl = await createInternalFrameElement(
        canvasClient,
        payload,
        insertMode,
        { x: Math.round(center.x - 180), y: Math.round(center.y - 120) },
        maxZ + 1,
        1,
      );
      if (!ctrl.isCurrentSession(origin)) return;
      const status = await commitEdit(origin, [frameEl]);
      if (
        (status === "applied" || status === "replayed") &&
        ctrl.isCurrentSession(origin)
      ) {
        setSelectedIds([frameEl.id]);
        setTool("select");
      }
    } catch (err) {
      if (!ctrl.isCurrentSession(origin)) return;
      onToast({
        title: "放入工作台内容失败",
        detail: err instanceof Error ? err.message : String(err),
        tone: "error",
      });
    }
  };

  // Refresh live projection frame from workspace source (origin anchored BEFORE async fetches!)
  const handleRefreshFrame = async (el: CanvasElement) => {
    const ctrl = sessionRef.current;
    const origin = ctrl?.captureOrigin() ?? null;
    if (!ctrl || !origin || !el.frame || el.frame.mode !== "projection") return;
    try {
      const src = el.frame.source;
      let payload: InternalCapturePayload | null = null;
      if (src.kind === "entity") {
        const entity = await workspaceClient.resolveEntity(src.id);
        const comms = await workspaceClient.listCommitments({
          personId: entity.ref.id,
          direction: "",
          openOnly: true,
          overdueAt: "",
        });
        payload = {
          kind: "entity",
          entity,
          relatedCommitments: comms,
        };
      } else if (src.kind === "document") {
        const doc = await workspaceClient.getDocument(src.id, 0);
        payload = { kind: "document", document: doc };
      } else if (src.kind === "commitment") {
        const comms = await workspaceClient.listCommitments({
          personId: "",
          direction: "",
          openOnly: false,
          overdueAt: "",
        });
        const primary = comms.find((c) => c.ref.id === src.id);
        if (primary) payload = { kind: "commitment", primary, all: [primary] };
      } else if (src.kind === "work_item") {
        const item = await workspaceClient.getWorkItem(src.id);
        payload = { kind: "work_item", workItem: item };
      }

      if (!ctrl.isCurrentSession(origin)) return;
      if (!payload) {
        onToast({
          title: "未能刷新此页面帧",
          detail: "原页面可能已被删除或暂无访问权限，已保留当前画面。",
          tone: "warn",
        });
        return;
      }

      const layout = buildInternalFrameLayout(payload);
      const refreshed: CanvasElement = {
        ...el,
        label: layout.title,
        bounds: { ...el.bounds, w: layout.viewport.w, h: layout.viewport.h + 36 },
        frame: {
          ...el.frame,
          source: layout.source,
          viewport: layout.viewport,
          hits: layout.hits,
        },
      };
      const status = await commitEdit(origin, [refreshed], [], "refresh");
      if (
        (status === "applied" || status === "replayed") &&
        ctrl.isCurrentSession(origin)
      ) {
        onToast({ title: "已刷新页面投影", tone: "ok" });
      }
    } catch (err) {
      if (!ctrl.isCurrentSession(origin)) return;
      onToast({
        title: "未能刷新此页面帧",
        detail:
          err instanceof Error
            ? err.message
            : "原页面可能已被删除或暂无访问权限，已保留当前画面。",
        tone: "warn",
      });
    }
  };

  // Freeze projection frame into immutable snapshot (origin anchored BEFORE async PNG upload!)
  const handleFreezeFrame = async (el: CanvasElement) => {
    const ctrl = sessionRef.current;
    const origin = ctrl?.captureOrigin() ?? null;
    if (!ctrl || !origin) return;
    try {
      const frozen = await buildFreezeFrameElement(canvasClient, el, 1);
      if (!ctrl.isCurrentSession(origin)) return;
      const status = await commitEdit(origin, [frozen], [], "freeze");
      if (
        (status === "applied" || status === "replayed") &&
        ctrl.isCurrentSession(origin)
      ) {
        onToast({ title: "已定格为静态快照", tone: "ok" });
      }
    } catch (err) {
      if (!ctrl.isCurrentSession(origin)) return;
      onToast({
        title: "定格快照失败",
        detail: err instanceof Error ? err.message : String(err),
        tone: "error",
      });
    }
  };

  // Open original page for internal frame
  const handleOpenFrameSource = (el: CanvasElement) => {
    const src = el.frame?.source;
    if (!src) return;
    if (src.kind === "entity") {
      onNavigate("organization", { params: { entity: src.id } });
    } else if (src.kind === "document") {
      onNavigate("documents", { params: { doc: src.id } });
    } else if (src.kind === "commitment") {
      onNavigate("organization", { params: { tab: "commitments" } });
    } else if (src.kind === "work_item") {
      onNavigate("workitems", { params: { item: src.id } });
    }
  };

  // Double-click fade-out erase on highlighter stroke (KitesMotion #26 — origin anchored BEFORE animation!)
  const triggerFadeEraseStroke = useCallback(
    (strokeId: string) => {
      const ctrl = sessionRef.current;
      const origin = ctrl?.captureOrigin() ?? null;
      if (!ctrl || !origin) return;
      const reduced =
        typeof window !== "undefined" &&
        window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      const duration = reduced ? 120 : 160;
      const start = performance.now();
      let activeRafId: number | null = null;
      const step = (now: number) => {
        if (activeRafId !== null) {
          fadeRafIdsRef.current.delete(activeRafId);
          activeRafId = null;
        }
        if (!ctrl.isCurrentSession(origin)) {
          setFadingStrokeOpacities((prev) => {
            if (!prev.has(strokeId)) return prev;
            const next = new Map(prev);
            next.delete(strokeId);
            return next;
          });
          return;
        }
        const t = Math.min(1, (now - start) / duration);
        setFadingStrokeOpacities((prev) => {
          const next = new Map(prev);
          next.set(strokeId, 1 - t);
          return next;
        });
        if (t < 1) {
          activeRafId = requestAnimationFrame(step);
          fadeRafIdsRef.current.add(activeRafId);
        } else {
          setFadingStrokeOpacities((prev) => {
            const next = new Map(prev);
            next.delete(strokeId);
            return next;
          });
          void commitEdit(origin, [], [strokeId]);
        }
      };
      activeRafId = requestAnimationFrame(step);
      fadeRafIdsRef.current.add(activeRafId);
    },
    [commitEdit],
  );

  // Hit test element at world coordinate
  const hitTestElement = useCallback(
    (worldPt: Point): CanvasElement | null => {
      const ordered = [...elements].sort((a, b) => b.z - a.z);
      // 1. Check strokes first if double-clicking or clicking directly
      for (const el of ordered) {
        if (el.kind === "pen" || el.kind === "highlighter") {
          if (hitTestStroke(el, worldPt, elementsById, 8 / camera.zoom)) {
            return el;
          }
        }
      }
      // 2. Check non-container nodes (frames, images, shapes, notes, text)
      for (const el of ordered) {
        if (
          el.kind === "edge" ||
          el.kind === "pen" ||
          el.kind === "highlighter" ||
          el.stencilId === "lane" ||
          el.stencilId === "group"
        ) {
          continue;
        }
        const b = el.bounds;
        if (
          worldPt.x >= b.x &&
          worldPt.x <= b.x + b.w &&
          worldPt.y >= b.y &&
          worldPt.y <= b.y + b.h
        ) {
          return el;
        }
      }
      // 3. Check containers (lanes/groups)
      for (const el of ordered) {
        if (el.stencilId !== "lane" && el.stencilId !== "group") continue;
        const b = el.bounds;
        if (
          worldPt.x >= b.x &&
          worldPt.x <= b.x + b.w &&
          worldPt.y >= b.y &&
          worldPt.y <= b.y + b.h
        ) {
          return el;
        }
      }
      return null;
    },
    [elements, elementsById, camera.zoom],
  );

  // Pointer handlers on stage
  const getStageLocalPoint = (e: { clientX: number; clientY: number }): Point => {
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect) return { x: e.clientX, y: e.clientY };
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  };

  const handlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.button !== 1) return;
    if ((e.target as HTMLElement).closest("[data-canvas-ui='true']")) return;

    stageRef.current?.focus();
    setBoardMenuOpen(false);
    setZoomMenuOpen(false);
    setFrameMenuId(null);

    const screenPt = getStageLocalPoint(e);
    const worldPt = screenToWorld(camera, screenPt);
    const gestureOrigin = sessionRef.current?.captureOrigin() ?? null;

    if (e.button === 1 || tool === "pan" || spacePanning) {
      trySetPointerCapture(e.currentTarget, e.pointerId);
      dragRef.current = {
        mode: "pan",
        origin: gestureOrigin,
        startScreen: screenPt,
        startWorld: worldPt,
        startCamera: { ...camera },
        moveIds: [],
      };
      return;
    }

    if (tool === "pen" || tool === "highlighter") {
      if (!gestureOrigin) return;
      trySetPointerCapture(e.currentTarget, e.pointerId);
      const color =
        tool === "highlighter"
          ? hlPenColors[hlPenId] ?? "#FFE066"
          : penColor;
      const width = tool === "highlighter" ? hlWidth : penWidth;
      setDraftStroke({
        kind: tool,
        color,
        width,
        points: [{ x: worldPt.x, y: worldPt.y, pressure: e.pressure || 0.5 }],
      });
      dragRef.current = {
        mode: "stroke",
        origin: gestureOrigin,
        startScreen: screenPt,
        startWorld: worldPt,
        startCamera: { ...camera },
        moveIds: [],
      };
      return;
    }

    if (tool === "eraser") {
      if (!gestureOrigin) return;
      trySetPointerCapture(e.currentTarget, e.pointerId);
      const hitSet = new Set<string>();
      for (const el of elements) {
        if (
          (el.kind === "pen" || el.kind === "highlighter") &&
          hitTestStroke(el, worldPt, elementsById, 10 / camera.zoom)
        ) {
          hitSet.add(el.id);
        }
      }
      setErasingStrokeIds(hitSet);
      dragRef.current = {
        mode: "erase",
        origin: gestureOrigin,
        startScreen: screenPt,
        startWorld: worldPt,
        startCamera: { ...camera },
        moveIds: [],
      };
      return;
    }

    if (tool === "text") {
      if (!gestureOrigin) return;
      const noteEl: CanvasElement = {
        id: createCanvasKey("text"),
        kind: "text",
        bounds: { x: Math.round(worldPt.x), y: Math.round(worldPt.y - 16), w: 180, h: 40 },
        z: maxZ + 1,
        label: "文字标注",
        ports: defaultFourPorts(),
      };
      void commitEdit(gestureOrigin, [noteEl]).then((status) => {
        if (
          (status === "applied" || status === "replayed") &&
          sessionRef.current?.isCurrentSession(gestureOrigin)
        ) {
          editingTextOriginRef.current = sessionRef.current?.captureOrigin() ?? null;
          setSelectedIds([noteEl.id]);
          setEditingTextId(noteEl.id);
          setEditingTextValue(noteEl.label || "");
          setTool("select");
        }
      });
      return;
    }

    if (tool === "edge") {
      if (!gestureOrigin) return;
      trySetPointerCapture(e.currentTarget, e.pointerId);
      const snap = findNearestPort(elements, worldPt, camera.zoom, 12);
      setDraftEdge({
        from: snap
          ? {
              nodeId: snap.nodeId,
              portId: snap.port.id,
              x: snap.world.x,
              y: snap.world.y,
            }
          : { x: worldPt.x, y: worldPt.y },
        toWorld: worldPt,
        snapTo: null,
      });
      dragRef.current = {
        mode: "edge",
        origin: gestureOrigin,
        startScreen: screenPt,
        startWorld: worldPt,
        startCamera: { ...camera },
        moveIds: [],
      };
      return;
    }

    // Select / Move
    const hit = hitTestElement(worldPt);
    if (!hit) {
      setSelectedIds([]);
      return;
    }
    const nextSel = e.shiftKey
      ? selectedIds.includes(hit.id)
        ? selectedIds.filter((id) => id !== hit.id)
        : [...selectedIds, hit.id]
      : selectedIds.includes(hit.id)
        ? selectedIds
        : [hit.id];
    setSelectedIds(nextSel);

    if (!gestureOrigin) return;
    trySetPointerCapture(e.currentTarget, e.pointerId);
    dragRef.current = {
      mode: "move",
      origin: gestureOrigin,
      startScreen: screenPt,
      startWorld: worldPt,
      startCamera: { ...camera },
      moveIds: nextSel,
    };
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const screenPt = getStageLocalPoint(e);
    const worldPt = screenToWorld(camera, screenPt);
    const d = dragRef.current;

    if (d.mode === "none") {
      const hover = hitTestElement(worldPt);
      setHoveredId(hover?.id ?? null);
      if (tool === "edge") {
        setHoverPortMatch(findNearestPort(elements, worldPt, camera.zoom, 24));
      } else {
        setHoverPortMatch(null);
      }
      return;
    }

    if (d.mode !== "pan" && !sessionRef.current?.isCurrentSession(d.origin)) {
      resetTransientInteractionState();
      return;
    }

    if (d.mode === "pan") {
      setCamera({
        ...d.startCamera,
        panX: d.startCamera.panX + (screenPt.x - d.startScreen.x),
        panY: d.startCamera.panY + (screenPt.y - d.startScreen.y),
      });
      return;
    }

    if (d.mode === "stroke") {
      setDraftStroke((prev) =>
        prev
          ? {
              ...prev,
              points: [
                ...prev.points,
                { x: worldPt.x, y: worldPt.y, pressure: e.pressure || 0.5 },
              ],
            }
          : prev,
      );
      return;
    }

    if (d.mode === "erase") {
      setErasingStrokeIds((prev) => {
        let changed = false;
        const next = new Set(prev);
        for (const el of elements) {
          if (
            (el.kind === "pen" || el.kind === "highlighter") &&
            !next.has(el.id) &&
            hitTestStroke(el, worldPt, elementsById, 10 / camera.zoom)
          ) {
            next.add(el.id);
            changed = true;
          }
        }
        return changed ? next : prev;
      });
      return;
    }

    if (d.mode === "edge") {
      setDraftEdge((prev) => {
        if (!prev) return prev;
        const snapTo = findNearestPort(
          elements,
          worldPt,
          camera.zoom,
          8,
          prev.from.nodeId,
        );
        return { ...prev, toWorld: snapTo ? snapTo.world : worldPt, snapTo };
      });
      return;
    }

    if (d.mode === "move" && board) {
      let dx = worldPt.x - d.startWorld.x;
      let dy = worldPt.y - d.startWorld.y;
      const baseElements = board.elements ?? [];
      const movedSubtree = collectSubtreeIds(baseElements, d.moveIds);

      if (d.moveIds.length === 1) {
        const primary = baseElements.find((el) => el.id === d.moveIds[0]);
        if (primary) {
          const movedBox = {
            x: primary.bounds.x + dx,
            y: primary.bounds.y + dy,
            w: primary.bounds.w,
            h: primary.bounds.h,
          };
          const others = baseElements.filter((el) => !movedSubtree.has(el.id));
          const snap = computeAlignmentSnap(movedBox, others, camera.zoom);
          dx += snap.dx;
          dy += snap.dy;
          setSnapGuides(snap.guides);

          const center = {
            x: movedBox.x + snap.dx + movedBox.w / 2,
            y: movedBox.y + snap.dy + movedBox.h / 2,
          };
          const container = findEnclosingContainer(
            baseElements,
            center,
            movedSubtree,
          );
          setActiveDropLaneId(container?.id ?? null);
        }
      }

      const patch = buildMoveSubtreePatch(baseElements, d.moveIds, dx, dy);
      const patchMap = new Map(patch.map((p) => [p.id, p]));
      setPreviewElements(baseElements.map((el) => patchMap.get(el.id) ?? el));
      return;
    }

    if (d.mode === "resize" && d.resizeId && d.origBounds && board) {
      const dx = worldPt.x - d.startWorld.x;
      const dy = worldPt.y - d.startWorld.y;
      const b = { ...d.origBounds };
      if (d.resizeHandle?.includes("e")) b.w = Math.max(60, d.origBounds.w + dx);
      if (d.resizeHandle?.includes("s")) b.h = Math.max(40, d.origBounds.h + dy);
      if (d.resizeHandle?.includes("w")) {
        const nw = Math.max(60, d.origBounds.w - dx);
        b.x = d.origBounds.x + (d.origBounds.w - nw);
        b.w = nw;
      }
      if (d.resizeHandle?.includes("n")) {
        const nh = Math.max(40, d.origBounds.h - dy);
        b.y = d.origBounds.y + (d.origBounds.h - nh);
        b.h = nh;
      }
      const baseElements = board.elements ?? [];
      const patch = buildResizeNodePatch(baseElements, d.resizeId, b);
      const patchMap = new Map(patch.map((p) => [p.id, p]));
      setPreviewElements(baseElements.map((el) => patchMap.get(el.id) ?? el));
      return;
    }

    if (d.mode === "bend" && d.bendEdgeId && board) {
      const baseElements = board.elements ?? [];
      const edgeEl = baseElements.find((el) => el.id === d.bendEdgeId);
      if (!edgeEl?.edge) return;
      const nextBends = [...(edgeEl.edge.bends ?? [])];
      const idx = d.bendIndex ?? 0;
      nextBends[idx] = { x: Math.round(worldPt.x), y: Math.round(worldPt.y) };
      const updated: CanvasElement = {
        ...edgeEl,
        edge: { ...edgeEl.edge, bends: nextBends },
      };
      setPreviewElements(
        baseElements.map((el) => (el.id === updated.id ? updated : el)),
      );
    }
  };

  const handlePointerUp = async (e: ReactPointerEvent<HTMLDivElement>) => {
    // Snapshot drag state BEFORE resetting dragRef.current.mode so commit branches execute!
    const d = { ...dragRef.current };
    if (d.mode === "none") return;
    dragRef.current.mode = "none";
    dragRef.current.origin = null;

    if (d.mode === "pan") return;

    // Strictly use the origin frozen at pointerDown — NEVER lazily call captureOrigin() here!
    const origin = d.origin;
    if (!origin || !sessionRef.current?.isCurrentSession(origin)) {
      setDraftStroke(null);
      setDraftEdge(null);
      setErasingStrokeIds(new Set());
      setPreviewElements(null);
      setSnapGuides([]);
      setActiveDropLaneId(null);
      return;
    }
    const screenPt = getStageLocalPoint(e);
    const worldPt = screenToWorld(camera, screenPt);

    if (d.mode === "stroke" && draftStroke) {
      const finished = draftStroke;
      setDraftStroke(null);
      if (finished.points.length >= 1 && origin) {
        const bound = bindStrokeToFrameOrWorld(elements, finished.points);
        const strokeEl: CanvasElement = {
          id: createCanvasKey(finished.kind === "highlighter" ? "hl" : "pen"),
          kind: finished.kind,
          bounds: bound.bounds,
          z: maxZ + 1,
          ...(bound.parentId ? { parentId: bound.parentId } : {}),
          token: finished.color,
          stroke: {
            width: finished.width,
            algorithm: CANVAS_STROKE_ALGORITHM,
            points: bound.points,
          },
        };
        await commitEdit(origin, [strokeEl]);
      }
      return;
    }

    if (d.mode === "erase") {
      const toRemove = Array.from(erasingStrokeIds);
      setErasingStrokeIds(new Set());
      if (toRemove.length > 0 && origin) {
        await commitEdit(origin, [], toRemove);
      }
      return;
    }

    if (d.mode === "edge" && draftEdge) {
      const finished = draftEdge;
      setDraftEdge(null);
      const dist = Math.hypot(
        finished.toWorld.x - finished.from.x,
        finished.toWorld.y - finished.from.y,
      );
      if (dist > 6 && origin) {
        const toEnd = finished.snapTo
          ? {
              nodeId: finished.snapTo.nodeId,
              portId: finished.snapTo.port.id,
              x: finished.snapTo.world.x,
              y: finished.snapTo.world.y,
            }
          : { x: finished.toWorld.x, y: finished.toWorld.y };
        const edgeEl: CanvasElement = {
          id: createCanvasKey("edge"),
          kind: "edge",
          bounds: { x: 0, y: 0, w: 0, h: 0 },
          z: maxZ + 1,
          token: encodeEdgeToken({
            color: edgeColor,
            arrow: edgeArrow,
            line: edgeLine,
          }),
          edge: {
            from: finished.from,
            to: toEnd,
            bends: [],
          },
        };
        const status = await commitEdit(origin, [edgeEl]);
        if (
          (status === "applied" || status === "replayed") &&
          sessionRef.current?.isCurrentSession(origin)
        ) {
          setSelectedIds([edgeEl.id]);
        }
      }
      return;
    }

    if (d.mode === "move" && board && origin) {
      const dx = worldPt.x - d.startWorld.x;
      const dy = worldPt.y - d.startWorld.y;
      const dropLane = activeDropLaneId;
      setSnapGuides([]);
      setActiveDropLaneId(null);
      if (Math.hypot(dx, dy) < 1 && !dropLane) {
        setPreviewElements(null);
        return;
      }
      const baseElements = board.elements ?? [];
      const reparentMap = new Map<string, string>();
      if (d.moveIds.length === 1) {
        const primary = baseElements.find((el) => el.id === d.moveIds[0]);
        if (primary && !primary.stroke) {
          reparentMap.set(primary.id, dropLane ?? "");
        }
      }
      const patch = buildMoveSubtreePatch(
        baseElements,
        d.moveIds,
        dx,
        dy,
        reparentMap,
      );
      if (patch.length > 0) {
        await commitEdit(origin, patch);
      } else {
        setPreviewElements(null);
      }
      return;
    }

    if (
      (d.mode === "resize" || d.mode === "bend") &&
      previewElements &&
      board &&
      origin
    ) {
      const baseMap = new Map((board.elements ?? []).map((el) => [el.id, el]));
      const changed = previewElements.filter(
        (el) => JSON.stringify(el) !== JSON.stringify(baseMap.get(el.id)),
      );
      if (changed.length > 0) {
        await commitEdit(origin, changed);
      } else {
        setPreviewElements(null);
      }
    }
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest("[data-canvas-ui='true']")) return;
    const screenPt = getStageLocalPoint(e);
    const worldPt = screenToWorld(camera, screenPt);
    const hit = hitTestElement(worldPt);
    if (!hit) return;

    // KitesMotion #26: Double-click highlighter stroke -> 160ms fade-out erase
    if (hit.kind === "highlighter") {
      triggerFadeEraseStroke(hit.id);
      return;
    }

    if (hit.kind === "shape" || hit.kind === "note" || hit.kind === "text") {
      editingTextOriginRef.current = sessionRef.current?.captureOrigin() ?? null;
      setEditingTextId(hit.id);
      setEditingTextValue(hit.label || "");
    }
  };

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest("[data-canvas-ui='true']")) return;
    const screenPt = getStageLocalPoint(e);
    if (e.ctrlKey || e.metaKey || Math.abs(e.deltaY) > 0) {
      const factor = e.deltaY < 0 ? 1.08 : 0.92;
      setCamera((prev) => zoomAtScreenPoint(prev, screenPt, prev.zoom * factor));
    }
  };

  // Drag-and-drop PNG/JPEG image files onto stage
  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (e.dataTransfer.types.includes("Files")) {
      e.preventDefault();
      setIsDraggingFile(true);
    }
  };

  const handleDragLeave = () => {
    setIsDraggingFile(false);
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDraggingFile(false);
    const file = e.dataTransfer.files?.[0];
    if (file) void importImageFile(file);
  };

  // Fit all content or focus selected
  const fitBounds = (targetElements: readonly CanvasElement[]) => {
    if (targetElements.length === 0) {
      setCamera({ panX: 0, panY: 0, zoom: 1 });
      return;
    }
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const el of targetElements) {
      if (el.kind === "edge") continue;
      const b = getElementWorldBounds(el, elementsById);
      minX = Math.min(minX, b.x);
      minY = Math.min(minY, b.y);
      maxX = Math.max(maxX, b.x + b.w);
      maxY = Math.max(maxY, b.y + b.h);
    }
    if (!Number.isFinite(minX)) return;
    const pad = 88;
    const contentW = Math.max(100, maxX - minX);
    const contentH = Math.max(100, maxY - minY);
    const zoom = clampZoom(
      Math.min(
        (stageSize.w - pad * 2) / contentW,
        (stageSize.h - pad * 2) / contentH,
        1.2,
      ),
    );
    setCamera({
      zoom,
      panX: stageSize.w / 2 - ((minX + maxX) / 2) * zoom,
      panY: stageSize.h / 2 - ((minY + maxY) / 2) * zoom,
    });
  };

  // Single selected element for floating property bar
  const singleSelected =
    selectedIds.length === 1 ? elementsById.get(selectedIds[0]) ?? null : null;

  const edges = useMemo(
    () => elements.filter((el) => el.kind === "edge" && el.edge),
    [elements],
  );

  const frameElements = useMemo(
    () => elements.filter((el) => el.kind === "frame"),
    [elements],
  );

  const imageElements = useMemo(
    () => elements.filter((el) => el.kind === "image"),
    [elements],
  );

  const editingElement = editingTextId
    ? elementsById.get(editingTextId) ?? null
    : null;

  const currentHlColor = hlPenColors[hlPenId] ?? "#FFE066";
  const isEmpty = !loading && elements.length === 0;

  return (
    <div
      ref={stageRef}
      className="cd-canvas-stage"
      tabIndex={0}
      aria-label="无边画布工作区"
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={(e) => void handlePointerUp(e)}
      onDoubleClick={handleDoubleClick}
      onWheel={handleWheel}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      style={{
        cursor:
          tool === "pan" || spacePanning
            ? "grab"
            : tool === "pen" || tool === "highlighter" || tool === "edge"
              ? "crosshair"
              : "default",
      }}
    >
      {/* Hidden local file input fallback */}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/jpeg"
        style={{ display: "none" }}
        aria-label="导入本地图片"
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (f) void importImageFile(f, replaceImageElementId);
        }}
      />

      {/* Layer 1: Canvas 2D base + dedicated dynamic stroke overlay */}
      <canvas ref={canvasRef} className="cd-canvas-2d" aria-hidden="true" />
      <canvas
        ref={draftCanvasRef}
        className="cd-canvas-2d-draft"
        style={{
          mixBlendMode: draftStroke?.kind === "highlighter" ? "multiply" : "normal",
        }}
        aria-hidden="true"
      />

      {/* Layer 2: SVG interactive layer (edges, ports, selection, resize handles, snap guides) */}
      <svg className="cd-canvas-svg" aria-label="画布矢量交互层">
        <defs>
          {(Object.entries(EDGE_COLORS) as [EdgeColorKey, { hex: string }][]).map(
            ([key, val]) => (
              <marker
                key={key}
                id={`cd-arrow-${key}`}
                viewBox="0 0 10 8"
                refX="8.5"
                refY="4"
                markerWidth="8"
                markerHeight="6"
                orient="auto-start-reverse"
              >
                <path d="M 0 0.8 L 9 4 L 0 7.2 Q 2 4 0 0.8 Z" fill={val.hex} />
              </marker>
            ),
          )}
          <marker
            id="cd-arrow-selected"
            viewBox="0 0 10 8"
            refX="8.5"
            refY="4"
            markerWidth="8"
            markerHeight="6"
            orient="auto-start-reverse"
          >
            <path d="M 0 0.8 L 9 4 L 0 7.2 Q 2 4 0 0.8 Z" fill="#3A63E6" />
          </marker>
        </defs>

        <g transform={`translate(${camera.panX}, ${camera.panY}) scale(${camera.zoom})`}>
          {/* Orthogonal smooth-step edges */}
          {edges.map((edgeEl) => {
            const routed = routeOrthogonalEdge(edgeEl, elementsById, elements);
            const cfg = decodeEdgeToken(edgeEl.token);
            const selected = selectedIds.includes(edgeEl.id);
            const strokeColor = selected
              ? "#3A63E6"
              : routed.hasConflict
                ? "#B05B0A"
                : EDGE_COLORS[cfg.color].hex;
            const markerId = selected
              ? "url(#cd-arrow-selected)"
              : `url(#cd-arrow-${cfg.color})`;
            const detachedFrom = !edgeEl.edge?.from.nodeId;
            const detachedTo = !edgeEl.edge?.to.nodeId;

            return (
              <g key={edgeEl.id}>
                {/* Wide invisible hit target */}
                <path
                  d={routed.svgPath}
                  fill="none"
                  stroke="transparent"
                  strokeWidth={14 / camera.zoom}
                  className="cd-canvas-svg-interactive"
                  style={{ cursor: "pointer" }}
                  onPointerDown={(ev) => {
                    ev.stopPropagation();
                    setSelectedIds([edgeEl.id]);
                  }}
                />
                <path
                  d={routed.svgPath}
                  fill="none"
                  stroke={strokeColor}
                  strokeWidth={(selected ? 2 : 1.75) / camera.zoom}
                  strokeDasharray={
                    cfg.line === "dashed" || routed.hasConflict
                      ? `${4 / camera.zoom} ${3 / camera.zoom}`
                      : undefined
                  }
                  markerEnd={cfg.arrow !== "none" ? markerId : undefined}
                  markerStart={cfg.arrow === "both" ? markerId : undefined}
                />
                {detachedFrom && (
                  <circle
                    cx={routed.startPoint.x}
                    cy={routed.startPoint.y}
                    r={3.5 / camera.zoom}
                    fill="#FFFFFF"
                    stroke="#B05B0A"
                    strokeWidth={1.5 / camera.zoom}
                  />
                )}
                {detachedTo && (
                  <circle
                    cx={routed.endPoint.x}
                    cy={routed.endPoint.y}
                    r={3.5 / camera.zoom}
                    fill="#FFFFFF"
                    stroke="#B05B0A"
                    strokeWidth={1.5 / camera.zoom}
                  />
                )}
                {selected &&
                  routed.points.slice(0, -1).map((pt, idx) => {
                    const nextPt = routed.points[idx + 1];
                    const mx = (pt.x + nextPt.x) / 2;
                    const my = (pt.y + nextPt.y) / 2;
                    return (
                      <rect
                        key={idx}
                        x={mx - 4 / camera.zoom}
                        y={my - 4 / camera.zoom}
                        width={8 / camera.zoom}
                        height={8 / camera.zoom}
                        rx={2 / camera.zoom}
                        transform={`rotate(45 ${mx} ${my})`}
                        fill="#FFFFFF"
                        stroke="#3A63E6"
                        strokeWidth={1.5 / camera.zoom}
                        className="cd-canvas-svg-interactive"
                        style={{ cursor: "move" }}
                        onPointerDown={(ev) => {
                          ev.stopPropagation();
                          const origin = sessionRef.current?.captureOrigin() ?? null;
                          if (!origin) return;
                          trySetPointerCapture(stageRef.current, ev.pointerId);
                          dragRef.current = {
                            mode: "bend",
                            origin,
                            startScreen: getStageLocalPoint(ev),
                            startWorld: { x: mx, y: my },
                            startCamera: { ...camera },
                            moveIds: [],
                            bendEdgeId: edgeEl.id,
                            bendIndex: Math.min(idx, edgeEl.edge?.bends?.length ?? 0),
                          };
                        }}
                      />
                    );
                  })}
              </g>
            );
          })}

          {/* Draft magnetic edge preview */}
          {draftEdge && (
            <path
              d={`M ${draftEdge.from.x} ${draftEdge.from.y} L ${draftEdge.toWorld.x} ${draftEdge.toWorld.y}`}
              fill="none"
              stroke="#3A63E6"
              strokeWidth={1.75 / camera.zoom}
              strokeDasharray={`${5 / camera.zoom} ${3 / camera.zoom}`}
            />
          )}

          {/* Smart alignment snap guides */}
          {snapGuides.map((g, i) =>
            g.orientation === "vertical" ? (
              <line
                key={i}
                x1={g.pos}
                y1={g.start}
                x2={g.pos}
                y2={g.end}
                stroke="#3A63E6"
                strokeWidth={1 / camera.zoom}
              />
            ) : (
              <line
                key={i}
                x1={g.start}
                y1={g.pos}
                x2={g.end}
                y2={g.pos}
                stroke="#3A63E6"
                strokeWidth={1 / camera.zoom}
              />
            ),
          )}

          {/* Selection bounding boxes & resize handles */}
          {selectedIds.map((id) => {
            const el = elementsById.get(id);
            if (!el || el.kind === "edge") return null;
            const b = getElementWorldBounds(el, elementsById);
            const hs = 8 / camera.zoom;
            const handles = [
              { id: "nw", x: b.x, y: b.y, cursor: "nwse-resize" },
              { id: "ne", x: b.x + b.w, y: b.y, cursor: "nesw-resize" },
              { id: "sw", x: b.x, y: b.y + b.h, cursor: "nesw-resize" },
              { id: "se", x: b.x + b.w, y: b.y + b.h, cursor: "nwse-resize" },
            ];
            return (
              <g key={id}>
                <rect
                  x={b.x}
                  y={b.y}
                  width={b.w}
                  height={b.h}
                  rx={el.kind === "frame" ? 16 : 8}
                  fill="rgba(58, 99, 230, 0.04)"
                  stroke="#3A63E6"
                  strokeWidth={1.75 / camera.zoom}
                />
                {!el.stroke &&
                  handles.map((h) => (
                    <rect
                      key={h.id}
                      x={h.x - hs / 2}
                      y={h.y - hs / 2}
                      width={hs}
                      height={hs}
                      rx={2 / camera.zoom}
                      fill="#FFFFFF"
                      stroke="#3A63E6"
                      strokeWidth={1.5 / camera.zoom}
                      className="cd-canvas-svg-interactive"
                      style={{ cursor: h.cursor }}
                      onPointerDown={(ev) => {
                        ev.stopPropagation();
                        const origin = sessionRef.current?.captureOrigin() ?? null;
                        if (!origin) return;
                        trySetPointerCapture(stageRef.current, ev.pointerId);
                        dragRef.current = {
                          mode: "resize",
                          origin,
                          startScreen: getStageLocalPoint(ev),
                          startWorld: screenToWorld(
                            camera,
                            getStageLocalPoint(ev),
                          ),
                          startCamera: { ...camera },
                          moveIds: [],
                          resizeId: el.id,
                          resizeHandle: h.id,
                          origBounds: { ...el.bounds },
                        };
                      }}
                    />
                  ))}
              </g>
            );
          })}

          {/* Magnetic port dots (constant screen size: 8px normal, 11px + halo when snapped) */}
          {elements
            .filter(
              (el) =>
                el.ports &&
                el.ports.length > 0 &&
                (tool === "edge" ||
                  hoveredId === el.id ||
                  selectedIds.includes(el.id)),
            )
            .map((el) =>
              el.ports!.map((port) => {
                const pt = resolvePortWorld(el, port);
                const isSnapped =
                  (draftEdge?.snapTo?.nodeId === el.id &&
                    draftEdge.snapTo.port.id === port.id) ||
                  (hoverPortMatch?.nodeId === el.id &&
                    hoverPortMatch.port.id === port.id &&
                    hoverPortMatch.screenDist <= 8);
                const r = (isSnapped ? 5.5 : 4) / camera.zoom;
                return (
                  <g key={`${el.id}-${port.id}`}>
                    {isSnapped && (
                      <circle
                        cx={pt.x}
                        cy={pt.y}
                        r={9.5 / camera.zoom}
                        fill="rgba(58, 99, 230, 0.22)"
                      />
                    )}
                    <circle
                      cx={pt.x}
                      cy={pt.y}
                      r={r}
                      fill="#FFFFFF"
                      stroke="#3A63E6"
                      strokeWidth={1.5 / camera.zoom}
                    />
                  </g>
                );
              }),
            )}
        </g>
      </svg>

      {/* Layer 3: Interactive frame headers, missing image cards & inline text editor */}
      <div className="cd-canvas-overlays">
        {frameElements.map((el) => {
          const topLeft = worldToScreen(camera, { x: el.bounds.x, y: el.bounds.y });
          const widthPx = el.bounds.w * camera.zoom;
          if (widthPx < 80) return null;
          const isSelected = selectedIds.includes(el.id);
          const isProjection = el.frame?.mode === "projection";
          const isStale = Boolean(el.stale);
          const isHidden = Boolean(el.hidden);

          return (
            <div
              key={el.id}
              data-canvas-ui="true"
              className={`cd-canvas-frame-header ${isSelected ? "cd-canvas-frame-header--selected" : ""}`}
              style={{
                left: topLeft.x,
                top: topLeft.y,
                width: el.bounds.w,
                transform: `scale(${camera.zoom})`,
              }}
              onPointerDown={(ev) => {
                if ((ev.target as HTMLElement).closest("button")) return;
                setSelectedIds([el.id]);
              }}
            >
              {renderSourceMicroIcon(el.frame?.source.kind)}
              <span className="cd-canvas-frame-title" title={el.label || "工作台页面"}>
                {el.label || "工作台页面"}
              </span>

              {isHidden ? (
                <span className="cd-canvas-frame-badge cd-canvas-frame-badge--removed">
                  原页已移除
                </span>
              ) : isProjection ? (
                isStale ? (
                  <>
                    <span className="cd-canvas-frame-badge cd-canvas-frame-badge--stale">
                      内容有更新
                    </span>
                    <button
                      type="button"
                      className="cd-canvas-frame-refresh"
                      onClick={() => void handleRefreshFrame(el)}
                    >
                      刷新
                    </button>
                  </>
                ) : (
                  <span className="cd-canvas-frame-badge cd-canvas-frame-badge--live">
                    实时投影
                  </span>
                )
              ) : (
                <span
                  className="cd-canvas-frame-badge cd-canvas-frame-badge--frozen"
                  title="定格快照，不随原页变化"
                >
                  已定格
                </span>
              )}

              <div className="cd-canvas-frame-actions">
                {isProjection && !isHidden && (
                  <button
                    type="button"
                    className="cd-canvas-frame-iconbtn"
                    aria-label="定格为快照"
                    title="定格为快照"
                    onClick={() => void handleFreezeFrame(el)}
                  >
                    <FreezeIcon size={14} />
                  </button>
                )}
                {!isHidden && el.frame && (
                  <button
                    type="button"
                    className="cd-canvas-frame-iconbtn"
                    aria-label="打开原页"
                    title="打开原页"
                    onClick={() => handleOpenFrameSource(el)}
                  >
                    <ExternalLinkIcon size={13} />
                  </button>
                )}
                <button
                  type="button"
                  className="cd-canvas-frame-iconbtn"
                  aria-label="帧更多操作"
                  title="更多操作"
                  onClick={() =>
                    setFrameMenuId((prev) => (prev === el.id ? null : el.id))
                  }
                >
                  <MoreIcon size={15} />
                </button>
              </div>

              {frameMenuId === el.id && (
                <div
                  className="cd-canvas-popover"
                  style={{
                    top: 38,
                    right: 0,
                    width: 176,
                    padding: 6,
                    transformOrigin: "top right",
                  }}
                >
                  {el.frame && (
                    <button
                      type="button"
                      className="cd-canvas-menu-item"
                      onClick={() => {
                        setSourceInfoElement(el);
                        setFrameMenuId(null);
                      }}
                    >
                      查看来源信息
                    </button>
                  )}
                  <button
                    type="button"
                    className="cd-canvas-menu-item cd-canvas-menu-item--danger"
                    onClick={() => {
                      const origin = sessionRef.current?.captureOrigin() ?? null;
                      const patch = buildRemoveElementsPatch(elements, [el.id]);
                      setFrameMenuId(null);
                      void commitEdit(origin, patch.put, patch.remove);
                    }}
                  >
                    删除
                  </button>
                </div>
              )}
            </div>
          );
        })}

        {/* Missing image placeholder cards & hover/selected floating image bar */}
        {imageElements.map((el) => {
          const topLeft = worldToScreen(camera, { x: el.bounds.x, y: el.bounds.y });
          const wPx = el.bounds.w * camera.zoom;
          const hPx = el.bounds.h * camera.zoom;
          if (el.missing) {
            return (
              <div
                key={el.id}
                data-canvas-ui="true"
                className="cd-canvas-missing-card"
                style={{ left: topLeft.x, top: topLeft.y, width: wPx, height: hPx }}
              >
                <div className="cd-canvas-missing-title">图片文件缺失</div>
                <div className="cd-canvas-missing-desc">
                  原图文件已被移动或损坏，标注与位置仍保留。
                </div>
                <div className="cd-actions">
                  <button
                    type="button"
                    className="cd-btn cd-btn--sm cd-btn--primary"
                    onClick={() => {
                      setReplaceImageElementId(el.id);
                      fileInputRef.current?.click();
                    }}
                  >
                    重新选择图片
                  </button>
                  <button
                    type="button"
                    className="cd-btn cd-btn--sm cd-btn--ghost"
                    onClick={() => {
                      const origin = sessionRef.current?.captureOrigin() ?? null;
                      const patch = buildRemoveElementsPatch(elements, [el.id]);
                      void commitEdit(origin, patch.put, patch.remove);
                    }}
                  >
                    移除此框
                  </button>
                </div>
              </div>
            );
          }

          if (hoveredId === el.id || selectedIds.includes(el.id)) {
            return (
              <div
                key={`imgbar-${el.id}`}
                data-canvas-ui="true"
                className="cd-canvas-image-bar"
                style={{ left: topLeft.x, top: Math.max(8, topLeft.y - 36) }}
              >
                <span className="cd-canvas-board-name" style={{ maxWidth: 160 }}>
                  {el.label || "图片"}
                </span>
                <button
                  type="button"
                  className="cd-canvas-frame-iconbtn"
                  aria-label="替换图片"
                  title="替换图片"
                  onClick={() => {
                    setReplaceImageElementId(el.id);
                    fileInputRef.current?.click();
                  }}
                >
                  <RefreshIcon size={13} />
                </button>
                <button
                  type="button"
                  className="cd-canvas-frame-iconbtn"
                  aria-label="删除图片"
                  title="删除"
                  onClick={() => {
                    const origin = sessionRef.current?.captureOrigin() ?? null;
                    const patch = buildRemoveElementsPatch(elements, [el.id]);
                    void commitEdit(origin, patch.put, patch.remove);
                  }}
                >
                  <CloseIcon size={12} />
                </button>
              </div>
            );
          }
          return null;
        })}

        {/* Inline text editor */}
        {editingElement && (
          <textarea
            data-canvas-ui="true"
            autoFocus
            className="cd-canvas-inline-editor"
            aria-label="编辑元素文字"
            style={{
              left: worldToScreen(camera, {
                x: editingElement.bounds.x,
                y: editingElement.bounds.y,
              }).x,
              top: worldToScreen(camera, {
                x: editingElement.bounds.x,
                y: editingElement.bounds.y,
              }).y,
              width: Math.max(120, editingElement.bounds.w * camera.zoom),
              height: Math.max(44, editingElement.bounds.h * camera.zoom),
            }}
            value={editingTextValue}
            onChange={(e) => setEditingTextValue(e.target.value)}
            onBlur={() => {
              const origin = editingTextOriginRef.current;
              editingTextOriginRef.current = null;
              const trimmed = editingTextValue.trim();
              setEditingTextId(null);
              if (
                origin &&
                sessionRef.current?.isCurrentSession(origin) &&
                trimmed &&
                trimmed !== editingElement.label
              ) {
                void commitEdit(origin, [{ ...editingElement, label: trimmed }]);
              }
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                editingTextOriginRef.current = null;
                setEditingTextId(null);
              } else if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                (e.target as HTMLTextAreaElement).blur();
              }
            }}
          />
        )}
      </div>

      {/* Layer 10: Recoverable Error Card (e.g. after deleting visible board when fallback Get fails) */}
      {recoveryError && !board && (
        <div className="cd-canvas-empty-wrap">
          <section
            data-canvas-ui="true"
            className="cd-canvas-empty-card"
            role="alert"
            aria-label="画布恢复提示"
          >
            <h2 className="cd-canvas-empty-title">暂时未能打开画布</h2>
            <p className="cd-canvas-empty-desc">
              {recoveryError.message || "读取画布内容失败，可重试打开或新建画布。"}
            </p>
            <div className="cd-canvas-empty-actions">
              {recoveryError.fallbackId && (
                <button
                  type="button"
                  className="cd-btn cd-btn--primary"
                  onClick={() => void loadBoardById(recoveryError.fallbackId)}
                >
                  重试打开
                </button>
              )}
              <button
                type="button"
                className="cd-btn"
                onClick={() => void handleCreateBoard()}
              >
                新建画布
              </button>
            </div>
          </section>
        </div>
      )}

      {/* Layer 10: Empty Canvas Center Guide Card */}
      {isEmpty && board && (
        <div className="cd-canvas-empty-wrap">
          <section
            data-canvas-ui="true"
            className="cd-canvas-empty-card"
            aria-label="空白画布引导"
          >
            <h2 className="cd-canvas-empty-title">把资料摆到同一张桌面上</h2>
            <p className="cd-canvas-empty-desc">
              放入档案、文档、承诺或工作事项一起对照批注，也可以直接粘贴或拖入截图。
            </p>
            <div className="cd-canvas-empty-actions">
              <button
                type="button"
                className="cd-btn cd-btn--primary"
                onClick={() => setTool("insert")}
              >
                插入工作台内容
              </button>
              <button
                type="button"
                className="cd-btn"
                onClick={() => fileInputRef.current?.click()}
              >
                导入本地图片
              </button>
            </div>
            <p className="cd-canvas-empty-hint">
              {isMac
                ? "系统截屏 ⌃⇧⌘4 后按 ⌘V 粘贴，或拖入 PNG / JPEG 图片"
                : "系统截屏 Win+Shift+S 后按 Ctrl+V 粘贴，或拖入 PNG / JPEG 图片"}
            </p>
          </section>
        </div>
      )}

      {/* Layer 20: Top-Left Multi-Canvas Switcher Pill */}
      <div className="cd-canvas-topleft" data-canvas-ui="true">
        <div className="cd-canvas-glass-pill cd-canvas-switcher">
          <button
            type="button"
            className="cd-canvas-switcher-btn"
            aria-expanded={boardMenuOpen}
            aria-label="切换画布"
            onClick={() => setBoardMenuOpen((v) => !v)}
          >
            <CanvasIcon size={15} />
            <span
              className="cd-canvas-switcher-name"
              title={board?.canvas.title || "画布"}
            >
              {board?.canvas.title || "加载中…"}
            </span>
            <CanvasChevronDownIcon size={13} style={{ opacity: 0.65 }} />
          </button>
          <button
            type="button"
            className="cd-canvas-round-btn"
            aria-label="新建画布"
            title="新建画布"
            onClick={() => void handleCreateBoard()}
          >
            <PlusIcon size={14} />
          </button>
        </div>
      </div>

      {/* Multi-Canvas List Popover */}
      {boardMenuOpen && (
        <div
          data-canvas-ui="true"
          className="cd-canvas-popover cd-canvas-board-popover"
          role="dialog"
          aria-label="画布列表"
        >
          <div className="cd-canvas-board-list">
            {boards.map((item) => {
              const active = board?.canvas.id === item.id;
              const isRenaming = renamingBoardId === item.id;
              return (
                <div
                  key={item.id}
                  className={`cd-canvas-board-row ${active ? "cd-canvas-board-row--active" : ""}`}
                >
                  <div className="cd-canvas-board-meta">
                    {isRenaming ? (
                      <input
                        autoFocus
                        className="cd-recessed-input"
                        aria-label="重命名画布"
                        value={renameDraft}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => setRenameDraft(e.target.value)}
                        onBlur={() => void handleRenameBoard(item, renameDraft)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            void handleRenameBoard(item, renameDraft);
                          } else if (e.key === "Escape") {
                            renameCommitLockRef.current = item.id;
                            setRenamingBoardId(null);
                          }
                        }}
                      />
                    ) : (
                      <button
                        type="button"
                        className="cd-canvas-board-select"
                        onClick={() => {
                          void loadBoardById(item.id);
                          setBoardMenuOpen(false);
                        }}
                      >
                        <span className="cd-canvas-board-name" title={item.title}>
                          {item.title}
                        </span>
                        <span className="cd-canvas-board-sub">
                          {active
                            ? `${elements.length} 项内容`
                            : "点击切换画布"}
                        </span>
                      </button>
                    )}
                  </div>
                  {!isRenaming && (
                    <div
                      style={{ display: "inline-flex", gap: 2 }}
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        className="cd-canvas-frame-iconbtn"
                        aria-label={`重命名画布 ${item.title}`}
                        title="重命名"
                        onClick={() => {
                          renameCommitLockRef.current = null;
                          setRenamingBoardId(item.id);
                          setRenameDraft(item.title);
                        }}
                      >
                        <EditIcon size={13} />
                      </button>
                      <button
                        type="button"
                        className="cd-canvas-frame-iconbtn"
                        aria-label={`删除画布 ${item.title}`}
                        title="删除"
                        onClick={() => setDeleteTarget(item)}
                      >
                        <CloseIcon size={12} />
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          <div className="cd-canvas-board-footer">
            <button
              type="button"
              className="cd-btn cd-btn--sm cd-btn--primary"
              style={{ width: "100%" }}
              onClick={() => void handleCreateBoard()}
            >
              新建画布
            </button>
          </div>
        </div>
      )}

      {/* Layer 20: Top-Right History, Import & Zoom Pills */}
      <div className="cd-canvas-topright" data-canvas-ui="true">
        <div className="cd-canvas-glass-pill cd-canvas-pill-pad">
          <button
            type="button"
            className="cd-canvas-round-btn"
            aria-label="撤销"
            title={`撤销 (${modKey}Z)`}
            disabled={!board?.canUndo}
            onClick={() => void handleUndoRedo("undo")}
          >
            <UndoIcon size={15} />
          </button>
          <button
            type="button"
            className="cd-canvas-round-btn"
            aria-label="重做"
            title={`重做 (${isMac ? "⇧⌘Z" : "Ctrl+Shift+Z"})`}
            disabled={!board?.canRedo}
            onClick={() => void handleUndoRedo("redo")}
          >
            <RedoIcon size={15} />
          </button>
          <span className="cd-canvas-divider" aria-hidden="true" />
          <button
            type="button"
            className="cd-canvas-import-btn"
            aria-label="导入图片"
            title="导入本地 PNG / JPEG 图片"
            onClick={() => {
              setReplaceImageElementId(null);
              fileInputRef.current?.click();
            }}
          >
            <ImageIcon size={15} />
            <span className="cd-canvas-import-label">导入图片</span>
          </button>
        </div>

        <div className="cd-canvas-glass-pill cd-canvas-pill-pad">
          <button
            type="button"
            className="cd-canvas-round-btn"
            aria-label="缩小"
            title="缩小"
            onClick={() =>
              setCamera((c) =>
                zoomAtScreenPoint(
                  c,
                  { x: stageSize.w / 2, y: stageSize.h / 2 },
                  c.zoom * 0.85,
                ),
              )
            }
          >
            <MinusIcon size={14} />
          </button>
          <button
            type="button"
            className="cd-canvas-zoom-btn"
            aria-label="缩放比例"
            aria-expanded={zoomMenuOpen}
            onClick={() => setZoomMenuOpen((v) => !v)}
          >
            {Math.round(camera.zoom * 100)}%
          </button>
          <button
            type="button"
            className="cd-canvas-round-btn"
            aria-label="放大"
            title="放大"
            onClick={() =>
              setCamera((c) =>
                zoomAtScreenPoint(
                  c,
                  { x: stageSize.w / 2, y: stageSize.h / 2 },
                  c.zoom * 1.15,
                ),
              )
            }
          >
            <PlusIcon size={14} />
          </button>
        </div>
      </div>

      {/* Zoom Menu Popover */}
      {zoomMenuOpen && (
        <div
          data-canvas-ui="true"
          className="cd-canvas-popover cd-canvas-zoom-menu"
          role="menu"
          aria-label="视角缩放菜单"
        >
          <button
            type="button"
            role="menuitem"
            className="cd-canvas-menu-item"
            onClick={() => {
              setCamera((c) => ({ ...c, zoom: 1 }));
              setZoomMenuOpen(false);
            }}
          >
            <span>重置为 100%</span>
            <span style={{ opacity: 0.6 }}>{modKey}0</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="cd-canvas-menu-item"
            onClick={() => {
              fitBounds(elements);
              setZoomMenuOpen(false);
            }}
          >
            <span>适配全部内容</span>
            <span style={{ opacity: 0.6 }}>⇧1</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="cd-canvas-menu-item"
            disabled={selectedIds.length === 0}
            onClick={() => {
              const selEls = elements.filter((e) => selectedIds.includes(e.id));
              fitBounds(selEls);
              setZoomMenuOpen(false);
            }}
          >
            <span>聚焦选中项</span>
            <span style={{ opacity: 0.6 }}>⇧2</span>
          </button>
        </div>
      )}

      {/* Layer 30: Selected Element Floating Property Bar */}
      {singleSelected &&
        (singleSelected.kind === "shape" ||
          singleSelected.kind === "note" ||
          singleSelected.kind === "edge") && (
          <div
            data-canvas-ui="true"
            className="cd-canvas-propbar"
            role="toolbar"
            aria-label="选中元素属性"
            style={{
              left:
                singleSelected.kind === "edge"
                  ? stageSize.w / 2
                  : Math.max(
                      160,
                      Math.min(
                        stageSize.w - 160,
                        worldToScreen(camera, {
                          x:
                            singleSelected.bounds.x +
                            singleSelected.bounds.w / 2,
                          y: singleSelected.bounds.y,
                        }).x,
                      ),
                    ),
              top:
                singleSelected.kind === "edge"
                  ? 68
                  : (() => {
                      const topY = worldToScreen(camera, {
                        x: singleSelected.bounds.x,
                        y: singleSelected.bounds.y,
                      }).y;
                      return topY > 110
                        ? topY - 48
                        : worldToScreen(camera, {
                            x: singleSelected.bounds.x,
                            y:
                              singleSelected.bounds.y +
                              singleSelected.bounds.h,
                          }).y + 10;
                    })(),
            }}
          >
            {singleSelected.kind !== "edge" ? (
              <>
                {SHAPE_TOKENS.map((tok) => (
                  <button
                    key={tok.id}
                    type="button"
                    className="cd-color-dot"
                    aria-label={tok.label}
                    aria-pressed={singleSelected.token === tok.id}
                    style={{
                      background: tok.fill,
                      borderColor: tok.stroke,
                    }}
                    onClick={() =>
                      void commitEdit(sessionRef.current?.captureOrigin() ?? null, [
                        { ...singleSelected, token: tok.id },
                      ])
                    }
                  />
                ))}
                <span className="cd-canvas-divider" />
                <button
                  type="button"
                  className="cd-canvas-round-btn"
                  aria-label="置于顶层"
                  title="置于顶层"
                  onClick={() =>
                    void commitEdit(sessionRef.current?.captureOrigin() ?? null, [
                      { ...singleSelected, z: maxZ + 1 },
                    ])
                  }
                >
                  <BringForwardIcon size={14} />
                </button>
                <button
                  type="button"
                  className="cd-canvas-round-btn"
                  aria-label="删除选中项"
                  title="删除"
                  onClick={() => {
                    const origin = sessionRef.current?.captureOrigin() ?? null;
                    const patch = buildRemoveElementsPatch(elements, [
                      singleSelected.id,
                    ]);
                    setSelectedIds([]);
                    void commitEdit(origin, patch.put, patch.remove);
                  }}
                >
                  <CloseIcon size={12} />
                </button>
              </>
            ) : (
              <>
                {(
                  [
                    ["arrow", "单向箭头"],
                    ["both", "双向箭头"],
                    ["none", "无箭头"],
                  ] as const
                ).map(([a, label]) => {
                  const cfg = decodeEdgeToken(singleSelected.token);
                  return (
                    <button
                      key={a}
                      type="button"
                      className={`cd-btn cd-btn--sm ${cfg.arrow === a ? "cd-btn--primary" : "cd-btn--ghost"}`}
                      aria-pressed={cfg.arrow === a}
                      onClick={() =>
                        void commitEdit(
                          sessionRef.current?.captureOrigin() ?? null,
                          [
                            {
                              ...singleSelected,
                              token: encodeEdgeToken({ ...cfg, arrow: a }),
                            },
                          ],
                        )
                      }
                    >
                      {label}
                    </button>
                  );
                })}
                <button
                  type="button"
                  className="cd-btn cd-btn--sm cd-btn--ghost"
                  onClick={() =>
                    void commitEdit(
                      sessionRef.current?.captureOrigin() ?? null,
                      [
                        {
                          ...singleSelected,
                          edge: { ...singleSelected.edge!, bends: [] },
                        },
                      ],
                    )
                  }
                >
                  重置折点
                </button>
                <button
                  type="button"
                  className="cd-canvas-round-btn"
                  aria-label="删除连线"
                  onClick={() => {
                    const origin = sessionRef.current?.captureOrigin() ?? null;
                    setSelectedIds([]);
                    void commitEdit(origin, [], [singleSelected.id]);
                  }}
                >
                  <CloseIcon size={12} />
                </button>
              </>
            )}
          </div>
        )}

      {/* Layer 30: Contextual Sub-bars above Bottom Toolbar */}
      <div data-canvas-ui="true">
        {tool === "highlighter" && (
          <HighlighterTray
            activePenId={hlPenId}
            penColors={hlPenColors}
            width={hlWidth}
            onSelectPen={setHlPenId}
            onChangePenColor={(penId, hex) =>
              setHlPenColors((prev) => ({ ...prev, [penId]: hex }))
            }
            onResetPenColor={(penId) => {
              const def = HIGHLIGHTER_DEFAULT_PENS.find((p) => p.id === penId);
              if (def) {
                setHlPenColors((prev) => ({
                  ...prev,
                  [penId]: def.defaultColor,
                }));
              }
            }}
            onChangeWidth={setHlWidth}
          />
        )}

        {tool === "pen" && (
          <div className="cd-canvas-subbar-anchor">
            <div className="cd-canvas-subbar" role="toolbar" aria-label="画笔设置">
              {PEN_COLORS.map((c) => (
                <button
                  key={c.hex}
                  type="button"
                  className="cd-color-dot"
                  aria-label={c.label}
                  aria-pressed={penColor === c.hex}
                  style={{ background: c.hex }}
                  onClick={() => setPenColor(c.hex)}
                />
              ))}
              <span className="cd-canvas-divider" />
              {PEN_WIDTHS.map((w) => (
                <button
                  key={w}
                  type="button"
                  className="cd-hl-width-btn"
                  aria-label={`线宽 ${w}`}
                  aria-pressed={penWidth === w}
                  onClick={() => setPenWidth(w)}
                >
                  <span
                    style={{
                      width: w + 3,
                      height: w + 3,
                      borderRadius: "50%",
                      background: penColor,
                    }}
                  />
                </button>
              ))}
            </div>
          </div>
        )}

        {tool === "eraser" && (
          <div className="cd-canvas-subbar-anchor">
            <div className="cd-canvas-subbar" role="status">
              <span style={{ fontSize: 12.5, color: "var(--cd-text-secondary)" }}>
                点击或划过笔迹即可擦除，支持 {modKey}Z 撤销
              </span>
            </div>
          </div>
        )}

        {tool === "edge" && (
          <div className="cd-canvas-subbar-anchor">
            <div className="cd-canvas-subbar" role="toolbar" aria-label="连线设置">
              {(
                [
                  ["arrow", "单向箭头"],
                  ["both", "双向"],
                  ["none", "无箭头"],
                ] as const
              ).map(([a, label]) => (
                <button
                  key={a}
                  type="button"
                  className={`cd-btn cd-btn--sm ${edgeArrow === a ? "cd-btn--primary" : "cd-btn--ghost"}`}
                  onClick={() => setEdgeArrow(a)}
                >
                  {label}
                </button>
              ))}
              <span className="cd-canvas-divider" />
              <button
                type="button"
                className={`cd-btn cd-btn--sm ${edgeLine === "solid" ? "cd-btn--primary" : "cd-btn--ghost"}`}
                onClick={() => setEdgeLine("solid")}
              >
                实线
              </button>
              <button
                type="button"
                className={`cd-btn cd-btn--sm ${edgeLine === "dashed" ? "cd-btn--primary" : "cd-btn--ghost"}`}
                onClick={() => setEdgeLine("dashed")}
              >
                虚线
              </button>
              <span className="cd-canvas-divider" />
              {(Object.entries(EDGE_COLORS) as [EdgeColorKey, { label: string; hex: string }][]).map(
                ([key, val]) => (
                  <button
                    key={key}
                    type="button"
                    className="cd-color-dot"
                    aria-label={val.label}
                    aria-pressed={edgeColor === key}
                    style={{ background: val.hex }}
                    onClick={() => setEdgeColor(key)}
                  />
                ),
              )}
            </div>
          </div>
        )}

        {tool === "shape" && (
          <div className="cd-canvas-subbar-anchor">
            <div
              className="cd-shape-palette"
              role="dialog"
              aria-label="图形与泳道面板"
            >
              <div className="cd-segmented" role="tablist" aria-label="图形分类">
                <button
                  type="button"
                  role="tab"
                  aria-selected={shapeCategory === "office"}
                  className="cd-segmented-btn"
                  onClick={() => setShapeCategory("office")}
                >
                  常用办公
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={shapeCategory === "tech"}
                  className="cd-segmented-btn"
                  onClick={() => setShapeCategory("tech")}
                >
                  技术架构
                </button>
              </div>

              {shapeCategory === "office" ? (
                <>
                  <div className="cd-shape-group-title">流程与结构</div>
                  <div className="cd-shape-grid">
                    {STENCIL_DEFS.filter((d) => d.group === "flow").map((def) => (
                      <button
                        key={def.id}
                        type="button"
                        className="cd-shape-card"
                        onClick={() => void handleAddStencil(def)}
                      >
                        <StencilThumbSvg id={def.id} />
                        <span>{def.label}</span>
                      </button>
                    ))}
                  </div>
                  <div className="cd-shape-group-title">人、事与交付</div>
                  <div className="cd-shape-grid">
                    {STENCIL_DEFS.filter((d) => d.group === "people").map(
                      (def) => (
                        <button
                          key={def.id}
                          type="button"
                          className="cd-shape-card"
                          onClick={() => void handleAddStencil(def)}
                        >
                          <StencilThumbSvg id={def.id} />
                          <span>{def.label}</span>
                        </button>
                      ),
                    )}
                  </div>
                </>
              ) : (
                <div className="cd-shape-grid">
                  {STENCIL_DEFS.filter((d) => d.group === "tech").map((def) => (
                    <button
                      key={def.id}
                      type="button"
                      className="cd-shape-card"
                      onClick={() => void handleAddStencil(def)}
                    >
                      <StencilThumbSvg id={def.id} />
                      <span>{def.label}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {tool === "insert" && (
          <div className="cd-canvas-subbar-anchor">
            <div
              className="cd-shape-palette"
              style={{ width: 340 }}
              role="dialog"
              aria-label="插入工作台内容"
            >
              <div className="cd-segmented" role="tablist" aria-label="截入模式">
                <button
                  type="button"
                  role="tab"
                  aria-selected={insertMode === "projection"}
                  className="cd-segmented-btn"
                  onClick={() => setInsertMode("projection")}
                >
                  实时投影
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={insertMode === "snapshot"}
                  className="cd-segmented-btn"
                  onClick={() => setInsertMode("snapshot")}
                >
                  定格快照
                </button>
              </div>

              <div className="cd-segmented" role="tablist" aria-label="内容类型">
                {(
                  [
                    ["entity", "档案"],
                    ["document", "文档"],
                    ["commitment", "承诺"],
                    ["work_item", "工作事项"],
                  ] as const
                ).map(([k, label]) => (
                  <button
                    key={k}
                    type="button"
                    role="tab"
                    aria-selected={insertTab === k}
                    className="cd-segmented-btn"
                    onClick={() => setInsertTab(k)}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <div className="cd-send-canvas-list">
                {insertLoadError ? (
                  <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    <span className="cd-field-error" role="alert">
                      读取失败：{insertLoadError}
                    </span>
                    <button
                      type="button"
                      className="cd-btn cd-btn--sm cd-btn--ghost"
                      onClick={() => setInsertReloadTick((n) => n + 1)}
                    >
                      重试读取
                    </button>
                  </div>
                ) : (
                  <>
                {insertTab === "entity" &&
                  (insertEntities.length === 0 ? (
                    <span className="cd-send-canvas-desc">暂无组织档案</span>
                  ) : (
                    insertEntities.map((ent) => (
                      <button
                        key={ent.ref.id}
                        type="button"
                        className="cd-canvas-menu-item"
                        onClick={() => {
                          const origin = sessionRef.current?.captureOrigin() ?? null;
                          void handleInsertInternalPayload(
                            {
                              kind: "entity",
                              entity: ent,
                            },
                            origin,
                          );
                        }}
                      >
                        <OrganizationIcon size={14} />
                        <span className="cd-canvas-board-name">{ent.name}</span>
                      </button>
                    ))
                  ))}
                {insertTab === "document" &&
                  (insertDocs.length === 0 ? (
                    <span className="cd-send-canvas-desc">暂无本地文档</span>
                  ) : (
                    insertDocs.map((doc) => (
                      <button
                        key={doc.ref.id}
                        type="button"
                        className="cd-canvas-menu-item"
                        onClick={() => {
                          const origin = sessionRef.current?.captureOrigin() ?? null;
                          if (!origin) return;
                          void workspaceClient
                            .getDocument(doc.ref.id, 0)
                            .then((fullDoc) => {
                              if (!sessionRef.current?.isCurrentSession(origin)) return;
                              return handleInsertInternalPayload(
                                {
                                  kind: "document",
                                  document: fullDoc,
                                },
                                origin,
                              );
                            })
                            .catch((err) => {
                              if (!sessionRef.current?.isCurrentSession(origin)) return;
                              onToast({
                                title: "读取文档失败",
                                detail: err instanceof Error ? err.message : String(err),
                                tone: "error",
                              });
                            });
                        }}
                      >
                        <DocumentIcon size={14} />
                        <span className="cd-canvas-board-name">{doc.title}</span>
                      </button>
                    ))
                  ))}
                {insertTab === "commitment" &&
                  (insertCommitments.length === 0 ? (
                    <span className="cd-send-canvas-desc">暂无双向承诺</span>
                  ) : (
                    insertCommitments.map((comm) => (
                      <button
                        key={comm.ref.id}
                        type="button"
                        className="cd-canvas-menu-item"
                        onClick={() => {
                          const origin = sessionRef.current?.captureOrigin() ?? null;
                          void handleInsertInternalPayload(
                            {
                              kind: "commitment",
                              primary: comm,
                            },
                            origin,
                          );
                        }}
                      >
                        <span className="cd-canvas-board-name">{comm.body}</span>
                      </button>
                    ))
                  ))}
                {insertTab === "work_item" &&
                  (insertWorkItems.length === 0 ? (
                    <span className="cd-send-canvas-desc">暂无工作事项</span>
                  ) : (
                    insertWorkItems.map((wi) => (
                      <button
                        key={wi.ref.id}
                        type="button"
                        className="cd-canvas-menu-item"
                        onClick={() => {
                          const origin = sessionRef.current?.captureOrigin() ?? null;
                          void handleInsertInternalPayload(
                            {
                              kind: "work_item",
                              workItem: wi,
                            },
                            origin,
                          );
                        }}
                      >
                        <WorkItemsIcon size={14} />
                        <span className="cd-canvas-board-name">{wi.title}</span>
                      </button>
                    ))
                  ))}
                  </>
                )}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Layer 20: Bottom-Center Main Toolbar */}
      <div
        data-canvas-ui="true"
        className="cd-canvas-toolbar"
        role="toolbar"
        aria-label="画布工具栏"
      >
        <div className="cd-canvas-tool-group">
          <button
            type="button"
            className="cd-canvas-tool-btn"
            aria-label="选择 (V)"
            title="选择 (V)"
            aria-pressed={tool === "select"}
            onClick={() => setTool("select")}
          >
            <PointerIcon size={16} />
          </button>
          <button
            type="button"
            className="cd-canvas-tool-btn"
            aria-label="平移画面 (H)"
            title="平移画面 (H / 空格)"
            aria-pressed={tool === "pan"}
            onClick={() => setTool("pan")}
          >
            <HandIcon size={16} />
          </button>
        </div>

        <span className="cd-canvas-tool-sep" aria-hidden="true" />

        <div className="cd-canvas-tool-group">
          <button
            type="button"
            className="cd-canvas-tool-btn"
            aria-label="画笔 (P)"
            title="画笔 (P)"
            aria-pressed={tool === "pen"}
            onClick={() => setTool("pen")}
          >
            <PenIcon size={16} />
          </button>
          <button
            type="button"
            className="cd-canvas-tool-btn"
            aria-label="荧光笔 (M)"
            title="荧光笔 (M)"
            aria-pressed={tool === "highlighter"}
            style={
              tool === "highlighter"
                ? {
                    background: currentHlColor,
                    color: "#283354",
                    borderColor: "#283354",
                  }
                : undefined
            }
            onClick={() => setTool("highlighter")}
          >
            <HighlighterIcon size={16} />
          </button>
          <button
            type="button"
            className="cd-canvas-tool-btn"
            aria-label="橡皮擦 (E)"
            title="橡皮擦 (E)"
            aria-pressed={tool === "eraser"}
            onClick={() => setTool("eraser")}
          >
            <EraserIcon size={16} />
          </button>
        </div>

        <span className="cd-canvas-tool-sep" aria-hidden="true" />

        <div className="cd-canvas-tool-group">
          <button
            type="button"
            className="cd-canvas-tool-btn"
            aria-label="便签与文字 (T)"
            title="便签与文字 (T)"
            aria-pressed={tool === "text"}
            onClick={() => setTool("text")}
          >
            <TextBoxIcon size={16} />
          </button>
          <button
            type="button"
            className="cd-canvas-tool-btn"
            aria-label="图形与泳道 (S)"
            title="图形与泳道 (S)"
            aria-pressed={tool === "shape"}
            onClick={() => setTool((t) => (t === "shape" ? "select" : "shape"))}
          >
            <ShapesIcon size={16} />
          </button>
          <button
            type="button"
            className="cd-canvas-tool-btn"
            aria-label="磁吸连线 (L)"
            title="磁吸连线 (L)"
            aria-pressed={tool === "edge"}
            onClick={() => setTool("edge")}
          >
            <ConnectorIcon size={16} />
          </button>
        </div>

        <span className="cd-canvas-tool-sep" aria-hidden="true" />

        <div className="cd-canvas-tool-group">
          <button
            type="button"
            className="cd-canvas-tool-btn"
            aria-label="插入工作台内容 (I)"
            title="插入工作台内容 (I)"
            aria-pressed={tool === "insert"}
            onClick={() => setTool((t) => (t === "insert" ? "select" : "insert"))}
          >
            <PlusIcon size={16} />
          </button>
        </div>
      </div>

      {/* Layer 40: File Dropzone Overlay */}
      {isDraggingFile && (
        <div className="cd-canvas-dropzone" aria-hidden="true">
          <span className="cd-canvas-dropzone-pill">
            松开即可放入画布（支持 PNG / JPEG）
          </span>
        </div>
      )}

      {/* Delete Canvas Confirmation Modal */}
      {deleteTarget && (
        <div
          data-canvas-ui="true"
          className="cd-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={`删除画布「${deleteTarget.title}」`}
        >
          <div className="cd-modal-card">
            <h3 className="cd-modal-title">
              删除画布「{deleteTarget.title}」？
            </h3>
            <p className="cd-muted" style={{ margin: 0 }}>
              将永久移除这张画布中的{" "}
              {board?.canvas.id === deleteTarget.id ? elements.length : "全部"}{" "}
              项内容与全部标注，不会删除引用的原始档案、文档、承诺或工作事项。
            </p>
            <div className="cd-actions">
              <button
                type="button"
                className="cd-btn cd-btn--danger"
                onClick={() => void handleConfirmDeleteBoard()}
              >
                删除画布
              </button>
              <button
                type="button"
                className="cd-btn cd-btn--ghost"
                onClick={() => setDeleteTarget(null)}
              >
                取消
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Secondary Source Info Modal (technical IDs & versions tucked away here) */}
      {sourceInfoElement?.frame && (
        <div
          data-canvas-ui="true"
          className="cd-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="帧来源信息"
        >
          <div className="cd-modal-card">
            <h3 className="cd-modal-title">来源信息</h3>
            <dl style={{ margin: 0, display: "grid", gap: 8, fontSize: 13 }}>
              <div>
                <strong>来源类型：</strong>
                {sourceKindLabel(sourceInfoElement.frame.source.kind)}
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <strong>业务标识：</strong>
                <code>{sourceInfoElement.frame.source.id}</code>
                <CopyButton
                  value={sourceInfoElement.frame.source.id}
                  label="复制业务标识"
                />
              </div>
              <div>
                <strong>版本号：</strong>v{sourceInfoElement.frame.source.revision}
              </div>
              <div>
                <strong>模式：</strong>
                {sourceInfoElement.frame.mode === "projection"
                  ? "实时投影"
                  : "定格快照"}
              </div>
              <div>
                <strong>可识别条目数：</strong>
                {sourceInfoElement.frame.hits?.length ?? 0}
              </div>
            </dl>
            <div className="cd-actions">
              <button
                type="button"
                className="cd-btn cd-btn--primary"
                onClick={() => setSourceInfoElement(null)}
              >
                关闭
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
