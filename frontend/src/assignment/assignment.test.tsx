import { AssignmentQuery } from "./AssignmentQuery";
import { Followup } from "./Followup";
import { emptyProfile } from "../test/profileFixture";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { it, expect, vi, beforeAll } from "vitest";
import { ChatAssignment } from "./ChatAssignment";
import { BatchApprovalPanel } from "../components/BatchApprovalPanel";
import {
  identity,
  people,
  arrange,
  validate,
  type Row,
  type Batch,
} from "./model";
import { createMockWorkspaceClient } from "../test/mockWorkspaceClient";
import { Assignments } from "./Assignments";
const source = {
  task: "assignment_test",
  at: "2026-12-14T01:20:00Z",
  zone: "Asia/Shanghai",
  messageId: "message",
  body: "王工答应周三给我资料，周五交方案",
  intent: "assignment",
};
const work = { kind: "work_item", id: "work", revision: 3 };
const person = { name: "王工", role: "waiting", entity: null, candidates: [] };
function row(id: string, patch: Partial<Row> = {}): Row {
  return {
    id,
    kind: "work",
    parent: "",
    blockedBy: [],
    title: id,
    quote: source.body,
    due: "",
    deliverable: "",
    selected: true,
    roles: [],
    matches: [],
    distinct: false,
    waits: [],
    ...patch,
  };
}
function setup(rows: Row[]) {
  const batch: Batch = {
    batchId: "plan",
    rev: 1,
    digest: "v1",
    state: "pending",
    skipped: [],
    task: source.task,
    assignmentSource: source,
    items: rows.map((assignment) => ({
      kind: "assignment",
      id: assignment.id,
      title: assignment.title,
      body: "",
      assignment,
    })),
  };
  const { client } = createMockWorkspaceClient();
  client.batchesByTask = async () => [{ ...batch, itemCount: rows.length }];
  client.showBatch = vi.fn(async () => structuredClone(batch));
  client.editAssignment = vi.fn(async (q) => {
    if (
      !q.operationId ||
      q.rev !== batch.rev ||
      q.digest !== batch.digest ||
      q.batchId !== batch.batchId ||
      q.rows?.length !== rows.length
    )
      throw Error();
    batch.digest = "v" + ++batch.rev;
    batch.items = q.rows.map((assignment: Row) => ({
      kind: "assignment",
      id: assignment.id,
      title: assignment.title,
      body: "",
      assignment,
    }));
    return structuredClone(batch);
  });
  const props = {
    workspace: client,
    onMutated: vi.fn(),
    onNavigate: vi.fn(),
    refreshTick: 0,
  };
  const chat = (
    <ChatAssignment
      {...props}
      session="local"
      task={source.task}
      stamp={source.at + " " + source.zone}
      messageId={source.messageId}
      body={source.body}
    />
  );
  const panel = (
    <BatchApprovalPanel
      {...props}
      preview={[{ ...batch, itemCount: rows.length }]}
    />
  );
  return { chat, panel, client, batch, props };
}
beforeAll(() => {
  HTMLDialogElement.prototype.showModal ??= function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close ??= function () {
    this.open = false;
  };
});
it("rejects self, mixed cycles, missing targets and unselected prerequisites; preserves dependencies on reparent", () => {
  const a = row("a"),
    b = row("b", { parent: "a", kind: "child" }),
    c = row("c", { blockedBy: ["b"] });
  expect(validate([a, b, c])).toBe("");
  for (const id of ["a", "b", "c", "missing"])
    expect(validate([{ ...a, blockedBy: [id] }, b, c])).not.toBe("");
  expect(validate([a, { ...b, selected: false }, c])).toContain("c");
  expect(
    arrange([a, b, c], { ...c, parent: "a", kind: "child" }, "first").map(
      (r) => [r.id, r.blockedBy],
    ),
  ).toEqual([
    ["a", []],
    ["c", ["b"]],
    ["b", []],
  ]);
  expect(
    arrange(
      [a, b, c],
      { ...c, parent: "a", kind: "check", due: "2026-12-18" },
      "",
    )[2],
  ).toMatchObject({ blockedBy: [], due: "", parent: "a" });
});
it("shares saved selection and version, reads back a lost receipt and never resubmits after remount", async () => {
  const user = userEvent.setup();
  const { chat, panel, client, batch } = setup([row("方案"), row("约会")]);
  client.reviewBatch = vi.fn(async () => {
    batch.state = "applied";
    batch.rev++;
    throw Error("lost");
  });
  const ui = render(
    <>
      {chat}
      {panel}
    </>,
  );
  const cards = await screen.findAllByRole("article", { name: "确认交办事项" });
  await waitFor(() =>
    expect(
      screen.getAllByRole("article", { name: "确认交办事项" }),
    ).toHaveLength(2),
  );
  await user.click(within(cards[0]).getByLabelText("采纳约会"));
  await waitFor(() =>
    expect(screen.getAllByText("已勾选 1 / 2")).toHaveLength(2),
  );
  const other = within(
    screen.getAllByRole("article", { name: "确认交办事项" })[1],
  );
  await user.click(other.getByText("核对所选内容"));
  expect(client.reviewBatch).not.toHaveBeenCalled();
  await user.click(other.getByText("确认创建 1 项"));
  await screen.findAllByText(/已生效 · v3/);
  expect(client.reviewBatch).toHaveBeenCalledWith({
    batchId: "plan",
    digest: "v2",
    rev: 2,
    action: "apply",
    skip: [],
    operationId: expect.any(String),
  });
  ui.unmount();
  render(chat);
  await screen.findByText(/已生效 · v3/);
  expect(client.reviewBatch).toHaveBeenCalledTimes(1);
});
it("keeps a required parent, blocks duplicate creation and allows rejecting without edits", async () => {
  const { chat, client } = setup([
    row("方案", {
      matches: [
        {
          ref: work,
          title: "旧方案",
          assignor: "主管",
          due: "",
          deliverable: "",
          reason: "同名",
        },
      ],
    }),
    row("子项", { kind: "child", parent: "方案" }),
  ]);
  render(chat);
  const user = userEvent.setup();
  await user.click(await screen.findByLabelText("采纳方案"));
  expect(screen.getByLabelText("采纳方案")).toBeChecked();
  expect(client.editAssignment).not.toHaveBeenCalled();
  await user.click(screen.getByText("核对所选内容"));
  expect(screen.getByRole("alert")).toHaveTextContent("相似事项");
  await user.click(screen.getByText("拒绝创建"));
  await user.click(screen.getByText("确认拒绝"));
  expect(client.reviewBatch).toHaveBeenCalledWith(
    expect.objectContaining({ action: "reject", skip: [] }),
  );
});
it("keeps the item due date separate and removes the suggested promise after changing expected reply", async () => {
  const { chat, client } = setup([
    row("方案", {
      due: "2026-12-18",
      waits: [
        {
          person,
          quote: source.body,
          expected: "2026-12-16",
          body: "资料",
          status: "waiting",
          promise: { kind: "commitment", id: "p", revision: 2 },
          link: true,
        },
      ],
    }),
  ]);
  const user = userEvent.setup();
  render(chat);
  await user.click(await screen.findByText("编辑"));
  await user.clear(screen.getByLabelText("预计回复"));
  await user.click(screen.getByText("保存到草稿"));
  expect(client.editAssignment).toHaveBeenCalledWith(
    expect.objectContaining({
      rows: [
        expect.objectContaining({
          due: "2026-12-18",
          waits: [
            expect.objectContaining({
              expected: "",
              promise: null,
              link: false,
            }),
          ],
        }),
      ],
    }),
  );
  expect(screen.queryByText(/关联王工/)).toBeNull();
});
it("keeps denied messages local and recovers a batch on retry without a second model call", async () => {
  const { chat, client, batch } = setup([row("方案")]);
  const ref = { kind: "conversation_message", id: "m", revision: 1 };
  const lookup = client.batchesByTask;
  client.batchesByTask = async () => [];
  client.recordAssignment = vi.fn(async () => ref);
  let ai = "deny";
  client.disclosure.AccessCatalog = async () => ({
    draft: {
      version: "v",
      bindings: [{ ref, ai, models: ["test"], scopes: [], override: [] }],
      scopes: [],
      projects: [],
    },
    items: [{ label: "原话", ref, selectable: true }],
    channel: "test",
    model: "test",
    identities: [],
  });
  client.suggestAssignment = vi.fn(async () => {
    client.batchesByTask = lookup;
    throw Error("lost");
  });
  render(chat);
  await screen.findByText(/禁止 AI/);
  expect(screen.queryByText("确认仅处理这条原话")).toBeNull();
  expect(client.recordAssignment).toHaveBeenCalledWith(
    "local",
    "message",
    source.at,
    source.zone,
  );
  const user = userEvent.setup();
  ai = "models";
  await user.click(screen.getByText("重新核对"));
  await user.click(await screen.findByText("确认仅处理这条原话"));
  await screen.findByRole("alert");
  await user.click(screen.getByText("重新核对"));
  await screen.findByText("确认交办事项");
  expect(batch.state).toBe("pending");
  expect(client.suggestAssignment).toHaveBeenCalledTimes(1);
  expect(client.suggestAssignment).toHaveBeenCalledWith({
    version: "v",
    channel: "test",
    audience: [],
    confirmed: true,
    refs: [ref],
  });
  expect(client.chat).not.toHaveBeenCalled();
});
it("reads current work titles and revision, and checks a formal list independently", async () => {
  const { client, props } = setup([]);
  const main = {
    source,
    batchId: "plan",
    checked: false,
    work,
    row: row("方案", { roles: [{ ...person, role: "reporter" }] }),
  };
  client.queryAssignments = async () => [{ ...main, flags: ["report"] }];
  client.assignmentDetails = async () => [
    main,
    { ...main, row: row("核对参数", { parent: "方案", kind: "check" }) },
  ];
  const ref = { ...work, revision: 4 };
  client.listWorkItems = async () => [
    {
      ref,
      title: "新方案",
      priority: "",
      goal: "",
      status: "open",
      acceptance: "",
      ownerId: "",
      blockedBy: [],
      blocks: [],
      createdAt: "",
      updatedAt: "",
      externalPhase: "",
      providerId: "",
    },
  ];
  client.checkAssignment = vi.fn(async () => {});
  const ui = render(<Assignments {...props} />);
  await screen.findByText("新方案");
  ui.rerender(<Assignments {...props} item="work" />);
  await userEvent.click(await screen.findByLabelText("核对参数"));
  expect(client.checkAssignment).toHaveBeenCalledWith(ref, "核对参数", true);
});
it("stages the compensation before permitting rejection and preserves the manual change", async () => {
  const { client, props, batch } = setup([]);
  Object.assign(batch, {
    batchId: "restore",
    state: "draft",
    task: "revert:assignment_test",
    assignmentSource: null,
    items: [
      {
        kind: "compensation",
        type: "work_item",
        title: "方案",
        id: "a",
        body: "{}",
      },
    ],
    restores: {
      a: {
        current: '{"title":"手改方案"}',
        proposed: '{"deleted":true}',
        modified: true,
        stale: false,
      },
    },
  });
  client.stage = vi.fn(async () => {
    batch.state = "pending";
    batch.digest = "submitted";
    batch.rev++;
    return structuredClone(batch);
  });
  client.reviewBatch = vi.fn(async () => {
    batch.state = "rejected";
    batch.rev++;
    return structuredClone(batch);
  });
  render(
    <BatchApprovalPanel {...props} preview={[{ ...batch, itemCount: 1 }]} />,
  );
  const user = userEvent.setup();
  await user.click(await screen.findByText("提交补偿草案"));
  expect(client.stage).toHaveBeenCalledWith(
    "proposal submit",
    expect.objectContaining({ batchId: "restore", rev: 1 }),
  );
  expect(client.reviewBatch).not.toHaveBeenCalled();
  await screen.findByText("确认补偿撤销");
  expect(screen.getByText("标题：手改方案")).toBeVisible();
  await user.click(screen.getByText("放弃补偿草案"));
  expect(client.reviewBatch).toHaveBeenCalledWith(
    expect.objectContaining({
      action: "reject",
      batchId: "restore",
      rev: 2,
      digest: "submitted",
      skip: [],
    }),
  );
});

it("keeps distinct same-name profiles visible on both surfaces through preview and back", async () => {
  const refs = ["a", "b"].map((id) => ({ id, kind: "entity", revision: 1 }));
  const role = {
    name: "李工",
    role: "collaborator",
    entity: null,
    candidates: refs,
  };
  const { client, chat, panel } = setup([row("方案", { roles: [role] })]);
  client.listEntities = async () =>
    refs.map((ref, i) => ({
      ...emptyProfile(),
      kind: "person",
      name: "李工",
      aliases: [],
      redirectTo: "",
      ref,
      organizationName: i ? "运营部" : "研发部",
    }));
  const user = userEvent.setup();
  render(
    <>
      {chat}
      {panel}
    </>,
  );
  await waitFor(() =>
    expect(
      screen.getAllByRole("article", { name: "确认交办事项" }),
    ).toHaveLength(2),
  );
  async function verify(expected: string[]) {
    for (const card of screen.getAllByRole("article", {
      name: "确认交办事项",
    })) {
      const area = within(card);
      function check() {
        const label = area.getByText("协作人").nextElementSibling!;
        expect(label).toBeVisible();
        expect(label.textContent?.split("、")).toEqual(expected);
      }
      await waitFor(check);
      await user.click(area.getByText("核对所选内容"));
      await waitFor(check);
      await user.click(area.getByText("返回修改"));
      await waitFor(check);
    }
  }
  await verify(["李工 · 身份待确认"]);
  for (const [id, add, expected] of [
    ["a", false, ["李工 · 研发部"]],
    ["b", false, ["李工 · 运营部"]],
    ["a", true, ["李工 · 运营部", "李工 · 研发部"]],
  ] as const) {
    await user.click(screen.getAllByText("编辑")[0]);
    if (add) await user.click(screen.getByText("＋ 添加协作人"));
    const choices = within(screen.getByRole("dialog")).getAllByLabelText(
      "协作人",
    );
    await user.selectOptions(choices[choices.length - 1], id);
    await user.click(screen.getByText("保存到草稿"));
    await verify([...expected]);
  }
  client.listEntities = async () => {
    throw Error("denied");
  };
  await user.click(screen.getAllByText("核对所选内容")[0]);
  expect(
    await screen.findByText("李工 · 身份待确认、李工 · 身份待确认"),
  ).toBeVisible();
});
it("focuses each incomplete wait field and clears the warning on correction or removal", async () => {
  const { chat } = setup([
    row("方案", {
      due: "2026-12-18",
      waits: [
        {
          person,
          quote: source.body,
          expected: "2026-12-16",
          body: "资料",
          status: "waiting",
          promise: null,
          link: false,
        },
      ],
    }),
  ]);
  render(chat);
  const user = userEvent.setup();
  await user.click(await screen.findByText("编辑"));
  const input = screen.getByLabelText("等待内容");
  await user.clear(input);
  await user.click(screen.getByText("保存到草稿"));
  expect(input).toHaveFocus();
  expect(input).toHaveAccessibleDescription("请填写等待内容。");
  await user.type(input, "样本");
  await user.tab();
  expect(screen.queryByRole("alert")).toBeNull();
  await user.click(screen.getByText("添加等待"));
  await user.click(screen.getByText("保存到草稿"));
  expect(screen.getAllByLabelText("等待对象").at(-1)).toHaveFocus();
  await user.click(screen.getAllByText("移除等待")[1]);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(input).toHaveValue("样本");
  expect(screen.getByLabelText("事项截止")).toHaveValue("2026-12-18");
});

it("uses only current departments and exact revisions, deduplicating repeat references by id", () => {
  const ref = { kind: "entity", id: "a", revision: 2 };
  const affiliation = {
    departmentName: "研发部",
    departmentId: "rd",
    organizationName: "公司",
    organizationId: "org",
    isCurrent: true,
    title: "工程师",
    validFrom: "",
    validTo: "",
    note: "",
  };
  const label = identity({
    ...emptyProfile(),
    ref,
    kind: "person",
    aliases: [],
    redirectTo: "",
    name: "李工",
    organizationName: "公司",
    affiliations: [
      { ...affiliation, isCurrent: false, departmentName: "旧部门" },
      affiliation,
    ],
  });
  expect(label).toBe("李工 · 研发部");
  const member = {
    role: "collaborator",
    name: "李工",
    entity: ref,
    candidates: [],
  };
  const proposal = row("方案", {
    roles: [member, member, { ...member, entity: { ...ref, id: "b" } }],
  });
  expect(
    people(
      proposal,
      "collaborator",
      new Map([
        ["a", { revision: 2, label }],
        ["b", { revision: 3, label: "李工 · 未核实" }],
      ]),
    ),
  ).toBe("李工 · 研发部、李工 · 身份待确认");
});

const dueChange = {
  kind: "due",
  target: work,
  before: "2026-12-18",
  value: "2026-12-25",
  expected: "",
  waitIndex: 0,
};
const match = {
  ref: work,
  title: "调研方案",
  due: dueChange.before,
  deliverable: "方案",
  assignor: "CTO",
  reason: "同一对话",
};
it("requires an explicit match and lets a matched date change stand alone", async () => {
  const update = row("调研方案", { change: dueChange, matches: [match] });
  expect(
    validate([{ ...update, change: { ...dueChange, target: null } }], true),
  ).not.toBe("");
  expect(validate([update], true)).toBe("");
  const { chat } = setup([update, row("展会材料", { selected: false })]);
  render(chat);
  await userEvent.click(await screen.findByText("核对所选内容"));
  expect(screen.getByText("确认采纳 1 项")).toBeEnabled();
  expect(screen.queryByText("展会材料")).toBeNull();
  expect(screen.getByText("2026-12-18")).toBeVisible();
  expect(screen.getByText("2026-12-25")).toBeVisible();
});
it("reloads the latest comparison after conflict and requires a new selection", async () => {
  const { client, chat, batch } = setup([
    row("方案", { change: dueChange, matches: [match] }),
  ]);
  client.reviewBatch = vi.fn(async (q) => {
    if (q.action !== "apply" || q.digest !== "v1" || q.rev !== 1) throw Error();
    Object.assign(batch, { state: "conflicted", rev: 2, digest: "stale" });
    return structuredClone(batch);
  });
  client.recheckAssignment = vi.fn(async (op, id, rev, digest) => {
    if (!op || id !== "plan" || rev !== 2 || digest !== "stale") throw Error();
    Object.assign(batch, { state: "pending", rev: 3, digest: "fresh" });
    Object.assign(batch.items![0].assignment!, {
      selected: false,
      change: { ...dueChange, before: "2026-12-21" },
    });
    return structuredClone(batch);
  });
  render(chat);
  await userEvent.click(await screen.findByText("核对所选内容"));
  await userEvent.click(screen.getByText("确认采纳 1 项"));
  await screen.findByText(/提案已过期/);
  expect(screen.queryByText("确认采纳 1 项")).toBeNull();
  await userEvent.click(screen.getByText("重新核对"));
  await screen.findByText("2026-12-21");
  expect(screen.getByLabelText("采纳方案")).not.toBeChecked();
  expect(screen.getByText("核对所选内容")).toBeDisabled();
  expect(client.reviewBatch).toHaveBeenCalledTimes(1);
});
it("only proposes a partial reply against the selected wait and current revision", async () => {
  const { props, batch, client } = setup([]);
  const wait = {
    person,
    body: "资料",
    expected: "",
    status: "waiting",
    quote: "请补",
    promise: null,
    link: false,
  };
  const detail = {
    source,
    batchId: "original",
    checked: false,
    work,
    row: row("方案", { waits: [wait, { ...wait, body: "传感器" }] }),
  };
  client.proposeChange = vi.fn(async () => batch);
  render(<Followup {...props} detail={detail} />);
  const u = userEvent.setup();
  await u.click(screen.getByText("记录跟进"));
  await u.selectOptions(screen.getByLabelText("变更字段"), "partial");
  await u.selectOptions(screen.getByLabelText("对应等待"), "1");
  await u.type(screen.getByLabelText("仍缺内容"), "传感器参数");
  await u.type(screen.getByLabelText(/预计回复日期/), "2026-12-17");
  const text = "资料到了，但还缺传感器参数，请王工明天下午补";
  await u.type(screen.getByLabelText("依据"), text);
  await u.click(screen.getByText("生成待审建议"));
  expect(client.proposeChange).toHaveBeenCalledWith(
    expect.any(String),
    {
      target: work,
      kind: "partial",
      before: "",
      recipient: "",
      waitIndex: 1,
      value: "传感器参数",
      expected: "2026-12-17",
    },
    text,
  );
  expect(props.onNavigate).toHaveBeenCalledWith("workspace", {
    params: { tab: "batches", batch: "plan" },
  });
  expect(client.reviewBatch).not.toHaveBeenCalled();
});
it("uses local facts only and drops the entire previous answer on refresh or denial", async () => {
  const { client, props } = setup([]);
  const query = "哪些做完但未汇报";
  client.queryAssignments = vi.fn(async () => [
    {
      source,
      batchId: "original",
      checked: false,
      work,
      row: row("已完成方案"),
      flags: ["completed", "report"],
    },
  ]);
  const ui = render(<AssignmentQuery {...props} query={query} />);
  await userEvent.click(screen.getByText("查询交办"));
  await screen.findByText("已完成方案");
  await userEvent.click(screen.getByText("查看来源"));
  expect(screen.getByText(source.body)).toBeVisible();
  expect(client.queryAssignments).toHaveBeenCalledWith(
    query,
    new Date().toLocaleDateString("sv-SE"),
  );
  client.queryAssignments = async () => {
    throw Error("restricted");
  };
  ui.rerender(<AssignmentQuery {...props} query={query} tick={1} />);
  expect(screen.queryByText(source.body)).toBeNull();
  await screen.findByRole("alert");
  expect(screen.queryByText("已完成方案")).toBeNull();
  expect(client.chat).not.toHaveBeenCalled();
});
it("changes a same-name target without carrying approval and permits creating only the separate item", async () => {
  const other = { ...work, id: "other", revision: 7 };
  const update = row("调研方案", {
    change: dueChange,
    matches: [match, { ...match, ref: other, reason: "同一交办人" }],
  });
  const { chat, client } = setup([update, row("展会材料")]);
  render(chat);
  const u = userEvent.setup();
  await u.click(await screen.findByText("选择其他事项或另行创建"));
  await u.click(screen.getByLabelText("选择 调研方案 · other"));
  await waitFor(() =>
    expect(screen.getByLabelText("采纳调研方案")).not.toBeChecked(),
  );
  expect(client.editAssignment).toHaveBeenCalledWith(
    expect.objectContaining({
      rows: [
        { ...update, selected: false, change: { ...dueChange, target: other } },
        row("展会材料"),
      ],
    }),
  );
  await u.click(screen.getByText("核对所选内容"));
  expect(screen.getByText("确认采纳 1 项")).toBeEnabled();
  expect(screen.getByText("展会材料")).toBeVisible();
  expect(screen.queryByText("2026-12-25")).toBeNull();
});
it("wait changes reload the current list and require selection after switching", async () => {
  const update = row("调研方案", {
    change: { ...dueChange, kind: "partial", value: "缺参数", before: "资料" },
    matches: [match],
  });
  const { chat, client } = setup([update]);
  const wait = {
    person,
    body: "资料",
    expected: "",
    status: "waiting",
    quote: "请补",
    promise: null,
    link: false,
  };
  client.assignmentDetails = async () => [
    {
      work,
      source,
      row: row("调研方案", { waits: [wait, { ...wait, body: "传感器资料" }] }),
      checked: false,
      batchId: "origin",
    },
  ];
  render(chat);
  const u = userEvent.setup();
  await u.click(await screen.findByText("编辑"));
  await screen.findByText(/传感器资料/);
  await u.selectOptions(screen.getByLabelText("对应等待"), "1");
  await u.click(screen.getByText("保存建议"));
  await waitFor(() =>
    expect(screen.getByLabelText("采纳调研方案")).not.toBeChecked(),
  );
  expect(client.editAssignment).toHaveBeenCalledWith(
    expect.objectContaining({
      rows: [
        {
          ...update,
          selected: false,
          change: { ...update.change, waitIndex: 1 },
        },
      ],
    }),
  );
});
it("keeps apply and reversal in the same batch distinct in detail and query", async () => {
  const { client, props } = setup([]);
  const event = {
    batchId: "move",
    revision: 2,
    at: source.at,
    source,
    change: dueChange,
    reverted: false,
  };
  const history = [
    event,
    {
      ...event,
      revision: 3,
      reverted: true,
      change: {
        ...dueChange,
        value: dueChange.before,
        before: dueChange.value,
      },
    },
  ];
  const d = {
    work,
    source,
    checked: false,
    row: row("方案"),
    batchId: "origin",
    history,
  };
  client.assignmentDetails = client.queryAssignments = async () => [d];
  client.listWorkItems = async () => [
    {
      ref: work,
      title: "方案",
      status: "todo",
      ownerId: "",
      priority: "",
      goal: "",
      acceptance: "",
      blockedBy: [],
      blocks: [],
      createdAt: "",
      updatedAt: "",
      externalPhase: "",
      providerId: "",
    },
  ];
  const errors = vi.spyOn(console, "error");
  try {
    render(
      <>
        <Assignments {...props} item="work" />
        <AssignmentQuery {...props} query="CTO 交办了什么" />
      </>,
    );
    await screen.findByText(/版本 3 · 已撤销/);
    const links = screen.getAllByText("查看依据");
    expect(links).toHaveLength(2);
    for (const link of links) await userEvent.click(link);
    expect(props.onNavigate.mock.calls).toEqual(
      Array(2).fill([
        "workspace",
        { params: { tab: "batches", batch: "move" } },
      ]),
    );
    await userEvent.click(screen.getByText("查询交办"));
    await userEvent.click(await screen.findByText("查看来源"));
    expect(
      within(screen.getByRole("dialog")).getAllByText(/事项截止/),
    ).toHaveLength(2);
    expect(
      errors.mock.calls.filter((args) => String(args[0]).includes("same key")),
    ).toEqual([]);
  } finally {
    errors.mockRestore();
  }
});
it("withdraws the old approval across both surfaces when Go rejects a stale pending revision", async () => {
  const { chat, panel, client, props, batch } = setup([
    row("方案", { change: dueChange, matches: [match] }),
  ]);
  client.reviewBatch = vi.fn(async () => {
    throw Error("revision_conflict");
  });
  const ui = render(chat);
  await userEvent.click(await screen.findByText("核对所选内容"));
  await userEvent.click(screen.getByText("确认采纳 1 项"));
  await screen.findByText(/需重新核对/);
  ui.rerender(panel);
  await screen.findByText(/需重新核对/);
  expect(screen.queryByText("核对所选内容")).toBeNull();
  expect(screen.queryByText("确认采纳 1 项")).toBeNull();
  expect(batch.state).toBe("pending");
  expect(props.onMutated).toHaveBeenCalled();
});
