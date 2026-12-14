// Browser regression using the same offline App fixture as tests/canvas-dock.cjs.
// PW must point to the installed Playwright module.
import assert from "node:assert/strict";
import { withDockPage } from "../../tests/canvas-dock.cjs";

const external = [];
await withDockPage(
  async (page, completed, size) => {
    const button = (name) => page.getByRole("button", { name, exact: true });
    const fits = (el) => {
      const b = el.getBoundingClientRect();
      return (
        b.width > 0 &&
        b.height > 0 &&
        [b.top + 2, b.bottom - 2].every((y) =>
          el.contains(document.elementFromPoint(b.left + 20, y)),
        )
      );
    };
    for (const [width, height] of [
      [320, 360],
      [390, 450],
      [640, 360],
      [640, 450],
      [820, 450],
      [390, 720],
      [320, 580],
      [320, 581],
      [320, 600],
      [320, 640],
      [390, 581],
      [639, 581],
      [640, 581],
    ]) {
      await page.setViewportSize({ width, height });
      await page.goto(
        "http://localhost/documents?doc=" +
          width +
          "x" +
          height +
          "#/workspace",
      );
      await page.locator(".cd-workbench").waitFor();
      await page.evaluate(async () => {
        for (let i = 0; i < 98; i++)
          await window.workspace.saveDocument({
            ref: { kind: "", id: "", revision: 0 },
            title: "定位编号 " + i,
            markdown: "甲乙定位片段 " + i,
          });
      });
      await button("快捷搜索 (⌘K)").click();
      await page.getByLabel("本地全文搜索").fill("定位");
      const filter = page.getByLabel("筛选来源类型");
      await filter.selectOption("文档");
      await button("下一页").click();
      const row = page
        .locator(".cd-search-hit")
        .filter({ hasText: "定位编号 22" });
      await button("上一页").waitFor();
      await row.focus();
      await row.evaluate((el) => el.scrollIntoView({ block: "center" }));
      const scroll = () =>
        page
          .locator(".cd-local-search")
          .evaluate((el) => el.parentElement.scrollTop);
      const prior = await scroll();
      assert.ok(prior > 0);
      await row.press("Enter");
      const line = page
        .locator(".cm-line")
        .filter({ hasText: "定位片段 22" })
        .first();
      await line.waitFor();
      await page.waitForFunction(fits, await line.elementHandle(), {
        timeout: 3000,
      });
      const scrollOwners = await line.evaluate((el) => {
        const owners = [];
        for (let node = el.parentElement; node; node = node.parentElement) {
          if (
            /^(auto|scroll)$/.test(getComputedStyle(node).overflowY) &&
            node.scrollHeight > node.clientHeight
          )
            owners.push(node.className);
          if (node.classList.contains("cd-doc-editor-island")) break;
        }
        return owners;
      });
      assert.equal(scrollOwners.length, 1, JSON.stringify(scrollOwners));
      if ((width === 320 && height > 580) || (width === 390 && height === 581))
        assert.ok(scrollOwners[0].includes("cd-doc-editor-island"));
      await button("返回搜索结果").click();
      await button("上一页").waitFor();
      assert.equal(await filter.inputValue(), "文档");
      assert.ok(await row.evaluate((el) => document.activeElement === el));
      assert.equal(await scroll(), prior);
      completed.push(size());
      console.log(width, height, "document", prior);
    }
    await page.setViewportSize({ width: 320, height: 568 });
    await page.goto("http://localhost/documents?ready#/workspace");
    const input = page.getByLabel("Personal Agent 指令输入");
    await page.waitForFunction(() =>
      document
        .querySelector(".cd-dock-input")
        ?.placeholder.includes("向 Agent 提问"),
    );
    await page.evaluate(() => {
      const ws = window.workspace,
        plan = ws.planChat;
      ws.planChat = (q) =>
        q.sources?.some((r) => r.id === "demo")
          ? Promise.resolve({
              request: q,
              blocked: [0],
              reasons: ["unavailable"],
              parts: null,
              incomplete: false,
            })
          : plan(q);
    });
    await input.fill("核对 @林晨");
    await input.press("End");
    await page.getByRole("option", { name: /林晨/ }).click();
    await input.press("Enter");
    const dialog = page.getByRole("dialog", {
      name: "确认远端模型与检索范围授权",
    });
    await dialog.getByText(/选择参考资料/).click();
    for (const title of ["评审纪要", "研发周报"]) {
      await dialog.getByLabel("筛选来源").fill(title);
      await dialog
        .getByRole("checkbox", { name: new RegExp(title + " · 段落 1") })
        .check();
    }
    await dialog.getByText("2 项可用，1 项需处理").waitFor();
    const send = button("确认授权并发送");
    await button("定位处理项").click();
    const font = await dialog.evaluate(d => parseFloat(getComputedStyle(d).fontSize));
    await dialog.evaluate((d) => {
      const sizes = [d, ...d.querySelectorAll("*")].map((el) => [
        el,
        parseFloat(getComputedStyle(el).fontSize),
        parseFloat(getComputedStyle(el).lineHeight),
      ]);
      for (const [el, f, l] of sizes) {
        el.style.fontSize = 2 * f + "px";
        if (l) el.style.lineHeight = 2 * l + "px";
      }
    });
    assert.equal(await dialog.evaluate(d => parseFloat(getComputedStyle(d).fontSize)), 2 * font);
    assert.ok(await send.isDisabled());
    for (const item of [send, button("取消"), button("定位处理项")])
      assert.ok(await item.evaluate(fits));
    assert.ok(
      await dialog.evaluate(
        (d) =>
          d.scrollHeight <= d.clientHeight + 1 &&
          d.querySelector(".cd-dock-sheet-body").clientHeight > 60,
      ),
    );
    await button("定位处理项").click();
    await dialog.getByText("移除本项", { exact: true }).click();
    await page.waitForFunction(() =>
      document.querySelector(".cd-send-plan .cd-btn--primary:enabled"),
    );
    assert.ok(await send.evaluate(fits));
    assert.deepEqual(await page.evaluate(() => window.chatRequests), []);
    await send.click();
    await page.waitForFunction(() => window.chatRequests.length > 0);
    const requests = await page.evaluate(() => window.chatRequests);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].sources.length, 2);
    assert.ok(requests[0].sources.every((r) => r.id !== "demo"));
    completed.push(`${size()}-consent-2x`);
    console.log("320 568 2x consent");
  },
  { offline: true, external },
);
assert.deepEqual(external, []);
