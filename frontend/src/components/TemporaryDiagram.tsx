import type { CanvasElement } from "../services/canvasClient";
import { routeOrthogonalEdge } from "../canvas/geometry";

// Project the proposed native elements, never the model's prose. Do not mount
// a board session: opening an empty session can create a persistent board.
export function TemporaryDiagram({ elements }: { elements: CanvasElement[] }) {
  const visible = elements.filter((e) => !e.hidden && !e.stale && !e.missing);
  const byId = new Map(visible.map((e) => [e.id, e]));
  const nodes = visible.filter(
    (e) => e.kind === "shape" || e.kind === "text" || e.kind === "note",
  );
  if (!nodes.length) return null;
  const x = Math.min(...nodes.map((e) => e.bounds.x)),
    y = Math.min(...nodes.map((e) => e.bounds.y));
  const w = Math.max(...nodes.map((e) => e.bounds.x + e.bounds.w)) - x;
  const h = Math.max(...nodes.map((e) => e.bounds.y + e.bounds.h)) - y;
  return (
    <div style={{ overflow: "auto" }}>
      <svg
        role="img"
        aria-label="临时画布预览"
        width={w + 24}
        height={h + 24}
        viewBox={[x - 12, y - 12, w + 24, h + 24].join(" ")}
      >
        {visible.map(
          (e) =>
            e.edge && (
              <polyline
                key={e.id}
                points={routeOrthogonalEdge(e, byId, visible)
                  .points.map((p) => p.x + "," + p.y)
                  .join(" ")}
                stroke="currentColor"
                fill="none"
              />
            ),
        )}
        {nodes.map(({ id, kind, label, bounds: b }) => (
          <g key={id}>
            {kind !== "text" && (
              <rect
                {...{ x: b.x, y: b.y }}
                width={b.w}
                height={b.h}
                rx={7}
                fill="white"
                stroke="#64748b"
              />
            )}
            <text
              x={b.x + b.w / 2}
              y={b.y + b.h / 2}
              textAnchor="middle"
              dominantBaseline="middle"
              fontSize={14}
              fill="#283354"
            >
              {label}
            </text>
          </g>
        ))}
      </svg>
    </div>
  );
}
