// DEA-763 §11. The model and its signed preview are synthetic. Use the
// existing strict chat validator and canvas history for all state changes.
const assert = require("node:assert/strict");
const { withDockPage } = require("./canvas-dock.cjs");
const routes = [
  ["workspace", ".cd-workbench"],
  ["workitems", ".cd-wi-layout"],
  ...["person", "organization", "project", "topic"].map((kind, i) => [
    "organization?category=" + kind,
    ".cd-org-rail",
    ["人物", "组织", "项目", "主题"][i] + "目录",
  ]),
  ["documents", ".cd-doc-layout"],
  ["canvas", ".cd-canvas-toolbar"],
  ["system", "#system-storage"],
];
async function seed() {
  const canvas = window.canvasClient,
    ws = window.workspace;
  const canvasId = "board",
    title = "合成进展板";
  const heading = {
    id: "heading",
    kind: "text",
    label: "原进展",
    bounds: { x: 10, y: 20, w: 150, h: 40 },
    z: 1,
  };
  await canvas.apply({
    action: "create",
    canvasId,
    title,
    opId: "create",
    baseRevision: 0,
  });
  await canvas.apply({
    action: "edit",
    canvasId,
    opId: "seed",
    baseRevision: 1,
    put: [heading],
  });
  window.writes = [];
  const plan = ws.planChat,
    chat = ws.chat,
    apply = canvas.apply;
  ws.planChat = async (req) => {
    const result = await plan(req);
    window.preview = structuredClone(result.request);
    return result;
  };
  ws.chat = async (req) => ({ ...(await chat(req)), canvas: true });
  let ticket, receipt;
  window.focusRequests = [];
  canvas.previewChatCanvas = async (task, target) => {
    if (task !== window.chatRequests[0].task || target)
      throw Error("unexpected target");
    const approval = {
      task,
      canvasId,
      baseRevision: 2,
      token: "synthetic",
      focus: heading.id,
    };
    const command = {
      action: "edit",
      canvasId,
      baseRevision: 2,
      opId: "change",
      put: [{ ...heading, label: "研发进展" }],
    };
    ticket = { approval, command };
    return structuredClone({
      ...ticket,
      previousTitle: title,
      before: [heading],
      sources: [],
      choices: null,
    });
  };
  canvas.confirmChatCanvas = async (approval) => {
    window.writes.push(structuredClone(approval));
    if (!ticket || JSON.stringify(approval) !== JSON.stringify(ticket.approval))
      throw Error("restricted");
    const { command } = ticket;
    ticket = null;
    const revision = await apply(command);
    receipt = {
      task: approval.task,
      canvasId,
      revision,
      ids: command.put.map((e) => e.id),
    };
    return { canvasId, revision, focus: heading.id };
  };
  // Undo requires a fresh focus resolution against the committed edit.
  canvas.chatCanvasFocus = async (task, id, revision) => {
    window.focusRequests.push([task, id, revision]);
    if (
      !receipt ||
      receipt.task !== task ||
      receipt.canvasId !== id ||
      receipt.revision !== revision ||
      (await canvas.get(id)).canvas.revision !== revision
    )
      throw Error("stale_revision");
    return [...receipt.ids];
  };
  canvas.apply = async (cmd) => {
    window.writes.push(structuredClone(cmd));
    return apply(cmd);
  };
}
withDockPage(
  async (page, completed) => {
    const input = page.locator(".cd-dock-input");
    const btn = (name) => page.getByRole("button", { name, exact: true });
    const question = "把合成进展板的图内标题改为研发进展";
    const verify = async (revision, label) => {
      const { canvas, elements } = await page.evaluate(() =>
        window.canvasClient.get("board"),
      );
      assert.deepEqual(
        [canvas.id, canvas.title, canvas.revision],
        ["board", "合成进展板", revision],
      );
      assert.deepEqual(
        elements.map((e) => [e.id, e.label]),
        [["heading", label]],
      );
    };
    await page.setViewportSize({ width: 1440, height: 900 });
    let baseline;
    for (const [route, selector, category] of routes) {
      await page.goto(
        "http://localhost/documents?entry=" +
          encodeURIComponent(route) +
          "#/" +
          route,
      );
      await page.locator(selector).first().waitFor();
      if (category)
        await page
          .getByRole("heading", { name: category, exact: true })
          .waitFor();
      const entry = new URL(page.url()).hash.slice(2);
      assert.equal(entry, route);
      await page.evaluate(seed);
      await input.fill(question);
      await input.press("Enter");
      const send = btn("确认授权并发送");
      await send.waitFor();
      assert.deepEqual(await page.evaluate(() => window.chatRequests), []);
      await send.click();
      await page.getByText("已回复：" + question).waitFor();
      const { preview, requests } = await page.evaluate(() => ({
        preview: window.preview,
        requests: window.chatRequests,
      }));
      assert.ok(preview, "DEA-763 requires a planChat preview before sending");
      assert.ok(preview.token && preview.task && preview.confirmed === false);
      assert.deepEqual(requests, [{ ...preview, confirmed: true }]);
      const { task, token, ...payload } = preview;
      assert.equal(payload.question, question);
      assert.equal(payload.scope, "private");
      assert.deepEqual(payload.sources, []);
      for (const key of ["page", "references", "chunks", "canvasId"])
        assert.ok(!(key in payload));
      baseline ??= payload;
      assert.deepEqual(payload, baseline);
      // Move the same live conversation before approving the edit, then again before undo.
      await page.evaluate(
        (hash) => (location.hash = hash),
        route === "workitems" ? "#/workspace" : "#/workitems",
      );
      await page
        .locator(route === "workitems" ? ".cd-workbench" : ".cd-wi-layout")
        .waitFor();
      await btn("预览画布改动").click();
      const dialog = page.getByRole("dialog", { name: "画布改动" });
      await dialog.getByText(/合成进展板/).waitFor();
      await dialog.getByText(/原进展.*研发进展/).waitFor();
      await verify(2, "原进展");
      assert.deepEqual(await page.evaluate(() => window.writes), []);
      if (process.env.SHOTS && route === "workspace")
        await page.screenshot({ path: process.env.SHOTS + "/edit.png" });
      await btn("确认写入画布").click();
      await page.getByText(/画布已更新 · v3/).waitFor();
      await verify(3, "研发进展");
      await page.evaluate(() => (location.hash = "#/documents"));
      await page.locator(".cd-doc-layout").waitFor();
      assert.deepEqual(await page.evaluate(() => window.focusRequests), []);
      await btn("撤销元素").click();
      await page.getByText(/已撤销元素改动 · v4/).waitFor();
      await verify(4, "原进展");
      assert.deepEqual(await page.evaluate(() => window.focusRequests), [
        [task, "board", 3],
      ]);
      if (process.env.SHOTS && route === "workspace")
        await page.screenshot({ path: process.env.SHOTS + "/undo.png" });
      const writes = await page.evaluate(() => window.writes);
      assert.equal(writes.length, 2);
      assert.deepEqual(writes[0], {
        task,
        canvasId: "board",
        baseRevision: 2,
        token: "synthetic",
        focus: "heading",
      });
      assert.deepEqual(
        [writes[1].action, writes[1].canvasId, writes[1].baseRevision],
        ["undo", "board", 3],
      );
      assert.equal(await page.evaluate(() => window.chatRequests.length), 1);
      completed.push(entry);
      console.log(route, "1 chat, 1 edit, 1 undo");
    }
    const { observeLabels } = await import("../src/test/agentFrame.mjs");
    for (const [width, height] of [
      [390, 720],
      [640, 450],
    ]) {
      await page.setViewportSize({ width, height });
      await page.goto(
        "http://localhost/documents?roster" + width + "#/workspace",
      );
      await page.locator(".cd-workbench").waitFor();
      await page.evaluate(seed);
      await observeLabels(page);
      await page.evaluate(() => {
        const cv = window.canvasClient;
        const chat = window.workspace.chat;
        window.workspace.chat = async (q) => ({
          ...(await chat(q)),
          text: "画布尚未更改。",
        });
        let receipt;
        cv.chatCanvasReceipt = async (task) => {
          if (!receipt || task !== window.chatRequests[0].task)
            throw Error("restricted");
          return receipt;
        };
        const preview = cv.previewChatCanvas;
        cv.previewChatCanvas = async (...args) => {
          const result = await preview(...args);
          result.command.remove = ["heading"];
          result.command.put = window.roster = [
            {
              id: "org",
              kind: "shape",
              version: 1,
              stencilId: "group",
              label: "西滩花圃",
              bounds: { x: 0, y: 100, w: 980, h: 360 },
              z: 2,
            },
            ...["林晨", "方冬"].map((label, i) => ({
              id: "member" + i,
              kind: "shape",
              version: 1,
              stencilId: "rounded",
              parentId: "org",
              role: i ? "技师" : "主管",
              label,
              bounds: { x: 80 + i * 480, y: 220, w: 320, h: 100 },
              z: 3 + i,
            })),
          ];
          return result;
        };
        const apply = cv.apply;
        cv.confirmChatCanvas = async (a) => {
          window.writes.push(a);
          const revision = await apply({
            action: "edit",
            canvasId: a.canvasId,
            opId: "edit",
            baseRevision: 2,
            remove: ["heading"],
            put: window.roster,
          });
          receipt = {
            canvasId: a.canvasId,
            revision,
            committedRevision: revision,
            state: "committed",
            focusIds: ["org"],
          };
          if (innerWidth === 640) throw Error("lost response");
          return { canvasId: a.canvasId, revision, focus: "org" };
        };
        cv.chatCanvasFocus = async () => window.roster.map((e) => e.id);
      });
      await input.fill("画出西滩花圃的任职");
      await input.press("Enter");
      await btn("确认授权并发送").click();
      const preview = btn("预览画布改动");
      await preview.click();
      const dialog = page.getByRole("dialog", { name: "画布改动" });
      await dialog.waitFor();
      assert.match(
        await dialog.innerText(),
        /西滩花圃：林晨 · 主管、方冬 · 技师/,
      );
      await page.keyboard.press("Escape");
      await preview.press("Enter");
      await btn("取消").click();
      assert.deepEqual(await page.evaluate(() => window.writes), []);
      await preview.click();
      await dialog.waitFor();
      if (process.env.SHOTS)
        await page.screenshot({
          path: process.env.SHOTS + "/preview" + width + ".png",
        });
      await btn("确认写入画布").click();
      if (width === 640) {
        await page.getByText(/写入结果未知/).waitFor();
        await btn("核对写入结果").click();
      }
      const locate = btn("打开并定位");
      await locate.waitFor();
      assert.equal(await page.getByText("画布尚未更改。").count(), 0);
      assert.equal(
        await page.evaluate(() => window.writes.filter((w) => w.token).length),
        1,
      );
      assert.ok(await locate.evaluate((b) => b === document.activeElement));
      await locate.click();
      await page.waitForFunction(() =>
        window.labels.some((g) => g.text === "西滩花圃"),
      );
      const glyphs = await page.evaluate(() => window.labels);
      const group = glyphs.find((g) => g.text === "西滩花圃");
      assert.ok(group.size >= 12, JSON.stringify(glyphs));
      for (const name of ["林晨", "方冬"])
        assert.ok(
          glyphs.some((g) => g.text.includes(name) && g.top > group.bottom),
        );
      for (const role of ["主管", "技师"])
        assert.ok(
          glyphs.some((g) => g.text.includes(role)),
          JSON.stringify(glyphs),
        );
      if (process.env.SHOTS)
        await page.screenshot({
          path: process.env.SHOTS + "/board" + width + ".png",
        });
      completed.push("roster-" + width);
    }
  },
  { offline: true },
).catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
