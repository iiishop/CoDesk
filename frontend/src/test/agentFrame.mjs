// Run after "打开并定位" with the board returned by Get in the three-turn
// browser fixture. Inspect the rendered camera, not the navigation parameters.
import assert from "node:assert/strict";

// Install before the first receipt opens. Record actual screen-space glyphs,
// including the canvas backing-store to CSS transform at this device scale.
export async function observeLabels(page) {
  await page.evaluate(() => {
    const proto = CanvasRenderingContext2D.prototype,
      draw = proto.fillText,
      clear = proto.fillRect;
    window.labels = [];
    proto.fillRect = function (...args) {
      if (
        this.canvas.matches(".cd-canvas-2d") &&
        args[0] === 0 &&
        args[1] === 0
      )
        window.labels = [];
      return clear.apply(this, args);
    };
    proto.fillText = function (text, x, y, max) {
      if (this.canvas.matches(".cd-canvas-2d")) {
        const m = this.getTransform(),
          r = this.canvas.getBoundingClientRect(),
          z = (m.a * r.width) / this.canvas.width,
          size = parseFloat(this.font.match(/[.0-9]+px/)[0]) * z,
          width = Math.min(this.measureText(text).width, max ?? Infinity) * z,
          left =
            r.x +
            ((x * m.a + m.e) * r.width) / this.canvas.width -
            (this.textAlign === "center" ? width / 2 : 0),
          top =
            r.y +
            ((y * m.d + m.f) * r.height) / this.canvas.height -
            (this.textBaseline === "top" ? 0 : size / 2);
        window.labels.push({
          text,
          size,
          left,
          top,
          right: left + width,
          bottom: top + size,
        });
      }
      return draw.call(this, text, x, y, ...(max === undefined ? [] : [max]));
    };
  });
}
export async function checkStaleReceipt(page, url, title) {
  await page.goto(url);
  await page.reload();
  const alert = page.getByRole("alert", { name: "画布恢复提示" });
  await alert.waitFor();
  await page.waitForTimeout(4100);
  assert.match(await alert.innerText(), /版本已变化/);
  assert.equal(
    await page.locator(".cd-canvas-switcher-name").innerText(),
    "选择画布",
  );
  await alert.getByRole("button", { name: "选择画布" }).click();
  await page
    .locator(".cd-canvas-board-select")
    .filter({ hasText: title })
    .first()
    .click();
  await alert.waitFor({ state: "detached" });
  assert.equal(
    await page.locator(".cd-canvas-switcher-name").innerText(),
    title,
  );
  assert.equal(
    await page.locator('rect[stroke="#3A63E6"][fill^="rgba"]').count(),
    0,
  );
}
export async function checkFrame(page, board, revision) {
  assert.equal(board.canvas.revision, revision);
  const labels =
    revision === 2
      ? ["研发进展", "甲公司", "研发办公室", "甲项目"]
      : ["研发进展", "研发办公室", "甲项目"];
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
  const glyphs = await page.evaluate(() => window.labels);
  assert.equal(
    glyphs.map((g) => g.text).join(""),
    ["研发进展", "甲公司", "研发办公室", "甲项目"].join(""),
  );
  const { safe } = measurement;
  for (const [i, g] of glyphs.entries()) {
    assert.ok(
      g.size >= 12 &&
        g.left >= safe.left &&
        g.right <= safe.right &&
        g.top >= safe.top &&
        g.bottom <= safe.bottom,
      JSON.stringify(g),
    );
    for (const other of [...glyphs.slice(i + 1), ...lines]) {
      assert.ok(
        g.right <= other.left ||
          other.right <= g.left ||
          g.bottom <= other.top ||
          other.bottom <= g.top,
        JSON.stringify({ g, other }),
      );
    }
  }
  return { ...measurement, glyphs };
}

// Call on the private temporary canvas response, before any scrolling inside
// the preview. Exercise both mounts of the inline SVG and the save dialog.
export async function checkTemporaryDiagram(page, labels, capture = async () => {}) {
  const button = (name) => page.getByRole("button", { name, exact: true }).last();
  const diagram = page.getByRole("img", { name: "临时画布预览" });
  const frames = [];
  async function measure(state) {
    const host = diagram.locator("..");
    await host.scrollIntoViewIfNeeded();
    await capture(state);
    const frame = await diagram.evaluate((svg) => {
      const parent = svg.parentElement;
      const x = parent.getBoundingClientRect().left;
      const bounds = svg.getBBox();
      const scale = svg.getScreenCTM();
      return {
        width: parent.clientWidth,
        scrollWidth: parent.scrollWidth,
        offset: parent.scrollLeft,
        left: bounds.x * scale.a + scale.e - x,
        right: (bounds.x + bounds.width) * scale.a + scale.e - x,
        labels: [...svg.querySelectorAll("text")].map((t) => ({
          text: t.textContent,
          size: parseFloat(getComputedStyle(t).fontSize) * scale.a,
        })),
      };
    });
    frames.push({ state, ...frame });
  }
  await measure("initial");
  await button("撤销临时内容").click();
  assert.equal(await diagram.count(), 0);
  await button("恢复临时内容").click();
  await measure("restored");
  await button("查看临时画布").click();
  await page.getByText("保存到正式画布", { exact: true }).waitFor();
  await measure("save");
  await page.keyboard.press("Escape");
  await page.getByText("保存到正式画布", { exact: true }).waitFor({ state: "detached" });
  for (const f of frames) {
    const info = JSON.stringify(f);
    assert.deepEqual(f.labels.map((l) => l.text), labels, info);
    assert.ok(f.labels.every((l) => l.size >= 12), info);
    assert.equal(f.offset, 0, info);
    assert.equal(f.scrollWidth, f.width, info);
    assert.ok(f.left >= 11 && f.right <= f.width - 11, info);
    assert.ok(Math.abs(f.width - f.right - f.left) <= 2, info);
  }
  return frames;
}
