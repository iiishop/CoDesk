// Use the captured TestInheritedPreviewAndAmbiguity response from DEA-750.
const { withDockPage } = require("./canvas-dock.cjs");
const assert = require("node:assert/strict");
const path = require("node:path");
const fixture = require("./inherited-preview.json");
withDockPage(async (page, completed, size) => {
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("http://localhost/documents#/workspace");
  const button = (name) => page.getByRole("button", { name, exact: true });
  const click = (name) => button(name).click();
  const dialog = page.locator("dialog.access");
  const check = (name) => dialog.getByRole("checkbox", { name }).click();
  async function shot(name) {
    await page.mouse.move(0, 0);
    assert.ok(
      await dialog.evaluate((el) => el.clientWidth >= el.scrollWidth - 1),
    );
    if (process.env.SHOTS)
      await page.screenshot({
        path: path.join(process.env.SHOTS, name + ".png"),
      });
  }
  await button("知悉范围").waitFor();
  await page.evaluate(({ catalog, preview }) => {
    const api = window.workspace.disclosure;
    window.calls = [];
    Object.assign(api, {
      AccessCatalog: async () => {
        window.calls.push("read");
        return structuredClone(catalog);
      },
      PreviewAccess: async (draft) => {
        window.pending = draft;
        window.calls.push("preview");
        return preview;
      },
      ConfirmAccess: async (token) => {
        window.calls.push(token);
        catalog.draft = { ...window.pending, version: "v2" };
      },
    });
  }, fixture);
  await click("知悉范围");
  await click("单项例外");
  await dialog.getByLabel("选择内容").selectOption({ index: 1 });
  await dialog.getByLabel("单项知悉人").selectOption("fixed");
  await check(/^甲/);
  await click("预览授权变化");
  await button("确认应用").waitFor();
  const submitted = await page.evaluate(() => window.pending);
  assert.deepEqual(submitted.bindings[0].ref, fixture.draft.bindings[0].ref);
  assert.deepEqual(submitted.bindings[0].override, ["a"]);
  assert.equal(submitted.version, fixture.draft.version);
  const rows = dialog.locator(".access-diff");
  assert.equal(await rows.count(), 3);
  assert.equal(await dialog.getByText("继承变化", { exact: true }).count(), 2);
  assert.equal(await rows.filter({ hasText: "我、甲" }).count(), 3);
  await shot("inherited");
  await click("确认应用");
  await dialog.getByText(/已应用/).waitFor();
  assert.deepEqual(await page.evaluate(() => window.calls), [
    "read",
    "preview",
    fixture.preview.token,
    "read",
  ]);
  await click("关闭");
  completed.push(`${size()}-apply`);
  await page.evaluate(({ catalog, preview }) => {
    const api = window.workspace.disclosure;
    api.AccessCatalog = async () => catalog;
    api.PreviewAccess = async (draft) => {
      window.pending = draft;
      return preview;
    };
  }, fixture);
  await click("知悉范围");
  await click("历史资料");
  await dialog.getByLabel("范围名称").fill("纪要审阅");
  await check(/^甲 固定人员/);
  await check(/^纪要 文档 /);
  await click("预览授权变化");
  await button("确认应用").waitFor();
  assert.equal(await rows.count(), 3);
  assert.doesNotMatch(await dialog.innerText(), /保持原样/);
  await page.setViewportSize({ width: 390, height: 844 });
  await shot("batch-inherited");
  await click("关闭");
  completed.push(`${size()}-history`);
  await page.evaluate(({ catalog }) => {
    const api = window.workspace.disclosure;
    const project = {
      selector: { id: "proj", kind: "project" },
      label: "联排项目",
      memberIds: [],
    };
    catalog.identities.push(project);
    window.projects = [];
    api.AccessCatalog = async () => structuredClone(catalog);
    api.PreviewAccess = async (draft) => {
      window.pending = draft;
      return { token: "members", changes: null };
    };
    api.ConfirmAccess = async (token) => {
      if (token !== "members") throw Error();
      catalog.draft = {
        ...window.pending,
        version: "v" + (2 + window.projects.length),
      };
      window.projects.push(catalog.draft.projects);
      project.memberIds = window.projects.length === 1 ? ["a"] : [];
    };
  }, fixture);
  await page.setViewportSize({ width: 760, height: 980 });
  await click("知悉范围");
  await click("项目成员");
  await check(/^甲/);
  await click("预览授权变化");
  await dialog.getByText(/新增 · 甲/).waitFor();
  await shot("project-preview");
  await click("确认应用");
  await dialog.getByText(/已应用/).waitFor();
  await dialog.getByText("当前生效 · 甲").waitFor();
  await shot("project-read");
  completed.push(`${size()}-add`);
  await check(/^甲/);
  await click("预览授权变化");
  await dialog.getByText(/移除 · 甲/).waitFor();
  await click("确认应用");
  await dialog.getByText(/已应用/).waitFor();
  await dialog.getByText("当前生效 · 暂无已核实成员").waitFor();
  assert.deepEqual(await page.evaluate(() => window.projects), [
    [
      {
        project: "proj",
        person: "a",
        from: "0001-01-01T00:00:00Z",
        until: "0001-01-01T00:00:00Z",
      },
    ],
    [],
  ]);
  assert.deepEqual(errors, []);
  completed.push(`${size()}-remove`);
  console.log(
    "Chromium",
    page.context().browser().version(),
    "3 rows + confirm + reread, inherited batch labels, project add/remove + rereads passed",
  );
}).catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
