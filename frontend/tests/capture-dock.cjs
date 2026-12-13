// PW=/path/to/playwright node frontend/tests/capture-dock.cjs
const assert = require("node:assert/strict");
const { withDockPage } = require("./canvas-dock.cjs");

withDockPage(async (page) => {
  // Wrapped navigation reduces the space available to the chat sheet.
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto("http://localhost/capture#/workspace");
  await page.getByLabel("Personal Agent 指令输入").click();
  await page.locator(".capture-dock").getByText("全部采纳").waitFor();
  const column = await page.locator(".cd-main-column").boundingBox();
  const head = await page.locator(".cd-dock-sheet-head").boundingBox();
  const bar = await page.locator(".cd-dock-bar").boundingBox();
  assert.ok(head.y >= column.y, "capture header clipped by main column");
  assert.equal(bar.height, 52);
  await page.locator(".capture-dock").getByText("暂不沉淀").click();
  const cancel = page.getByRole("button", { name: "取消", exact: true });
  assert.ok(await cancel.evaluate((el) => el === document.activeElement));
  await cancel.click();
  await page.locator(".capture-dock").getByLabel("编辑面试交流").press("Enter");
  assert.ok(
    await page
      .getByRole("dialog")
      .locator("input")
      .evaluate((el) => el === document.activeElement),
  );
  await page.keyboard.press("Escape");

  for (const [width, height, length] of [
    [320, 720, 439],
    [1440, 960, 1687],
  ]) {
    await page.setViewportSize({ width, height });
    await page.goto(`http://localhost/capture?length=${length}#/workspace`);
    await page.getByLabel("Personal Agent 指令输入").click();
    await page.locator(".capture-dock").getByText("全部采纳").waitFor();
    for (const entry of ["dock", "inbox"]) {
      if (entry === "inbox") await page.getByText("在工作台查看").click();
      const card = page.locator(entry === "dock" ? ".capture-dock" : ".cd-batch-card.capture");
      const trigger = card.getByRole("button", { name: "查看原话", exact: true });
      for (let attempt = 0; attempt < 2; attempt++) {
        await trigger.press("Enter");
        const dialog = page.getByRole("dialog", { name: "本轮原话" });
        await dialog.waitFor();
        const body = dialog.getByText(/^我在 12 月初/);
        const state = await body.evaluate((node) => {
          const el = node.closest("dialog");
          const first = document.createRange();
          first.setStart(node.firstChild, 0);
          first.setEnd(node.firstChild, 1);
          const bounds = el.getBoundingClientRect();
          const visible = (rect) => rect.top >= bounds.top && rect.bottom <= bounds.bottom;
          return {
            scrollTop: el.scrollTop,
            focus: document.activeElement.textContent,
            startVisible:
              visible(first.getBoundingClientRect()) &&
              visible(el.querySelector("small").getBoundingClientRect()) &&
              visible(el.firstElementChild.getBoundingClientRect()),
            length: node.textContent.length,
          };
        });
        if (!attempt && process.env.SHOTS)
          await page.screenshot({ path: `${process.env.SHOTS}/${entry}-${width}.png` });

        assert.deepEqual(state, { scrollTop: 0, focus: "本轮原话", startVisible: true, length });
        const raw = "2026-12-12T21:20:36.123456789Z";
        const local = await page.evaluate((value) => {
          const d = new Date(value);
          const pad = (n) => String(n).padStart(2, "0");
          return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
        }, raw);
        assert.equal(await dialog.locator("small").innerText(), "消息时间 · " + local);
        await dialog.locator("summary").click();
        assert.ok(await dialog.getByText(raw, { exact: true }).isVisible());
        await dialog.evaluate((el) => (el.scrollTop = el.scrollHeight));
        assert.ok(await dialog.evaluate((el) => el.scrollTop > 0));
        await page.keyboard.press("Escape");
        await dialog.waitFor({ state: "hidden" });
        assert.ok(await trigger.evaluate((el) => el === document.activeElement));
      }
    }
  }
}).catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
