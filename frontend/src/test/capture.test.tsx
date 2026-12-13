import { OrganizationView } from "../views/OrganizationView";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { it, expect, vi, beforeAll } from "vitest";
import type { Batch, Claim } from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import { ChatCapture } from "../components/ChatCapture";
import { BatchApprovalPanel } from "../components/BatchApprovalPanel";
import { DualTimelinePanel } from "../views/organization/DualTimelinePanel";
import { emptyProfile } from "./profileFixture";
import { createMockWorkspaceClient } from "./mockWorkspaceClient";

const quote = "我在 12 月初和迦智的 CTO 孙逸超完成了一场面试，岗位为 CTO 助理";
const ref = { kind: "entity", id: "person", revision: 1 };
const person = { ...emptyProfile(), name: "孙逸超", ref, kind: "person", aliases: [], redirectTo: "" };
const prior: Claim = {
  ref: { kind: "claim", id: "prior", revision: 1 },
  subjectId: "person",
  objectId: "",
  predicate: "position",
  value: "经理",
  layer: "fact",
  status: "confirmed",
  validFrom: "",
  validTo: "",
  recordedAt: "",
  projectId: "",
  supersedes: { id: "", kind: "", revision: 0 },
  replaceMode: "",
  evidence: [],
  evidenceRefs: [
    { id: "ex", stance: "support" },
    { id: "m", stance: "support" },
  ],
};
function proposal(): Batch {
  return {
    batchId: "capture",
    task: "chat",
    state: "pending",
    rev: 6,
    digest: "original",
    skipped: [],
    items: [
      { id: "p", kind: "entity", title: "孙逸超", body: "", profile: person },
      {
        id: "src",
        kind: "exchange",
        title: "面试交流",
        body: quote,
        context: "12 月初",
        participants: ["@p"],
        source: {
          body: quote,
          section: "12月",
          quoteHash: "hash",
          doc: "chat",
          chunkId: "chat:1",
          rev: 1,
          start: 0,
          end: new TextEncoder().encode(quote).length,
          score: 0,
        },
      },
      {
        id: "role",
        kind: "claim",
        predicate: "position",
        subjectId: "@p",
        title: "职位",
        body: "CTO",
        value: "CTO",
        layer: "fact",
        depends: ["src", "p"],
      },
    ],
  };
}
beforeAll(() => {
  HTMLDialogElement.prototype.showModal ??= function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close ??= function () {
    this.open = false;
  };
});
it("shows captured claims and both the immutable quote and carrier evidence", async () => {
  const { client } = createMockWorkspaceClient({
    claims: [
      prior,
      {
        ...prior,
        ref: { ...prior.ref, id: "interview" },
        predicate: "interview",
        value: "CTO 助理",
        evidenceRefs: [],
      },
    ],
    entities: [person],
    evidence: {
      m: {
        id: "m",
        source: { kind: "conversation_message", id: "msg", revision: 1 },
        quote,
        stance: "support",
        startByte: 0,
        endByte: 1,
      },
    },
  });
  render(
    <DualTimelinePanel
      entity={person}
      entities={[person]}
      exchanges={[]}
      workspace={client}
      refreshTick={0}
      onSelectEntity={vi.fn()}
      onLocateEvidence={vi.fn()}
      onMutated={vi.fn()}
    />,
  );
  expect(await screen.findByText("CTO 助理")).toBeVisible();
  expect(screen.getByText("经理")).toBeVisible();
  const evidence = screen.getAllByRole("button", { name: /证据（支持/ });
  expect(evidence).toHaveLength(2);
  await userEvent.click(evidence[1]);
  expect(await screen.findByText("「" + quote + "」")).toBeVisible();
  expect(screen.queryByText("定位原交流/文档")).toBeNull();
});
function setup(batch = proposal(), both = false) {
  const { client, batches } = createMockWorkspaceClient({ batches: [batch] });
  const props = { workspace: client, onNavigate: vi.fn(), onMutated: vi.fn() };
  render(
    <>
      <div aria-label="聊天">
        <ChatCapture {...props} task="chat" dock />
      </div>
      {both && (
        <div aria-label="审批">
          <BatchApprovalPanel {...props} refreshTick={0} />
        </div>
      )}
    </>,
  );
  return {
    client,
    batches,
    user: userEvent.setup(),
    dock: within(screen.getByLabelText("聊天")),
    nav: props.onNavigate,
  };
}
it("shares carrier, manual skips and dependency locks, then reviews only the latest digest once", async () => {
  const { dock, client, user, batches } = setup(proposal(), true);
  const inbox = within(screen.getByLabelText("审批"));
  await user.click(await dock.findByText("组织与人物"));
  const role = await inbox.findByLabelText("选择变更项 职位");
  expect(inbox.getByLabelText("选择变更项 面试交流")).toBeDisabled();
  const person = dock.getByLabelText("选择变更项 孙逸超");
  await user.click(person);
  expect(role).toBeDisabled();
  expect(inbox.getByText(/已随「孙逸超」跳过/)).toBeVisible();
  await user.click(person);
  await user.click(role);
  await user.click(person);
  await user.click(person);
  expect(role).not.toBeChecked();
  await user.click(dock.getByText("Markdown 文档"));
  await waitFor(() => expect(inbox.getByText("Markdown 文档")).toHaveAttribute("aria-pressed", "true"));
  expect(client.editBatch).toHaveBeenCalledWith(
    expect.objectContaining({ carrier: "document", digest: "original", body: quote, rev: 6 }),
  );
  expect(batches[0].items?.[1].source?.body).toBe(quote);
  const { rev, digest } = batches[0];
  await user.dblClick(inbox.getByText("采纳所选 (2/3)"));
  expect(await dock.findByText("已沉淀至工作空间")).toBeVisible();
  expect(client.reviewBatch).toHaveBeenCalledTimes(1);
  expect(client.reviewBatch).toHaveBeenCalledWith(
    expect.objectContaining({ rev, digest, action: "apply", skip: ["role"] }),
  );
});
it.each(["keep_existing", "keep_both", "use_new"])(
  "requires a priorClaim resolution and sends %s without duplicating it in skip",
  async (choice) => {
    const b = proposal();
    b.items![2].priorClaim = prior;
    const { user, client, dock } = setup(b);
    expect(await dock.findByText("全部采纳")).toBeDisabled();
    await user.click(
      dock.getByLabelText(
        choice === "use_new" ? "采用新值" : choice === "keep_existing" ? "保留旧值" : "保留两者",
      ),
    );
    await user.click(dock.getByText(/全部采纳|采纳所选/));
    expect(client.reviewBatch).toHaveBeenCalledWith(
      expect.objectContaining({ resolutions: { role: choice }, skip: [] }),
    );
  },
);
it("keeps the edit draft on validation failure, re-reads after save and confirms rejection", async () => {
  const { user, client, dock } = setup();
  await user.click(await dock.findByLabelText("编辑面试交流"));
  const title = dock.getByLabelText("标题");
  await user.clear(title);
  expect(dock.getByText("保存")).toBeDisabled();
  await user.type(title, "面试纪要");
  await user.click(dock.getByText("保存"));
  expect(await dock.findByText("面试纪要")).toBeVisible();
  expect(client.showBatch).toHaveBeenCalledTimes(2);
  await user.click(dock.getByText("暂不沉淀"));
  expect(dock.getByText("取消")).toHaveFocus();
  await user.click(dock.getByText("确认驳回"));
  expect(await dock.findByText(/已驳回/)).toBeVisible();
});
it("does not retry a lost receipt until ShowBatch succeeds and never reports blocked rollback as success", async () => {
  const b = proposal();
  b.state = "applied";
  b.applied = { src: { kind: "document", id: "d", revision: 1 } };
  const { client, user, dock, batches, nav } = setup(b);
  await user.click(await dock.findByText("撤销回滚"));
  vi.mocked(client.reviewBatch).mockRejectedValueOnce(Error("unknown"));
  vi.mocked(client.showBatch).mockRejectedValueOnce(Error("offline"));
  await user.click(dock.getByText("确认整批撤销"));
  expect(await dock.findByText("重试加载")).toBeVisible();
  expect(dock.queryByText("撤销回滚")).toBeNull();
  batches[0].blockedBy = [{ kind: "document", id: "later", revision: 2 }];
  await user.click(dock.getByText("重试加载"));
  await user.click(await dock.findByText("查看引用"));
  expect(nav).toHaveBeenCalledWith("documents", { params: { doc: "later" } });
  expect(client.reviewBatch).toHaveBeenCalledTimes(1);
  expect(dock.queryByText(/已整批撤销/)).toBeNull();
});
it("clears the selected profile and its exchanges when rollback removes that entity", async () => {
  const { client, entities } = createMockWorkspaceClient({ entities: [person] });
  const props = {
    workspace: client,
    params: new URLSearchParams("entity=person"),
    canRunAgent: false,
    onContextChange: vi.fn(),
    onNavigate: vi.fn(),
    onTriggerBriefing: vi.fn(),
    onTriggerExtract: vi.fn(),
    onMutated: vi.fn(),
  };
  const { rerender } = render(<OrganizationView {...props} refreshTick={0} />);
  await screen.findByRole("heading", { name: "孙逸超" });
  entities.splice(0);
  vi.mocked(client.resolveEntity).mockRejectedValue(Error("object_not_found"));
  rerender(<OrganizationView {...props} refreshTick={1} />);
  await waitFor(() => expect(screen.queryByRole("heading", { name: "孙逸超" })).toBeNull());
  expect(screen.getByText("档案库暂无档案")).toBeVisible();
});
it("keeps the last carrier and manual choices on failure, retries with the original stamp", async () => {
  const { user, client, dock } = setup();
  vi.mocked(client.editBatch).mockRejectedValueOnce(Error("revision_conflict"));
  await user.click(await dock.findByText("关系与时间线"));
  await user.click(dock.getByLabelText("选择变更项 职位"));
  await user.click(dock.getByText("Markdown 文档"));
  expect(await dock.findByText(/未确认变更/)).toBeVisible();
  expect(dock.getByText("交流记录")).toHaveAttribute("aria-pressed", "true");
  await user.click(dock.getByText("Markdown 文档"));
  expect(dock.getByText("Markdown 文档")).toHaveAttribute("aria-pressed", "true");
  expect(dock.getByLabelText("选择变更项 职位")).not.toBeChecked();
  expect(client.editBatch).toHaveBeenLastCalledWith(
    expect.objectContaining({ rev: 6, digest: "original" }),
  );
});
it("uses only official refs after approval and excludes skipped changes", async () => {
  const batch = proposal();
  batch.state = "applied";
  batch.skipped = ["role"];
  batch.applied = { p: { kind: "entity", id: "official", revision: 2 } };
  const { user, dock, nav } = setup(batch);
  await user.click(await dock.findByText("查看"));
  expect(dock.queryByText(/担任/)).toBeNull();
  await user.click(dock.getByText("孙逸超"));
  expect(nav).toHaveBeenCalledWith("organization", { params: { entity: "official" } });
});
it("refuses approval for missing prerequisites and for a conflicted batch", async () => {
  const b = proposal();
  b.items![2].depends = ["missing"];
  const { user, dock, client } = setup(b);
  expect(await dock.findByText("全部采纳")).toBeDisabled();
  expect(client.reviewBatch).not.toHaveBeenCalled();
  await user.click(dock.getByText("关系与时间线"));
  await user.click(dock.getByLabelText("选择变更项 职位"));
  const read = client.showBatch;
  vi.mocked(read).mockResolvedValueOnce({ ...b, state: "conflicted", rev: 7 });
  await user.click(dock.getByText("采纳所选 (2/3)"));
  expect(await dock.findByText("整批未生效")).toBeVisible();
  expect(dock.queryByText(/采纳/)).toBeNull();
});

it.each(["refresh", "confirm"])(
  "requires a separate compensation review and blocks confirmation after a stale read via %s",
  async (via) => {
    const draft: Batch = {
      batchId: "comp",
      task: "chat",
      rev: 1,
      digest: "draft",
      state: "draft",
      skipped: [],
      items: [{ kind: "compensation", type: "document", id: "src", title: "doc", body: "{}" }],
      restores: {
        src: {
          current: '{"title":"手改","markdown":"保留我"}',
          proposed: '{"deleted":true}',
          modified: true,
          stale: false,
        },
      },
    };
    const { client, mockControls } = createMockWorkspaceClient({ batches: [draft] });
    const props = { workspace: client, onNavigate: vi.fn(), onMutated: vi.fn(), onToast: vi.fn() };
    const { rerender } = render(<BatchApprovalPanel {...props} refreshTick={0} />);
    await userEvent.click(await screen.findByText("提交补偿草案"));
    expect(await screen.findByText("确认补偿撤销")).toBeEnabled();
    expect(screen.getByText(/保留我/, { selector: ".cd-conflict-card p" })).toBeVisible();
    expect(screen.getByText("删除本批新建的项目")).toBeVisible();
    mockControls.staleCompensationIds.add("comp");
    if (via === "confirm") {
      await userEvent.click(screen.getByText("确认补偿撤销"));
    } else {
      rerender(<BatchApprovalPanel {...props} refreshTick={1} />);
    }
    await screen.findByText(/目标已再次变更/);
    expect(screen.getByText("确认补偿撤销")).toBeDisabled();
    if (via === "confirm") {
      expect(props.onToast).toHaveBeenLastCalledWith({
        title: "记录已再次修改，请刷新后核对",
        tone: "error",
      });
    } else {
      expect(client.reviewBatch).not.toHaveBeenCalled();
    }
  },
);

it("does not restore approvals from display history without a task match", async () => {
  const { client } = createMockWorkspaceClient({ batches: [proposal()] });
  render(
    <ChatCapture
      task="question-only"
      workspace={client}
      onMutated={vi.fn()}
      onNavigate={vi.fn()}
      dock
    />,
  );
  await waitFor(() => expect(client.batchesByTask).toHaveBeenCalledWith("question-only"));
  expect(client.showBatch).not.toHaveBeenCalled();
  expect(screen.queryByLabelText("对话沉淀")).toBeNull();
});

it.each([
  ["restricted", /授权已失效/],
  ["revision_conflict", /记录已发生变更/],
  ["unknown", /未确认变更/],
] as const)("reconciles %s and shows the recovery action on both review surfaces", async (error, message) => {
  const { user, client, dock } = setup(proposal(), true);
  const inbox = within(screen.getByLabelText("审批"));
  await inbox.findByText("全部采纳");
  vi.mocked(client.reviewBatch).mockRejectedValueOnce(Error(error));
  const before = vi.mocked(client.showBatch).mock.calls.length;
  await user.click(await dock.findByText("全部采纳"));
  expect(await dock.findByText(message)).toBeVisible();
  expect(await inbox.findByText(message)).toBeVisible();
  expect(vi.mocked(client.showBatch).mock.calls.length).toBeGreaterThan(before);
  expect(client.reviewBatch).toHaveBeenCalledTimes(1);
  expect(dock.queryByText("已沉淀至工作空间")).toBeNull();
});
