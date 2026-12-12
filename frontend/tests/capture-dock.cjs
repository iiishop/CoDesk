// PW=/path/to/playwright node frontend/tests/capture-dock.cjs
const assert = require("node:assert/strict");
const { withDockPage } = require("./canvas-dock.cjs");

withDockPage(async (page) => {
  // Wrapped navigation reduces the space available to the chat sheet.
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto("http://localhost/capture#/workspace");
  await page.getByLabel("Personal Agent 指令输入").click();
  await page.getByText("全部采纳").waitFor();
  const column = await page.locator(".cd-main-column").boundingBox();
  const head = await page.locator(".cd-dock-sheet-head").boundingBox();
  const bar = await page.locator(".cd-dock-bar").boundingBox();
  assert.ok(head.y >= column.y, "capture header clipped by main column");
  assert.equal(bar.height, 52);
  await page.getByText("暂不沉淀").click();
  await page.getByRole("button", { name: "取消", exact: true }).click();
}).catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
