// PW=/path/to/playwright node frontend/src/test/agentVeil.mjs
import assert from "node:assert/strict";
import { withDockPage } from "../../tests/canvas-dock.cjs";

const external = [];
await withDockPage(
  async (page, completed, size) => {
    const button = (name) => page.getByRole("button", { name, exact: true });
    const input = page.locator(".cd-dock-input");
    const consent = page.locator(".cd-send-plan");
    const send = button("确认授权并发送");
    const focused = (locator) =>
      locator.evaluate((el) => el === document.activeElement);
    const clickVeil = async () => {
      assert.equal(await page.locator(".cd-layer-veil:visible").count(), 1);
      assert.ok(
        await page.evaluate(() =>
          document.elementFromPoint(10, 155)?.matches(".cd-layer-veil"),
        ),
      );
      await page.mouse.click(10, 155);
    };
    const state = () =>
      page.evaluate(() => ({
        draft: document.querySelector(".cd-dock-input").value,
        route: location.hash,
        sent: window.chatRequests.length,
        scroll: document.querySelector(".cd-dock-chat-body")?.scrollTop,
      }));
    const escape = async (before) => {
      await page.keyboard.press("Escape");
      await consent.waitFor({ state: "detached" });
      assert.ok(await focused(input));
      assert.deepEqual(await state(), before);
    };
    await page.setViewportSize({ width: 980, height: 720 });
    await page.goto("http://localhost/documents?ready#/workspace");
    await page.waitForFunction(() =>
      document
        .querySelector(".cd-dock-input")
        ?.placeholder.includes("向 Agent 提问"),
    );
    await input.fill("合成草稿");
    const initial = await state();
    for (const click of [false, true]) {
      await input.press("Enter");
      await send.waitFor();
      const title = consent.locator("strong[tabindex='-1']");
      assert.ok(await focused(title));
      if (click) {
        await clickVeil();
        assert.ok(
          await focused(title),
          "the veil must preserve the focused title",
        );
      }
      await escape(initial);
      assert.equal(await page.locator(".cd-layer-veil:visible").count(), 0);
      completed.push(`${size()}-${click ? "click-escape" : "escape"}`);
    }
    // One intentional offline turn makes a scrollable parent for nested dismissal.
    await input.fill("合成上下文".repeat(180));
    await input.press("Enter");
    await send.click();
    // The memory control belongs to the user message. Wait for the reply
    // and its scheduled scroll-to-end before setting the parent position.
    await page.getByText(/^已回复：合成上下文/).waitFor();
    await page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    await page
      .locator(".cd-dock-chat-body")
      .evaluate((el) => (el.scrollTop = 37));
    await input.fill("保留来源");
    const parent = await state();
    assert.ok(parent.scroll > 0);
    assert.equal(parent.sent, 1);
    completed.push(`${size()}-parent`);
    await input.press("Enter");
    await consent.getByText(/选择参考资料/).click();
    const filter = consent.getByLabel("筛选来源");
    await filter.fill("评审纪要");
    const option = consent.getByRole("checkbox", { name: /评审纪要 · 段落 1/ });
    await option.check();
    await page.waitForFunction(() =>
      document.querySelector(".cd-send-plan .cd-btn--primary:enabled"),
    );
    const first = button("取消授权");
    await first.focus();
    await page.keyboard.press("Shift+Tab");
    assert.ok(await focused(send));
    await page.keyboard.press("Tab");
    assert.ok(await focused(first));
    await filter.focus();
    await clickVeil();
    assert.ok(await focused(filter));
    await escape(parent);
    assert.ok(await button("收起对话面板").isVisible());
    completed.push(`${size()}-nested`);
    await input.press("Enter");
    await option.waitFor();
    assert.equal(await filter.inputValue(), "评审纪要");
    assert.ok(await option.isChecked());
    await escape(parent);
    await page.keyboard.press("Escape");
    await button("收起对话面板").waitFor({ state: "detached" });
    assert.equal(await input.inputValue(), parent.draft);
    assert.equal((await state()).sent, 1);
    completed.push(`${size()}-reopen`);
    // A menu's backdrop still dismisses on click.
    await page.goto("http://localhost/documents?menu#/canvas");
    const switcher = button("切换画布");
    await switcher.click();
    const menu = page.getByRole("dialog", { name: "画布列表" });
    await menu.waitFor();
    await clickVeil();
    await menu.waitFor({ state: "detached" });
    assert.ok(await focused(switcher));
    assert.equal((await state()).route, "#/canvas");
    assert.equal((await state()).sent, 0);
    completed.push(`${size()}-menu`);
    console.log(JSON.stringify({ initial, parent, menuClosed: true }));
  },
  { offline: true, external },
);
assert.deepEqual(external, []);
