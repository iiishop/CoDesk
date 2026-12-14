// DEA-763 §12: a click on the veil must not strand keyboard dismissal on body.
const assert = require("node:assert/strict");
const { withDockPage } = require("./canvas-dock.cjs");

withDockPage(
  async (page, completed, size) => {
    await page.setViewportSize({ width: 980, height: 720 });
    const input = page.locator(".cd-dock-input");
    const consent = page.locator(".cd-chat-consent");
    await page.goto("http://localhost/documents?veil#/workspace");
    await input.fill("合成草稿");
    await input.press("Enter");
    await page.getByRole("button", { name: "确认授权并发送" }).waitFor();
    const state = () =>
      page.evaluate(() => ({
        focus: document.activeElement.tagName,
        open: !!document.querySelector(".cd-chat-consent"),
        sent: window.chatRequests.length,
        route: location.hash,
      }));
    assert.ok(
      await consent.evaluate((el) => el.contains(document.activeElement)),
    );
    assert.ok(
      await page.evaluate(() =>
        document.elementFromPoint(10, 155).matches(".cd-layer-veil"),
      ),
    );
    await page.mouse.click(10, 155);
    console.log("after veil click", await state());
    await page.keyboard.press("Escape");
    if (process.env.SHOTS)
      await page.screenshot({ path: process.env.SHOTS + "/veil-escape.png" });
    assert.deepEqual(await state(), {
      focus: "INPUT",
      open: false,
      sent: 0,
      route: "#/workspace",
    });
    assert.ok(await input.evaluate((el) => el === document.activeElement));
    assert.equal(await input.inputValue(), "合成草稿");
    completed.push(`${size()}-immediate`);
  },
  { offline: true },
).catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
