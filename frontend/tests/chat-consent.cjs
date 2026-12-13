// Reuse the isolated browser harness. All model calls are synthetic.
const assert = require("node:assert/strict");
const { withDockPage } = require("./canvas-dock.cjs");

withDockPage(async (page) => {
  const button = (name) => page.getByRole("button", { name, exact: true });
  const input = page.getByLabel("Personal Agent 指令输入");
  const send = button("确认授权并发送");
  const shot = async (name) => {
    if (process.env.SHOTS)
      await page.screenshot({ path: process.env.SHOTS + "/" + name + ".png" });
  };
  await page.setViewportSize({ width: 820, height: 720 });
  await page.goto("http://localhost/documents#/organization");
  await input.fill("核对这段记录 @评审纪要");
  await input.press("End");
  await page.getByRole("option", { name: /评审纪要/ }).click();
  await input.press("Enter");
  await page.getByText("请为每份引用的文档选择具体段落。").waitFor();
  assert.equal(await send.count(), 0);
  const choice = page.getByRole("checkbox", { name: /评审纪要 · 段落 1/ });
  await choice.check();
  await send.waitFor();
  await shot("paragraph");
  assert.deepEqual(await page.evaluate(() => window.chatRequests), []);
  await send.click();
  await page.getByText("已回复：核对这段记录").waitFor();
  await input.fill("再问一句");
  await input.press("Enter");
  await send.waitFor();
  await page.evaluate(() =>
    window.dispatchEvent(new Event("codesk:access-changed")),
  );
  await send.waitFor({ state: "detached" });
  assert.equal(await input.inputValue(), "再问一句");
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
}).catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
