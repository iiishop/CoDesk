// Run from frontend after npm ci and npx playwright install chromium.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { build } = require("esbuild");
const { required, verifyScenarios, finishBrowser } = require("./scenarios.js");
const { chromium } = require(process.env.PW || "playwright");

const draft = "请总结当前画布";
const selectionDraft = "请总结这块选区";
const longTitle = "跨团队产品研发协作与季度交付计划复盘画布";

async function checkDraft(page, name, failures, selection = false) {
  const metrics = await page.locator(".cd-dock-bar").evaluate((bar) => {
    const input = bar.querySelector("input");
    const style = getComputedStyle(input);
    // Text inputs differ across Chromium versions on whether clientWidth includes padding.
    const inputWidth = input.getBoundingClientRect().width;
    const padding = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
    const border = parseFloat(style.borderLeftWidth) + parseFloat(style.borderRightWidth);
    const ctx = document.createElement("canvas").getContext("2d");
    ctx.font = style.font;
    const bounds = bar.getBoundingClientRect();
    const pill = bar.querySelector(".cd-dock-context-pill");
    const buttons = [...bar.querySelectorAll("button")].map((button) => {
      const r = button.getBoundingClientRect();
      const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
      return (
        !button.disabled &&
        button.contains(hit) &&
        r.left >= bounds.left &&
        r.right <= bounds.right &&
        r.top >= bounds.top &&
        r.bottom <= bounds.bottom
      );
    });
    return {
      value: input.value,
      font: style.fontSize,
      textWidth: ctx.measureText(input.value).width,
      inputWidth, padding, border, clientWidth: input.clientWidth,
      contentWidth: inputWidth - border - padding,
      overflow: input.scrollWidth - input.clientWidth,
      scrollLeft: input.scrollLeft,
      barWidth: bounds.width,
      pillWidth: pill.offsetWidth,
      label: pill.innerText.trim(),
      title: pill.title,
      buttons,
    };
  });
  console.log(JSON.stringify({ name, ...metrics }));
  if (process.env.SHOTS)
    await page.screenshot({ path: path.join(process.env.SHOTS, name + ".png") });
  if (metrics.font !== "14px" || metrics.barWidth !== (name.endsWith("-collapsed") ? 496 : 320))
    failures.push(name + " font or bar size");
  if (
    metrics.value !== (selection ? selectionDraft : draft) ||
    metrics.textWidth <= 0 ||
    metrics.contentWidth < metrics.textWidth ||
    metrics.scrollLeft ||
    metrics.overflow > 0
  )
    failures.push(name + " draft clipped or lost");
  if (metrics.buttons.length !== 3 || !metrics.buttons.every(Boolean))
    failures.push(name + " button hit");
  if (selection) {
    if (!metrics.title.includes("画布选区 · 画布空白处") || metrics.label !== "画布选区")
      failures.push(name + " selection scope");
  } else if (metrics.title || metrics.label !== "询问画布") {
    failures.push(name + " expected global chat with explicit canvas action");
  }
}

async function checkNarrowCanvas(page, failures, completed, size) {
  await page.setViewportSize({ width: 640, height: 660 });
  const input = page.getByLabel("Personal Agent 指令输入");
  for (const prefix of ["draft", "long"]) {
    await page.goto("http://localhost/" + prefix + "#/canvas");
    await page.getByRole("button", { name: "生成联动控件", exact: true }).waitFor();
    await page.evaluate(() => document.fonts.ready);
    await input.fill(draft);
    for (const state of ["expanded", "collapsed", "reopened"]) {
      const collapsed = state === "collapsed";
      if ((await page.locator(".cd-sidebar--collapsed").count()) !== Number(collapsed)) {
        await page.locator(".cd-sidebar-toggle").click();
        await page.mouse.move(0, 0);
      }
      await page.waitForFunction(
        (w) => document.querySelector(".cd-sidebar").offsetWidth === w,
        collapsed ? 64 : 240,
      );
      await input.focus();
      await input.press("End");
      await checkDraft(page, prefix + "-" + state, failures);
      completed.push(`${size()}-${prefix}-${state}`);
    }
  }
  await selectRegion(page);
  const detach = page.locator(".cd-dock-context-detach");
  await page.locator('.cd-dock-context-detach[aria-label="取消画布选区"]').waitFor();
  // The explicit canvas action has its own input, independent of the global draft.
  assert.equal(await input.inputValue(), "");
  await input.fill(selectionDraft);
  await checkDraft(page, "selection-expanded", failures, true);
  const scope = page.getByRole("region", { name: "画布选区上下文" });
  const toolbar = await page.locator(".cd-canvas-toolbar").boundingBox();
  if (
    (await scope.boundingBox()).x < toolbar.x + toolbar.width + 8 ||
    (await scope.evaluate((el) => el.scrollWidth > el.clientWidth))
  )
    failures.push("selection toolbar clearance or overflow");
  const selectionIntents = await page.evaluate(() => window.intents);
  assert.deepEqual(selectionIntents, ["annotate"]);
  completed.push(`${size()}-selection`);
  await detach.click();
  await page.getByRole("button", { name: "询问画布", exact: true }).waitFor();
  assert.equal(await detach.count(), 0);
  assert.equal(await scope.count(), 0);
  assert.equal(await input.inputValue(), draft);
  await checkDraft(page, "selection-cancelled", failures);
  completed.push(`${size()}-detach`);

  await page.getByRole("button", { name: "发送对话" }).click();
  const consent = page.getByRole("dialog", { name: "确认远端模型与检索范围授权" });
  await consent.locator("div").filter({ hasText: /^授权范围：仅本次提问$/ }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.chatRequests), []);
  await consent.getByRole("button", { name: "确认授权并发送" }).click();
  await page.waitForFunction(() => document.querySelector(".cd-dock-input").value === "");
  const requests = await page.evaluate(() => window.chatRequests);
  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.equal(request.question, draft);
  assert.equal(request.scope, "private");
  assert.deepEqual(request.sources, []);
  assert.ok(request.token && request.version && request.channel && request.sessionId);
  assert.ok(!Object.hasOwn(request, "page"));
  assert.deepEqual(request.references ?? [], []);
  assert.deepEqual(await page.evaluate(() => window.intents), selectionIntents);
  completed.push(`${size()}-send`);
}

async function selectRegion(page, x = 360, y = 205) {
  await page.getByRole("button", { name: "圈选提问 (Q)" }).click();
  await page.mouse.move(x, y);
  await page.mouse.down();
  for (const [dx, dy] of [[205, 0], [205, 145], [0, 145], [0, 0]])
    await page.mouse.move(x + dx, y + dy, { steps: 8 });
  await page.mouse.up();
}

async function checkRestrictedAsk(page, completed) {
  await page.setViewportSize({ width: 1280, height: 720 });
  const button = name => page.getByRole("button", { name, exact: true });
  const input = page.getByLabel("Personal Agent 指令输入");
  const question = "请补上青禾人员";
  for (const scenario of ["whole", "selection", "crop", "supplement", "stale", "prepare"]) {
    await page.goto("http://localhost/documents?" + scenario + "#/canvas");
    await button("询问画布").waitFor();
    await page.evaluate(scenario => {
      window.asks = 0;
      if (scenario === "prepare")
        window.canvasClient.prepare = async () => { throw Error("restricted"); };
      window.canvasClient.ask = async req => {
        window.asks++;
        if (!req.confirmed) throw Error("missing consent");
        throw Error(scenario === "stale" ? "stale_revision" : "restricted");
      };
    }, scenario);
    const selected = scenario === "selection";
    const crop = scenario === "crop" || scenario === "supplement";
    if (crop) {
      const png = await page.evaluate(() => {
        const canvas = document.createElement("canvas");
        canvas.width = 400;
        canvas.height = 300;
        canvas.getContext("2d").fillRect(0, 0, 400, 300);
        return canvas.toDataURL().split(",")[1];
      });
      await page.getByLabel("导入本地图片").setInputFiles({
        name: "private-crop.png", mimeType: "image/png", buffer: Buffer.from(png, "base64"),
      });
      await page.locator(".cd-canvas-image-bar").waitFor();
      const stage = await page.locator(".cd-canvas-stage").boundingBox();
      await selectRegion(page, stage.x + stage.width / 2 - 100, stage.y + stage.height / 2 - 70);
      await button("取消画布选区").waitFor();
    } else if (selected) {
      await input.fill(draft);
      await selectRegion(page);
      await button("取消画布选区").waitFor();
    } else await button("询问画布").click();
    await input.fill(question);
    await button("发送对话").click();
    await button("确认画布授权").click();
    if (scenario === "crop") await button("确认发送裁片").click();
    if (scenario === "supplement") {
      await page.getByLabel("补充文字说明").fill("仅供选区的补充");
      await button("仅发送文字提问").click();
    }
    const unavailable = page.getByText(/画布专用提问不可用.*普通对话/).first();
    if (scenario === "stale" || scenario === "prepare") {
      await page.getByText(scenario === "stale" ? /来源或记录已发生变更/ : /授权不可用或已过期/).waitFor();
      await button("重试").waitFor();
      assert.equal(await unavailable.count(), 0);
    } else {
      await unavailable.waitFor();
      assert.equal(await button("重试").count(), 0);
      if (process.env.SHOTS)
        await page.screenshot({ path: path.join(process.env.SHOTS, "ask-" + scenario + ".png") });
    }
    assert.equal(await input.inputValue(), question);
    assert.deepEqual(await page.evaluate(() => [window.asks, window.chatRequests]), [scenario === "prepare" ? 0 : 1, []]);
    if (scenario === "whole" || selected || crop) {
      await button(scenario === "whole" ? "取消整张画布操作" : "取消画布选区").click();
      await button("询问画布").waitFor();
      assert.ok(await input.evaluate(el => el === document.activeElement));
      assert.equal(await input.inputValue(), selected ? draft : question);
      if (selected) await input.fill(question);
      await button("发送对话").click();
      await button("确认授权并发送").waitFor();
      assert.deepEqual(await page.evaluate(() => window.chatRequests), []);
      await button("确认授权并发送").click();
      await page.waitForFunction(() => document.querySelector(".cd-dock-input").value === "");
      const [asks, requests] = await page.evaluate(() => [window.asks, window.chatRequests]);
      assert.equal(asks, 1);
      assert.equal(requests.length, 1);
      assert.equal(requests[0].question, question);
      assert.deepEqual(requests[0].sources, []);
      assert.deepEqual(requests[0].references ?? [], []);
      assert.ok(!Object.hasOwn(requests[0], "page"));
      assert.doesNotMatch(JSON.stringify(requests), /仅供选区的补充|private-crop|data:image|cropDigest|ticketId|canvasId/);
    }
    completed.push("ask-" + scenario);
  }
}

async function withDockPage(check, { offline = false, external = [] } = {}) {
  const completed = [];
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
      if (location.search === "?supplement") modelStatus.supportsVision = false;
      if (location.search === "?unconfigured")
        Object.assign(modelStatus, {state:"needs_model", hasKey:false, model:""});
      import { sample, sampleImage } from "../tests/editorSample";
      import { emptyProfile } from "./test/profileFixture";
      const documents = location.pathname === "/documents";
      const delayed = location.search === "?delayed";
      const capture = location.pathname === "/capture";
      const conflict = location.pathname === "/conflict";
      const length = Number(new URLSearchParams(location.search).get("length"));
      const quote = length
        ? ("我在 12 月初和迦智的 CTO 孙逸超完成了一场面试，岗位为 CTO 助理。" +
           "我们聊了岗位职责和团队协作方式，也讨论了入职后需要了解的业务流程。".repeat(60)).slice(0, length)
        : "面试";
      const { client: workspaceClient, documents: liveDocuments } = createMockWorkspaceClient({
        modelStatus,
        ...(documents && { entities:[{...emptyProfile(),name:"林晨",kind:"person",aliases:[],redirectTo:"",ref:{kind:"entity",id:"demo",revision:1}}],documents: [
          {ref:{kind:"document",id:"report",revision:1},title:"研发周报",markdown:sample,recordedAt:"2026-12-12T12:00:00Z"},
          {ref:{kind:"document",id:"review",revision:1},title:"评审纪要",markdown:"# 评审纪要",recordedAt:"2026-12-11T12:00:00Z"},
          ...(delayed || location.search === "?ready" ? Array.from({length:9}, (_,i) => ({
            ref:{kind:"document",id:"extra-"+i,revision:1},title:"合成文档"+i,markdown:"记录"+i,recordedAt:"2026-12-10T12:00:00Z"
          })) : [])
        ] }),
        ...(conflict && { batches: [{batchId:"plan",task:"review",state:"pending",rev:1,digest:"pending",skipped:[],
          citations:{old:{section:"Q4DeliveryPlan".repeat(4)+".txt",body:"原文"}},
          items:[{id:"date",kind:"knowledge_record",title:"Q4DeliveryPlan".repeat(6),body:"周四",
            before:{id:"old",title:"交付",rev:1,values:{日期:{layer:"fact",text:"周三",chunkId:"old"}}}}]}] }),
        ...(capture && {
          chatHistory: {sessionId:"local", messages:[{id:"reply",sender:"assistant",text:"已整理",task:"note"}]},
          batches: [{batchId:"batch",task:"note",state:"pending",rev:3,digest:"pending",skipped:[],
            items:[{id:"src",kind:"exchange",title:"面试交流",body:quote,context:"12 月初",source:{
              body:quote,chunkId:"chat:1",quoteHash:"hash",section:"2026-12-12T21:20:36.123456789Z",
              doc:"local",rev:1,start:0,end:new TextEncoder().encode(quote).length,score:0
            }}]}],
        }),
      });
      const { client: canvasClient } = createMockCanvasClient({ agent: modelStatus, documents: liveDocuments });
      if (location.pathname === "/long") {
        const apply = canvasClient.apply;
        canvasClient.apply = cmd => apply(cmd.action === "create" ? { ...cmd, title: "${longTitle}" } : cmd);
      }
      if (documents) {
        workspaceClient.readDocumentImage = async path => {
          if (path !== "assets/" + "a".repeat(64) + ".png") throw Error("unknown asset");
          return sampleImage();
        };
        window.workspace = workspaceClient;
      }
      if (delayed) {
        const config = workspaceClient.getModelConfig;
        const gate = new Promise(resolve => { window.releaseConfig = resolve; });
        workspaceClient.getModelConfig = async () => { await gate; return config(); };
      }
      window.chatRequests = [];
      const chat = workspaceClient.chat;
      workspaceClient.chat = req => {
        window.chatRequests.push(structuredClone(req));
        return chat(req);
      };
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
        os: "linux", architecture: "amd64", version: "${fs.readFileSync(path.join(src, "..", "..", "VERSION"), "utf8").trim()}",
      }));
      const eventMock = createMockEventClient();
      if (documents) {
        window.eventMock = eventMock;
        window.canvasClient = canvasClient;
      }
      createRoot(document.getElementById("root")).render(
        <App client={desktop.client} workspaceClient={workspaceClient}
          canvasClient={canvasClient} eventClient={eventMock.client} />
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
          b.onLoad({ filter: /mermaid\.min\.js$/ }, ({path}) => ({
            contents: fs.readFileSync(path, "utf8"), loader: "text",
          }));
          b.onResolve({ filter: /^vitest$/ }, () => ({ path: "vi", namespace: "mock" }));
          b.onLoad({ filter: /.*/, namespace: "mock" }, () => ({
            contents: "export const vi = { fn: f => f }",
          }));
        },
      },
    ],
  });

  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ offline, reducedMotion: "reduce" });
    page.setDefaultTimeout(5000);
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== "http://localhost") {
        external.push(url.href);
        return route.abort();
      }
      if (url.pathname === "/codesk.png")
        return route.fulfill({ path: path.resolve(__dirname, "../public/codesk.png") });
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
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await check(page, completed, () => {
      const { width, height } = page.viewportSize();
      return width + "x" + height;
    });
    assert.deepEqual(errors, []);
    assert.deepEqual(external, []);
  } finally {
    await browser.close();
  }
  finishBrowser(completed);
}

module.exports = { withDockPage };

function checkReceiptGate() {
  const listeners = process.listeners("exit");
  function reject(id, actual) {
    assert.throws(() => finishBrowser(actual, id), assert.AssertionError);
    assert.deepEqual(process.listeners("exit"), listeners);
  }
  reject("unregistered", []);
  reject("unregistered", ["unexpected"]);
  for (const [id, cases] of Object.entries(required)) {
    verifyScenarios(cases, [...cases].reverse());
    reject(id, []);
    reject(id, cases.slice(1));
    reject(id, [...cases.slice(1), "unexpected"]);
    if (cases.length > 1) reject(id, [...cases.slice(1), cases[1]]);
    reject(id, [...cases, cases[0]]);
    reject(id, [...cases, "unexpected"]);
  }
  reject("chat-routes", required["chat-routes"].slice(0, 1));
  reject("chat-recovery", required["chat-recovery"].slice(0, 2));
  reject("layers", required.layers.map(id => id.replace("320x360", "420x720")));
  reject("capture-dock", required["capture-dock"].filter(id => !/dock|inbox/.test(id)));
  reject("agentViewport", ["320x568-consent-2x"]);
  reject("canvas-dock", required["canvas-dock"].filter(id => id.startsWith("640x660-")));
}

if (require.main === module) withDockPage(async (page, completed, size) => {
    checkReceiptGate();
    const failures = [];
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
          completed.push(`${size()}-retry-${collapsed ? "collapsed" : "expanded"}`);
        }
        completed.push(`${size()}${alert ? "-warning" : ""}-${collapsed ? "collapsed" : "expanded"}`);
      }
    }
    await checkNarrowCanvas(page, failures, completed, size);
    await checkRestrictedAsk(page, completed);
    assert.deepEqual(failures, []);
}).catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
