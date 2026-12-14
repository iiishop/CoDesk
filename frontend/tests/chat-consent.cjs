// Reuse the isolated browser harness. All model calls are synthetic.
const assert = require("node:assert/strict");
const { withDockPage } = require("./canvas-dock.cjs");

withDockPage(async (page, completed, size) => {
  const button = (name) => page.getByRole("button", { name, exact: true });
  const input = page.getByLabel("Personal Agent 指令输入");
  const send = button("确认授权并发送");
  const shot = async (name) => {
    if (process.env.SHOTS)
      await page.screenshot({ path: process.env.SHOTS + "/" + name + ".png" });
  };
  const dialog = page.getByRole("dialog", {
    name: "确认远端模型与检索范围授权",
  });
  async function visible(locator) {
    await locator.waitFor();
    assert.ok(
      await locator.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return (
          r.top >= 0 &&
          r.bottom <= innerHeight &&
          el.contains(
            document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2),
          )
        );
      }),
    );
  }
  await page.setViewportSize({ width: 390, height: 720 });
  await page.goto("http://localhost/documents?unconfigured#/workspace");
  await page.locator(".cd-workbench").waitFor();
  await input.focus();
  await visible(button("配置模型"));
  await button("关闭引导").click();
  await input.fill("离线草稿");
  await input.press("Enter");
  await visible(button("配置模型"));
  assert.equal(await dialog.count(), 0);
  assert.equal(await input.inputValue(), "离线草稿");
  assert.deepEqual(await page.evaluate(() => window.chatRequests), []);
  completed.push(`${size()}-unconfigured`);
  await page.goto("http://localhost/documents?retry#/workspace");
  await page.locator(".cd-workbench").waitFor();
  await page.waitForFunction(() =>
    document
      .querySelector(".cd-dock-input")
      .placeholder.includes("向 Agent 提问"),
  );
  await visible(input);
  assert.ok(
    await page.locator(".cd-scroll").evaluate((el) => {
      el.scrollTop = el.scrollHeight;
      return el.scrollTop > 0 && el.closest(".cd-shell").scrollTop === 0;
    }),
  );
  await page.evaluate(() => {
    const chat = window.workspace.chat;
    window.workspace.chat = async (req) => {
      window.workspace.chat = chat;
      throw Error("invalid_proposal");
    };
  });
  await input.fill("重试核对");
  await input.press("Enter");
  await visible(send);
  await send.click();
  await button("重试").click();
  await visible(send);
  assert.equal(await button("关闭引导").count(), 0);
  await send.click();
  await page.getByText("已回复：重试核对").waitFor();
  completed.push(`${size()}-retry`);

  const shellTop = () =>
    page.locator(".cd-shell").evaluate((el) => el.scrollTop);
  for (const [width, height, workbench] of [
    [390, 720, "ready"],
    [390, 720, "delayed"],
    [390, 720],
    [720, 450],
  ]) {
    await page.setViewportSize({ width, height });
    await page.goto(
      workbench
        ? "http://localhost/documents?" + workbench + "#/workspace"
        : "http://localhost/documents?" + width + "#/organization",
    );
    const guide = page.getByText("连接个人模型后即可使用 Agent", {
      exact: true,
    });
    if (workbench) {
      await page.locator(".cd-workbench").waitFor();
      if (workbench === "ready") {
        await page.waitForFunction(() =>
          document
            .querySelector(".cd-dock-input")
            .placeholder.includes("向 Agent 提问"),
        );
        assert.equal(await guide.count(), 0);
      }
      // Check the untouched viewport before focus or Playwright can scroll it.
      await visible(input);
      assert.equal(await shellTop(), 0);
      await shot(workbench + "-initial");
      completed.push(`${size()}-${workbench}-initial`);
    }
    if (workbench === "delayed") {
      await input.focus();
      await guide.waitFor();
    }
    await input.fill("核对两份资料");
    if (workbench === "delayed") {
      await input.press("Enter");
      await visible(guide);
      assert.equal(await dialog.count(), 0);
      await page.evaluate(() => window.releaseConfig());
      await page.waitForFunction(() =>
        document
          .querySelector(".cd-dock-input")
          .placeholder.includes("向 Agent 提问"),
      );
      await guide.waitFor({ state: "detached" });
      await input.press("Enter");
      await send.waitFor();
      await page.keyboard.press("Escape");
      assert.ok(await input.evaluate((el) => el === document.activeElement));
      assert.equal(await guide.count(), 0);
      completed.push(`${size()}-delayed-escape`);
      await input.press("Enter");
      await visible(send);
      await button("取消授权").click();
      assert.ok(await input.evaluate((el) => el === document.activeElement));
      assert.equal(await input.inputValue(), "核对两份资料");
      assert.equal(await guide.count(), 0);
      completed.push(`${size()}-delayed-cancel`);
    }
    await input.press("Enter");
    await send.waitFor();
    await dialog.locator("summary").click();
    const filter = dialog.getByLabel("筛选来源");
    for (const title of ["评审纪要", "研发周报"]) {
      await filter.fill(title);
      await dialog
        .getByRole("checkbox", { name: new RegExp(title + " · 段落 1( |$)") })
        .check();
      await send.waitFor();
    }
    await dialog
      .locator(".cd-dock-sheet-body")
      .evaluate((el) => (el.scrollTop = 145));
    await visible(dialog.getByText("已选 2 项，筛选隐藏 1 项"));
    await visible(send);
    assert.equal(await guide.count(), 0);
    assert.deepEqual(await page.evaluate(() => window.chatRequests), []);
    if (workbench) {
      assert.equal(await shellTop(), 0);
      console.log(workbench, {
        send: await send.boundingBox(),
        shellTop: await shellTop(),
      });
    }
    await shot(workbench || "filtered-" + width);
    await button("核对已选").click();
    const remove = button("移除 评审纪要 · 段落 1");
    await visible(remove);
    await shot("review-" + width);
    await button("移除 研发周报 · 段落 1").waitFor();
    await button("返回提问").click();
    assert.equal(await filter.inputValue(), "研发周报");
    await button("核对已选").click();
    await remove.click();
    await send.waitFor();
    await send.click();
    await page.getByText("已回复：核对两份资料").waitFor();
    assert.deepEqual(
      await page.evaluate(() => window.chatRequests.map((q) => q.sources)),
      [[{ kind: "paragraph", id: "report", revision: 1, part: "1" }]],
    );
    completed.push(`${size()}-${workbench || "filter"}`);
  }
  for (const [width, height] of [
    [720, 450],
    [390, 720],
  ]) {
    await page.setViewportSize({ width, height });
    await page.goto(
      "http://localhost/documents?required" + width + "#/organization",
    );
    await input.fill("核对这段记录 @评审纪要");
    await input.press("End");
    await page.getByRole("option", { name: /评审纪要/ }).click();
    await input.press("Enter");
    const hint = dialog.getByText("请先选择《评审纪要》的段落");
    await visible(hint);
    assert.ok(
      await dialog.evaluate((el) => el.contains(document.activeElement)),
    );
    await shot("required-" + width);
    await page.keyboard.press("Escape");
    assert.ok(await input.evaluate((el) => el === document.activeElement));
    assert.equal((await input.inputValue()).trim(), "核对这段记录");
    await input.press("Enter");
    await visible(hint);
    await visible(send);
    assert.ok(await send.isDisabled());
    assert.deepEqual(await page.evaluate(() => window.chatRequests), []);
    completed.push(`${size()}-required`);
    const choice = page.getByRole("checkbox", { name: /评审纪要 · 段落 1/ });
    await choice.check();
    await send.waitFor();
    await shot("paragraph-" + width);
    for (const key of ["Tab", "Shift+Tab"]) {
      await send.focus();
      const n = await dialog
        .locator("input:visible, button:visible, summary:visible")
        .count();
      let visited = false;
      for (let i = 0; i < n; i++) {
        await page.keyboard.press(key);
        assert.ok(
          await dialog.evaluate((el) => el.contains(document.activeElement)),
        );
        visited ||= await choice.evaluate(
          (el) => el === document.activeElement,
        );
      }
      assert.ok(
        visited && (await send.evaluate((el) => el === document.activeElement)),
      );
      completed.push(`${size()}-${key}`);
    }
    assert.deepEqual(await page.evaluate(() => window.chatRequests), []);
    await send.click();
    await page.getByText("已回复：核对这段记录").waitFor();
    completed.push(`${size()}-send`);
  }
  await page.setViewportSize({ width: 820, height: 720 });
  await input.fill("再问一句");
  await input.press("Enter");
  await send.waitFor();
  await page.evaluate(() =>
    window.dispatchEvent(new Event("codesk:access-changed")),
  );
  await send.waitFor({ state: "detached" });
  assert.equal(await input.inputValue(), "再问一句");
  completed.push(`${size()}-revoke`);
  await page.setViewportSize({ width: 390, height: 720 });
  await input.press("Enter");
  await send.waitFor();
  await shot("consent");
  await send.click();
  await page.getByText("已回复：再问一句").waitFor();
  const requests = await page.evaluate(() => window.chatRequests);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0].sources, [
    { kind: "paragraph", id: "review", revision: 1, part: "1" },
  ]);
  assert.deepEqual(requests[1].sources, []);
  for (const q of requests) {
    assert.equal(q.scope, "private");
    assert.equal(q.confirmed, true);
    assert.ok(q.token && q.channel && q.version && q.sessionId);
    for (const key of ["page", "history", "references", "chunks"])
      assert.ok(!(key in q));
  }
  assert.notEqual(requests[0].token, requests[1].token);
  completed.push(`${size()}-resend`);

  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("http://localhost/documents?body-hits#/workspace");
  await page.locator(".cd-workbench").waitFor();
  const target = await page.evaluate(async () => {
    const ws = window.workspace;
    let first;
    for (let i = 0; i < 53; i++) {
      const saved = await ws.saveDocument({
        ref: { kind: "", id: "", revision: 0 },
        title: "同名纪要",
        markdown: "谷雨仅在正文 " + i,
      });
      first ??= saved;
    }
    return first.ref;
  });
  await input.fill("核对 @谷");
  const options = page.getByRole("listbox", { name: "参考对象" });
  const rows = options.getByRole("option", { name: /同名纪要/ });
  await rows.nth(52).waitFor();
  assert.equal(await rows.count(), 53);
  const ids = await rows.locator("bdi").allTextContents();
  assert.equal(new Set(ids).size, 53);
  assert.equal(ids[52], target.id);
  assert.equal(await options.getByText(/仅在正文/).count(), 0);
  await rows.nth(52).scrollIntoViewIfNeeded();
  await shot("body-53");
  await rows.nth(52).click();
  await input.press("Enter");
  await dialog.getByText("请先选择《同名纪要》的段落").waitFor();
  assert.ok(await send.isDisabled());
  await page.keyboard.press("Escape");
  await page.evaluate(
    (ref) =>
      window.workspace.saveDocument({
        ref,
        title: "同名纪要",
        markdown: "不再匹配",
      }),
    target,
  );
  await input.press("Enter");
  await dialog.getByText("替换为新版 v1 → v2").waitFor();
  assert.ok(await send.isDisabled());
  await page.keyboard.press("Escape");
  await input.fill("核对 @谷雨");
  await rows.nth(51).waitFor();
  assert.equal(await rows.count(), 52);
  assert.ok(!(await rows.locator("bdi").allTextContents()).includes(target.id));
  assert.deepEqual(await page.evaluate(() => window.chatRequests), []);
  completed.push(size() + "-body-revision");
}).catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
