// DEA-747 Iris doc0/doc3 Go responses, with synthetic tokens and model.
const { withDockPage } = require("./canvas-dock.cjs");
const assert = require("node:assert/strict");
const path = require("node:path");
const fixture = require("./duplicate-documents.json");
const model = "workspace-model · https://staging.example.invalid/workspace/v1";
withDockPage(async (page, completed, size) => {
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.setDefaultTimeout(4000);
  await page.goto("http://localhost/documents#/workspace");
  const dialog = page.locator("dialog.access");
  const click = (name) =>
    page.getByRole("button", { name, exact: true }).click();
  const box = (name) => dialog.getByRole("checkbox", { name });
  await page.getByRole("button", { name: "知悉范围", exact: true }).waitFor();
  // Iris original.json and copied.json. Choose by raw Ref, then verify both
  // what the owner sees and what the host receives, including reversed order.
  const copied = require("./copied-title.json");
  for (const [width, height] of [
    [1440, 900],
    [390, 844],
  ]) {
    await page.setViewportSize({ width, height });
    const items = [...copied.catalog.items];
    if (width === 390) {
      items.reverse();
      // A ninth item enables the catalog search control.
      items.push({
        label: "其他",
        ref: { kind: "entity", id: "other", revision: 1 },
        selectable: false,
      });
    }
    await page.evaluate(
      ({ catalog, cases }) => {
        Object.assign(window.workspace.disclosure, {
          AccessCatalog: async () => structuredClone(catalog),
          PreviewAccess: async (draft) => {
            window.draft = draft;
            const result = cases.find(
              (c) => c.changes[0].ref.id === draft.bindings[0].ref.id,
            );
            return { changes: result.changes, token: "preview" };
          },
        });
      },
      { catalog: { ...copied.catalog, items }, cases: copied.cases },
    );
    for (const { draft } of copied.cases) {
      const { ref } = draft.bindings[0];
      const tag = ref.id.slice(0, 6);
      const expected =
        items.find((i) => i.ref.id === ref.id && !i.ref.part).label +
        " · #" +
        tag;
      await click("知悉范围");
      await click("单项例外");
      const picker = dialog.getByLabel("选择内容");
      await picker.selectOption(
        JSON.stringify([ref.kind, ref.id, ref.revision, ""]),
      );
      await dialog.getByLabel("单项知悉人").selectOption("fixed");
      await dialog.getByLabel("AI 处理许可").selectOption("local");
      const name = expected + " · 文档";
      assert.equal(
        await picker.getByRole("option", { name, exact: true }).count(),
        1,
      );
      assert.equal(await picker.locator("option:checked").innerText(), name);
      assert.ok(
        await dialog.locator("small").filter({ hasText: name }).isVisible(),
      );
      await click("预览授权变化");
      await dialog.getByText("待确认").waitFor();
      await dialog.locator(".access-diff strong").scrollIntoViewIfNeeded();
      const sent = await page.evaluate(() => window.draft.bindings);
      assert.deepEqual(
        sent.map(({ ref, override, ai }) => ({ ref, override, ai })),
        [{ ref, override: [], ai: "local" }],
      );
      assert.equal(
        (await dialog.locator(".access-diff strong").innerText()).split(
          "\n",
        )[0],
        expected,
      );
      console.log(width, name, sent);
      await click("关闭");
      completed.push(`${size()}-${tag}-override`);
      await click("知悉范围");
      await click("历史资料");
      if (width === 390)
        await dialog.getByLabel("筛选适用内容").fill("#RCGPEW");
      assert.equal(
        await dialog
          .getByRole("checkbox", {
            name: expected + " 文档 不改绑定",
            exact: true,
          })
          .count(),
        1,
      );
      await click("关闭");
      completed.push(`${size()}-${tag}-history`);
    }
  }
  await page.evaluate(
    ({ catalog, previews, model }) => {
      catalog.draft.version = "v1";
      Object.assign(catalog, { channel: "test", model });
      let report;
      Object.assign(window.workspace.disclosure, {
        AccessCatalog: async () => structuredClone(catalog),
        PreviewAccess: async (draft) => {
          window.draft = draft;
          const changes = previews.find(
            (rows) => rows[0].ref.id === draft.bindings[0].ref.id,
          );
          return { token: "preview", changes };
        },
        GenerateReport: async (request) => {
          window.request = request;
          report = {
            token: "report",
            sources: request.refs,
            body: "合成正文",
            audience: request.audience,
          };
          return report;
        },
        ViewReport: async () => report,
      });
    },
    { ...fixture, model },
  );
  for (const [width, height] of [
    [1440, 900],
    [390, 844],
  ]) {
    await page.setViewportSize({ width, height });
    for (const [index, rows] of fixture.previews.entries()) {
      const [doc, part] = rows.map((r) => r.ref);
      const tag = doc.id.slice(0, 6);
      const shot = async (name) => {
        await page.mouse.move(0, 0);
        assert.ok(
          await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
        );
        if (process.env.SHOTS)
          await page.screenshot({
            path: path.join(
              process.env.SHOTS,
              [width, tag, name].join("-") + ".png",
            ),
          });
      };
      await click("知悉范围");
      await click("单项例外");
      const picker = dialog.getByLabel("选择内容");
      await picker.selectOption({ index: index * 3 + 1 });
      await dialog.getByLabel("单项知悉人").selectOption("fixed");
      await box(/^甲/).check();
      await picker.scrollIntoViewIfNeeded();
      await shot("selected");
      const label = await picker.locator("option:checked").innerText();
      const optionCount = await picker
        .getByRole("option", {
          name: new RegExp("纪要 · #" + tag + " · 文档$"),
        })
        .count();
      const selected = await dialog.locator("small").allTextContents();
      await click("预览授权变化");
      await dialog.getByText("待确认").waitFor();
      await shot("preview");
      const draft = await page.evaluate(() => window.draft);
      console.log(width, label, draft.bindings[0].ref);
      assert.deepEqual(
        draft.bindings.map((b) => b.ref),
        [doc],
      );
      assert.deepEqual(draft.bindings[0].override, ["a"]);
      assert.ok(label.includes(tag));
      assert.equal(optionCount, 1);
      assert.ok(selected.some((s) => s.includes(tag) && s.includes("纪要")));
      const diff = dialog.locator(".access-diff strong");
      assert.equal(await diff.count(), 3);
      for (const [n, { ref }] of rows.entries()) {
        const text = await diff.nth(n).innerText();
        assert.ok(text.includes(tag));
        if (ref.part)
          assert.ok(
            text.includes("段落 " + ref.part) && text.includes("继承变化"),
          );
        completed.push(`${size()}-${tag}-${ref.part || "document"}`);
      }
      await click("关闭");
      await click("知悉范围");
      await click("历史资料");
      await dialog.getByLabel("范围名称").fill("审阅");
      await box(/^甲 固定人员/).check();
      await dialog.getByLabel("筛选适用内容").fill("纪要");
      await box(new RegExp("纪要.*" + tag + " 文档 ")).check();
      await dialog
        .getByLabel("筛选适用内容")
        .evaluate((el) => el.scrollIntoView({ block: "center" }));
      await shot("history");
      await click("预览授权变化");
      await dialog.getByText("待确认").waitFor();
      assert.deepEqual(
        await page.evaluate(() => window.draft.bindings.map((b) => b.ref)),
        [doc],
      );
      await click("关闭");
      completed.push(`${size()}-${tag}-history`);
      await click("准备报告");
      await box(new RegExp("纪要 · 段落 1.*" + tag)).check();
      await shot("materials");
      await dialog
        .locator("small")
        .filter({ hasText: model })
        .scrollIntoViewIfNeeded();
      const measured = await dialog
        .locator("small")
        .filter({ hasText: model })
        .evaluate((el) => ({
          size: getComputedStyle(el).fontSize,
          line: getComputedStyle(el).lineHeight,
          overflow: el.scrollWidth - el.clientWidth,
        }));
      assert.equal(measured.size, "13px");
      assert.ok(Math.abs(parseFloat(measured.line) - 13 * 1.55) < 0.1);
      assert.ok(measured.overflow <= 1);
      await shot("model");
      await box(/^甲 固定人员/).check();
      await click("核对受众");
      await click("确认并重新生成");
      await dialog.getByText("合成正文").waitFor();
      const request = await page.evaluate(() => window.request);
      assert.deepEqual(request, {
        version: "v1",
        refs: [part],
        channel: "test",
        audience: ["a"],
        confirmed: true,
      });
      console.log(width, request);
      assert.match(
        await dialog.innerText(),
        new RegExp("本人核对来源 .*纪要 · 段落 1.*" + tag),
      );
      assert.match(
        await dialog.ariaSnapshot(),
        new RegExp("纪要 · 段落 1.*" + tag),
      );
      await shot("sources");
      completed.push(`${size()}-${tag}-report`);
      await click("查看受众视图");
      await dialog.getByText("退出受众视图").waitFor();
      assert.doesNotMatch(await dialog.ariaSnapshot(), /纪要|D3PITG|M74N4M/);
      await click("关闭");
      completed.push(`${size()}-${tag}-audience`);
    }
  }
  assert.deepEqual(errors, []);
  console.log(page.context().browser().version(), "passed");
}).catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
