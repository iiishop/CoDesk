// PW=/path/to/playwright SHOTS=/path/to/screenshots node tests/document-visibility.cjs
const assert = require("node:assert/strict");
const path = require("node:path");
const { withDockPage } = require("./canvas-dock.cjs");

const external = [];
withDockPage(
  async (page) => {
    const failures = [];
    page.on("pageerror", (e) => failures.push(e.message));
    const shot = (name) =>
      process.env.SHOTS &&
      page.screenshot({ path: path.join(process.env.SHOTS, name + ".png") });
    const click = (name) =>
      page.getByRole("button", { name, exact: true }).click();
    const frames = () =>
      page.evaluate(
        () =>
          new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
    await page.goto("http://localhost/documents#/documents?doc=review");
    assert.equal(await page.evaluate(() => navigator.onLine), false);
    await page.locator(".ProseMirror").waitFor();

    for (const [width, height] of [
      [820, 760],
      [640, 660],
    ]) {
      await page.setViewportSize({ width, height });
      for (const collapsed of [false, true]) {
        if (
          Boolean(await page.locator(".cd-sidebar--collapsed").count()) !==
          collapsed
        )
          await page.locator(".cd-sidebar-toggle").click();
        await page.waitForFunction(
          (w) => document.querySelector(".cd-sidebar").offsetWidth === w,
          collapsed ? 64 : 240,
        );
        for (const mode of ["rich", "source"]) {
          await page
            .locator(mode === "rich" ? ".ProseMirror" : ".cm-content")
            .waitFor();
          for (const [kind, label, selector, gap, count] of [
            ["canvas", "放入画布", ".cd-send-canvas-popover", 8, 3],
            ["menu", "更多文档操作", ".cd-doc-topbar .cd-popover-menu", 6, 4],
          ]) {
            await click(label);
            const panel = page.locator(selector);
            await panel.waitFor();
            await page.mouse.move(0, 0);
            await frames();
            const name = [
              width,
              collapsed ? "collapsed" : "expanded",
              mode,
              kind,
            ].join("-");
            const metrics = await panel.evaluate((el) => {
              const island = el.closest(".cd-doc-editor-island");
              const box = island.getBoundingClientRect();
              const rect = el.getBoundingClientRect();
              const trigger = el.previousElementSibling.getBoundingClientRect();
              return {
                edges: [
                  rect.left - box.left - island.clientLeft,
                  box.right - island.clientLeft - rect.right,
                  box.bottom - island.clientTop - rect.bottom,
                ],
                gap: rect.top - trigger.bottom,
                items: [...el.querySelectorAll("button")].map((button) => {
                  const b = button.getBoundingClientRect();
                  return {
                    label: button.innerText,
                    hit: button.contains(
                      document.elementFromPoint(
                        b.x + b.width / 2,
                        b.y + b.height / 2,
                      ),
                    ),
                    inside:
                      b.left >= rect.left &&
                      b.right <= rect.right &&
                      b.top >= rect.top &&
                      b.bottom <= rect.bottom &&
                      button.scrollWidth <= button.clientWidth,
                  };
                }),
              };
            });
            console.log(JSON.stringify({ name, ...metrics }));
            await shot(name);
            const [left, right, bottom] = metrics.edges;
            if (
              left < 12 ||
              right < 12 ||
              bottom < 0 ||
              metrics.gap !== gap ||
              metrics.items.length !== count ||
              metrics.items.some((item) => !item.inside || !item.hit)
            )
              failures.push(name);
            await page.keyboard.press("Escape");
            await panel.waitFor({ state: "hidden" });
          }
          await click(mode === "rich" ? "源码" : "排版编辑");
        }
      }
    }

    await page.setViewportSize({ width: 820, height: 760 });
    await page.locator(".cd-sidebar-toggle").click();
    await page.waitForFunction(
      () => document.querySelector(".cd-sidebar").offsetWidth === 240,
    );
    const lines = Array.from(
      { length: 40 },
      (_, i) => "第" + (i + 1) + "段 验证输入位置",
    ).join("\n\n");
    for (const mode of ["rich", "source"]) {
      const doc = await page.evaluate(
        async (markdown) =>
          window.workspace.saveDocument({
            ref: { kind: "", id: "", revision: 0 },
            title: "长文编辑验证",
            markdown,
          }),
        lines,
      );
      await page.evaluate(
        (id) => (location.hash = "#/documents?doc=" + id),
        doc.ref.id,
      );
      await page.locator(".ProseMirror p").nth(39).waitFor();
      if (mode === "source") await click("源码");
      await page
        .locator(mode === "rich" ? ".ProseMirror" : ".cm-content")
        .focus();
      async function checkCaret(step) {
        await frames();
        const coords = await page.evaluate(() => {
          const selection = getSelection();
          const range = selection.getRangeAt(0);
          const line =
            selection.focusNode.parentElement.closest("p,.cm-line") ||
            selection.focusNode;
          const rect =
            range.getClientRects()[0] || line.getBoundingClientRect();
          const tools = document
            .querySelector(".cd-md-tools")
            .getBoundingClientRect();
          const scroll = document
            .querySelector(".cd-doc-cm-scroll")
            .getBoundingClientRect();
          return {
            top: rect.top,
            bottom: rect.bottom,
            toolbar: tools.bottom,
            viewport: [scroll.top, scroll.bottom],
            text: line.textContent,
          };
        });
        const name = mode + "-" + step;
        console.log(JSON.stringify({ name, ...coords }));
        if (
          coords.top < Math.max(coords.toolbar + 8, coords.viewport[0]) - 1 ||
          coords.bottom > coords.viewport[1] + 1 ||
          coords.bottom <= coords.top
        )
          failures.push(name);
        return coords;
      }
      await page.keyboard.press("Control+End");
      assert.match((await checkCaret("end")).text, /第40段/);
      for (let i = 1; i <= 34; i++) {
        await page.keyboard.press("ArrowUp");
        await checkCaret("up" + i);
      }
      await page.keyboard.insertText("定位");
      const input = await checkCaret("input");
      assert.match(input.text, /定位/);
      assert.ok(input.text.includes(mode === "rich" ? "第6段" : "第23段"));
      await page.waitForFunction(
        async (id) =>
          (await window.workspace.getDocument(id, 0)).markdown.includes("定位"),
        doc.ref.id,
      );
      await page.getByText("已保存 · v2", { exact: true }).waitFor();
      assert.equal((await checkCaret("saved")).text, input.text);
      await shot("820-expanded-" + mode + "-caret");
      for (let i = 1; i <= 34; i++) {
        await page.keyboard.press("ArrowDown");
        const line = await checkCaret("down" + i);
        if (i === 34) assert.match(line.text, /第40段/);
      }
    }
    assert.deepEqual(external, []);
    assert.deepEqual(failures, []);
    console.log("offline", page.context().browser().version(), {
      external,
      failures,
    });
  },
  { offline: true, external },
);
