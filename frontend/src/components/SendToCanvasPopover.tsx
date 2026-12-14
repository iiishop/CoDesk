import { useEffect, useRef, useState } from "react";
import {
  createInternalFrameElement,
  type FrameCaptureMode,
  type InternalCapturePayload,
} from "../canvas/frameCapture";
import {
  applyAndSyncBoard,
  createCanvasKey,
  sanitizeElementForApply,
  type CanvasClient,
  type Summary,
} from "../services/canvasClient";
import type { AppRoute, NavigateOptions, SystemSectionId } from "../state/router";
import { menuLayer, dismissOnEscape } from "./overlay";
import { CanvasIcon } from "./Icons";
import type { ToastMessage } from "./ToastStack";

export interface SendToCanvasPopoverProps {
  canvasClient: CanvasClient;
  /** Lazily resolves payload (and may auto-save dirty docs before capture). */
  getPayload: () => Promise<InternalCapturePayload | null> | InternalCapturePayload | null;
  defaultMode?: FrameCaptureMode;
  snapshotNotice?: string;
  compactIconOnly?: boolean;
  ariaLabel?: string;
  onNavigate?: (
    next: AppRoute,
    options?: NavigateOptions | SystemSectionId,
  ) => void;
  onToast?: (toast: Omit<ToastMessage, "id">) => void;
}

// The document toolbar can wrap while the picker is open. Measure from
// the trigger so the picker's entrance transform never affects its height.
function pickerLayer(panel: HTMLDivElement | null) {
  const measure = fitDocumentPicker(panel);
  const close = menuLayer(panel);
  return () => { measure?.(); close?.(); };
}

function fitDocumentPicker(panel: HTMLDivElement | null) {
  const island = panel?.closest<HTMLElement>(".cd-doc-editor-island");
  const toolbar = panel?.closest(".cd-doc-topbar");
  const trigger = panel?.previousElementSibling;
  if (!panel || !island || !toolbar || !trigger) return;

  const measure = () => {
    const bottom = island.getBoundingClientRect().bottom - island.clientTop;
    const space = bottom - trigger.getBoundingClientRect().bottom;
    panel.style.setProperty("--cd-picker-space", `${space}px`);
  };
  measure();
  if (typeof ResizeObserver === "undefined") {
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }
  const observer = new ResizeObserver(measure);
  observer.observe(island);
  observer.observe(toolbar);
  return () => observer.disconnect();
}

export function SendToCanvasPopover({
  canvasClient,
  getPayload,
  defaultMode = "projection",
  snapshotNotice,
  compactIconOnly = false,
  ariaLabel = "放入画布",
  onNavigate,
  onToast,
}: SendToCanvasPopoverProps) {
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<FrameCaptureMode>(defaultMode);
  const [boards, setBoards] = useState<Summary[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const attemptTokenRef = useRef(0);

  const invalidateInFlight = () => {
    attemptTokenRef.current += 1;
    setBusy(false);
  };

  useEffect(() => {
    invalidateInFlight();
    setMode(defaultMode);
  }, [defaultMode]);

  useEffect(() => {
    return () => {
      attemptTokenRef.current += 1;
    };
  }, []);

  const reloadBoards = () => {
    setLoading(true);
    setLoadError(null);
    return canvasClient
      .list()
      .then((list) => {
        setBoards(list);
      })
      .catch((err) => {
        setLoadError(err instanceof Error ? err.message : "读取画布列表失败");
      })
      .finally(() => {
        setLoading(false);
      });
  };

  useEffect(() => {
    if (!open) return;
    let active = true;
    setLoading(true);
    setLoadError(null);
    canvasClient
      .list()
      .then((list) => {
        if (active) setBoards(list);
      })
      .catch((err) => {
        if (active) {
          setLoadError(err instanceof Error ? err.message : "读取画布列表失败");
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    const onPointerDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("mousedown", onPointerDown);
    return () => {
      active = false;
      attemptTokenRef.current += 1;
      setBusy(false);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("mousedown", onPointerDown);
    };
  }, [open, canvasClient]);

  const sendToBoard = async (targetBoard: Summary | null) => {
    if (busy) return;
    const token = ++attemptTokenRef.current;
    const isStale = () => token !== attemptTokenRef.current;
    setBusy(true);
    try {
      const payload = await getPayload();
      if (isStale()) return;
      if (!payload) {
        onToast?.({
          title: "暂时无法放入画布",
          detail: "请先保存或选择有效内容后再试。",
          tone: "warn",
        });
        return;
      }

      let canvasId: string;
      let canvasTitle: string;
      let baseRevision: number;
      let nextPos = { x: 120, y: 96 };
      let nextZ = 10;

      if (targetBoard) {
        const board = await canvasClient.get(targetBoard.id);
        if (isStale()) return;
        canvasId = board.canvas.id;
        canvasTitle = board.canvas.title;
        baseRevision = board.canvas.revision;
        const count = (board.elements ?? []).filter((e) => e.kind === "frame").length;
        nextPos = { x: 100 + (count % 3) * 400, y: 80 + Math.floor(count / 3) * 280 };
        nextZ =
          (board.elements ?? []).reduce((max, el) => Math.max(max, el.z), 0) + 1;
      } else {
        if (isStale()) return;
        canvasId = createCanvasKey("board");
        canvasTitle = `未命名画布 ${boards.length + 1}`;
        baseRevision = await canvasClient.apply({
          opId: createCanvasKey("op"),
          canvasId,
          baseRevision: 0,
          action: "create",
          title: canvasTitle,
        });
        if (isStale()) return;
      }

      const frameEl = await createInternalFrameElement(
        canvasClient,
        payload,
        mode,
        nextPos,
        nextZ,
        1,
      );
      if (isStale()) return;

      const result = await applyAndSyncBoard(canvasClient, {
        opId: createCanvasKey("op"),
        canvasId,
        baseRevision,
        action: "edit",
        put: [sanitizeElementForApply(frameEl)],
      });
      if (isStale()) return;

      if (result.status === "conflict") {
        setBoards((prev) =>
          prev.map((s) =>
            s.id === result.board.canvas.id ? result.board.canvas : s,
          ),
        );
        onToast?.({
          title: "未能放入画布：内容已被更新",
          detail: "目标画布刚刚发生了变化，请重试放入。",
          tone: "warn",
        });
        return;
      }

      setOpen(false);
      onToast?.({
        title: `已放入画布「${result.board.canvas.title}」`,
        tone: "ok",
        action: onNavigate
          ? {
              label: "去查看",
              onClick: () =>
                onNavigate("canvas", {
                  params: { id: canvasId, focus: frameEl.id },
                }),
            }
          : undefined,
      });
    } catch (err) {
      if (isStale()) return;
      onToast?.({
        title: "放入画布失败",
        detail: err instanceof Error ? err.message : String(err),
        tone: "error",
      });
    } finally {
      if (!isStale()) {
        setBusy(false);
      }
    }
  };

  return (
    <div className="cd-send-canvas-wrap" ref={wrapRef}>
      {compactIconOnly ? (
        <button
          type="button"
          className="cd-icon-btn"
          aria-label={ariaLabel}
          title={ariaLabel}
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <CanvasIcon size={14} />
        </button>
      ) : (
        <button
          type="button"
          className="cd-btn cd-btn--sm cd-btn--has-icon"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <CanvasIcon size={14} />
          <span>放入画布</span>
        </button>
      )}

      {open && (
        <div
          ref={pickerLayer} onKeyDown={dismissOnEscape(() => setOpen(false))}
          className="cd-send-canvas-popover"
          role="dialog"
          aria-label="选择目标画布"
        >
          <div className="cd-segmented" role="tablist" aria-label="截入模式">
            <button
              type="button"
              role="tab"
              aria-selected={mode === "projection"}
              className="cd-segmented-btn"
              onClick={() => {
                invalidateInFlight();
                setMode("projection");
              }}
            >
              实时投影
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "snapshot"}
              className="cd-segmented-btn"
              onClick={() => {
                invalidateInFlight();
                setMode("snapshot");
              }}
            >
              定格快照
            </button>
          </div>

          <p className="cd-send-canvas-desc">
            {mode === "projection"
              ? "原页更新后可手动刷新，适合持续对照"
              : snapshotNotice || "固定当前画面，不随原页后续修改变化"}
          </p>

          <div className="cd-send-canvas-list">
            {loading ? (
              <span className="cd-send-canvas-desc">正在读取画布…</span>
            ) : loadError ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                <span className="cd-field-error" role="alert">
                  加载画布列表失败：{loadError}
                </span>
                <button
                  type="button"
                  className="cd-btn cd-btn--sm cd-btn--ghost"
                  onClick={() => void reloadBoards()}
                >
                  重试读取
                </button>
              </div>
            ) : boards.length === 0 ? (
              <span className="cd-send-canvas-desc">暂无画布，点击下方新建并放入</span>
            ) : (
              boards.slice(0, 6).map((b, idx) => (
                <button
                  key={b.id}
                  type="button"
                  disabled={busy}
                  className={`cd-canvas-menu-item ${idx === 0 ? "cd-canvas-board-row--active" : ""}`}
                  onClick={() => void sendToBoard(b)}
                >
                  <span className="cd-canvas-board-name">{b.title}</span>
                  {idx === 0 && (
                    <span style={{ fontSize: 11, color: "var(--cd-accent)" }}>
                      最近使用
                    </span>
                  )}
                </button>
              ))
            )}
          </div>

          <div className="cd-canvas-board-footer">
            <button
              type="button"
              disabled={busy}
              className="cd-btn cd-btn--sm cd-btn--primary"
              style={{ width: "100%" }}
              onClick={() => void sendToBoard(null)}
            >
              + 新建画布并放入
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
