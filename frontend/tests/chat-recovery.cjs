// DEA-761 / DEA-763: revoked @ plus two valid references. Only the blocked
// response is injected. Recovery must pass the standard preview/chat validator.
const assert = require("node:assert/strict");
const { withDockPage } = require("./canvas-dock.cjs");
withDockPage(
  async (page, completed) => {
    const input = page.locator(".cd-dock-input");
    const button = (name) => page.getByRole("button", { name, exact: true });
    const send = button("确认授权并发送");
    const shot = async (name) => {
      if (process.env.SHOTS)
        await page.screenshot({
          animations: "disabled",
          path: process.env.SHOTS + "/" + name + ".png",
        });
    };
    const automatic = page.getByRole("checkbox", {
      name: "允许模型自动补充已授权资料，可随时停止",
      exact: true,
    });
    const sizes = [
      [1280, 900],
      [390, 720],
      [640, 360],
      [320, 540],
    ];
    for (const [width, height, manualOnly] of sizes.flatMap(([w, h]) => [
      [w, h, false],
      [w, h, true],
    ])) {
      const id = width + (manualOnly ? "-manual" : "-auto");
      await page.goto("about:blank");
      await page.setViewportSize({ width, height });
      await page.goto("http://localhost/documents?ready#/workspace");
      await input.fill("核对两份记录 @林");
      await input.press("End");
      await page.getByRole("option", { name: /林晨/ }).click();
      await page.evaluate(() => {
        const ws = window.workspace,
          plan = ws.planChat;
        ws.planChat = async (req) => {
          const i = req.sources.findIndex((r) => r.id === "demo");
          if (i >= 0)
            return {
              request: req,
              blocked: [i],
              reasons: ["unavailable"],
              parts: null,
              incomplete: false,
            };
          const result = await plan(req);
          window.preview = structuredClone(result.request);
          return result;
        };
      });
      await input.press("Enter");
      const problem = page.locator(".cd-plan-problem");
      await problem.getByText(/手选引用 1 · 需处理/).waitFor();
      assert.doesNotMatch(await problem.innerText(), /林晨|demo/);
      assert.ok(await automatic.isChecked());
      if (manualOnly) await automatic.uncheck();
      assert.equal(await automatic.isChecked(), !manualOnly);
      if (!(await page.getByLabel("筛选来源").isVisible()))
        await page.getByText(/选择参考资料/).click();
      const filter = page.getByLabel("筛选来源");
      for (const title of ["评审纪要", "研发周报"]) {
        await filter.fill(title);
        await page
          .getByRole("checkbox", { name: new RegExp(title + " · 段落 1( |$)") })
          .check();
      }
      await page.getByText("2 项可用，1 项需处理").waitFor();
      assert.ok(await send.isDisabled());
      const point = await send.evaluate((el) => {
        const r = el.getBoundingClientRect(),
          x = r.x + r.width / 2,
          y = r.y + r.height / 2;
        if (
          r.top >= 0 &&
          r.left >= 0 &&
          r.bottom <= innerHeight &&
          r.right <= innerWidth &&
          el.contains(document.elementFromPoint(x, y))
        )
          return { x, y };
      });
      assert.ok(point, "blocked send must remain visible and uncovered");
      await shot("blocked-" + id);
      await page.mouse.click(point.x, point.y);
      await filter.press("Enter");
      assert.deepEqual(await page.evaluate(() => window.chatRequests), []);
      await button("移除 手选引用 1").click();
      await page.waitForFunction(() => !!window.preview?.token);
      const prior = await page.evaluate(() => window.preview.token);
      assert.equal(await filter.inputValue(), "研发周报");
      await page.keyboard.press("Escape");
      assert.equal((await input.inputValue()).trim(), "核对两份记录");
      assert.ok(await input.evaluate((el) => el === document.activeElement));
      await input.press("Enter");
      await page
        .locator(".cd-chat-consent button.cd-btn--primary:enabled")
        .waitFor();
      assert.equal(await filter.inputValue(), "研发周报");
      const preview = await page.evaluate(() => window.preview);
      assert.notEqual(preview.token, prior);
      assert.equal(await automatic.isChecked(), !manualOnly);
      assert.equal(preview.question, "核对两份记录");
      assert.equal(preview.manualOnly, manualOnly);
      // Initial consent may allow a later lookup, but cannot itself import history.
      assert.ok(!Object.hasOwn(preview, "lookupOf"));
      if (manualOnly) assert.ok(!Object.hasOwn(preview, "includeHistory"));
      else assert.equal(preview.includeHistory, true);
      assert.deepEqual(preview.memory ?? [], []);
      assert.deepEqual(preview.inputIds ?? [], []);
      assert.deepEqual(
        preview.sources,
        ["review", "report"].map((id) => ({
          id,
          kind: "paragraph",
          revision: 1,
          part: "1",
        })),
      );
      assert.deepEqual(preview.excluded, [
        { id: "demo", kind: "field", part: "name", revision: 1 },
      ]);
      assert.deepEqual(await page.evaluate(() => window.chatRequests), []);
      await shot("recovered-" + id);
      await send.click();
      await page.getByText("已回复：核对两份记录").waitFor();
      assert.deepEqual(await page.evaluate(() => window.chatRequests), [
        { ...preview, confirmed: true },
      ]);
      const size = await page.evaluate(() => innerWidth + "x" + innerHeight);
      completed.push(size + (preview.manualOnly ? "-manual" : "-auto"));
      console.log(id, "blocked 0, recovered 1, sources 2", {
        manualOnly: preview.manualOnly,
        includeHistory: preview.includeHistory,
      });
    }
  },
  { offline: true },
).catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
