import { CloseIcon } from "../components/Icons";
import type { CanvasElement } from "../services/canvasClient";
import { worldToScreen, type Camera } from "./geometry";

export interface TemporaryAnnotationBatch {
  tickets: string[];
  baseRevision: number;
  elements: CanvasElement[];
  expired: boolean;
}

export interface AgentAnnotationLayerProps {
  batch: TemporaryAnnotationBatch;
  camera: Camera;
  onRemoveElement: (elementId: string) => void;
}

/**
 * Layer 4 (z-index: 4): Ephemeral Agent Annotation Layer.
 * Clearly distinct from persistent elements (indigo dashed / lavender note).
 * Never touches Undo stack until explicitly accepted via Accept(ticket).
 * Arrows NEVER expose any business/org write affordances.
 */
export function AgentAnnotationLayer({
  batch,
  camera,
  onRemoveElement,
}: AgentAnnotationLayerProps) {
  const { elements, expired } = batch;
  if (elements.length === 0) return null;

  const strokeColor = expired ? "var(--cd-warn-text)" : "var(--cd-agent-stroke)";
  const fillColor = expired ? "rgba(176, 91, 10, 0.08)" : "var(--cd-agent-fill)";
  const boxes = elements.filter((e) => e.kind === "shape");
  const arrows = elements.filter((e) => e.kind === "edge" && e.edge);
  const notes = elements.filter((e) => e.kind === "note");

  return (
    <div
      className={`cd-canvas-agent-layer ${expired ? "cd-canvas-agent-layer--expired" : ""}`}
      aria-label="临时助手反画层"
      data-agent-layer="true"
    >
      {/* SVG Temporary Boxes & Arrows */}
      <svg className="cd-canvas-agent-svg" aria-hidden="true">
        <defs>
          <marker
            id="cd-agent-arrow-head"
            viewBox="0 0 10 10"
            refX="8.2"
            refY="5"
            markerWidth="8"
            markerHeight="8"
            orient="auto-start-reverse"
          >
            <path
              d="M 1 1.5 L 8.8 5 L 1 8.5 Q 2.6 5 1 1.5 Z"
              fill={expired ? "#B05B0A" : "#5B45C4"}
            />
          </marker>
        </defs>
        <g transform={`translate(${camera.panX}, ${camera.panY}) scale(${camera.zoom})`}>
          {boxes.map((box) => (
            <rect
              key={box.id}
              x={box.bounds.x}
              y={box.bounds.y}
              width={box.bounds.w}
              height={box.bounds.h}
              rx={10 / camera.zoom}
              fill={fillColor}
              stroke={strokeColor}
              strokeWidth={1.75 / camera.zoom}
              strokeDasharray={`${6 / camera.zoom} ${4 / camera.zoom}`}
            />
          ))}
          {arrows.map((arrow) => {
            const from = arrow.edge!.from;
            const rawTo = arrow.edge!.to;
            const dx = rawTo.x - from.x;
            const dy = rawTo.y - from.y;
            const len = Math.hypot(dx, dy);
            const pullback = len > 24 / camera.zoom ? 6 / camera.zoom : 0;
            const to =
              len > 0 && pullback > 0
                ? {
                    x: rawTo.x - (dx / len) * pullback,
                    y: rawTo.y - (dy / len) * pullback,
                  }
                : rawTo;
            return (
              <path
                key={arrow.id}
                d={`M ${from.x} ${from.y} L ${to.x} ${to.y}`}
                fill="none"
                stroke={strokeColor}
                strokeWidth={2 / camera.zoom}
                strokeDasharray={`${5 / camera.zoom} ${4 / camera.zoom}`}
                strokeLinecap="round"
                markerEnd="url(#cd-agent-arrow-head)"
                className="cd-agent-arrow-path"
              />
            );
          })}
        </g>
      </svg>

      {/* Box inset top-left tags (falls back below box when box height < 52px) */}
      {boxes.map((box, idx) => {
        const pt = worldToScreen(camera, { x: box.bounds.x, y: box.bounds.y });
        const boxHeightPx = box.bounds.h * camera.zoom;
        const tagLeft = boxHeightPx >= 52 ? pt.x + 8 : pt.x;
        const tagTop = boxHeightPx >= 52 ? pt.y + 6 : pt.y + boxHeightPx + 6;
        return (
          <span
            key={`tag-${box.id}`}
            className={`cd-agent-box-tag ${expired ? "cd-agent-box-tag--expired" : ""}`}
            style={{
              left: tagLeft,
              top: tagTop,
              animationDelay: `${Math.min(idx, 4) * 40}ms`,
            }}
          >
            {box.label ? `Agent 建议 · ${box.label}` : "Agent 建议"}
          </span>
        );
      })}

      {/* Arrow midpoint labels (elevated above arrow & above note cards, zero business write action) */}
      {arrows.map((arrow, idx) => {
        if (!arrow.label) return null;
        const from = arrow.edge!.from;
        const rawTo = arrow.edge!.to;
        const dx = rawTo.x - from.x;
        const dy = rawTo.y - from.y;
        const len = Math.hypot(dx, dy);
        const pullback = len > 24 / camera.zoom ? 6 / camera.zoom : 0;
        const to =
          len > 0 && pullback > 0
            ? {
                x: rawTo.x - (dx / len) * pullback,
                y: rawTo.y - (dy / len) * pullback,
              }
            : rawTo;
        const midWorld = {
          x: (from.x + to.x) / 2,
          y: (from.y + to.y) / 2,
        };
        const midScreen = worldToScreen(camera, midWorld);
        return (
          <span
            key={`albl-${arrow.id}`}
            className={`cd-agent-arrow-label ${expired ? "cd-agent-arrow-label--expired" : ""}`}
            title="仅保存为画布注释，不会修改业务数据"
            style={{
              left: midScreen.x,
              top: midScreen.y - 18,
              animationDelay: `${Math.min(idx, 4) * 40}ms`,
            }}
          >
            {arrow.label}
          </span>
        );
      })}

      {/* DOM Plain-text Temporary Agent Notes */}
      {notes.map((note, idx) => {
        const topLeft = worldToScreen(camera, {
          x: note.bounds.x,
          y: note.bounds.y,
        });
        return (
          <div
            key={note.id}
            data-canvas-ui="true"
            className={`cd-agent-note ${expired ? "cd-agent-note--expired" : ""}`}
            style={{
              left: topLeft.x,
              top: topLeft.y,
              width: Math.max(180, Math.min(280, note.bounds.w * camera.zoom)),
              animationDelay: `${Math.min(idx, 4) * 40}ms`,
            }}
          >
            <div className="cd-agent-note-head">
              <span className="cd-agent-note-kicker">
                {expired ? "Agent 便签 · 已过期" : "Agent 便签 · 待确认"}
              </span>
              <button
                type="button"
                className="cd-agent-note-remove"
                aria-label="移出此条建议"
                title="移出此条建议"
                onClick={() => onRemoveElement(note.id)}
              >
                <CloseIcon size={11} />
              </button>
            </div>
            <p className="cd-agent-note-body">{note.label || ""}</p>
          </div>
        );
      })}
    </div>
  );
}

export interface AgentReviewBarProps {
  count: number;
  expired: boolean;
  accepting: boolean;
  onAccept: () => void;
  onDiscard: () => void;
  onReask: () => void;
}

/**
 * Layer 30 (z-index: 30): Floating Review Bar anchored above main toolbar.
 */
export function AgentReviewBar({
  count,
  expired,
  accepting,
  onAccept,
  onDiscard,
  onReask,
}: AgentReviewBarProps) {
  return (
    <div
      data-canvas-ui="true"
      className={`cd-m2b-review-bar ${expired ? "cd-m2b-review-bar--expired" : ""}`}
      role="status"
      aria-live="polite"
      title="仅保存为画布注释，不会修改业务数据"
    >
      <div className="cd-m2b-review-summary">
        <span className="cd-m2b-review-dot" aria-hidden="true" />
        <span>
          {expired
            ? "画布内容已变更，这组临时标注已过期，无法直接保存。"
            : `Agent 新增 ${count} 处临时标注（未写入撤销历史）`}
        </span>
      </div>
      <div className="cd-m2b-review-actions">
        {expired ? (
          <>
            <button
              type="button"
              className="cd-btn cd-btn--ghost cd-btn--sm"
              onClick={onDiscard}
            >
              关闭建议
            </button>
            <button
              type="button"
              className="cd-btn cd-btn--primary cd-btn--sm"
              onClick={onReask}
            >
              重新提问
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              className="cd-btn cd-btn--ghost cd-btn--sm"
              disabled={accepting}
              onClick={onDiscard}
            >
              全部丢弃
            </button>
            <button
              type="button"
              className="cd-btn cd-btn--primary cd-btn--sm"
              disabled={accepting}
              onClick={onAccept}
            >
              {accepting ? "保存中…" : "接受为持久注释"}
            </button>
          </>
        )}
      </div>
    </div>
  );
}
