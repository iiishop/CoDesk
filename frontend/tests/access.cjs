// PW=/path/to/playwright SHOTS=/path/to/screenshots node tests/access.cjs
const assert = require("node:assert/strict");
const path = require("node:path");
const { withDockPage } = require("./canvas-dock.cjs");
const external = [];
withDockPage(
  async (page, completed, size) => {
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("http://localhost/documents#/workspace");
    const btn = (name) => page.getByRole("button", { name, exact: true });
    const click = (name) => btn(name).click();
    const check = (name) => page.getByRole("checkbox", { name }).check();
    const dlg = page.locator("dialog.access");
    async function shot(name) {
      await page.evaluate(() => document.fonts.ready);
      assert.ok(
        await dlg.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      );
      if (process.env.SHOTS)
        await page.screenshot({
          path: path.join(process.env.SHOTS, name + ".png"),
        });
    }
    await btn("知悉范围").waitFor();
    await page.evaluate(() => {
      const role = { kind: "role", id: "org", title: "CTO" },
        team = { kind: "team", id: "m" };
      const items = ["试点计划", "上线时间", "客户反馈", "联系记录"].map(
        (label, i) => ({
          label,
          selectable: i < 3,
          ref: {
            kind: ["document", "paragraph", "field", "exchange"][i],
            revision: 3,
            id: "d" + i,
          },
        }),
      );
      const catalog = {
        items,
        channel: "A",
        model: "本地 A",
        draft: { version: "1", bindings: [], scopes: [], projects: [] },
        identities: [
          { selector: role, label: "现任 CTO", memberIds: ["p"] },
          { selector: team, label: "市场部", memberIds: ["q", "z"] },
          ...["沈砚", "方晴", "周遥"].map((label, i) => ({
            selector: { kind: "person", id: ["p", "q", "z"][i] },
            label,
          })),
        ],
      };
      const reports = {};
      window.requests = [];
      Object.assign(window.workspace.disclosure, {
        AccessCatalog: async () => catalog,
        SuggestScope: async () => ({
          scope: {
            name: "试点协作",
            include: [role, team],
            exclude: [{ kind: "person", id: "z" }],
          },
          refs: items.slice(0, 3).map((i) => i.ref),
          unresolved: [],
        }),
        PreviewAccess: async (draft) => ({
          token: "one",
          changes: draft.bindings.map(({ ref }, i) => ({
            ref,
            before: null,
            after: [["p", "q"], ["p"], ["q"]][i],
          })),
        }),
        ConfirmAccess: async () => {
          throw Error("DENIED_SECRET");
        },
        GenerateReport: async (request) => {
          window.requests.push(request);
          const token = String(window.requests.length);
          return (reports[token] = {
            audience: request.audience,
            body: request.audience.length
              ? "周三下午完成首轮联排。"
              : "私人备忘",
            sources: [items[0].ref],
            token,
          });
        },
        ViewReport: async (token) => reports[token],
        ExportReport: async () => {
          throw Error("DENIED_SECRET");
        },
      });
    });
    await click("知悉范围");
    await click("Personal Agent");
    await page
      .getByLabel("描述范围")
      .fill(
        "把试点计划、上线时间和客户反馈开放给现任 CTO 和市场部，排除周遥。",
      );
    await click("生成范围草稿");
    await page.getByLabel("范围名称").waitFor();
    await shot("scope");
    assert.ok(
      await btn("预览授权变化").evaluate(
        (el) => el.getBoundingClientRect().bottom <= innerHeight,
      ),
    );
    await page.keyboard.press("Tab");
    assert.ok(await dlg.evaluate((el) => el.contains(document.activeElement)));
    await click("预览授权变化");
    await btn("确认应用").waitFor();
    await shot("preview");
    await page.keyboard.press("Escape");
    await btn("预览授权变化").waitFor();
    await click("预览授权变化");
    await click("确认应用");
    await dlg.getByRole("alert").waitFor();
    assert.doesNotMatch(await dlg.innerHTML(), /DENIED_SECRET|试点计划|沈砚/);
    completed.push(`${size()}-denied`);
    await click("重新核对");
    await click("历史资料");
    await check(/试点计划/);
    await click("关闭");
    await dlg.waitFor({ state: "detached" });
    assert.ok(
      await btn("知悉范围").evaluate((el) => el === document.activeElement),
    );
    completed.push(`${size()}-recheck`);
    await click("知悉范围");
    await click("单项例外");
    await page.getByLabel("选择内容").selectOption({ index: 2 });
    await page.getByLabel("单项知悉人").selectOption("fixed");
    await check(/方晴/);
    await click("预览授权变化");
    await btn("确认应用").waitFor();
    await click("关闭");
    completed.push(`${size()}-exception`);
    await page.setViewportSize({ width: 760, height: 980 });
    await click("准备报告");
    await check(/试点计划/);
    assert.doesNotMatch(await dlg.innerText(), /联系记录/);
    await click("生成私人草稿");
    await dlg.getByText("私人备忘").waitFor();
    completed.push(`${size()}-private`);
    await click("重新选择");
    await check(/现任 CTO/);
    await check(/市场部/);
    await shot("report");
    await click("核对受众");
    await click("确认并重新生成");
    await click("查看受众视图");
    await btn("退出受众视图").waitFor();
    assert.doesNotMatch(await dlg.innerHTML(), /私人备忘|沈砚|试点计划/);
    completed.push(`${size()}-audience`);
    await page.keyboard.press("Escape");
    await click("重新选择");
    await page.getByLabel("生成方式").selectOption("separate");
    await click("核对受众");
    await click("确认并重新生成");
    await click("方晴");
    await btn("导出当前版").waitFor();
    completed.push(`${size()}-separate`);
    await page.setViewportSize({ width: 390, height: 844 });
    await click("导出当前版");
    await dlg.getByRole("alert").waitFor();
    assert.doesNotMatch(
      await dlg.innerHTML(),
      /DENIED_SECRET|沈砚|方晴|联排|试点计划|导出当前版/,
    );
    await shot("expired");
    completed.push(`${size()}-expired`);
    await click("重新核对");
    await check(/试点计划/);
    await page.getByLabel("处理方式").selectOption("deny");
    assert.ok(await btn("生成私人草稿").isDisabled());
    await shot("disabled");
    completed.push(`${size()}-deny`);
    const requests = await page.evaluate(() => window.requests);
    assert.deepEqual(
      requests.map((r) => r.audience),
      [[], ["p", "q", "z"], ["p"], ["q"], ["z"]],
    );
    await page.evaluate(() => {
      window.workspace.disclosure.ExportReport = async () => "已复核版本";
    });
    await page.getByLabel("处理方式").selectOption("model");
    await check(/现任 CTO/);
    await click("核对受众");
    await click("确认并重新生成");
    const ready = page.waitForEvent("download");
    await click("导出当前版");
    const file = await ready;
    assert.equal(file.suggestedFilename(), "报告.txt");
    assert.equal(
      require("node:fs").readFileSync(await file.path(), "utf8"),
      "已复核版本",
    );
    await file.delete();
    await click("关闭");
    completed.push(`${size()}-export`);
    assert.deepEqual(await page.evaluate(() => window.chatRequests), []);
    assert.deepEqual(external, []);
    assert.deepEqual(errors, []);
    console.log(
      "access browser OK",
      page.context().browser().version(),
      requests.length,
    );
  },
  { external },
).catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
