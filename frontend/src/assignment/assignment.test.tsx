import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { it, expect, vi, beforeAll } from "vitest";
import { ChatAssignment } from "./ChatAssignment";
import { BatchApprovalPanel } from "../components/BatchApprovalPanel";
import { arrange, validate, type Row, type Batch } from "./model";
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
  await userEvent.click(screen.getByLabelText("核对参数"));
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
