const { chromium } = require(process.env.PW || "playwright");
const assert = require("node:assert/strict");
const { mkdtemp, rm } = require("node:fs/promises");
const { join } = require("node:path");
const { tmpdir } = require("node:os");

const { finishBrowser } = require("./scenarios.js");

async function check() {
  const completed = [];
  const { build } = await import("vite");
  const outDir = await mkdtemp(join(tmpdir(), "codesk-editor-"));
  const browser = await chromium.launch();
  const screenshot = (name) =>
    process.env.EVIDENCE &&
    page.screenshot({ path: join(process.env.EVIDENCE, name + ".png") });
  let page;
  try {
    await build({
      build: { outDir, rollupOptions: { input: "tests/editor.html" } },
    });
    page = await browser.newPage({
      viewport: { width: 1024, height: 850 },
      offline: true,
    });
    page.setDefaultTimeout(5000);
    const external = [],
      errors = [],
      edits = [];
    page.on("pageerror", (err) => {
      console.log(err.stack);
      errors.push(err.message);
    });
    page.on("console", (msg) => {
      if (msg.text().startsWith("draft ")) edits.push(msg.text().slice(6));
      else console.log(msg.text().slice(0, 200));
    });
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== "https://local.invalid") {
        external.push(url.href);
        return route.abort();
      }
      return route.fulfill({ path: join(outDir, url.pathname) });
    });
    await page.goto("https://local.invalid/tests/editor.html");
    assert.equal(await page.evaluate(() => navigator.onLine), false);
    const click = (name) =>
      page.getByRole("button", { name, exact: true }).click();
    await page.locator(".cd-diagram img").waitFor();
    await page.waitForFunction(() =>
      [...document.querySelectorAll("img[src]")].every(
        (image) => image.naturalWidth,
      ),
    );
    await click("源码");
    await click("排版编辑");
    await page.locator(".cd-diagram img").waitFor();
    assert.deepEqual(edits, []);
    completed.push("toggle");
    await page.getByRole("checkbox").check();
    assert.match(edits.at(-1), /- \[x\]/);
    completed.push("task");
    await screenshot("rich");
    await click("源码");
    await screenshot("source");
    await click("排版编辑");
    await page.locator("td").first().click();
    await page.keyboard.press("End");
    await page.keyboard.insertText("编辑");
    await click("加行");
    await click("加列");
    assert.equal(await page.locator("tr").count(), 3);
    assert.equal(await page.locator("th").count(), 3);
    completed.push("grow");
    await page.locator("td").nth(4).click();
    await click("删列");
    await click("删行");
    await click("源码");
    await click("排版编辑");
    assert.equal(await page.locator("td").count(), 2);
    assert.equal(
      await page.locator("td").first().textContent(),
      "中文  空格 | 示例编辑",
    );
    assert.equal(await page.locator("td code").textContent(), "a|b");
    completed.push("shrink-roundtrip");
    await page.locator(".cd-diagram img").click();
    await page.keyboard.press("End");
    await page.keyboard.insertText(" [");
    await page.locator("h1").click();
    await page
      .locator(".cd-diagram")
      .filter({ hasText: /第.*行/ })
      .waitFor();
    await screenshot("error");
    completed.push("diagram-error");
    await click("插入表格");
    assert.equal(await page.locator("table").count(), 2);
    completed.push("insert");
    await click("源码");
    await page.locator(".cm-content").click();
    await page.keyboard.press("Control+End");
    await page.keyboard.insertText("回写");
    await click("排版编辑");
    await page.getByText("回写").waitFor();
    assert.equal(await page.locator("table").count(), 2);
    completed.push("source-write");
    assert.deepEqual(errors, []);
    assert.deepEqual(external, []);
    console.log(
      browser.version(),
      "offline, external requests",
      external.length,
    );
  } finally {
    await browser.close();
    await rm(outDir, { recursive: true, force: true });
  }
  finishBrowser(completed);
}

check().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
