// PW=/path/to/playwright SHOTS=/path/to/screenshots node tests/document-visibility.cjs
const assert = require("node:assert/strict");
const path = require("node:path");
const { withDockPage } = require("./canvas-dock.cjs");

const external = [];
withDockPage(
  async (page, completed, size) => {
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
    async function setSidebar(collapsed) {
      if (
        Boolean(await page.locator(".cd-sidebar--collapsed").count()) !==
        collapsed
      )
        await page.locator(".cd-sidebar-toggle").click();
      await page.waitForFunction(
        (w) => document.querySelector(".cd-sidebar").offsetWidth === w,
        collapsed ? 64 : 240,
      );
    }
    await page.goto("http://localhost/documents#/documents?doc=review");
    assert.equal(await page.evaluate(() => navigator.onLine), false);
    await page.locator(".ProseMirror").waitFor();

    for (const [width, height] of [
      [820, 760],
      [640, 660],
    ]) {
      await page.setViewportSize({ width, height });
      for (const collapsed of [false, true]) {
        await setSidebar(collapsed);
        for (const mode of ["rich", "source"]) {
          await page
            .locator(mode === "rich" ? ".ProseMirror" : ".cm-content")
            .waitFor();
          for (const [kind, label, selector, gap, count] of [
            ["canvas", "放入画布", ".cd-send-canvas-popover", 8, 3],
            ["menu", "更多文档操作", ".cd-doc-topbar .cd-popover-menu", 6, 5],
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
            if (kind === "menu") {
              assert.deepEqual(metrics.items.map((item) => item.label), [
                "知悉范围", "导出为 .md", "插入实体引用 (@)", "复制文档稳定 ID", "删除文档",
              ]);
            }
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
            completed.push(`${size()}-${collapsed ? "collapsed" : "expanded"}-${mode}-${kind}`);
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
      completed.push(`${size()}-${mode}-end`);
      for (let i = 1; i <= 34; i++) {
        await page.keyboard.press("ArrowUp");
        await checkCaret("up" + i);
        if (i === 34) completed.push(`${size()}-${mode}-up`);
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
      completed.push(`${size()}-${mode}-saved`);
      await shot("820-expanded-" + mode + "-caret");
      for (let i = 1; i <= 34; i++) {
        await page.keyboard.press("ArrowDown");
        const line = await checkCaret("down" + i);
        if (i === 34) assert.match(line.text, /第40段/);
        if (i === 34) completed.push(`${size()}-${mode}-down`);
      }
    }
    // Populate through the same action that users take from Recent Documents.
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto("http://localhost/documents#/workspace");
    await page.getByText("研发周报", { exact: true }).click();
    await page.locator(".ProseMirror").waitFor();
    const picker = page.getByRole("dialog", { name: "选择目标画布" });
    for (let i = 1; i <= 6; i++) {
      await click("放入画布");
      await picker.getByRole("button", { name: /新建画布并放入/ }).click();
      await page.getByText(`已放入画布「未命名画布 ${i}」`).waitFor();
    }
    await page
      .getByText(/^已放入画布/)
      .first()
      .waitFor({ state: "hidden", timeout: 10000 });
    for (const [width, height] of [
      [640, 660],
      [820, 660],
      [820, 760],
    ]) {
      await page.setViewportSize({ width, height });
      for (const collapsed of [false, true]) {
        await setSidebar(collapsed);
        for (const mode of ["rich", "source"]) {
          await page
            .locator(mode === "rich" ? ".ProseMirror" : ".cm-content")
            .waitFor();
          await click("放入画布");
          const rows = picker.locator(".cd-send-canvas-list button");
          await rows.nth(5).waitFor();
          assert.equal(await rows.count(), 6);
          await page.mouse.move(0, 0);
          await frames();
          const measure = () =>
            picker.evaluate((el) => {
              const island = el.closest(".cd-doc-editor-island");
              const box = island.getBoundingClientRect();
              const bottom = box.bottom - island.clientTop;
              const panel = el.getBoundingClientRect();
              const list = el.querySelector(".cd-send-canvas-list");
              const viewport = list.getBoundingClientRect();
              const create = el.querySelector(".cd-canvas-board-footer button");
              const button = create.getBoundingClientRect();
              const last = list.lastElementChild;
              const row = last.getBoundingClientRect();
              const hit = (node, rect, fraction) =>
                node.contains(
                  document.elementFromPoint(
                    rect.left + rect.width / 2,
                    rect.top + rect.height * fraction,
                  ),
                );
              return {
                margin: bottom - panel.bottom,
                gap:
                  panel.top -
                  el.previousElementSibling.getBoundingClientRect().bottom,
                tabs: el
                  .querySelector('[role="tablist"]')
                  .getBoundingClientRect().top,
                button: [button.top, button.bottom],
                inside:
                  button.top >= viewport.bottom &&
                  button.bottom <= bottom &&
                  button.left >= box.left + island.clientLeft &&
                  button.right <= box.right - island.clientLeft,
                centerHit: hit(create, button, 0.5),
                lowerHit: hit(create, button, 0.9),
                listHeight: viewport.height,
                scroll: list.scrollTop,
                lastVisible:
                  row.top >= viewport.top &&
                  row.bottom <= viewport.bottom + 1 &&
                  hit(last, row, 0.9),
              };
            });
          const before = await measure();
          await rows.last().scrollIntoViewIfNeeded();
          await frames();
          const after = await measure();
          const name = [
            width + "x" + height,
            collapsed ? "collapsed" : "expanded",
            mode,
            "full",
          ].join("-");
          console.log(JSON.stringify({ name, before, after }));
          await shot(name);
          if (
            [before, after].some(
              (m) =>
                m.margin < 12 ||
                m.gap !== 8 ||
                !m.inside ||
                !m.centerHit ||
                !m.lowerHit,
            ) ||
            before.tabs !== after.tabs ||
            before.button[0] !== after.button[0] ||
            !after.lastVisible ||
            after.scroll <= before.scroll
          )
            failures.push(name);
          const target = await rows
            .last()
            .locator(".cd-canvas-board-name")
            .innerText();
          await rows.last().click();
          await picker.waitFor({ state: "hidden" });
          const toast = page.getByText(`已放入画布「${target}」`, {
            exact: true,
          });
          await toast.waitFor();
          await click("关闭通知");
          await toast.waitFor({ state: "hidden" });
          await click(mode === "rich" ? "源码" : "排版编辑");
          completed.push(name);
        }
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
