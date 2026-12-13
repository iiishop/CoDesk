import rosters from "../../tests/access-rosters.json";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { it, expect, vi } from "vitest";
import { AccessEntry } from "./AccessEntry";
import type { API } from "./catalog";
import type {
  AccessDraft,
  DisclosureCatalog,
  AudienceReport,
} from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";

// jsdom lacks the native dialog lifecycle. Focus trapping is tested in Chromium.
HTMLDialogElement.prototype.showModal ??= function () {
  this.open = true;
};
HTMLDialogElement.prototype.close ??= function () {
  this.open = false;
};
const person = { kind: "person", id: "p" };
const ref = { kind: "paragraph", id: "doc", revision: 2, part: "1" };
const old = {
  ref: { ...ref, part: "2" },
  scopes: ["s"],
  override: [],
  ai: "deny",
  models: null,
};
const scope = { name: "试点", id: "s", include: [person], exclude: null };
const initial: DisclosureCatalog = {
  draft: { version: "v1", bindings: [old], projects: null, scopes: [scope] },
  identities: [
    { selector: person, label: "方晴" },
    { selector: { kind: "role", id: "o", title: "CTO" }, label: "待核对岗位" },
  ],
  items: [
    { label: "上线日期", ref, selectable: true },
    { label: "日期附件", ref: old.ref, selectable: false },
  ],
  channel: "ch",
  model: "处理端",
};
const report: AudienceReport = {
  token: "t",
  body: "私人标记",
  audience: null,
  sources: [ref],
};
async function open(isReport = false, changes: Partial<API> = {}) {
  const user = userEvent.setup();
  const api = {
    AccessCatalog: vi.fn<API["AccessCatalog"]>().mockResolvedValue(initial),
    SuggestScopeFrom: vi
      .fn<API["SuggestScopeFrom"]>()
      .mockResolvedValue({ scope, refs: [ref], unresolved: null }),
    SuggestScope: vi
      .fn<API["SuggestScope"]>()
      .mockResolvedValue({ scope, refs: [ref], unresolved: ["林澄"] }),
    PreviewAccess: vi
      .fn<API["PreviewAccess"]>()
      .mockImplementation(async (d) => ({
        token: "ticket",
        changes: d.bindings!.map(({ ref }) => ({
          ref,
          before: null,
          after: [],
        })),
      })),
    ConfirmAccess: vi.fn<API["ConfirmAccess"]>().mockResolvedValue(undefined),
    GenerateBriefReport: vi
      .fn<API["GenerateBriefReport"]>()
      .mockResolvedValue(report),
    GenerateReport: vi.fn<API["GenerateReport"]>().mockResolvedValue(report),
    ViewReport: vi.fn<API["ViewReport"]>().mockResolvedValue(report),
    ExportReport: vi
      .fn<API["ExportReport"]>()
      .mockRejectedValue(Error("SECRET")),
    ...changes,
  };
  render(<AccessEntry api={api} report={isReport} />);
  const click = async (name: string) =>
    user.click(await screen.findByRole("button", { name }));
  await click(isReport ? "准备报告" : "知悉范围");
  const check = async (name: RegExp) =>
    user.click(await screen.findByRole("checkbox", { name }));
  return { user, api, click, check };
}
it("requires review of ambiguous suggestions, binds exact revisions, invalidates returned previews and reloads after apply", async () => {
  const { click, api, user } = await open();
  await click("Personal Agent");
  await user.type(screen.getByLabelText("描述范围"), "发布");
  await click("生成范围草稿");
  await click("预览授权变化");
  expect(api.PreviewAccess).not.toHaveBeenCalled();
  await click("移除建议 · 林澄");
  expect(screen.queryByText("待核对岗位")).toBeNull();
  await user.selectOptions(screen.getByLabelText("AI 处理许可"), "models");
  await click("预览授权变化");
  const draft: AccessDraft = vi.mocked(api.PreviewAccess).mock.calls[0][0];
  expect(draft.scopes?.[1].id).not.toBe(scope.id);
  expect(draft.bindings).toEqual([
    old,
    {
      ref,
      scopes: [draft.scopes?.[1].id],
      override: null,
      ai: "models",
      models: ["ch"],
    },
  ]);
  await click("返回修改");
  expect(screen.queryByText("确认应用")).toBeNull();
  expect(api.ConfirmAccess).not.toHaveBeenCalled();
  await click("预览授权变化");
  await click("确认应用");
  await screen.findByText(/已应用/);
  expect(api.ConfirmAccess).toHaveBeenCalledExactlyOnceWith("ticket");
  expect(api.AccessCatalog).toHaveBeenCalledTimes(2);
});
it("preserves unchecked history and existing stricter bindings in a batch", async () => {
  const { api, click, user, check } = await open();
  await click("历史资料");
  await user.type(screen.getByLabelText("范围名称"), "发布");
  await check(/上线日期/);
  await check(/日期附件/);
  await check(/日期附件/);
  await click("预览授权变化");
  expect(vi.mocked(api.PreviewAccess).mock.calls[0][0].bindings?.[0]).toEqual(
    old,
  );
});
it("keeps [] distinct from null when changing one item", async () => {
  const { api, click, user } = await open();
  await click("单项例外");
  await user.selectOptions(
    screen.getByLabelText("选择内容"),
    screen.getByRole("option", { name: /上线日期/ }),
  );
  await user.selectOptions(screen.getByLabelText("单项知悉人"), "fixed");
  await click("预览授权变化");
  await click("返回修改");
  await user.selectOptions(screen.getByLabelText("单项知悉人"), "inherit");
  await click("预览授权变化");
  expect(
    vi
      .mocked(api.PreviewAccess)
      .mock.calls.map(([d]) => d.bindings?.[1].override),
  ).toEqual([[], null]);
});
it("withdraws old previews after a directory change and cannot confirm incomplete responses", async () => {
  const { api, click, user, check } = await open();
  await user.type(await screen.findByLabelText("范围名称"), "新范围");
  await check(/上线日期/);
  await click("预览授权变化");
  await screen.findByText("确认应用");
  vi.mocked(api.AccessCatalog).mockResolvedValueOnce({
    ...initial,
    draft: { ...initial.draft, version: "v2" },
  });
  act(() => window.dispatchEvent(new Event("focus")));
  await screen.findByRole("alert");
  expect(screen.queryByText("确认应用")).toBeNull();
  await click("重新核对");
  await user.type(await screen.findByLabelText("范围名称"), "恢复");
  await check(/上线日期/);
  vi.mocked(api.PreviewAccess).mockResolvedValueOnce({
    token: "wrong",
    changes: null,
  });
  await click("预览授权变化");
  await screen.findByRole("alert");
  expect(api.ConfirmAccess).not.toHaveBeenCalled();
});
it("does not show late private text after cancellation and never submits a non-selectable reference", async () => {
  let finish!: (result: AudienceReport) => void;
  const pending = new Promise<AudienceReport>((resolve) => {
    finish = resolve;
  });
  const { api, click, check } = await open(true, {
    GenerateReport: vi.fn(() => pending),
  });
  await check(/上线日期/);
  expect(screen.queryByText("日期附件")).toBeNull();
  await click("生成私人草稿");
  await click("取消生成");
  await act(async () => {
    finish(report);
    await pending;
  });
  expect(api.GenerateReport).toHaveBeenCalledExactlyOnceWith({
    version: "v1",
    refs: [ref],
    audience: [],
    confirmed: false,
    channel: "ch",
  });
  expect(api.ViewReport).not.toHaveBeenCalled();
  expect(screen.queryByText(report.body)).toBeNull();
});
it("will not project or export a private response for a confirmed audience", async () => {
  const { api, click, check } = await open(true);
  await check(/上线日期/);
  await check(/方晴/);
  await click("核对受众");
  expect(api.GenerateReport).not.toHaveBeenCalled();
  await click("确认并重新生成");
  await screen.findByRole("alert");
  expect(within(screen.getByRole("dialog")).queryByText("私人标记")).toBeNull();
  expect(api.ExportReport).not.toHaveBeenCalled();
});
it("only sends expressly confirmed references for model suggestions and never confirms automatically", async () => {
  const { click, check, user, api } = await open();
  await click("Personal Agent");
  await user.type(screen.getByLabelText("描述范围"), "不外发的指令");
  await user.click(screen.getByText("根据参考资料获取模型建议"));
  await check(/上线日期/);
  expect(api.SuggestScopeFrom).not.toHaveBeenCalled();
  await click("确认并获取建议");
  await screen.findByLabelText("范围名称");
  expect(api.SuggestScopeFrom).toHaveBeenCalledExactlyOnceWith({
    channel: "ch",
    version: "v1",
    refs: [ref],
    confirmed: true,
    audience: [],
  });
  expect(api.SuggestScope).not.toHaveBeenCalled();
  expect(api.PreviewAccess).not.toHaveBeenCalled();
  expect(api.ConfirmAccess).not.toHaveBeenCalled();
});

it("edits project membership from empty, keeps periods and other projects, and reads effective names from the host", async () => {
  const project = {
    selector: { kind: "project", id: "alpha" },
    label: "联排项目",
    memberIds: null,
  };
  const other = {
    project: "beta",
    person: "q",
    from: "2025-02-01T00:00:00Z",
    until: "2027-01-01T00:00:00Z",
  };
  const empty = {
    ...initial,
    identities: [
      project,
      { selector: { kind: "project", id: "beta" }, label: "文档项目" },
      { selector: { kind: "person", id: "q" }, label: "沈砚" },
      ...initial.identities!,
    ],
    draft: { ...initial.draft, projects: [other] },
  };
  const retained = { ...other, person: "q", project: "alpha" };
  const enrolled = {
    project: "alpha",
    person: "p",
    from: "0001-01-01T00:00:00Z",
    until: "0001-01-01T00:00:00Z",
  };
  const read = vi
    .fn<API["AccessCatalog"]>()
    .mockResolvedValueOnce(empty)
    .mockResolvedValue({
      ...empty,
      identities: [
        { ...project, memberIds: ["q"] },
        ...empty.identities.slice(1),
      ],
      draft: {
        ...empty.draft,
        version: "v2",
        projects: [other, retained, enrolled],
      },
    });
  const { api, click, check } = await open(false, { AccessCatalog: read });
  await click("项目成员");
  await click("预览授权变化");
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "请先增减项目成员",
  );
  await check(/方晴/);
  expect.soft(screen.queryByRole("alert")).toBeNull();
  await click("预览授权变化");
  const added = await screen.findByRole("list", { name: "新增成员" });
  expect(added).toBeVisible();
  expect(added.parentElement).toHaveTextContent(/新增 · 方晴/);
  expect(api.ConfirmAccess).not.toHaveBeenCalled();
  expect(vi.mocked(api.PreviewAccess).mock.calls[0][0]).toEqual({
    ...empty.draft,
    projects: [other, enrolled],
  });
  await click("确认应用");
  await screen.findByText(/已应用/);
  expect(read).toHaveBeenCalledTimes(2);
  const current = screen.getByRole("list", { name: "当前生效" });
  expect(current).toBeVisible();
  expect(current.parentElement).toHaveTextContent(/^当前生效 · 沈砚$/);
  await check(/方晴/);
  expect.soft(screen.queryByText(/已应用/)).toBeNull();
  await click("预览授权变化");
  const removed = await screen.findByRole("list", { name: "移除成员" });
  expect(removed).toBeVisible();
  expect(removed.parentElement).toHaveTextContent(/移除 · 方晴/);
  expect(vi.mocked(api.PreviewAccess).mock.calls[1][0]).toEqual({
    ...empty.draft,
    version: "v2",
    projects: [other, retained],
  });
  await click("确认应用");
  expect(api.ConfirmAccess).toHaveBeenCalledTimes(2);
  expect(read).toHaveBeenCalledTimes(3);
});

it("shows the complete endpoint outside the picker only while enabled", async () => {
  const model =
    "workspace-model · https://staging.example.invalid/workspace/v1";
  const { user } = await open(true, {
    AccessCatalog: vi
      .fn<API["AccessCatalog"]>()
      .mockResolvedValue({ ...initial, model }),
  });
  const picker = await screen.findByLabelText("处理方式");
  expect(screen.getByText(model, { selector: "small" })).toBeVisible();
  await user.selectOptions(picker, "deny");
  expect(screen.queryByText(model, { selector: "small" })).toBeNull();
});

// Forge's Go catalog and preview responses. IDs belong only to their own fixture.
function verifyRoster(title: string, data: DisclosureCatalog, ids: string[]) {
  for (const list of screen.getAllByRole("list", { name: title })) {
    const people = within(list).getAllByRole("listitem");
    expect(people).toHaveLength(ids.length);
    for (const id of ids) {
      const name = data.identities!.find((i) => i.selector.id === id)!.label;
      const person = within(list).getByRole("listitem", { name });
      expect(person).toBeVisible();
      expect(person).toHaveTextContent(name);
    }
  }
}
for (const { catalog, ids, previews } of rosters.groups) {
  for (const [index, selected] of [ids.slice(0, 2), ids.slice(2)].entries()) {
    it.each(["报告受众", "固定人员", "项目成员名单"])(
      "keeps %s entries separate for " + selected.join("/"),
      async (title) => {
        const audience = title === "报告受众",
          project = title === "项目成员名单";
        const data = { ...catalog, channel: "fixture", model: "test" };
        const { api, click, user, check } = await open(audience, {
          AccessCatalog: vi.fn<API["AccessCatalog"]>().mockResolvedValue(data),
          PreviewAccess: vi
            .fn<API["PreviewAccess"]>()
            .mockResolvedValue(previews[index + (project ? 2 : 0)]),
        });
        if (audience) await check(/公开纪要/);
        else if (project) await click("项目成员");
        else {
          await click("单项例外");
          await user.selectOptions(
            screen.getByLabelText("选择内容"),
            "公开纪要 · 文档",
          );
          await user.selectOptions(
            screen.getByLabelText("单项知悉人"),
            "fixed",
          );
        }
        const group = within(screen.getByRole("group", { name: title }));
        for (const id of selected) {
          const label = data.identities.find(
            (i) => i.selector.id === id,
          )!.label;
          await user.click(
            group.getByRole("checkbox", {
              name: new RegExp(
                "^" +
                  label +
                  "\\s*" +
                  (project ? "新增成员不设期限" : "固定人员，换任后保留") +
                  "$",
              ),
            }),
          );
        }
        if (audience) {
          await click("核对受众");
          verifyRoster(title, data, selected);
          await click("确认并重新生成");
          expect(api.GenerateReport).toHaveBeenCalledWith(
            expect.objectContaining({
              audience: data.identities
                .map((i) => i.selector.id)
                .filter((id) => selected.includes(id)),
              confirmed: true,
            }),
          );
        } else {
          await click("预览授权变化");
          await screen.findByText("确认应用");
          const draft = vi.mocked(api.PreviewAccess).mock.calls[0][0];
          expect(
            project
              ? draft.projects?.map((m) => m.person)
              : draft.bindings?.[0].override,
          ).toEqual(selected);
          verifyRoster(project ? "新增成员" : "固定名单", data, selected);
          if (!project) verifyRoster("确认后知悉人员", data, selected);
        }
      },
    );
  }
}
const dynamic = rosters.members.catalog;
it.each(rosters.members.cases)(
  "preserves dynamic members and $mode boundaries for $ids",
  async ({ mode, ids, preview, draft }) => {
    const { api, click, user } = await open(false, {
      AccessCatalog: vi.fn<API["AccessCatalog"]>().mockResolvedValue(dynamic),
      PreviewAccess: vi.fn<API["PreviewAccess"]>().mockResolvedValue(preview),
    });
    const remove = mode === "remove";
    if (remove) await click("项目成员");
    else {
      await user.selectOptions(
        await screen.findByLabelText("编辑范围"),
        "demo",
      );
      await user.click(screen.getByText("排除人员"));
    }
    verifyRoster(
      remove ? "当前生效" : "试点的当前成员",
      dynamic,
      dynamic.identities.find((i) => i.selector.kind === "project")!.memberIds,
    );
    const group = within(
      screen.getByRole("group", { name: remove ? "项目成员名单" : "排除名单" }),
    );
    for (const id of ids) {
      const label = dynamic.identities.find((i) => i.selector.id === id)!.label;
      await user.click(
        group.getByRole("checkbox", {
          name: new RegExp("^" + label + "\\s*(不限起始|固定人员)"),
        }),
      );
    }
    await click("预览授权变化");
    await screen.findByText("确认应用");
    const sent = vi.mocked(api.PreviewAccess).mock.calls[0][0];
    if (remove) expect(sent.projects).toEqual(draft.projects);
    else
      expect(sent.scopes![0].exclude!.map((s) => s.id).sort()).toEqual(
        [...ids].sort(),
      );
    verifyRoster(remove ? "移除成员" : "排除", dynamic, ids);
    verifyRoster("当前知悉人员", dynamic, preview.changes[0].before);
    verifyRoster("确认后知悉人员", dynamic, preview.changes[0].after);
  },
);

it("resolves a dynamic audience by ID and removes every owner label in the audience view", async () => {
  const group = dynamic.identities.find((i) => i.selector.kind === "project")!;
  const audience = group.memberIds;
  const result = {
    ...report,
    audience,
    sources: [dynamic.items[1].ref],
    body: "合成正文",
  };
  const { api, click, check } = await open(true, {
    AccessCatalog: vi
      .fn<API["AccessCatalog"]>()
      .mockResolvedValue({ ...dynamic, channel: "fixture", model: "test" }),
    GenerateReport: vi.fn<API["GenerateReport"]>().mockResolvedValue(result),
    ViewReport: vi.fn<API["ViewReport"]>().mockResolvedValue(result),
  });
  await check(/公开纪要/);
  await check(/^试点\s*动态项目成员/);
  await click("核对受众");
  verifyRoster("报告受众", dynamic, audience);
  await click("确认并重新生成");
  await screen.findByText(result.body);
  expect(api.GenerateReport).toHaveBeenCalledExactlyOnceWith({
    refs: result.sources,
    version: dynamic.draft.version,
    channel: "fixture",
    confirmed: true,
    audience,
  });
  verifyRoster("报告受众", dynamic, audience);
  await click("查看受众视图");
  await screen.findByText("退出受众视图");
  const dialog = screen.getByRole("dialog");
  expect(within(dialog).queryByRole("list")).toBeNull();
  for (const { label, selector } of dynamic.identities) {
    expect(dialog.innerHTML).not.toContain(label);
    expect(dialog.innerHTML).not.toContain(selector.id);
  }
});

it("withdraws report text, sources and recipients on loss of window focus", async () => {
  const { click, check } = await open(true);
  await check(/上线日期/);
  await click("生成私人草稿");
  await screen.findByText(report.body);
  act(() => window.dispatchEvent(new Event("blur")));
  expect(screen.queryByText(report.body)).toBeNull();
  expect(screen.queryByText(/上线日期/)).toBeNull();
  expect(screen.queryByText(/方晴/)).toBeNull();
  await click("重新核对");
  await screen.findByRole("checkbox", { name: /上线日期/ });
  expect(screen.queryByText(report.body)).toBeNull();
});

it.each([
  ["daily", [], []],
  ["weekly", ["CTO"], ["p"]],
  ["daily", ["市场部"], ["q"]],
  ["weekly", ["CTO", "市场部"], ["p", "q"]],
] as const)(
  "confirms %s for %j, sends only refs and withdraws the preview when export is denied",
  async (period, groups, ids) => {
    const result = { ...report, audience: [...ids], body: "本期获准内容" };
    const { click, check, user, api } = await open(true, {
      AccessCatalog: vi.fn<API["AccessCatalog"]>().mockResolvedValue({
        ...initial,
        identities: [
          { selector: person, label: "方晴" },
          { selector: { kind: "person", id: "q" }, label: "沈砚" },
          {
            selector: { kind: "role", id: "o", title: "CTO" },
            label: "CTO",
            memberIds: ["p"],
          },
          {
            selector: { kind: "team", id: "m" },
            label: "市场部",
            memberIds: ["q"],
          },
        ],
      }),
      GenerateBriefReport: vi
        .fn<API["GenerateBriefReport"]>()
        .mockResolvedValue(result),
      ViewReport: vi.fn<API["ViewReport"]>().mockResolvedValue(result),
    });
    await user.selectOptions(await screen.findByLabelText("报告类型"), period);
    await check(/上线日期/);
    for (const group of groups) await check(new RegExp("^" + group));
    await click("核对受众");
    expect(api.GenerateBriefReport).not.toHaveBeenCalled();
    await click("确认并重新生成");
    await screen.findByText(result.body);
    expect(api.GenerateBriefReport).toHaveBeenCalledExactlyOnceWith(period, {
      refs: [ref],
      audience: ids,
      channel: "ch",
      version: "v1",
      confirmed: true,
    });
    expect(api.GenerateReport).not.toHaveBeenCalled();
    if (!ids.length) {
      expect(screen.queryByText("导出当前版")).toBeNull();
      return;
    }
    await click("导出当前版");
    await screen.findByRole("alert");
    expect(api.ExportReport).toHaveBeenCalledExactlyOnceWith(result.token);
    expect(document.body.innerHTML).not.toMatch(
      /本期获准内容|SECRET|方晴|上线日期/,
    );
  },
);
