// Run after "打开并定位" with the board returned by Get in the three-turn
// browser fixture. Inspect the rendered camera, not the navigation parameters.
import assert from "node:assert/strict";

export async function checkFrame(page, board, revision) {
  assert.equal(board.canvas.revision, revision);
  const labels =
    revision === 2
      ? ["研发进展", "甲公司", "研发办公室", "甲项目"]
      : ["研发办公室", "甲项目"];
  const targets = labels.map((label) => {
    const item = board.elements.find((e) => e.label === label);
    assert.ok(item && !item.hidden && !item.stale && !item.missing, label);
    return item;
  });
  const linked = revision === 2 || revision === 4;
  const edges = board.elements.filter((e) => e.edge);
  assert.equal(edges.length, Number(linked));
  if (linked) {
    assert.equal(edges[0].edge.from.nodeId, targets.at(-2).id);
    assert.equal(edges[0].edge.to.nodeId, targets.at(-1).id);
  }
  const measurement = await page
    .locator(".cd-canvas-svg > g")
    .evaluate((g, items) => {
      const matrix = g.getScreenCTM();
      const rect = (selector) =>
        document.querySelector(selector).getBoundingClientRect();
      const stage = rect(".cd-canvas-2d");
      const safe = {
        left: Math.max(stage.left, rect(".cd-canvas-toolbar").right, 0),
        right: Math.min(stage.right, innerWidth),
        top: Math.max(
          stage.top,
          rect(".cd-canvas-topleft").bottom,
          rect(".cd-canvas-topright").bottom,
          0,
        ),
        bottom: Math.min(
          stage.bottom,
          rect(".cd-dock-anchor").top,
          innerHeight,
        ),
      };
      const boxes = items.map(({ label, bounds: b }) => {
        const p = new DOMPoint(b.x, b.y).matrixTransform(matrix);
        const q = new DOMPoint(b.x + b.w, b.y + b.h).matrixTransform(matrix);
        return { label, left: p.x, top: p.y, right: q.x, bottom: q.y };
      });
      const lines = [
        ...g.querySelectorAll("path[stroke]:not([stroke=transparent])"),
      ].map((path) => {
        const pos = (n) => {
          const p = path
            .getPointAtLength(n)
            .matrixTransform(path.getScreenCTM());
          return [p.x, p.y];
        };
        return {
          ...path.getBoundingClientRect().toJSON(),
          from: pos(0),
          to: pos(path.getTotalLength()),
        };
      });
      const all = [...boxes, ...lines];
      const margins = {
        left: Math.min(...all.map((b) => b.left)) - safe.left,
        right: safe.right - Math.max(...all.map((b) => b.right)),
        top: Math.min(...all.map((b) => b.top)) - safe.top,
        bottom: safe.bottom - Math.max(...all.map((b) => b.bottom)),
      };
      const stageEl = g.closest(".cd-canvas-stage");
      const unobstructed = all.every(({ left, right, top, bottom }) =>
        [left + 1, (left + right) / 2, right - 1].every((x) =>
          [top, (top + bottom) / 2, bottom].every((y) => {
            const hit = document.elementFromPoint(x, y);
            return stageEl.contains(hit) && !hit.closest("[data-canvas-ui]");
          }),
        ),
      );
      return { safe, boxes, lines, margins, unobstructed };
    }, targets);
  const { lines, boxes, margins } = measurement;
  assert.equal(lines.length, Number(linked));
  if (linked) {
    for (const [point, node, side] of [
      [lines[0].from, boxes.at(-2), "right"],
      [lines[0].to, boxes.at(-1), "left"],
    ]) {
      assert.ok(
        Math.abs(point[0] - node[side]) < 1 &&
          point[1] >= node.top &&
          point[1] <= node.bottom,
      );
    }
  }
  assert.ok(
    measurement.unobstructed && Math.min(...Object.values(margins)) >= 15,
    JSON.stringify(measurement),
  );
  return measurement;
}
