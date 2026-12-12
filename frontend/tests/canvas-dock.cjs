// Run after npm ci with PW pointing to a local Playwright installation:
// PW=/path/to/playwright node frontend/tests/canvas-dock.cjs
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { build } = require("esbuild");
const { chromium } = require(process.env.PW || "playwright");

async function run() {
  const src = path.resolve(__dirname, "../src");
  const styles = fs
    .readFileSync(path.join(src, "main.tsx"), "utf8")
    .split("\n")
    .filter((line) => line.includes(".css"))
    .join("\n");
  const { outputFiles } = await build({
    stdin: {
      resolveDir: src,
      loader: "tsx",
      contents: `
      ${styles}
      import { createRoot } from "react-dom/client";
      import { App } from "./App";
      import { createMockCanvasClient } from "./test/mockCanvasClient";
      import { createMockWorkspaceClient } from "./test/mockWorkspaceClient";
      import { createDefaultDesktopStatus, createStrictMockDesktopClient } from "./test/mockDesktopClient";
      import { createMockEventClient } from "./test/mockEventClient";

      const modelStatus = { state: "ready", provider: "openai-compatible", model: "test",
        baseUrl: "https://example.invalid", supportsVision: true, hasKey: true };
      const { client: canvasClient } = createMockCanvasClient({ agent: modelStatus });
      const { client: workspaceClient } = createMockWorkspaceClient({ modelStatus });
      window.intents = [];
      const prepare = canvasClient.prepare;
      canvasClient.prepare = req => { window.intents.push(req.intent); return prepare(req); };
      const read = workspaceClient.getChatHistory;
      let fail = location.search === "?warning";
      workspaceClient.getChatHistory = async () => {
        if (!fail) return read();
        fail = false;
        throw Error("busy");
      };
      const desktop = createStrictMockDesktopClient(createDefaultDesktopStatus({
        os: "linux", architecture: "amd64",
      }));
      createRoot(document.getElementById("root")).render(
        <App client={desktop.client} workspaceClient={workspaceClient}
          canvasClient={canvasClient} eventClient={createMockEventClient().client} />
      );
    `,
    },
    bundle: true,
    write: false,
    outdir: "out",
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: [
      {
        name: "mock-functions",
        setup(b) {
          b.onResolve({ filter: /^vitest$/ }, () => ({ path: "vi", namespace: "mock" }));
          b.onLoad({ filter: /.*/, namespace: "mock" }, () => ({
            contents: "export const vi = { fn: f => f }",
          }));
        },
      },
    ],
  });

  const browser = await chromium.launch();
  const failures = [];
  try {
    const page = await browser.newPage({ reducedMotion: "reduce" });
    page.setDefaultTimeout(5000);
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.hostname !== "localhost") return route.abort();
      if (url.pathname.startsWith("/wails"))
        return route.fulfill({ contentType: "application/javascript", body: "" });
      const file = outputFiles.find((f) => path.basename(f.path) === url.pathname.slice(1));
      return file
        ? route.fulfill({
            body: file.text,
            contentType: file.path.endsWith(".css") ? "text/css" : "application/javascript",
          })
        : route.fulfill({
            contentType: "text/html",
            body: '<meta charset="utf-8"><link rel="stylesheet" href="/stdin.css"><div id="root"></div><script type="module" src="/stdin.js"></script>',
          });
    });
    for (const [width, height, warning] of [
      [744, 660, false],
      [768, 656, true],
      [1000, 680, false],
      [1440, 900, false],
    ]) {
      await page.setViewportSize({ width, height });
      for (const collapsed of [false, true]) {
        await page.goto(
          `http://localhost/${width}-${collapsed}${warning ? "?warning" : ""}#/canvas`,
        );
        const widget = page.getByRole("button", { name: "生成联动控件", exact: true });
        await widget.waitFor();
        if ((await page.locator(".cd-sidebar--collapsed").count()) !== Number(collapsed)) {
          await page.locator(".cd-sidebar-toggle").click();
        }
        await page.waitForFunction(
          (w) => document.querySelector(".cd-sidebar").offsetWidth === w,
          collapsed ? 64 : 240,
        );
        await page.mouse.move(0, 0);
        await page.evaluate(() => document.fonts.ready);
        const lasso = page.getByRole("button", { name: "圈选提问 (Q)" });
        const tool = await page.locator(".cd-canvas-toolbar").boundingBox();
        const bar = await page.locator(".cd-dock-bar").boundingBox();
        const send = await page.getByRole("button", { name: "发送对话" }).boundingBox();
        const chip = await widget.boundingBox();
        if (warning) await page.getByRole("alert").waitFor();
        const alert = warning ? await page.getByRole("alert").boundingBox() : null;
        const name = `${width}-${collapsed ? "collapsed" : "expanded"}`;
        if (process.env.SHOTS)
          await page.screenshot({ path: path.join(process.env.SHOTS, name + ".png") });
        const box = await lasso.boundingBox();
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        const pressed = await lasso.getAttribute("aria-pressed");
        const intents = await page.evaluate(() => window.intents);
        console.log(JSON.stringify({ name, tool, bar, send, chip, alert, pressed, intents }));
        for (const row of [chip, alert].filter(Boolean)) {
          if (row.x < tool.x + tool.width + 8) failures.push(name + " toolbar clearance");
        }
        if (bar.y - chip.y - chip.height !== 6) failures.push(name + " chip gap");
        if (send.x + send.width > bar.x + bar.width) failures.push(name + " send overflow");
        if (pressed !== "true" || intents.length) failures.push(name + " lasso");
        if (warning && pressed === "true") {
          await page.getByRole("button", { name: "重试同步" }).click();
          await page.getByRole("alert").waitFor({ state: "hidden" });
        }
      }
    }
    assert.deepEqual(failures, []);
  } finally {
    await browser.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
