import { useLayoutEffect, useRef } from "react";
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
  const preview = useRef<SVGSVGElement>(null);
  useLayoutEffect(() => {
    const svg = preview.current;
    if (!svg?.getBBox) return;
    // Headings have a wide editing box but only paint their centered label.
    // Include the actual glyphs, node outlines and routed edges at 1:1 scale.
    const { x, y, width, height } = svg.getBBox();
    const padding = 12;
    const w = width + padding * 2;
    const h = height + padding * 2;
    svg.setAttribute("viewBox", [x - padding, y - padding, w, h].join(" "));
    svg.setAttribute("width", String(w));
    svg.setAttribute("height", String(h));
  }, [elements]);

  if (!nodes.length) return null;
  return (
    <div style={{ overflow: "auto" }}>
      <svg
        role="img"
        aria-label="临时画布预览"
        ref={preview}
        style={{ display: "block", marginInline: "auto" }}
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
