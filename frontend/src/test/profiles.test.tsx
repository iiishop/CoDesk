import {
  fireEvent,
  render,
  screen,
  within,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { it, expect, vi } from "vitest";
import { App } from "../App";
import { createMockWorkspaceClient } from "./mockWorkspaceClient";
import {
  createDefaultDesktopStatus,
  createStrictMockDesktopClient,
} from "./mockDesktopClient";
import { emptyProfile } from "./profileFixture";
import { emptyRef } from "../services/workspaceClient";
import {
  directoryRows,
  membersOf,
  noFilters,
} from "../views/organization/directoryModel";
import type { EntityDraft } from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";

const base: EntityDraft = {
  ...emptyProfile(),
  ref: emptyRef(),
  kind: "person",
  name: "林知夏",
  aliases: [],
};
const job = {
  organizationName: "迦智",
  departmentName: "研发部",
  organizationId: "",
  departmentId: "",
  title: "CTO",
  note: "",
  validFrom: "",
  validTo: "",
  isCurrent: true,
};
const date = "2025-03-01T00:00:00Z";
const setup = async (online = false) => {
  const ws = createMockWorkspaceClient(
    online
      ? {
          modelStatus: {
            state: "ready",
            hasKey: true,
            model: "test",
            provider: "openai-compatible",
            baseUrl: "https://example.invalid",
            supportsVision: true,
          },
        }
      : {},
  );
  const one = await ws.client.saveEntity({
    ...base,
    tags: ["技术合作"],
    affiliations: [
      job,
      { ...job, organizationName: "云栈", departmentName: "导航组" },
    ],
  });
  const two = await ws.client.saveEntity({
    ...base,
    name: "周南",
    affiliations: [
      { ...job, organizationName: "山岚" },
      { ...job, isCurrent: false },
    ],
  });
  const unassigned = await ws.client.saveEntity({
    ...base,
    kind: "team",
    name: "筹备组",
  });
  const first = one.affiliations![0],
    second = two.affiliations![0];
  return { ...ws, first, second, one, two, unassigned };
};
it("uses a single current affiliation and stable IDs for members and combined filters", async () => {
  const { entities, first, second, one, two, unassigned } = await setup();
  const team = (id: string) => entities.find((e) => e.ref.id === id)!;
  expect(membersOf(entities, team(first.departmentId))).toEqual([one]);
  expect(membersOf(entities, team(second.departmentId))).toEqual([two]);
  expect(membersOf(entities, team(first.organizationId))).toEqual([one]);
  expect(membersOf(entities, unassigned)).toEqual([]);
  const filters = {
    ...noFilters,
    organizationId: first.organizationId,
    departmentId: first.departmentId,
    tag: "技术合作",
  };
  expect(directoryRows(entities, "person", filters)).toEqual([one]);
  expect(
    directoryRows(entities, "person", {
      ...filters,
      departmentId: one.affiliations![1].departmentId,
    }),
  ).toEqual([]);
});
it("rejects invalid links, contacts, dates and partial rows without creating linked records", async () => {
  const { client, entities, first, second } = await setup();
  const original = structuredClone(entities);
  for (const bad of [
    { affiliations: [{ ...job, validFrom: date, validTo: date }] },
    { affiliations: [{ ...job, validFrom: "2025-03-01" }] },
    { affiliations: [{ ...job, departmentId: second.departmentId }] },
    { affiliations: [{ ...job, organizationId: first.departmentId }] },
    { affiliations: [{ ...job, organizationId: second.organizationId }] },
    { kind: "project", affiliations: [job] },
    { organizationId: first.organizationId },
    { tags: [" "] },
    { attributes: [{ key: "key", value: "", note: "" }] },
    { contacts: [{ kind: "fax", value: "888", label: "", isPrimary: false }] },
    {
      affiliations: [{ ...job, organizationName: "新公司" }],
      contacts: [{ kind: "email", value: " ", label: "", isPrimary: false }],
    },
  ])
    await expect(client.saveEntity({ ...base, ...bad })).rejects.toThrow();
  expect(entities).toEqual(original);
});
it("retains distinct merged rows, invalidates dependents and supports explicit clears", async () => {
  const { client, first, one, two } = await setup();
  const org = await client.resolveEntity(first.organizationId);
  await client.saveEntity({ ...org, name: "迦智科技" });
  await expect(client.saveEntity(one)).rejects.toThrow("revision_conflict");
  const fresh = await client.resolveEntity(one.ref.id);
  expect(fresh.affiliations![0].organizationName).toBe("迦智科技");
  const merged = await client.mergeEntities(
    (await client.resolveEntity(two.ref.id)).ref,
    fresh.ref,
  );
  expect(merged.affiliations).toHaveLength(4);
  expect(merged.aliases).toContainEqual(
    expect.objectContaining({ text: "周南", scope: "former_name" }),
  );
  const next = await client.saveEntity({
    ...merged,
    tags: [],
    affiliations: null,
  });
  expect(next.tags).toEqual([]);
  expect(next.affiliations).toEqual(merged.affiliations);
});

function openApp(ws = createMockWorkspaceClient()) {
  window.history.replaceState(null, "", "#/organization");
  const user = userEvent.setup();
  const desktop = createStrictMockDesktopClient(createDefaultDesktopStatus());
  render(<App client={desktop.client} workspaceClient={ws.client} />);
  return { user, ...ws };
}
const button = (name: string) => screen.getByRole("button", { name });
const field = (name: string, index = 0) =>
  screen.getAllByLabelText(name)[index];
function fill(name: string, value: string, index = 0) {
  fireEvent.change(field(name, index), { target: { value } });
}
it("rejects equal dates before submit and round trips multiple rows, tags, notes and clipboard feedback", async () => {
  const { user, client } = openApp();
  await user.click(await screen.findByText("+ 新建人物"));
  fill("名称", "林知夏");
  fill("简介 / 备注", "测试\n简介");
  await user.type(field("标签"), "机器人{Enter}机器人{Enter}技术合作");
  for (let i = 0; i < 2; i++) {
    await user.click(button("+ 添加任职"));
    fill("组织", i ? "云栈" : "迦智", i);
    fill("部门", "研发部", i);
    fill("职位", i ? "顾问" : "CTO", i);
    await user.click(button("+ 添加联系方式"));
    fill("联系类型", i ? "email" : "phone", i);
    fill("联系方式", i ? "lin@example.com" : "123", i);
    await user.click(button("+ 添加属性"));
    fill("属性名", "常驻城市", i);
    fill("属性值", i ? "苏州" : "杭州", i);
  }
  await user.click(button("+ 添加别名"));
  fill("别名", "林工");
  fill("来源备注", "项目组");
  fill("开始日期", "2025-03-01");
  fill("结束日期", "2025-03-01");
  await user.click(button("创建"));
  expect(screen.getByRole("alert")).toHaveTextContent(
    "结束日期必须晚于开始日期",
  );
  expect(client.saveEntity).not.toHaveBeenCalled();
  fill("结束日期", "2025-03-02");
  await user.click(button("创建"));
  await screen.findByRole("heading", { name: "林知夏" });
  expect(client.saveEntity).toHaveBeenCalledWith(
    expect.objectContaining({
      tags: ["机器人", "技术合作"],
      bio: "测试\n简介",
      affiliations: [
        expect.objectContaining({ validFrom: date }),
        expect.objectContaining({ title: "顾问" }),
      ],
      contacts: [
        expect.objectContaining({ kind: "phone" }),
        expect.objectContaining({ kind: "email" }),
      ],
      attributes: [
        expect.objectContaining({ value: "杭州" }),
        expect.objectContaining({ value: "苏州" }),
      ],
    }),
  );
  await user.click(button("复制邮箱 lin@example.com"));
  expect(await navigator.clipboard.readText()).toBe("lin@example.com");
  expect(screen.getByText("已复制")).toBeVisible();
  const write = vi
    .spyOn(navigator.clipboard, "writeText")
    .mockRejectedValueOnce(Error("denied"));
  await user.click(button("复制邮箱 lin@example.com"));
  expect(await screen.findByText("请手动复制")).toBeVisible();
  expect(window.getSelection()?.toString()).toBe("lin@example.com");
  write.mockRestore();
  await user.click(button("编辑联系方式"));
  await user.click(button("移除联系方式 1"));
  fill("联系方式", "new@example.com");
  await user.click(button("保存"));
  expect(await screen.findByText("new@example.com")).toBeVisible();
  expect(screen.queryByText("123")).toBeNull();
  expect(screen.getByText("项目组")).toBeVisible();
  await user.click(button("编辑简介和标签"));
  fill("简介 / 备注", "未保存");
  await user.keyboard("{Escape}");
  expect(button("继续编辑")).toHaveFocus();
  await user.click(button("继续编辑"));
  expect(field("简介 / 备注")).toHaveValue("未保存");
  await user.click(button("取消"));
  await waitFor(() => expect(button("编辑简介和标签")).toHaveFocus());
});

it("resolves departments by keyboard, invalidates the old link and keeps drafts on service errors", async () => {
  const ws = await setup();
  const { first } = ws;
  const { user, client } = openApp(ws);
  await screen.findByRole("heading", { name: "林知夏" });
  await user.click(button("+ 新建人物"));
  fill("名称", "小夏");
  await user.click(button("+ 添加任职"));
  await user.click(field("部门"));
  await user.keyboard("{ArrowDown}{Enter}");
  expect(field("组织")).toHaveValue("迦智");
  fill("组织", "山岚");
  vi.mocked(client.saveEntity).mockRejectedValueOnce(Error("busy"));
  await user.click(button("创建"));
  expect(await screen.findByText("busy")).toBeVisible();
  expect(field("名称")).toHaveValue("小夏");
  await user.click(button("创建"));
  await screen.findByRole("heading", { name: "小夏" });
  const saved = (await client.listEntities("person")).find(
    (e) => e.name === "小夏",
  )!;
  expect(saved.affiliations![0].departmentId).not.toEqual(first.departmentId);
  expect(saved.affiliations![0].organizationName).toEqual("山岚");
  await user.click(button("修改展示名"));
  fill("名称", "夏夏");
  await user.click(
    within(screen.getByRole("navigation", { name: "主导航" })).getByRole(
      "link",
      { name: "文档" },
    ),
  );
  await user.click(button("继续编辑"));
  expect(field("名称")).toHaveValue("夏夏");
  await user.click(button("保存"));
  await screen.findByRole("heading", { name: "夏夏" });
  expect((await client.resolveEntity(saved.ref.id)).aliases).toContainEqual(
    expect.objectContaining({ scope: "former_name", text: "小夏" }),
  );
});

it("keeps untouched aliases and dates, requires explicit removal and rechecks conflicting revisions", async () => {
  const ws = await setup();
  const saved = await ws.client.saveEntity({
    ...ws.one,
    aliases: [
      {
        text: "林工",
        scope: "称谓",
        source: "研发部",
        validFrom: date,
        validTo: "",
      },
    ],
  });
  const { user, client } = openApp(ws);
  await screen.findByRole("heading", { name: saved.name });
  await user.click(button("编辑别名与称谓"));
  fill("别名", "");
  await user.click(button("保存"));
  expect(screen.getByRole("alert")).toHaveTextContent("请填写别名");
  fill("别名", "小林");
  await user.click(button("保存"));
  await waitFor(() => expect(button("编辑别名与称谓")).toHaveFocus());
  const updated = await client.resolveEntity(saved.ref.id);
  expect(updated.aliases).toEqual([
    {
      text: "小林",
      scope: "称谓",
      source: "研发部",
      validFrom: date,
      validTo: "",
    },
  ]);
  await user.click(button("编辑任职与从属"));
  fill("任职状态", "曾任", 1);
  await user.click(button("保存"));
  expect(await screen.findByText("历史履历 · 曾任 (1)")).toBeVisible();
  await user.click(button("编辑任职与从属"));
  await user.click(button("移除任职 2"));
  await user.click(button("保存"));
  await waitFor(() => expect(screen.queryByText(/历史履历/)).toBeNull());
  await user.click(button("编辑简介和标签"));
  await user.click(button("移除标签技术合作"));
  fill("简介 / 备注", "本地草稿");
  const before = await client.resolveEntity(saved.ref.id);
  await client.saveEntity({ ...before, bio: "另一个窗口的修改" });
  await user.click(button("保存"));
  expect(await screen.findByText(/档案已更新/)).toBeVisible();
  expect(field("简介 / 备注")).toHaveValue("本地草稿");
  expect(button("保存")).toBeDisabled();
  await user.click(button("取消"));
  expect(await screen.findByText("另一个窗口的修改")).toBeVisible();
  await user.click(button("编辑简介和标签"));
  await user.click(button("移除标签技术合作"));
  fill("简介 / 备注", "");
  await user.click(button("保存"));
  await waitFor(() => expect(button("编辑简介和标签")).toHaveFocus());
  expect(await client.resolveEntity(saved.ref.id)).toMatchObject({
    tags: [],
    bio: "",
    affiliations: [before.affiliations![0]],
    aliases: updated.aliases,
  });
});
it("rejects ambiguous name-only links and protects referenced departments", async () => {
  const { client, first } = await setup();
  await client.saveEntity({ ...base, kind: "organization", name: "迦智" });
  await expect(
    client.saveEntity({ ...base, affiliations: [job] }),
  ).rejects.toThrow("ambiguous");
  await expect(
    client.saveEntity({ ...base, affiliations: [first] }),
  ).resolves.toMatchObject({ affiliations: [first] });
  const team = await client.resolveEntity(first.departmentId);
  await expect(client.deleteObject(team.ref)).rejects.toThrow("referenced");
});

it("navigates independent directories and creates each type from its own menu without resetting the dock", async () => {
  const ws = await setup();
  for (const kind of ["project", "topic"]) {
    const item = await ws.client.saveEntity({
      ...base,
      name: kind,
      kind,
      tags: ["技术合作"],
    });
    await ws.client.linkObjects({
      source: item.ref,
      target: ws.one.ref,
      role: "related",
    });
  }
  const { user } = openApp(ws);
  await screen.findByRole("heading", { name: "林知夏" });
  const dock = field("Personal Agent 指令输入");
  await user.type(dock, "待办草稿");
  await user.click(button("档案库"));
  expect(screen.queryByRole("group", { name: "档案库分类" })).toBeNull();
  await user.click(button("档案库"));
  for (const [kind, label] of [
    ["project", "项目"],
    ["topic", "主题"],
    ["organization", "组织"],
    ["person", "人物"],
  ]) {
    await user.click(button(label));
    await screen.findByRole("heading", { name: label + "目录" });
    const rail = within(
      screen.getByRole("complementary", { name: "实体目录" }),
    );
    if (kind === "project" || kind === "topic") {
      expect(await screen.findByText("关联人员 (1)")).toBeVisible();
      expect(button("查看关联文档")).toBeVisible();
      expect(rail.queryByText("林知夏")).toBeNull();
    }
    expect(button(label)).toHaveAttribute("aria-current", "page");
    await user.click(rail.getByRole("button", { name: "+ 新建" + label }));
    expect(field("类型")).toHaveValue(kind);
    expect(field("名称")).toHaveFocus();
    await user.type(field("名称"), "新" + label + "{Enter}");
    await screen.findByRole("heading", { name: "新" + label });
    expect(dock).toHaveValue("待办草稿");
    expect(field("Personal Agent 指令输入")).toBe(dock);
  }
});
it("locates people from distinct same-name branches, returns to source and reparents a loose team", async () => {
  const { user, first, second, unassigned, client } = openAppWithData(
    await setup(),
  );
  await screen.findByRole("heading", { name: "林知夏" });
  await user.click(button("组织"));
  await screen.findByRole("heading", { name: "迦智" });
  await user.click(button("收起迦智"));
  expect(screen.getAllByText("研发部")).toHaveLength(1);
  await user.click(button("展开迦智"));
  for (const [index, person, org] of [
    [0, "林知夏", first.organizationName],
    [1, "周南", second.organizationName],
  ] as const) {
    await user.click(screen.getAllByText("研发部")[index]);
    await screen.findByRole("heading", { name: "研发部" });
    expect(await screen.findByText("现任人员 (1)")).toBeVisible();
    await user.click(screen.getByText(person));
    await screen.findByRole("heading", { name: person });
    await user.click(button("← 返回" + org + " / 研发部"));
    await screen.findByRole("heading", { name: "研发部" });
  }
  await user.click(screen.getByText(unassigned.name));
  await screen.findByRole("heading", { name: unassigned.name });
  expect(screen.getByText("暂无现任人员")).toBeVisible();
  await user.click(button("编辑常用资料"));
  fill("所属组织", "迦智");
  await user.click(button("保存"));
  expect(await screen.findByText("所属组织 · 迦智")).toBeVisible();
  expect((await client.resolveEntity(unassigned.ref.id)).organizationId).toBe(
    first.organizationId,
  );
  await user.click(button("在迦智新建部门"));
  expect(field("所属组织")).toHaveValue("迦智");
  expect(field("类型")).toHaveValue("team");
});
function openAppWithData(ws: Awaited<ReturnType<typeof setup>>) {
  return { ...ws, ...openApp(ws) };
}
it("suspends and restores filters, scopes department options and reveals a cross-category hit", async () => {
  const { user, first, second } = openAppWithData(await setup());
  await screen.findByRole("heading", { name: "林知夏" });
  const directory = () =>
    within(screen.getByRole("complementary", { name: "实体目录" }));
  expect(screen.getByText("研发部 · 山岚")).toBeVisible();
  await user.selectOptions(field("按组织筛选"), first.organizationId);
  expect(screen.queryByText("研发部 · 山岚")).toBeNull();
  await user.selectOptions(field("按部门筛选"), first.departmentId);
  await user.selectOptions(field("按标签筛选"), "技术合作");
  expect(directory().getByText("1 份档案")).toBeVisible();
  fill("跨分类搜索", "山岚");
  await user.click(button("清空搜索"));
  expect(field("按部门筛选")).toHaveValue(first.departmentId);
  expect(field("按标签筛选")).toHaveValue("技术合作");
  await user.selectOptions(field("按组织筛选"), second.organizationId);
  expect(field("按部门筛选")).toHaveValue("");
  fill("跨分类搜索", "研发部");
  await user.click(await directory().findByText("部门团队 · 山岚"));
  await screen.findByRole("heading", { name: "研发部" });
  expect(screen.getByText("所属组织 · 山岚")).toBeVisible();
  expect(field("跨分类搜索")).toHaveValue("");
  expect(screen.getByRole("heading", { name: "组织目录" })).toBeVisible();
  expect(field("按标签筛选")).toHaveValue("");
});

it("keeps compact and collapsed category navigation reachable and restores keyboard focus", async () => {
  const width = window.innerWidth;
  const preference = localStorage.getItem("codesk.sidebar.collapsed");
  try {
    window.innerWidth = 390;
    localStorage.setItem("codesk.sidebar.collapsed", "1");
    const { user } = openApp(await setup());
    await screen.findByRole("heading", { name: "林知夏" });
    const dock = field("Personal Agent 指令输入");
    await user.type(dock, "草稿");
    await user.click(button("档案库"));
    await user.keyboard("{Escape}");
    expect(button("档案库")).toHaveFocus();
    let current = "人物";
    for (const name of ["组织", "主题", "项目", "人物"]) {
      await user.click(button("切换分类，当前" + current));
      await user.click(button(name));
      const rail = screen.getByRole("complementary", { name: "实体目录" });
      await waitFor(() => expect(rail).toHaveClass("is-drawer-open"));
      expect(within(rail).getByText("+ 新建" + name)).toBeVisible();
      await user.keyboard("{Escape}");
      await waitFor(() => expect(button(name + "目录")).toHaveFocus());
      await user.click(button("新建" + name));
      expect(field("名称")).toHaveFocus();
      await user.click(button("取消"));
      expect(dock).toHaveValue("草稿");
      current = name;
    }
  } finally {
    window.innerWidth = width;
    if (preference === null)
      localStorage.removeItem("codesk.sidebar.collapsed");
    else localStorage.setItem("codesk.sidebar.collapsed", preference);
  }
});
it("requires explicit removal before changing a person with jobs to another kind", async () => {
  const { user } = openApp();
  await user.click(await screen.findByText("+ 新建人物"));
  await user.click(button("+ 添加任职"));
  fill("职位", "顾问");
  await user.selectOptions(field("类型"), "project");
  expect(field("类型")).toHaveValue("person");
  expect(field("职位")).toHaveValue("顾问");
  await user.click(button("移除任职 1"));
  await user.selectOptions(field("类型"), "project");
  expect(field("类型")).toHaveValue("project");
});

it("ignores a late search response after changing queries and clearing search", async () => {
  const ws = await setup();
  let resolve!: (hits: Awaited<ReturnType<typeof ws.client.queryEntities>>) => void;
  const promise = new Promise<Awaited<ReturnType<typeof ws.client.queryEntities>>>(
    (done) => {
      resolve = done;
    },
  );
  vi.mocked(ws.client.queryEntities).mockReturnValueOnce(promise);
  openApp(ws);
  await screen.findByRole("heading", { name: "林知夏" });
  const rail = within(screen.getByRole("complementary", { name: "实体目录" }));
  fill("跨分类搜索", "旧搜索");
  await waitFor(() => expect(ws.client.queryEntities).toHaveBeenCalledWith("", "旧搜索"));
  fill("跨分类搜索", "山岚");
  await waitFor(() => expect(ws.client.queryEntities).toHaveBeenCalledWith("", "山岚"));
  resolve([ws.one]);
  await rail.findByText("山岚");
  expect(rail.queryByText("周南")).toBeNull();
  fill("跨分类搜索", "周南");
  await rail.findByText("周南");
  expect(rail.queryByText("林知夏")).toBeNull();
  fill("跨分类搜索", "");
  expect(rail.getByText("林知夏")).toBeVisible();
});

it("allows a queued history resize callback after navigation removes the section", async () => {
  const ws = await setup();
  await ws.client.saveEntity({
    ...ws.one,
    affiliations: [{ ...job, isCurrent: false }],
  });
  const callbacks: (() => void)[] = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(node: Element) {
        if (node.matches(".cd-org-stage, .pf-grid details"))
          callbacks.push(() => this.callback([], this));
      }
      disconnect() {}
      unobserve() {}
    },
  );
  try {
    const { user } = openApp(ws);
    await screen.findByText("历史履历 · 曾任 (1)");
    // Jobs registers its observer in a passive effect after the history is rendered.
    await waitFor(() => expect(callbacks.length).toBeGreaterThan(0));
    await user.click(button("主题"));
    await screen.findByRole("heading", { name: "主题目录" });
    expect(() => callbacks.forEach((cb) => cb())).not.toThrow();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("preserves reciprocal relationships across edits, renames and merges without transferring membership", async () => {
  const { client, first, second, entities } = await setup();
  const a = await client.resolveEntity(first.organizationId),
    b = await client.resolveEntity(second.organizationId);
  const c = await client.saveEntity({
    ...base,
    kind: "organization",
    name: "新公司",
  });
  const d = {
    id: "",
    revision: 0,
    source: a.ref,
    target: b.ref,
    forward: "子公司",
    reverse: "母公司",
  };
  const r = await client.saveOrganizationRelation(d);
  await expect(client.deleteObject(b.ref)).rejects.toThrow("active");
  await expect(
    client.saveOrganizationRelation({ ...d, source: b.ref }),
  ).rejects.toThrow();
  await expect(
    client.saveOrganizationRelation({
      ...d,
      source: b.ref,
      target: a.ref,
      forward: "母公司",
      reverse: " 子公司 ",
    }),
  ).rejects.toThrow("duplicate");
  await expect(
    client.saveOrganizationRelation({ ...r, target: c.ref }),
  ).rejects.toThrow("conflict");
  await expect(
    client.saveOrganizationRelation({ ...d, forward: "文".repeat(171) }),
  ).rejects.toThrow();
  const partner = await client.saveOrganizationRelation({
    ...d,
    forward: "合作伙伴",
    reverse: "合作伙伴",
  });
  const edit = await client.saveOrganizationRelation({
    ...r,
    source: b.ref,
    target: a.ref,
    forward: "总公司",
    reverse: "分公司",
  });
  await expect(
    client.endOrganizationRelation(r.id, r.revision),
  ).rejects.toThrow("conflict");
  await client.endOrganizationRelation(edit.id, edit.revision);
  expect(await client.listOrganizationRelations(b.ref.id)).toEqual([partner]);
  expect(membersOf(entities, a)).toHaveLength(1);
  const renamed = await client.saveEntity({ ...b, name: "山岚科技" });
  expect((await client.listOrganizationRelations(a.ref.id))[0].targetName).toBe(
    "山岚科技",
  );
  expect(
    (await client.organizationRelationHistory(b.ref.id))[0].sourceName,
  ).toBe("山岚");
  await client.saveOrganizationRelation({
    ...d,
    target: c.ref,
    forward: "合作伙伴",
    reverse: "合作伙伴",
  });
  await client.saveOrganizationRelation({
    ...d,
    source: renamed.ref,
    target: c.ref,
  });
  await client.mergeEntities(renamed.ref, c.ref);
  expect(await client.listOrganizationRelations(c.ref.id)).toHaveLength(1);
  expect(
    (await client.organizationRelationHistory(c.ref.id)).map((r) => r.action),
  ).toEqual(
    expect.arrayContaining([
      "merged_self",
      "merged_duplicate",
      "ended",
      "edited",
      "created",
    ]),
  );
});

it("creates relationships by explicit ID and edits and ends from opposite sides", async () => {
  // jsdom lacks the native dialog lifecycle. Chromium covers top-layer focus and Esc.
  HTMLDialogElement.prototype.showModal ??= function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close ??= function () {
    this.open = false;
  };
  const { user, client, first, second } = openAppWithData(await setup());
  await screen.findByRole("heading", { name: "林知夏" });
  await user.click(button("组织"));
  await screen.findByRole("heading", { name: "迦智" });
  await user.click(button("＋ 添加关系"));
  expect(button("保存关系")).toBeDisabled();
  await user.selectOptions(field("关联组织"), second.organizationId);
  await user.click(button("保存关系"));
  await user.click(await screen.findByText("子公司 · 山岚 ›"));
  await user.click(await screen.findByLabelText("编辑关系 母公司 · 迦智"));
  expect(field("关联组织")).toBeDisabled();
  await user.selectOptions(field("对方是「山岚」的"), "-1");
  fill("正向称谓", "   ");
  fill("反向称谓", "联合实验室");
  expect(button("保存关系")).toBeDisabled();
  fill("正向称谓", "发起单位");
  await user.click(button("保存关系"));
  await user.click(await screen.findByText("发起单位 · 迦智 ›"));
  await user.click(await screen.findByLabelText("解除关系 联合实验室 · 山岚"));
  await user.click(button("确认解除"));
  expect(await screen.findByText(/解除 · rel_/)).toBeVisible();
  expect(await client.listOrganizationRelations(first.organizationId)).toEqual(
    [],
  );
});

async function openChat() {
  const ws = await setup(true);
  await ws.client.saveEntity({ ...base, kind: "topic", name: "视觉定位" });
  await ws.client.saveEntity({ ...base, kind: "project", name: "仓储导航" });
  const { user } = openApp(ws);
  await screen.findByRole("heading", { name: "林知夏" });
  const dock = field("Personal Agent 指令输入");
  const choose = async (text: string, match: RegExp) => {
    fill("Personal Agent 指令输入", text);
    const list = await screen.findByRole("listbox", { name: "参考对象" });
    await user.click(await within(list).findByRole("option", { name: match }));
  };
  const send = async () => {
    await user.click(button("发送对话"));
    await user.click(
      await screen.findByRole("button", { name: "确认授权并发送" }),
    );
  };
  return { ...ws, user, dock, choose, send };
}
it("keeps unselected text global, honors composition, keyboard focus, Escape and clears selected references", async () => {
  const { user, client, dock, choose, send } = await openChat();
  await user.type(dock, "a@example.com");
  expect(dock).toHaveAttribute("aria-expanded", "false");
  await send();
  await waitFor(() => expect(dock).toHaveValue(""));
  const request = vi.mocked(client.chat).mock.calls[0][0];
  expect(request).not.toHaveProperty("page");
  expect(request).not.toHaveProperty("references");
  fireEvent.compositionStart(dock);
  fill("Personal Agent 指令输入", "了解 @研发");
  fireEvent.keyDown(dock, { key: "Enter", isComposing: true });
  expect(dock).toHaveAttribute("aria-expanded", "false");
  fireEvent.compositionEnd(dock);
  const list = await screen.findByRole("listbox");
  await within(list).findByRole("option", { name: /研发部.*迦智/ });
  expect(
    within(list).getByRole("option", { name: /研发部.*山岚/ }),
  ).toBeVisible();
  fireEvent.keyDown(dock, { key: "ArrowDown" });
  expect(dock).toHaveAttribute("aria-activedescendant", "cd-choice-0");
  fireEvent.keyDown(dock, { key: "Enter" });
  expect(dock).toHaveValue("了解 ");
  await choose("了解 @研发", /研发部.*迦智/);
  expect(screen.getAllByRole("button", { name: /移除引用/ })).toHaveLength(1);
  for (const n of ["林知夏", "迦智", "视觉定位", "仓储导航"])
    await choose("了解 @" + n, new RegExp(n));
  expect(screen.getAllByRole("button", { name: /移除引用/ })).toHaveLength(5);
  await user.click(button("清空引用"));
  fill("Personal Agent 指令输入", "了解 @无结果");
  await screen.findByText("没有匹配的档案，换个名称试试。");
  fireEvent.keyDown(dock, { key: "Escape" });
  expect(dock).toHaveValue("了解 @无结果");
  fill("Personal Agent 指令输入", "了解 @未选");
  fireEvent.keyDown(dock, { key: "Enter" });
  expect(dock).toHaveAttribute("aria-expanded", "false");
  expect(client.chat).toHaveBeenCalledTimes(1);
});
it("sends ordered refs only, keeps draft on failure and checks revisions again before retry", async () => {
  const { user, client, dock, choose, send, one, first } = await openChat();
  await choose("复盘 @研发", /迦智/);
  await choose("复盘 @林知夏", /林知夏/);
  await user.click(button("组织"));
  await screen.findByRole("heading", { name: "迦智" });
  vi.mocked(client.chat).mockRejectedValueOnce(Error("model_http_error: HTTP 503"));
  await send();
  await screen.findByRole("button", { name: "重试" });
  const call = vi.mocked(client.chat);
  expect(call.mock.calls[0][0]).not.toHaveProperty("references");
  expect(call.mock.calls[0][0].sources).toEqual([
    { ...(await client.resolveEntity(first.departmentId)).ref, kind: "field", part: "name" },
    { ...one.ref, kind: "field", part: "name" },
  ]);
  expect(call.mock.calls[0][0]).not.toHaveProperty("page");
  expect(dock).toHaveValue("复盘 ");
  await user.click(button("重试"));
  await user.click(await screen.findByRole("button", { name: "确认授权并发送" }));
  await waitFor(() => expect(dock).toHaveValue(""));
  expect(call.mock.calls[1][0].sources).toEqual(call.mock.calls[0][0].sources);
  expect(screen.queryByText("清空引用")).toBeNull();
  await user.type(dock, "下一条");
  await send();
  await waitFor(() => expect(dock).toHaveValue(""));
  expect(call.mock.calls[2][0]).not.toHaveProperty("references");
  await choose("保留 @林知夏", /林知夏/);
  call.mockRejectedValueOnce(Error("model_http_error: HTTP 503"));
  await send();
  await screen.findByRole("button", { name: "重试" });
  await client.saveEntity({ ...one, name: "改名" });
  await user.click(button("重试"));
  await screen.findByText("引用已失效。请移除后重新选择。");
  expect(call).toHaveBeenCalledTimes(4);
  expect(dock).toHaveValue("保留 ");
  expect(screen.getByRole("button", { name: /移除引用 林知夏/ })).toBeEnabled();
});

it("rejects mixed, hidden, stale and unsupported references atomically in the transport fixture", async () => {
  const { client, one, mockControls } = await setup(true);
  const config = await client.getModelConfig();
  const req = {
    task: "chat_demo",
    question: "核对",
    confirmed: false,
    scope: "private",
    sessionId: (await client.getChatHistory()).sessionId,
    version: (await client.disclosure.AccessCatalog()).draft.version,
    channel: (await client.disclosure.AccessCatalog()).channel,
    model: config.model,
    baseUrl: config.baseUrl,
  };
  const name = { ...one.ref, kind: "field", part: "name" };
  const onChat = vi.fn(() => ({
    text: "ok",
    truncated: false,
    batch: null,
    evidence: { mode: "keyword", objects: [], citations: [] },
  }));
  mockControls.onChat = onChat;
  for (const ref of [
    name,
    { ...name, kind: "claim" },
    { ...name, revision: 0 },
    { ...name, id: "missing" },
  ]) {
    await expect(client.previewChat({ ...req, sources: [name, ref] })).rejects.toThrow(
      "invalid_reference:",
    );
  }
  for (const extra of [
    { references: [one.ref] },
    { chunks: ["chunk"] },
    { model: "other" },
    { confirmed: true },
  ])
    await expect(client.previewChat({ ...req, ...extra })).rejects.toThrow("restricted");
  await expect(client.chat(req)).rejects.toThrow("consent_required");
  const q = { ...req, sources: [name] };
  const token = await client.previewChat(q);
  await expect(client.chat({ ...q, token, confirmed: true, question: "替换" })).rejects.toThrow(
    "restricted",
  );
  expect(onChat).not.toHaveBeenCalled();
  const confirmed = { ...q, confirmed: true, token: await client.previewChat(q) };
  await client.chat(confirmed);
  expect(onChat).toHaveBeenCalledWith(confirmed);
  await expect(client.chat(confirmed)).rejects.toThrow("restricted");
  expect(onChat).toHaveBeenCalledTimes(1);
});

it("distinguishes long branch names and blocks only the stale department before history or transport", async () => {
  const { client, user, dock, choose } = await openChat();
  const teams = [];
  for (const city of ["上海", "杭州"]) {
    const org = await client.saveEntity({
      ...base,
      kind: "organization",
      name: "华东智能制造产业技术创新联合研究院" + city + "分公司",
    });
    teams.push(
      await client.saveEntity({
        ...base,
        kind: "team",
        name: "研发部",
        organizationId: org.ref.id,
        organizationName: org.name,
      }),
    );
  }
  await choose("请核对 @研发", /上海分公司/);
  await choose("请核对 @研发", /杭州分公司/);
  const sh = screen.getByRole("button", { name: /移除引用 .*上海分公司/ });
  const hz = screen.getByRole("button", { name: /移除引用 .*杭州分公司/ });
  expect(sh).toHaveTextContent("上海分公司");
  expect(hz).toHaveTextContent("杭州分公司");
  expect(sh).toHaveTextContent(teams[0].ref.id);
  expect(hz).toHaveTextContent(teams[1].ref.id);
  await client.saveEntity({ ...teams[0], name: "平台研发部" });
  await user.click(button("发送对话"));
  await screen.findByText("引用已失效。请移除后重新选择。");
  expect(sh).toHaveAccessibleName(/已失效/);
  expect(hz).not.toHaveTextContent("已失效");
  expect(button("发送对话")).toBeDisabled();
  expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
  fireEvent.keyDown(dock, { key: "Enter" });
  expect(client.appendChatMessage).not.toHaveBeenCalled();
  expect(client.chat).not.toHaveBeenCalled();
  expect(dock).toHaveValue("请核对 ");
  // Recovery now happens inside the modal. The composer is inert behind it.
  const panel = within(screen.getByRole("dialog", consent));
  expect(panel.getByRole("button", confirmSend)).toBeDisabled();
  await user.click(panel.getByRole("button", {name:/移除.*平台研发部/}));
  await user.click(panel.getByRole("button", confirmSend));
  await waitFor(() => expect(dock).toHaveValue(""));
  expect(vi.mocked(client.chat).mock.calls[0][0].sources).toEqual([
    { ...teams[1].ref, kind: "field", part: "name" },
  ]);
});
it("keeps both references unmarked when only the server reports a group error", async () => {
  const { client, dock, choose, send } = await openChat();
  await choose("请核对 @研发", /迦智/);
  await choose("请核对 @研发", /山岚/);
  vi.mocked(client.chat).mockRejectedValueOnce(
    Error("invalid_reference: reselect or remove"),
  );
  await send();
  await screen.findByText(/请重新核对引用/);
  expect(screen.queryByText("已失效")).toBeNull();
  expect(screen.getAllByRole("button", { name: /移除引用/ })).toHaveLength(2);
  expect(dock).toHaveValue("请核对 ");
});

it("reserves the measured reference height and gap, then releases both on clear", async () => {
  let measure!: () => void;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(el: Element) {
        if (el.matches(".cd-references"))
          measure = () => this.callback([], this);
      }
      unobserve() {}
      disconnect() {}
    },
  );
  try {
    const { choose, dock, user } = await openChat();
    const column = dock.closest<HTMLElement>(".cd-main-column")!;
    const space = () => column.style.getPropertyValue("--cd-reference-space");
    await choose("草稿 @研发", /山岚/);
    const strip = column.querySelector(".cd-references")!;
    const rect = vi.spyOn(strip, "getBoundingClientRect");
    rect.mockReturnValue(new DOMRect(0, 0, 300, 46));
    measure();
    expect(space()).toBe("56px");
    await choose("草稿 @研发", /迦智/);
    rect.mockReturnValue(new DOMRect(0, 0, 300, 81));
    measure();
    expect(space()).toBe("91px");
    await user.click(button("清空引用"));
    measure();
    expect(space()).toBe("");
    expect(dock).toHaveValue("草稿 ");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("replaces ordinary aliases across a merge chain while preserving former names and unrelated hits", async () => {
  const { client } = createMockWorkspaceClient();
  const old = {
    text: "LinQA",
    scope: "称谓",
    source: "朋友",
    validFrom: date,
    validTo: "",
  };
  const keep = { ...old, text: "KeepQA", source: "同事" };
  const other = { ...keep, source: "名片" };
  const create = (name: string, alias: typeof old) =>
    client.saveEntity({ ...base, name, aliases: [alias] });
  const a = await create("甲方", old);
  const b = await create("乙方", keep);
  const c = await create("丙方", other);
  const separate = await create("旁人", old);
  const ab = await client.mergeEntities(a.ref, b.ref);
  const merged = await client.mergeEntities(ab.ref, c.ref);
  const former = [a, b].map(({ name }) => ({
    text: name,
    scope: "former_name",
    source: "merge",
    validFrom: "",
    validTo: "",
  }));
  const preserved = await client.saveEntity({
    ...merged,
    aliases: null,
    bio: "简介",
  });
  expect(preserved.aliases).toHaveLength(5);
  expect(preserved.aliases).toEqual(
    expect.arrayContaining([old, keep, other, ...former]),
  );
  await expect(
    client.saveEntity({ ...preserved, aliases: [keep, { ...old, text: " " }] }),
  ).rejects.toThrow();
  expect(await client.resolveEntity(a.ref.id)).toEqual(preserved);
  const renamed = { ...old, text: "NewQA" };
  const edited = await client.saveEntity({
    ...preserved,
    aliases: [renamed, keep, other],
  });
  expect(edited.aliases).toHaveLength(5);
  expect(edited.aliases).toEqual(
    expect.arrayContaining([renamed, keep, other, ...former]),
  );
  const hits = async (q: string) =>
    (await client.search(q)).map((h) => h.ref.id);
  expect(await hits(old.text)).toEqual([separate.ref.id]);
  expect(await hits(renamed.text)).toEqual([c.ref.id]);
  const cleared = await client.saveEntity({ ...edited, aliases: [] });
  await client.rebuildSearch();
  for (const id of [a.ref.id, b.ref.id, c.ref.id]) {
    const resolved = await client.resolveEntity(id);
    expect(resolved.ref).toEqual(cleared.ref);
    expect(resolved.aliases).toHaveLength(2);
    expect(resolved.aliases).toEqual(expect.arrayContaining(former));
  }
  expect(await hits(old.text)).toEqual([separate.ref.id]);
  expect(await hits(renamed.text)).toEqual([]);
  expect(await hits(keep.text)).toEqual([]);
  for (const name of [a.name, b.name])
    expect(await hits(name)).toEqual([c.ref.id]);
});

it("submits merged alias edits and an explicit empty array without resending the former name", async () => {
  const ws = createMockWorkspaceClient();
  const alias = {
    text: "LinQA",
    scope: "称谓",
    source: "朋友",
    validFrom: date,
    validTo: "",
  };
  const a = await ws.client.saveEntity({
    ...base,
    name: "甲",
    aliases: [alias],
  });
  const b = await ws.client.saveEntity({ ...base, name: "乙" });
  await ws.client.mergeEntities(a.ref, b.ref);
  const { user, client } = openApp(ws);
  await screen.findByRole("heading", { name: "乙" });
  await user.click(button("编辑别名与称谓"));
  expect(screen.getAllByLabelText("别名")).toHaveLength(1);
  expect(field("别名")).toHaveValue("LinQA");
  fill("别名", "NewQA");
  await user.click(button("保存"));
  await waitFor(() => expect(button("编辑别名与称谓")).toHaveFocus());
  expect(vi.mocked(client.saveEntity).mock.lastCall?.[0].aliases).toEqual([
    { ...alias, text: "NewQA" },
  ]);
  await user.click(button("编辑别名与称谓"));
  expect(screen.getAllByLabelText("别名")).toHaveLength(1);
  expect(field("别名")).toHaveValue("NewQA");
  await user.click(button("移除别名 1"));
  await user.click(button("保存"));
  await waitFor(() => expect(button("编辑别名与称谓")).toHaveFocus());
  expect(vi.mocked(client.saveEntity).mock.lastCall?.[0].aliases).toEqual([]);
  expect((await client.resolveEntity(a.ref.id)).aliases).toEqual([
    expect.objectContaining({ text: "甲", scope: "former_name" }),
  ]);
  expect(await client.search("LinQA")).toEqual([]);
  expect(await client.search("NewQA")).toEqual([]);
});

it.each(["Escape", "关闭"])("keeps new profile focus across the next frame after %s", async (action) => {
  const width = window.innerWidth;
  try {
    window.innerWidth = 390;
    const { user } = openApp(await setup());
    await screen.findByRole("heading", { name: "林知夏" });
    await user.click(button("人物目录"));
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation(cb => frames.push(cb));
    if (action === "Escape") await user.keyboard("{Escape}");
    else await user.click(button(action));
    await user.click(button("新建人物"));
    expect(field("名称")).toHaveFocus();
    for (const frame of frames.splice(0)) frame(performance.now());
    expect(field("名称")).toHaveFocus();
  } finally {
    window.innerWidth = width;
  }
});

it("restores edit focus as soon as the saved profile renders before the next frame", async () => {
  const { user } = openApp(await setup());
  await screen.findByRole("heading", { name: "林知夏" });
  await user.click(button("编辑简介和标签"));
  fill("简介 / 备注", "更新简介");
  vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
  await user.click(button("保存"));
  await screen.findByText("更新简介");
  expect(button("编辑简介和标签")).toHaveFocus();
});

const question = "请核对合成任职";
const consent = { name: "确认远端模型与检索范围授权" };
const confirmSend = { name: "确认授权并发送" };

async function openSelfConsent(mode: "none" | "valid" | "blocked" | "stale" | "denied") {
  const ws = await openChat();
  const { client, choose, mockControls, dock, user } = ws;
  const self = await client.saveEntity({
    ...base,
    name: "本人",
    affiliations: [{ ...job, organizationName: "合成组织", title: "测试员" }],
  });
  // Model the catalog projection of a captured entity with object_version
  // lineage (resourceSpec.rows). This is distinct from PlanChat denial.
  if (mode === "blocked") mockControls.unavailableEntityNames.add(self.ref.id);
  if (mode === "denied") vi.mocked(client.planChat).mockRejectedValueOnce(Error("restricted"));
  if (mode !== "none") await choose("@本人", /本人/);
  if (mode === "stale") await client.saveEntity({ ...self, bio: "已更正" });
  fill("Personal Agent 指令输入", question);
  if (mode === "none") await user.click(button("发送对话"));
  else fireEvent.keyDown(dock, { key: "Enter" });
  const fieldRef = (name: string) => ({
    ...ws.entities.find((e) => e.name === name)!.ref,
    kind: "field",
    part: "name",
  });
  const extras = ["视觉定位", "仓储导航"];
  async function selectTwo() {
    const panel = within(await screen.findByRole("dialog", consent));
    await user.click(await panel.findByText(/选择参考资料/));
    await user.click(panel.getByRole("checkbox",{name:/自动补充/}));
    const filter = panel.getByRole("searchbox", { name: "筛选来源" });
    for (const name of extras) {
      await user.clear(filter);
      await user.type(filter, name);
      await user.click(panel.getByRole("checkbox", { name: new RegExp(name) }));
    }
    expect(panel.getByRole("checkbox", { name: /仓储导航/ })).toBeChecked();
    return panel;
  }
  async function confirm(includeSelf: boolean, withExtras = true) {
    const send = await screen.findByRole("button", confirmSend);
    await waitFor(() => expect(send).toBeEnabled());
    const preview = vi.mocked(client.planChat).mock;
    const request = preview.calls.at(-1)![0];
    expect(request).toMatchObject({
      question, confirmed: false, scope: "private",
      sources: [
        ...(includeSelf ? [fieldRef("本人")] : []),
        ...(withExtras ? extras.map(fieldRef) : []),
      ],
    });
    const plan = await preview.results.at(-1)!.value;
    const token = plan.request.token;
    expect(token).toBeTruthy();
    expect(plan.request).toEqual({...request,token});
    expect(client.previewChat).not.toHaveBeenCalled();
    expect(client.chat).not.toHaveBeenCalled();
    await user.click(send);
    await waitFor(() => expect(dock).toHaveValue(""));
    expect(vi.mocked(client.chat).mock.calls).toEqual([
      [{ ...request, confirmed: true, token }],
    ]);
  }
  return { ...ws, selectTwo, confirm };
}

it.each(["none", "valid"] as const)(
  "DEA-763 sends two checked fields with the last preview (mention: %s)",
  async (mode) => {
    const { selectTwo, confirm } = await openSelfConsent(mode);
    await selectTwo();
    await confirm(mode === "valid");
  },
);

it.each([false, true])(
  "DEA-763 keeps unavailable @本人 actionable until explicit removal (two checked: %s)",
  async (two) => {
    const { user, client, dock, selectTwo, confirm } = await openSelfConsent("blocked");
    const panel = within(await screen.findByRole("dialog", consent));
    await panel.findByRole("alert");
    if (two) await selectTwo();
    expect(client.planChat).not.toHaveBeenCalled();
    expect(client.chat).not.toHaveBeenCalled();
    expect(dock).toHaveValue(question);
    expect.soft(panel.queryByRole("button", confirmSend)).toBeDisabled();
    if (two) expect.soft(panel.queryByText(/2 项可用，1 项需处理/)).toBeVisible();
    await user.click(panel.getByRole("button", { name: /移除.*本人/ }));
    expect(dock).toHaveValue(question);
    if (two) expect(panel.getByRole("searchbox")).toHaveValue("仓储导航");
    expect(vi.mocked(client.planChat).mock.calls.at(-1)![0]).toMatchObject({
      manualOnly:two, excluded:[expect.objectContaining({kind:"field",part:"name"})]
    });
    await confirm(false, two);
  },
);

it("DEA-763 requires explicit replacement of stale @本人 before preview", async () => {
  const { user, client, dock, selectTwo, confirm } = await openSelfConsent("stale");
  await screen.findByRole("alert");
  expect(client.planChat).not.toHaveBeenCalled();
  expect(client.chat).not.toHaveBeenCalled();
  expect(dock).toHaveValue(question);
  const panel = await selectTwo();
  await user.click(panel.getByRole("button", { name: /替换.*本人/ }));
  await confirm(true);
});

it("DEA-763 never sends on preview denial and rechecks before confirmation", async () => {
  const { client, user, dock, confirm } = await openSelfConsent("denied");
  const panel = within(await screen.findByRole("dialog", consent));
  await panel.findByRole("alert");
  expect(client.planChat).toHaveBeenCalledTimes(1);
  expect(client.chat).not.toHaveBeenCalled();
  expect.soft(panel.queryByRole("button", confirmSend)).toBeDisabled();
  await user.click(panel.getByRole("button", { name: "重新预览" }));
  expect(dock).toHaveValue(question);
  await confirm(true, false);
  expect(client.planChat).toHaveBeenCalledTimes(2);
});

it("DEA-763 keeps the question on cancel and reopens with a fresh preview", async () => {
  const { client, user, dock, confirm } = await openSelfConsent("none");
  const panel = within(await screen.findByRole("dialog", consent));
  await panel.findByRole("button", confirmSend);
  await user.click(panel.getByRole("button", { name: "取消" }));
  expect(dock).toHaveValue(question);
  expect(client.chat).not.toHaveBeenCalled();
  await user.click(button("发送对话"));
  await confirm(false, false);
  expect(client.planChat).toHaveBeenCalledTimes(2);
});

it("DEA-763 isolates authorization and restores the draft through repeated Escape", async () => {
  const { user, dock, client } = await openChat();
  await user.type(dock, question);
  const sidebar = document.querySelector<HTMLElement>(".cd-sidebar")!;
  for (let i = 0; i < 2; i++) {
    await user.keyboard("{Enter}");
    const panel = await screen.findByRole("dialog", consent);
    expect(sidebar.inert).toBe(true);
    expect(panel).toContainElement(document.activeElement as HTMLElement);
    expect(document.querySelectorAll(".cd-layer-veil:not([hidden])")).toHaveLength(1);
    await user.keyboard("{Escape}");
    expect(sidebar.inert).toBeFalsy();
    expect(document.querySelector(".cd-layer-veil")).toBeNull();
    expect(dock).toHaveFocus();
    expect(dock).toHaveValue(question);
  }
  expect(client.chat).not.toHaveBeenCalled();
});

it("counts live identities once and leaves profile text to full-text search", async () => {
  const ws = await setup();
  const alias = { text: "松林", scope: "简称", source: "测试", validFrom: "", validTo: "" };
  for (const name of ["第一机构", "第二机构"])
    await ws.client.saveEntity({
      ...base, kind: "organization", name,
      aliases: [alias, { ...alias, text: "松林分部" }],
    });
  await ws.client.saveEntity({
    ...base, name: "旧档案", aliases: [{ ...alias, validTo: "2001-01-01T00:00:00Z" }],
  });
  await ws.client.saveEntity({ ...base, name: "提及者", bio: "松林" });
  openApp(ws);
  await screen.findByRole("heading", { name: "林知夏" });
  const rail = within(screen.getByRole("complementary", { name: "实体目录" }));
  fill("跨分类搜索", "松林");
  await rail.findByText("全部分类 · 2 项");
  expect(rail.getByText("第一机构")).toBeVisible();
  expect(rail.getByText("第二机构")).toBeVisible();
  expect(rail.queryByText("旧档案")).toBeNull();
  expect(rail.queryByText("提及者")).toBeNull();
  expect(await ws.client.search("松林")).toContainEqual(expect.objectContaining({ title: "提及者" }));
});

it("rejects conflicting heads without reporting an empty directory and retries by ID", async () => {
  const ws = await setup();
  const query = vi.mocked(ws.client.queryEntities);
  query.mockResolvedValueOnce([
    ws.one,
    { ...ws.one, ref: { ...ws.one.ref, revision: ws.one.ref.revision + 1 } },
  ]).mockResolvedValueOnce([ws.one, ws.one]);
  const { user } = openApp(ws);
  await screen.findByRole("heading", { name: "林知夏" });
  const rail = within(screen.getByRole("complementary", { name: "实体目录" }));
  fill("跨分类搜索", "知夏");
  await rail.findByText("未能核实档案");
  expect(rail.queryByText(/没有匹配|0 项/)).toBeNull();
  await user.click(rail.getByRole("button", { name: "重试" }));
  await rail.findByText("全部分类 · 1 项");
  expect(rail.getAllByText("林知夏")).toHaveLength(1);
});
