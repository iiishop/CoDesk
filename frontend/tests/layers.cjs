// DEA-763 §12 / DEA-764 v1.0 §5. Exercise App in Chromium, without Wails.
const assert = require("node:assert/strict");
const { withDockPage } = require("./canvas-dock.cjs");

async function ring(control) {
  const result = await control.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const gaps = [r.left, r.top, innerWidth - r.right, innerHeight - r.bottom];
    for (let p = el.parentElement; p; p = p.parentElement) {
      const s = getComputedStyle(p),
        b = p.getBoundingClientRect();
      if (s.overflowX !== "visible")
        gaps.push(r.left - b.left, b.right - r.right);
      if (s.overflowY !== "visible")
        gaps.push(r.top - b.top, b.bottom - r.bottom);
      if (p.matches(":popover-open")) break;
    }
    return {
      focus: el.matches(":focus-visible"),
      shadow: getComputedStyle(el).boxShadow,
      gap: Math.min(...gaps),
      hit: el.contains(
        document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2),
      ),
    };
  });
  assert.ok(
    result.focus && result.hit && result.gap >= 6,
    JSON.stringify(result),
  );
  assert.match(result.shadow, / 2px, .* 4px$/);
}

// Measure before Playwright can scroll a clipped target into view.
function uncovered(el) {
  const r = el.getBoundingClientRect();
  return (
    r.width > 0 &&
    r.height > 0 &&
    [r.top + 2, r.bottom - 2].every((y) =>
      el.contains(document.elementFromPoint(r.left + r.width / 2, y)),
    )
  );
}

async function layer(page, control) {
  const veil = page.locator(".cd-layer-veil:visible");
  assert.equal(await veil.count(), 1);
  assert.deepEqual(
    await veil.evaluate((el) => {
      const css = getComputedStyle(el),
        r = el.getBoundingClientRect();
      return [
        css.backgroundColor,
        css.backdropFilter,
        r.x,
        r.y,
        r.width - innerWidth,
        r.height - innerHeight,
        document.querySelector(".cd-sidebar").inert,
      ];
    }),
    ["rgba(0, 0, 0, 0.18)", "blur(3px)", 0, 0, 0, 0, true],
  );
  assert.ok(
    await control.evaluate((el) => {
      const r = el.getBoundingClientRect();
      for (let p = el; p; p = p.parentElement)
        if (getComputedStyle(p).filter !== "none" || p.inert) return false;
      return (
        r.left >= 0 &&
        r.top >= 0 &&
        r.right <= innerWidth &&
        r.bottom <= innerHeight &&
        el.contains(
          document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2),
        )
      );
    }),
    "foreground must be clear, reachable and above the veil",
  );
}

withDockPage(
  async (page, completed) => {
    const btn = (name) => page.getByRole("button", { name, exact: true });
    const input = page.locator(".cd-dock-input");
    const send = btn("确认授权并发送");
    const shot = async (id) => {
      if (!process.env.SHOTS) return;
      // Playwright's screenshot helper can reset the CDP zoom override.
      const { data } = await cdp.send("Page.captureScreenshot");
      const png = Buffer.from(data, "base64");
      const size = await page.evaluate(() => [
        Math.round(innerWidth * devicePixelRatio),
        Math.round(innerHeight * devicePixelRatio),
      ]);
      assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], size);
      require("node:fs").mkdirSync(process.env.SHOTS, { recursive: true });
      require("node:fs").writeFileSync(
        process.env.SHOTS + "/" + id + ".png",
        png,
      );
    };
    const settle = () =>
      page.evaluate(async () => {
        await document.fonts.ready;
        await Promise.allSettled(
          document
            .getAnimations()
            .filter((a) => a.effect.getTiming().iterations === 1)
            .map((a) => a.finished),
        );
      });
    const seed = () =>
      page.evaluate(async () => {
        const ws = window.workspace,
          [example] = await ws.listEntities("person");
        for (let i = 0; i < 25; i++)
          await ws.saveEntity({
            ...example,
            ref: { id: "", kind: "", revision: 0 },
            name: "合成成员" + i,
            affiliations: [
              {
                organizationName: "合成甲公司",
                departmentName: "测试部",
                organizationId: "",
                departmentId: "",
                title: "测试员",
                note: "",
                validFrom: "",
                validTo: "",
                isCurrent: true,
              },
            ],
          });
        window.dispatchEvent(new Event("codesk:access-changed"));
      });
    const cdp = await page.context().newCDPSession(page);
    for (const [width, height, legacy] of [
      [1280, 862],
      [420, 642],
      [980, 720, true],
    ]) {
      await page.setViewportSize({ width, height });
      await page.goto("http://localhost/documents?overlay=" + width + "#/canvas");
      await btn("询问画布").waitFor();
      if (legacy) {
        await page.evaluate(() => {
          Object.defineProperty(HTMLElement.prototype, "showPopover", { value: undefined });
        });
      } else {
        // Model a WebView that isolates the canvas size container. A high
        // z-index inside the column cannot outrank a sibling of the app root.
        await page.addStyleTag({ content: ".cd-main-column { isolation: isolate }" });
      }
      await page.evaluate(() => {
        const chat = window.workspace.chat;
        const gate = new Promise((resolve) => { window.reply = resolve; });
        window.workspace.chat = async (request) => {
          await gate;
          return chat(request);
        };
      });
      const close = btn("收起对话面板");
      await input.fill("Synthetic test");
      await input.press("Enter");
      await send.waitFor();
      await layer(page, send);
      await send.click();
      await close.waitFor();
      await settle();
      await shot("waiting-" + width);
      assert.equal(await page.locator(".cd-dock-chat-para").count(), 0);
      await layer(page, input);
      await layer(page, close);
      await layer(page, page.locator(".cd-dock-stop-btn"));
      await page.evaluate(() => window.reply());
      await page.getByText("已回复：Synthetic test").waitFor();
      await settle();
      await shot("canvas-" + width);
      await layer(page, close);
      await input.fill("下一轮草稿");
      await input.press("Enter");
      await send.waitFor();
      await layer(page, send);
      await shot("nested-" + width);
      await page.keyboard.press("Escape");
      await layer(page, input);
      assert.ok(await input.evaluate((e) => e === document.activeElement));
      const focused = (control) => control.evaluate((el) => el === document.activeElement);
      const collapsed = async () => {
        assert.equal(await close.count(), 0);
        assert.equal(await page.locator(".cd-layer-veil").count(), 0);
        assert.ok(await focused(input), "collapsing must return focus to the draft");
        assert.equal(await page.evaluate(() => window.chatRequests.length), 1);
      };
      await page.keyboard.press("Escape");
      await collapsed();
      await input.click();
      assert.equal(await close.count(), 1, "clicking the focused input must reopen chat");
      await layer(page, close);
      assert.equal(await input.inputValue(), "下一轮草稿");

      const stops = await page.locator(".cd-dock-anchor button").count();
      for (let i = 0; i <= stops && !(await focused(close)); i++)
        await page.keyboard.press("Shift+Tab");
      assert.ok(await focused(close));
      await page.keyboard.press("Enter");
      await collapsed();
      await page.keyboard.type("abc");
      assert.equal(await input.inputValue(), "下一轮草稿abc");
      await collapsed();
      await input.click();
      await layer(page, close);
      await close.click();
      await collapsed();
      assert.equal(await input.inputValue(), "下一轮草稿abc");
      assert.equal(await page.evaluate(() => window.chatRequests.length), 1);
      await input.click();
      await layer(page, close);
      await page.keyboard.press("Escape");
      assert.equal(await page.locator(".cd-layer-veil").count(), 0);
      await page.locator('.cd-nav a[href="#/workspace"]').click();
      await page.locator(".cd-canvas-stage").waitFor({ state: "detached" });
      assert.equal(await page.locator(".cd-layer-veil").count(), 0);
      assert.equal(await input.inputValue(), "下一轮草稿abc");
      completed.push("canvas-" + width);
    }
    // Default canvas, without forced isolation. The draft keeps focus when
    // chat closes, so typing a mention need not open the parent sheet.
    for (const [width, height] of [[420, 642], [1280, 862]]) {
      await page.setViewportSize({ width, height });
      await page.goto("http://localhost/documents?mention=" + width + "#/canvas");
      await btn("询问画布").waitFor();
      await input.fill("QA");
      await input.press("Enter");
      await send.click();
      await page.getByText("已回复：QA").waitFor();
      await page.keyboard.press("Escape");
      const close = btn("收起对话面板");
      const option = page.getByRole("option", { name: /评审纪要/ });
      const resting = async (draft) => {
        assert.equal(await page.locator(".cd-layer-veil").count(), 0);
        assert.equal(await close.count(), 0);
        assert.ok(await input.evaluate((el) => el === document.activeElement));
        assert.equal(await input.inputValue(), draft);
        assert.equal(await page.evaluate(() => window.chatRequests.length), 1);
      };
      await resting("");
      for (const choose of [false, true]) {
        await page.keyboard.type(choose ? " @评审" : "@评审");
        await option.waitFor();
        await input.click({ position: { x: 100, y: 12 } });
        await option.waitFor();
        await settle();
        await layer(page, input);
        await layer(page, option);
        assert.equal(await close.count(), 0);
        if (choose) {
          await option.click();
          await page.getByRole("button", { name: /移除引用.*评审纪要/ }).waitFor();
          await resting("@评审 ");
        } else {
          await page.keyboard.press("Escape");
          await resting("@评审");
        }
      }
      completed.push("mention-reopen-" + width);
    }
    const rail = page.locator(".cd-org-rail");
    const trigger = btn("组织目录");
    // Model desktop zoom using the effective CSS viewport and DPR.
    for (const [w, h, z = 1] of [
      [1440, 900],
      [1081, 720],
      [1080, 720],
      [980, 720],
      [879, 720],
      [640, 720],
      [639, 720],
      [420, 720],
      [390, 720],
      [320, 360],
      [820, 450],
      ...[1, 1.25, 1.5, 1.75, 2].map((z) => [1280, 900, z]),
    ]) {
      const width = Math.round(w / z),
        height = Math.round(h / z),
        id = w + "x" + h + "-" + z;
      await page.setViewportSize({ width, height });
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor: z,
        mobile: false,
      });
      await page.goto(
        "http://localhost/documents?" +
          id +
          "#/organization?category=organization",
      );
      await rail.waitFor();
      await settle();
      assert.deepEqual(
        await page.evaluate(() => [innerWidth, innerHeight, devicePixelRatio]),
        [width, height, z],
      );
      assert.equal(
        await page.locator(".cd-rail-veil").count(),
        Number(width <= 1080),
      );
      if (width <= 1080) {
        for (let i = 0; i < 2; i++) {
          if (i) await trigger.click();
          await rail.waitFor();
          await settle();
          await layer(page, rail.getByRole("searchbox"));
          await page.keyboard.press("Tab");
          assert.ok(
            await rail.evaluate((el) => el.contains(document.activeElement)),
          );
          await page.keyboard.press("Escape");
          await trigger.waitFor();
          await settle();
          await ring(trigger);
          completed.push("drawer-" + i + "-" + id);
        }
        await shot(id + "-focus");
      }
      const stage = page.locator(".cd-org-stage");
      if (width === 320 && height === 360) {
        const title = stage.getByRole("heading", { name: "档案库暂无档案" });
        const create = stage.getByRole("button", { name: "创建组织档案" });
        const bottom = await stage.evaluate(
          (el) => el.getBoundingClientRect().bottom,
        );
        const quickTop = await page
          .locator(".cd-dock-quick-row.access-launch")
          .evaluate((el) => el.getBoundingClientRect().top);
        const titleVisible = await title.evaluate(uncovered);
        await stage.evaluate((el) => (el.scrollTop = el.scrollHeight));
        await settle();
        const createHit = await create.evaluate(uncovered);
        await shot(id + "-bottom");
        console.log(id, { bottom, quickTop, titleVisible, createHit });
        assert.ok(
          bottom <= quickTop,
          "organization content overlaps quick actions",
        );
        assert.ok(titleVisible, "empty heading obscured after closing drawer");
        assert.ok(createHit, "create action obscured at end of scroll");
        completed.push("empty-" + id);
        await stage.evaluate((el) => (el.scrollTop = 0));
      }
      if (width === 980) {
        await seed();
        await page.waitForFunction(
          () => document.querySelector(".cd-org-stage").scrollHeight > 800,
        );
        await stage.evaluate((e) => (e.scrollTop = 75));
      }
      await input.fill("合成草稿");
      await input.press("Enter");
      await send.waitFor();
      await settle();
      await layer(page, send);
      if (width === 980) {
        const top = await stage.evaluate((e) => e.scrollTop);
        assert.ok(top > 0);
        await page.getByText(/选择参考资料/).click();
        await input.evaluate((e) => e.focus());
        assert.ok(
          await page
            .locator(".cd-chat-consent")
            .evaluate((el) => el.contains(document.activeElement)),
        );
        await page.mouse.move(928, 155);
        await page.mouse.wheel(0, 500);
        await page.keyboard.press("PageDown");
        const nav = page
          .locator(".cd-sidebar a")
          .filter({ hasText: "文档" })
          .first();
        const r = await nav.boundingBox();
        await page.mouse.click(r.x + r.width / 2, r.y + r.height / 2);
        await settle();
        assert.equal(await stage.evaluate((e) => e.scrollTop), top);
        assert.equal(
          await page.evaluate(() => location.hash),
          "#/organization?category=organization",
        );
        await layer(page, send);
        await shot("locked");
        await page.keyboard.press("Tab");
        assert.ok(
          await page
            .locator(".cd-chat-consent")
            .evaluate((el) => el.contains(document.activeElement)),
        );
        completed.push("locked-" + id);
      }
      await page.keyboard.press("Escape");
      assert.ok(await input.evaluate((e) => e === document.activeElement));
      assert.equal(await input.inputValue(), "合成草稿");
      assert.equal(await page.evaluate(() => window.chatRequests.length), 0);
      completed.push("consent-" + id);
      console.log(id, "directory + consent");
    }
    await cdp.send("Emulation.clearDeviceMetricsOverride");
    for (const [width, height] of [
      [820, 450],
      [640, 450],
      [640, 360],
      [320, 720],
      [820, 720],
    ]) {
      await page.setViewportSize({ width, height });
      await page.goto(
        "http://localhost/documents?list=" +
          width +
          "-" +
          height +
          "#/organization?category=person",
      );
      await rail.waitFor();
      await seed();
      const rows = rail.locator(".cd-entity-row");
      await rows.nth(25).waitFor();
      await settle();
      assert.equal(
        await rail.evaluate(
          (e) =>
            [e, ...e.querySelectorAll("*")].filter(
              (n) =>
                n.clientHeight &&
                n.scrollHeight > n.clientHeight + 1 &&
                /scroll|auto/.test(getComputedStyle(n).overflowY),
            ).length,
        ),
        1,
      );
      await page.keyboard.press("Tab");
      const size = await page.evaluate(() => innerWidth + "x" + innerHeight);
      for (const edge of ["first", "last"]) {
        const item = rows[edge]();
        await item.focus();
        await settle();
        await ring(item);
        completed.push(edge + "-" + size);
      }
      await shot("list-" + width + "x" + height);
    }
    for (const [width, height] of [
      [320, 540],
      [820, 450],
      [640, 360],
      [1280, 900],
    ]) {
      await page.setViewportSize({ width, height });
      await page.goto(
        "http://localhost/documents?stack=" + width + "#/workspace",
      );
      await input.fill("合成测试".repeat(500));
      await input.press("Enter");
      await send.click();
      const close = btn("收起对话面板"),
        body = page.locator(".cd-dock-chat-body");
      await close.waitFor();
      await page.getByText(/^已回复：合成测试/).waitFor();
      await settle();
      await page.evaluate(
        () =>
          new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
      await layer(page, close);
      const top = await body.evaluate((n) => {
        n.scrollTop = 21;
        return n.scrollTop;
      });
      assert.ok(top > 0);
      await input.fill("@评审");
      const option = page.getByRole("option", { name: /评审纪要/ });
      await option.waitFor();
      await settle();
      await layer(page, option);
      await page.keyboard.press("Escape");
      await option.waitFor({ state: "detached" });
      await layer(page, close);
      assert.equal(await body.evaluate((n) => n.scrollTop), top);
      assert.ok(await input.evaluate((e) => e === document.activeElement));
      const size = await page.evaluate(() => innerWidth + "x" + innerHeight);
      completed.push("mention-" + size);
      await input.fill("下一轮草稿");
      await input.press("Enter");
      await send.waitFor();
      await settle();
      await layer(page, send);
      await shot("stack-" + width);
      await page.keyboard.press("Escape");
      await layer(page, close);
      assert.equal(await body.evaluate((n) => n.scrollTop), top);
      assert.ok(await input.evaluate((e) => e === document.activeElement));
      await page.keyboard.press("Escape");
      assert.equal(await page.locator(".cd-layer-veil").count(), 0);
      assert.equal(
        await page.locator(".cd-sidebar").evaluate((n) => n.inert),
        false,
      );
      assert.equal(await input.inputValue(), "下一轮草稿");
      assert.equal(await page.evaluate(() => window.chatRequests.length), 1);
      completed.push("stack-" + size);
    }
  },
  { offline: true },
).catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
