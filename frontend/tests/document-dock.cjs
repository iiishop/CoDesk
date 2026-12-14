// PW=/path/to/playwright SHOTS=/path/to/screenshots node tests/document-dock.cjs
const assert = require("node:assert/strict");
const path = require("node:path");
const { withDockPage } = require("./canvas-dock.cjs");
async function checkCellSpacing(page, cell, expected) {
  assert.equal(await cell.textContent(), expected);
  const widths = await cell.evaluate((el) => {
    const text = (el.querySelector("code") || el.querySelector("p")).firstChild;
    const range = new Range();
    return Array.from(text.data, (char, i) => {
      range.setStart(text, i);
      range.setEnd(text, i + 1);
      return char === " " ? range.getBoundingClientRect().width : null;
    }).filter((width) => width !== null);
  });
  assert.equal(widths.length, expected.split(" ").length - 1);
  assert.ok(
    widths.every((width) => width > 0),
    JSON.stringify(widths),
  );
  await cell.click();
  await page.keyboard.press("Home");
  for (let i = 0; i <= expected.length; i++) {
    if (i) await page.keyboard.press("ArrowRight");
    const offset = await cell.evaluate((el) => {
      const selection = getSelection();
      return el.contains(selection.focusNode) ? selection.focusOffset : null;
    });
    assert.equal(offset, i, expected);
  }
}

const external = [],
  errors = [];
withDockPage(
  async (page, completed, size) => {
    page.on("pageerror", (err) => {
      errors.push(err.message);
      console.error(err.stack);
    });
    const button = (name) => page.getByRole("button", { name, exact: true });
    const click = (name) => button(name).click();
    const shot = (name) =>
      process.env.SHOTS &&
      page.screenshot({ path: path.join(process.env.SHOTS, name + ".png") });
    const title = page.getByLabel("文档标题", { exact: true });
    const diagram = page.locator(".cd-diagram img");
    const ready = () =>
      page.waitForFunction(
        () =>
          document.querySelector(".cd-diagram img")?.naturalWidth &&
          document.querySelector('img[alt="附件"]')?.naturalWidth,
      );
    try {
      await page.setViewportSize({ width: 1440, height: 960 });
      await page.goto("http://localhost/documents#/workspace");
      assert.equal(await page.evaluate(() => navigator.onLine), false);
      await page.getByText("研发周报", { exact: true }).click();
      assert.equal(await page.locator(".cd-nav-link").count(), 6);
      await ready();
      assert.equal(await title.inputValue(), "研发周报");
      assert.equal(await page.locator("td").count(), 2);
      const cell = page.locator("td").first();
      const reopenReport = async () => {
        await page.evaluate(() => (location.hash = "#/documents?doc=review"));
        await page.waitForFunction(
          () =>
            document.querySelector(".cd-doc-title-input")?.value === "评审纪要",
        );
        await page.goBack();
        await ready();
      };
      const selectFirstCell = async () => {
        await cell.click();
        await page.keyboard.press("Home");
        await page.keyboard.press("Shift+End");
      };
      // A real closing keystroke should still apply the inline code rule.
      await selectFirstCell();
      await page.keyboard.type("甲 `乙`");
      assert.equal(await cell.textContent(), "甲 乙");
      assert.equal(await cell.locator("code").textContent(), "乙");
      await page.getByText("已保存 · v2", { exact: true }).waitFor();
      const saved = await page.evaluate(() =>
        window.workspace.getDocument("report", 0),
      );
      assert.equal(saved.ref.revision, 2);
      assert.ok(saved.markdown.includes("甲 `乙`"));
      await reopenReport();
      assert.equal(await cell.textContent(), "甲 乙");
      assert.equal(await cell.locator("code").textContent(), "乙");
      completed.push(`${size()}-inline`);
      await page.reload();
      await ready();
      await page.setViewportSize({ width: 820, height: 760 });
      await page
        .context()
        .grantPermissions(["clipboard-read", "clipboard-write"], {
          origin: "http://localhost",
        });
      const codeCell = page.locator("td").nth(1);
      const paste = async (value) => {
        await page.evaluate(
          (text) => navigator.clipboard.writeText(text),
          value,
        );
        assert.equal(
          await page.evaluate(() => navigator.clipboard.readText()),
          value,
        );
        await page.keyboard.press("Control+v");
      };
      await selectFirstCell();
      await paste("  中文  ");
      await codeCell.click();
      await page.keyboard.press("Home");
      await page.keyboard.press("ArrowRight");
      await paste("甲  乙");
      await checkCellSpacing(page, cell, "  中文  ");
      await checkCellSpacing(page, codeCell, "a甲  乙|b");
      completed.push(`${size()}-paste`);
      await page.getByText("已保存 · v2", { exact: true }).waitFor();
      await click("源码");
      await click("排版编辑");
      await ready();
      await reopenReport();
      await checkCellSpacing(page, cell, "  中文  ");
      await checkCellSpacing(page, codeCell, "a甲  乙|b");
      completed.push(`${size()}-reopen`);
      await selectFirstCell();
      await page.keyboard.insertText("甲  乙");
      await checkCellSpacing(page, cell, "甲  乙");
      await page.getByText("已保存 · v3", { exact: true }).waitFor();
      const replaced = await page.evaluate(() =>
        window.workspace.getDocument("report", 0),
      );
      assert.ok(replaced.markdown.includes("甲  乙"));
      await reopenReport();
      await checkCellSpacing(page, cell, "甲  乙");
      await checkCellSpacing(page, codeCell, "a甲  乙|b");
      assert.ok(
        await page
          .locator(".ProseMirror")
          .evaluate((el) => el.scrollWidth <= el.clientWidth),
      );
      completed.push(`${size()}-replace`);
      await page.setViewportSize({ width: 1440, height: 960 });
      await page.reload();
      await ready();
      await page.getByLabel("完成任务").check();
      for (const [width, height, collapsed] of [
        [1440, 960, false],
        [820, 760, true],
        [820, 760, false],
        [1440, 960, true],
      ]) {
        await page.setViewportSize({ width, height });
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
          if (mode === "rich") await ready();
          else await page.locator(".cm-content").waitFor();
          await page.mouse.move(0, 0);
          const name = [width, collapsed ? "collapsed" : "expanded", mode].join(
            "-",
          );
          await shot(name);
          const metrics = await page.evaluate(() => {
            const rect = (s) =>
              document.querySelector(s).getBoundingClientRect();
            return {
              overflow: [
                "main",
                ".cd-doc-topbar",
                ".cd-doc-cm-scroll",
                ".cd-md-tools",
              ].map((s) => {
                const el = document.querySelector(s);
                return el.scrollWidth - el.clientWidth;
              }),
              clearance:
                rect(".cd-dock-quick-row").top -
                rect(".cd-doc-editor-island").bottom,
              title: rect(".cd-doc-title-input").width,
            };
          });
          console.log(name, metrics);
          assert.ok(
            metrics.overflow.every((n) => n <= 1) &&
              metrics.clearance >= 0 &&
              metrics.title > 80,
          );
          await click(mode === "rich" ? "源码" : "排版编辑");
          completed.push(`${size()}-${collapsed ? "collapsed" : "expanded"}-${mode}`);
        }
      }
      await ready();
      await diagram.click();
      await page.keyboard.press("End");
      await page.keyboard.insertText(" [");
      await page.locator(".ProseMirror h1").click();
      await page
        .locator(".cd-diagram")
        .filter({ hasText: /第.*行/ })
        .waitFor();
      await shot("diagram-error");
      completed.push("diagram-error");
      await title.fill("周报更新");
      await page.evaluate(() => (location.hash = "#/documents?doc=review"));
      await page.waitForFunction(
        () =>
          document.querySelector(".cd-doc-title-input")?.value === "评审纪要",
      );
      const report = await page.evaluate(() =>
        window.workspace.getDocument("report", 0),
      );
      assert.equal(report.title, "周报更新");
      assert.match(report.markdown, /- \[x\]/);
      completed.push("save");
      await page.goBack();
      await page.waitForFunction(
        () =>
          document.querySelector(".cd-doc-title-input")?.value === "周报更新",
      );
      await click("版本历史");
      await page
        .locator(".cd-doc-drawer")
        .getByText("v1", { exact: true })
        .click();
      assert.equal(
        await page.locator(".cm-content").getAttribute("contenteditable"),
        "false",
      );
      await click("关闭");
      await click("返回当前编辑");
      completed.push("history");
      await click("更多文档操作");
      const download = page.waitForEvent("download");
      await page.getByRole("menuitem", { name: "导出为 .md" }).click();
      assert.match((await download).suggestedFilename(), /\.md$/);
      completed.push("download");
      await click("放入画布");
      await click("+ 新建画布并放入");
      await page.getByText(/^已放入画布/).waitFor();
      completed.push("canvas");
      await page
        .locator(".cd-doc-rail input[type=file][accept]")
        .setInputFiles({
          name: "review.txt",
          mimeType: "text/plain",
          buffer: Buffer.from("project notes"),
        });
      await click("发起跨文档整理");
      await click("确认授权并开始整理");
      await click("查看批次审批单");
      await page
        .getByText("里程碑日期存在冲突", { exact: true })
        .first()
        .waitFor();
      assert.match(page.url(), /#\/workspace\?tab=batches&batch=batch_\d+/);
      completed.push("batch");
      console.log(page.url());
      await shot("batches");
      await page.goBack();
      await page.waitForFunction(
        () => document.querySelector(".cd-doc-title-input")?.value === "review",
      );
      await page.evaluate(
        () =>
          (location.hash =
            "#/documents?doc=report&revision=1&startByte=2&endByte=14"),
      );
      await page.waitForFunction(
        () => window.getSelection().toString() === "项目周报",
      );
      assert.equal(
        await page.locator(".cd-source-highlight").innerText(),
        "项目周报",
      );
      await shot("anchor");
      completed.push("anchor");
      await page.locator(".cd-cm-entity-chip").click();
      await page.waitForURL(/organization.*entity=demo/);
      completed.push("source-link");
      await page.goBack();
      await click("返回当前编辑");
      await page.locator(".ProseMirror a").click();
      await page.waitForURL(/organization.*entity=demo/);
      completed.push("rich-link");
      assert.deepEqual(errors, []);
      assert.deepEqual(external, []);
      console.log(page.context().browser().version(), {
        offline: true,
        external,
        errors,
      });
    } catch (error) {
      console.error(
        page.url(),
        (await page.locator("body").innerText()).slice(-800),
      );
      throw error;
    }
  },
  { offline: true, external },
);
