import type { Board, Box, CanvasClient } from "../services/canvasClient";
import { getElementWorldBounds, routeOrthogonalEdge } from "./geometry";

export type ChatTarget = { task: string; canvasId: string; revision: number };

// The receipt may refer to a deleted edge. Only Go can recover its surviving
// endpoints from history, or decide that this version no longer represents it.
export async function chatFocus(
  client: CanvasClient,
  target: ChatTarget,
  board: Board,
) {
  const { task, canvasId, revision } = target;
  if (
    !task ||
    !canvasId ||
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    board.canvas.id !== canvasId ||
    board.canvas.revision !== revision
  )
    throw Error("stale_revision");
  const ids = await client.chatCanvasFocus(task, canvasId, revision);
  if (!ids) throw Error("restricted");
  const elements = board.elements ?? [];
  const byId = new Map(elements.map((e) => [e.id, e]));
  const targets = ids.map((id) => {
    const el = byId.get(id);
    if (!el || el.missing || el.hidden || el.stale)
      throw Error("stale_revision");
    return el;
  });
  let bounds: Box | undefined;
  function include(x: number, y: number) {
    if (!bounds) bounds = { x, y, w: 0, h: 0 };
    const left = Math.min(x, bounds.x),
      top = Math.min(y, bounds.y);
    bounds = {
      x: left,
      y: top,
      w: Math.max(x, bounds.x + bounds.w) - left,
      h: Math.max(y, bounds.y + bounds.h) - top,
    };
  }
  for (const el of targets) {
    if (el.edge) {
      for (const end of [el.edge.from, el.edge.to])
        if (end.nodeId && !ids.includes(end.nodeId))
          throw Error("stale_revision");
      for (const p of routeOrthogonalEdge(el, byId, elements).points)
        include(p.x, p.y);
    } else {
      const b = getElementWorldBounds(el, byId);
      include(b.x, b.y);
      include(b.x + b.w, b.y + b.h);
    }
  }
  // A native diagram's heading is context, never an extra target for edits.
  const changed = bounds;
  const headings = elements.filter(
    (e) => e.kind === "text" && !e.missing && !e.stale && !e.hidden,
  );
  if (changed && headings.length === 1) {
    const b = getElementWorldBounds(headings[0], byId);
    if (
      b.y <= changed.y &&
      b.y + b.h * 3 >= changed.y &&
      b.x + b.w >= changed.x &&
      b.x <= changed.x + changed.w
    ) {
      include(b.x, b.y);
      include(b.x + b.w, b.y + b.h);
    }
  }
  return { ids, bounds: changed, frame: bounds };
}
