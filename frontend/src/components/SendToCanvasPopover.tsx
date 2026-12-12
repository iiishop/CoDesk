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
  const [busy, setBusy] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setMode(defaultMode);
  }, [defaultMode]);

  useEffect(() => {
    if (!open) return;
    let active = true;
    setLoading(true);
    canvasClient
      .list()
      .then((list) => {
        if (active) setBoards(list);
      })
      .catch(() => {
        if (active) setBoards([]);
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
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("mousedown", onPointerDown);
    };
  }, [open, canvasClient]);

  const sendToBoard = async (targetBoard: Summary | null) => {
    if (busy) return;
    setBusy(true);
    try {
      const payload = await getPayload();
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
        canvasId = board.canvas.id;
        canvasTitle = board.canvas.title;
        baseRevision = board.canvas.revision;
        const count = (board.elements ?? []).filter((e) => e.kind === "frame").length;
        nextPos = { x: 100 + (count % 3) * 400, y: 80 + Math.floor(count / 3) * 280 };
        nextZ =
          (board.elements ?? []).reduce((max, el) => Math.max(max, el.z), 0) + 1;
      } else {
        canvasId = createCanvasKey("board");
        canvasTitle = `未命名画布 ${boards.length + 1}`;
        baseRevision = await canvasClient.apply({
          opId: createCanvasKey("op"),
          canvasId,
          baseRevision: 0,
          action: "create",
          title: canvasTitle,
        });
      }

      const frameEl = await createInternalFrameElement(
        canvasClient,
        payload,
        mode,
        nextPos,
        nextZ,
        1,
      );

      await applyAndSyncBoard(canvasClient, {
        opId: createCanvasKey("op"),
        canvasId,
        baseRevision,
        action: "edit",
        put: [sanitizeElementForApply(frameEl)],
      });

      setOpen(false);
      onToast?.({
        title: `已放入画布「${canvasTitle}」`,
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
      onToast?.({
        title: "放入画布失败",
        detail: err instanceof Error ? err.message : String(err),
        tone: "error",
      });
    } finally {
      setBusy(false);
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
          className="cd-send-canvas-popover"
          role="dialog"
          aria-label="选择目标画布"
        >
          <div className="cd-segmented" role="tablist" aria-label="截入模式">
            <button
              type="button"
              role="tab"
              aria-selected={mode === "projection"}
              className={`cd-seg-btn ${mode === "projection" ? "cd-seg-btn--active" : ""}`}
              onClick={() => setMode("projection")}
            >
              实时投影
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "snapshot"}
              className={`cd-seg-btn ${mode === "snapshot" ? "cd-seg-btn--active" : ""}`}
              onClick={() => setMode("snapshot")}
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
