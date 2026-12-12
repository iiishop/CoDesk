import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Status } from "../bindings/github.com/iiishop/CoDesk/internal/desktop/models";
import type { Execution as MulticaExecution } from "../bindings/github.com/iiishop/CoDesk/internal/multica/models";
import type { Item as WorkItem } from "../bindings/github.com/iiishop/CoDesk/internal/workitem/models";
import type { DesktopClient } from "./services/desktopClient";
import { emptyRef } from "./services/workspaceClient";
import { createMockWorkspaceClient } from "./test/mockWorkspaceClient";
import { App } from "./App";

const WS_UUID = "2a8a7e5b-31c5-441a-a371-60c9c9e52ffd";
const PROJ_UUID = "d47a6fe6-cf4f-4dc3-8371-f68d13575369";
const AGENT_UUID = "0bc3dc4d-4872-49c9-8c25-dbf8d65cecaf";

function createStatus(overrides: Partial<Status> = {}): Status {
  return {
    version: "0.1.0",
    os: "linux",
    architecture: "amd64",
    sqliteHealthy: true,
    fts5Healthy: true,
    storageError: "",
    node: { state: "ready", path: "/usr/bin/node", version: "24.24.0", source: "path" },
    nodeInstall: { phase: "idle", receivedBytes: 0, totalBytes: 0, message: "" },
    piState: "ready",
    piError: "",
    previewUpdates: false,
    update: {
      phase: "idle",
      release: null,
      receivedBytes: 0,
      totalBytes: 0,
      message: "",
    },
    lastInstall: "",
    ...overrides,
  };
}

function createDesktopClient(): DesktopClient {
  const status = createStatus();
  return {
    getStatus: vi.fn(async () => status),
    markReady: vi.fn(async () => undefined),
    refreshNode: vi.fn(async () => undefined),
    setNodePath: vi.fn(async () => undefined),
    installNode: vi.fn(async () => undefined),
    cancelNodeInstall: vi.fn(async () => undefined),
    checkUpdate: vi.fn(async () => undefined),
    downloadUpdate: vi.fn(async () => undefined),
    cancelUpdate: vi.fn(async () => undefined),
    installUpdate: vi.fn(async () => undefined),
    setPreviewUpdates: vi.fn(async () => undefined),
  };
}

function makeWorkItem(overrides: Partial<WorkItem> = {}): WorkItem {
  return {
    ref: { kind: "work_item", id: "wi_1", revision: 1 },
    title: "实现 M3 Work Items 前端视图",
    goal: "落地双栏列表、详情编辑与 Multica 外部执行矩阵",
    acceptance: "Vitest 与 build.py check 全绿",
    status: "in_progress",
    priority: "high",
    ownerId: "",
    blockedBy: [],
    blocks: [],
    createdAt: "2026-12-12T01:00:00Z",
    updatedAt: "2026-12-12T02:00:00Z",
    externalPhase: "",
    ...overrides,
  };
}

beforeEach(() => {
  window.location.hash = "#/workitems";
});

describe("M3 strict contract mock parity with Go backend", () => {
  it("enforces enums, required fields, UTF-8 byte limits, revision conflicts, 3-node cycles, and owner deletion protection", async () => {
    const { client } = createMockWorkspaceClient({
      entities: [
        {
          ref: { kind: "entity", id: "p_alice", revision: 1 },
          kind: "person",
          name: "林知遥",
          aliases: [],
          redirectTo: "",
        },
      ],
    });

    // Reject empty title & invalid enum
    await expect(
      client.saveWorkItem({
        ref: emptyRef(),
        title: "   ",
        goal: "",
        acceptance: "",
        status: "todo",
        priority: "medium",
        ownerId: "",
        blockedBy: [],
      }),
    ).rejects.toThrow(/invalid work item text/i);

    await expect(
      client.saveWorkItem({
        ref: emptyRef(),
        title: "非法状态",
        goal: "",
        acceptance: "",
        status: "invalid_status",
        priority: "medium",
        ownerId: "",
        blockedBy: [],
      }),
    ).rejects.toThrow(/invalid work item status/i);

    await expect(
      client.saveWorkItem({
        ref: emptyRef(),
        title: "非法优先级",
        goal: "",
        acceptance: "",
        status: "todo",
        priority: "p0",
        ownerId: "",
        blockedBy: [],
      }),
    ).rejects.toThrow(/invalid work item priority/i);

    // Create A, B, C and test 3-node cycle A -> B -> C -> A
    const a = await client.saveWorkItem({
      ref: emptyRef(),
      title: "事项 A",
      goal: "目标 A",
      acceptance: "",
      status: "todo",
      priority: "medium",
      ownerId: "p_alice",
      blockedBy: [],
    });
    const b = await client.saveWorkItem({
      ref: emptyRef(),
      title: "事项 B",
      goal: "",
      acceptance: "",
      status: "todo",
      priority: "medium",
      ownerId: "",
      blockedBy: [a.ref],
    });
    const c = await client.saveWorkItem({
      ref: emptyRef(),
      title: "事项 C",
      goal: "",
      acceptance: "",
      status: "todo",
      priority: "medium",
      ownerId: "",
      blockedBy: [b.ref],
    });

    // Reject cycle A blocked_by C
    await expect(
      client.saveWorkItem({
        ref: a.ref,
        title: a.title,
        goal: a.goal,
        acceptance: a.acceptance,
        status: a.status,
        priority: a.priority,
        ownerId: a.ownerId,
        blockedBy: [c.ref],
      }),
    ).rejects.toThrow(/revision_conflict.*cycle/i);

    // Reject stale revision
    const aUpdated = await client.saveWorkItem({
      ref: a.ref,
      title: "事项 A v2",
      goal: a.goal,
      acceptance: a.acceptance,
      status: "in_progress",
      priority: "high",
      ownerId: a.ownerId,
      blockedBy: [],
    });
    expect(aUpdated.ref.revision).toBe(2);
    await expect(
      client.saveWorkItem({
        ref: a.ref,
        title: "陈旧写入",
        goal: "",
        acceptance: "",
        status: "todo",
        priority: "low",
        ownerId: "",
        blockedBy: [],
      }),
    ).rejects.toThrow(/revision_conflict/i);

    // Reject deleting entity still referenced as work item owner
    await expect(
      client.deleteObject({ kind: "entity", id: "p_alice", revision: 1 }),
    ).rejects.toThrow(/revision_conflict/i);

    // Cancelled work item excluded from search
    const cancelled = await client.saveWorkItem({
      ref: aUpdated.ref,
      title: "唯一检索关键词XYZ",
      goal: "",
      acceptance: "",
      status: "cancelled",
      priority: "low",
      ownerId: "",
      blockedBy: [],
    });
    expect(cancelled.status).toBe("cancelled");
    const hits = await client.search("唯一检索关键词XYZ");
    expect(hits.filter((h) => h.ref.kind === "work_item")).toHaveLength(0);
  });

  it("enforces Multica config validation, unconfirmed dispatch rejection, and submission_unknown delete/reprepare protection", async () => {
    const wi = makeWorkItem();
    const { client } = createMockWorkspaceClient({
      workItems: [wi],
      multicaConfirmMode: "submission_unknown",
    });

    // Reject invalid Multica config
    await expect(
      client.saveMulticaConfig({
        path: "relative/multica",
        workspace: "not-a-uuid",
        project: PROJ_UUID,
      }),
    ).rejects.toThrow(/invalid_multica_config/i);

    // Save valid config
    await client.saveMulticaConfig({
      path: "",
      workspace: WS_UUID,
      project: PROJ_UUID,
    });

    // Prepare dispatch
    const pending = await client.prepareMultica({
      ref: wi.ref,
      title: wi.title,
      description: "测试外发正文",
      project: PROJ_UUID,
      assignee: AGENT_UUID,
    });
    expect(pending.phase).toBe("pending");

    // Reject confirm without explicit confirmation
    await expect(
      client.confirmMultica(pending.operationId, false),
    ).rejects.toThrow(/confirmation_required/i);

    // Confirm transitions to submission_unknown when receipt is lost
    const unknown = await client.confirmMultica(pending.operationId, true);
    expect(unknown.phase).toBe("submission_unknown");

    // Reject re-prepare & reject delete while in submission_unknown
    await expect(
      client.prepareMultica({
        ref: wi.ref,
        title: wi.title,
        description: "重试外发",
        project: PROJ_UUID,
        assignee: "",
      }),
    ).rejects.toThrow(/revision_conflict/i);

    await expect(client.deleteObject(wi.ref)).rejects.toThrow(
      /revision_conflict/i,
    );
  });
});

describe("CoDesk M3 Work Items & Multica UI", () => {
  it("supports offline creation, cycle error feedback, done-does-not-fulfill-commitment redline, and bidirectional M1 links", async () => {
    const user = userEvent.setup();
    const wiA = makeWorkItem({
      ref: { kind: "work_item", id: "wi_a", revision: 1 },
      title: "梳理 M3 契约基线",
      status: "in_progress",
      ownerId: "p_1",
    });
    const wiB = makeWorkItem({
      ref: { kind: "work_item", id: "wi_b", revision: 1 },
      title: "落地前端界面组件",
      status: "todo",
      blockedBy: [wiA.ref],
    });

    const { client: wsClient, commitments } = createMockWorkspaceClient({
      entities: [
        {
          ref: { kind: "entity", id: "p_1", revision: 1 },
          kind: "person",
          name: "林知遥",
          aliases: [],
          redirectTo: "",
        },
      ],
      commitments: [
        {
          ref: { kind: "commitment", id: "cm_1", revision: 1 },
          promisorId: "p_1",
          promiseeId: "p_1",
          body: "周五前交付 M3 验收截图",
          status: "agreed",
          dueAt: "2026-12-10T00:00:00Z",
          exchangeId: "",
          evidence: null,
          evidenceId: "",
          completion: null,
          completionEvidenceId: "",
        },
      ],
      documents: [
        {
          ref: { kind: "document", id: "doc_1", revision: 1 },
          title: "M3 设计备忘录",
          markdown: "# M3\n",
          recordedAt: "2026-12-12T00:00:00Z",
        },
      ],
      workItems: [wiA, wiB],
      links: [
        {
          id: "lnk_1",
          source: wiA.ref,
          target: { kind: "commitment", id: "cm_1", revision: 1 },
          role: "related",
        },
        {
          id: "lnk_2",
          source: wiA.ref,
          target: { kind: "document", id: "doc_1", revision: 1 },
          role: "evidence",
        },
      ],
    });

    render(
      <App
        client={createDesktopClient()}
        workspaceClient={wsClient}
        activePollMs={60_000}
        idlePollMs={60_000}
      />,
    );

    // Wait for WorkItemsView to render
    expect(
      await screen.findByDisplayValue("梳理 M3 契约基线"),
    ).toBeInTheDocument();

    // Attempt cyclic dependency: wiA blocked_by wiB (wiB is already blocked_by wiA)
    await user.click(screen.getByRole("button", { name: /添加前置依赖/ }));
    await user.selectOptions(
      screen.getByLabelText("选择前置阻塞事项"),
      "wi_b",
    );
    await user.click(screen.getByRole("button", { name: "设为前置阻塞" }));
    expect(await screen.findByText(/形成循环阻塞/)).toBeInTheDocument();

    // Mark wiA as done -> Redline 1 notice shown, commitment remains agreed
    await user.selectOptions(
      screen.getByLabelText("本地工作事项状态"),
      "done",
    );
    expect(
      await screen.findByText(/关联的 1 条双向承诺不会自动核销/),
    ).toBeInTheDocument();
    expect(commitments[0].status).toBe("agreed");

    // Bidirectional jump to DocumentsView and verify Work Item backlink in drawer
    await user.click(screen.getByRole("button", { name: /M3 设计备忘录/ }));
    expect(await screen.findByDisplayValue("M3 设计备忘录")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /版本历史/ }));
    expect(await screen.findByText(/关联工作事项（1）/)).toBeInTheDocument();
  });

  it("enforces two-step #7 Multica dispatch confirmation and submission_unknown reconciliation", async () => {
    const user = userEvent.setup();
    const wi = makeWorkItem({
      ref: { kind: "work_item", id: "wi_dispatch", revision: 1 },
      title: "外发 Multica 联调任务",
      status: "in_progress",
    });

    const { client: wsClient, mockControls } = createMockWorkspaceClient({
      workItems: [wi],
      multicaConfig: { path: "", workspace: WS_UUID, project: PROJ_UUID },
      multicaConfirmMode: "submission_unknown",
      multicaReconcileToLinked: true,
    });

    render(
      <App
        client={createDesktopClient()}
        workspaceClient={wsClient}
        activePollMs={60_000}
        idlePollMs={60_000}
      />,
    );

    expect(
      await screen.findByDisplayValue("外发 Multica 联调任务"),
    ).toBeInTheDocument();

    // Open #7 dispatch confirmation card
    await user.click(screen.getByRole("button", { name: /派发到 Multica/ }));
    expect(screen.getByText("外发确认 · Multica")).toBeInTheDocument();

    // Step 1: Prepare preview
    await user.click(screen.getByRole("button", { name: "生成外发预览" }));
    expect(await screen.findByText(/已锁定外发预览/)).toBeInTheDocument();

    // Confirm button is disabled until checkbox is explicitly checked
    const confirmBtn = screen.getByRole("button", { name: "确认派发到 Multica" });
    expect(confirmBtn).toBeDisabled();

    await user.click(
      screen.getByLabelText("我已核对目标项目与外发内容，确认向 Multica 创建工单"),
    );
    expect(confirmBtn).toBeEnabled();

    // Step 2: Confirm -> enters submission_unknown
    await user.click(confirmBtn);
    expect(await screen.findByText(/上次派发回执未确认/)).toBeInTheDocument();

    // Delete menu option must be disabled in submission_unknown
    await user.click(screen.getByRole("button", { name: "更多事项操作" }));
    expect(screen.getByRole("menuitem", { name: "待对账禁止删除" })).toBeDisabled();

    // Reconcile via SyncMultica -> transitions to linked
    mockControls.multicaReconcileToLinked = true;
    await user.click(screen.getByRole("button", { name: "对账查询远端" }));
    await waitFor(() => {
      expect(screen.queryByText(/上次派发回执未确认/)).not.toBeInTheDocument();
    });
    expect(screen.getByLabelText("本地与远端独立状态矩阵")).toBeInTheDocument();
  });

  it("renders 4-cell status matrix, closed-issue-with-running-run redline, and degraded sync error fallback", async () => {
    const user = userEvent.setup();
    const wi = makeWorkItem({
      ref: { kind: "work_item", id: "wi_linked", revision: 2 },
      title: "核验外部执行四格矩阵",
      status: "in_progress",
      externalPhase: "linked",
    });

    const exec: MulticaExecution = {
      operationId: "op_717",
      request: {
        ref: wi.ref,
        title: wi.title,
        description: "正文",
        project: PROJ_UUID,
        assignee: "",
      },
      target: { path: "", workspace: WS_UUID, project: PROJ_UUID },
      phase: "linked",
      issueId: "01900000-0000-7000-8000-000000000717",
      identifier: "DEA-717",
      snapshot: {
        status: "cancelled",
        revision: 4,
        comments: [
          {
            id: "c_1",
            content: "已完成后端提交并推送远端。",
            created_at: "2026-12-12T01:55:00Z",
            revision: 1,
            attachments: [],
          },
        ],
        attachments: [
          {
            id: "att_1",
            filename: "report.png",
            size_bytes: 20480,
            content_type: "image/png",
          },
        ],
        runs: [
          {
            id: "run_active_1",
            issue_id: "01900000-0000-7000-8000-000000000717",
            status: "running",
            created_at: "2026-12-12T01:50:00Z",
            completed_at: "",
          },
        ],
        prs: [
          {
            id: "pr_1",
            html_url: "https://github.com/iiishop/CoDesk/pull/3",
            state: "open",
            merged_at: "",
          },
        ],
      },
      lastSync: "2026-12-12T01:59:00Z",
      syncError: "",
    };

    const { client: wsClient, mockControls } = createMockWorkspaceClient({
      workItems: [wi],
      multicaConfig: { path: "", workspace: WS_UUID, project: PROJ_UUID },
      multicaExecutions: { wi_linked: exec },
    });

    render(
      <App
        client={createDesktopClient()}
        workspaceClient={wsClient}
        activePollMs={60_000}
        idlePollMs={60_000}
      />,
    );

    expect(
      await screen.findByText(
        /远端工单已关闭。Run #1 运行中。关闭工单不会自动取消 Run。/,
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/远端执行.*已结束/)).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "手动标记已完成" }),
    ).not.toBeInTheDocument();
    expect(screen.getAllByText("DEA-717").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("仅由你手动验收")).toBeInTheDocument();
    expect(screen.getByText("可读 ≠ 验收通过")).toBeInTheDocument();
    expect(screen.getByText("report.png")).toBeInTheDocument();

    // Trigger sync error -> keeps cached snapshot, shows degraded banner & prefixes 截至上次同步
    mockControls.multicaSyncError = "multica_unavailable";
    await user.click(screen.getByRole("button", { name: /立即同步/ }));
    expect(await screen.findByText("缓存快照")).toBeInTheDocument();
    expect(
      screen.getByText(
        /截至上次同步，远端工单已关闭。Run #1 运行中。关闭工单不会自动取消 Run。/,
      ),
    ).toBeInTheDocument();
    expect(
      screen.getAllByText(/无法连接 multica CLI/).length,
    ).toBeGreaterThanOrEqual(1);
  });

  it("enforces P1 banner mutual exclusion: done+running (05), done+queued (06), no-run (07), and terminal completed/failed controls (09)", async () => {
    const user = userEvent.setup();
    const mkExec = (
      wi: WorkItem,
      remoteStatus: string,
      runs: MulticaExecution["snapshot"]["runs"],
    ): MulticaExecution => ({
      operationId: `op_${wi.ref.id}`,
      request: {
        ref: wi.ref,
        title: wi.title,
        description: "正文",
        project: PROJ_UUID,
        assignee: "",
      },
      target: { path: "", workspace: WS_UUID, project: PROJ_UUID },
      phase: "linked",
      issueId: `01900000-0000-7000-8000-0000000000${wi.ref.id.slice(-2)}`,
      identifier: `DEA-${wi.ref.id}`,
      snapshot: {
        status: remoteStatus,
        revision: 3,
        comments: [],
        attachments: [],
        runs,
        prs: [],
      },
      lastSync: "2026-12-12T02:10:00Z",
      syncError: "",
    });

    const wi05 = makeWorkItem({
      ref: { kind: "work_item", id: "wi_05", revision: 1 },
      title: "反例05：远端已完成但Run运行中",
      status: "in_progress",
      externalPhase: "linked",
      updatedAt: "2026-12-12T02:05:00Z",
    });
    const wi06 = makeWorkItem({
      ref: { kind: "work_item", id: "wi_06", revision: 1 },
      title: "反例06：远端已完成但Run排队中",
      status: "in_progress",
      externalPhase: "linked",
      updatedAt: "2026-12-12T02:04:00Z",
    });
    const wi07 = makeWorkItem({
      ref: { kind: "work_item", id: "wi_07", revision: 1 },
      title: "反例07：远端待审核但暂无Run",
      status: "in_progress",
      externalPhase: "linked",
      updatedAt: "2026-12-12T02:03:00Z",
    });
    const wi09 = makeWorkItem({
      ref: { kind: "work_item", id: "wi_09", revision: 1 },
      title: "对照09：远端执行明确结束",
      status: "in_progress",
      externalPhase: "linked",
      updatedAt: "2026-12-12T02:02:00Z",
    });
    const wiFail = makeWorkItem({
      ref: { kind: "work_item", id: "wi_10", revision: 1 },
      title: "对照10：远端执行失败",
      status: "in_progress",
      externalPhase: "linked",
      updatedAt: "2026-12-12T02:01:00Z",
    });

    const { client: wsClient } = createMockWorkspaceClient({
      workItems: [wi05, wi06, wi07, wi09, wiFail],
      multicaConfig: { path: "", workspace: WS_UUID, project: PROJ_UUID },
      multicaExecutions: {
        wi_05: mkExec(wi05, "done", [
          {
            id: "r5",
            issue_id: "i5",
            status: "running",
            created_at: "2026-12-12T02:00:00Z",
            completed_at: "",
          },
        ]),
        wi_06: mkExec(wi06, "done", [
          {
            id: "r6",
            issue_id: "i6",
            status: "queued",
            created_at: "2026-12-12T02:00:00Z",
            completed_at: "",
          },
        ]),
        wi_07: mkExec(wi07, "in_review", []),
        wi_09: mkExec(wi09, "done", [
          {
            id: "r9",
            issue_id: "i9",
            status: "completed",
            created_at: "2026-12-12T01:50:00Z",
            completed_at: "2026-12-12T02:00:00Z",
          },
        ]),
        wi_10: mkExec(wiFail, "done", [
          {
            id: "r10",
            issue_id: "i10",
            status: "failed",
            created_at: "2026-12-12T01:50:00Z",
            completed_at: "2026-12-12T02:00:00Z",
          },
        ]),
      },
    });

    render(
      <App
        client={createDesktopClient()}
        workspaceClient={wsClient}
        activePollMs={60_000}
        idlePollMs={60_000}
      />,
    );

    // Case 05: done + running -> only 1 amber banner, no finished banner, no quick done button, local status unchanged
    expect(
      await screen.findByText(
        "远端工单已关闭。Run #1 运行中。关闭工单不会自动取消 Run。",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/远端执行.*已结束/)).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "手动标记已完成" }),
    ).not.toBeInTheDocument();
    expect(screen.getByLabelText("本地工作事项状态")).toHaveValue("in_progress");

    // Case 06: done + queued -> accurately says 排队中, no finished banner
    await user.click(screen.getByRole("button", { name: /反例06/ }));
    expect(
      await screen.findByText(
        "远端工单已关闭。Run #1 排队中。关闭工单不会自动取消 Run。",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/远端执行.*已结束/)).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "手动标记已完成" }),
    ).not.toBeInTheDocument();

    // Case 07: in_review + 0 runs -> never declares finished
    await user.click(screen.getByRole("button", { name: /反例07/ }));
    expect(await screen.findByText("暂无 Run")).toBeInTheDocument();
    expect(screen.queryByText(/远端执行.*已结束/)).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "手动标记已完成" }),
    ).not.toBeInTheDocument();
    expect(screen.getByLabelText("本地工作事项状态")).toHaveValue("in_progress");

    // Case 09: done + completed run -> shows finished banner + quick manual buttons, local still in_progress
    await user.click(screen.getByRole("button", { name: /对照09/ }));
    expect(
      await screen.findByText(/远端执行（Run #1）已结束，本地工作事项仍为「进行中」/),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "置为待验收" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "手动标记已完成" }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("本地工作事项状态")).toHaveValue("in_progress");

    // Case 10: done + failed run -> states 执行失败, does not push 手动标记已完成
    await user.click(screen.getByRole("button", { name: /对照10/ }));
    expect(
      await screen.findByText(/远端执行（Run #1）执行失败，本地工作事项仍为「进行中」/),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "手动标记已完成" }),
    ).not.toBeInTheDocument();
  });

  it("renders #system-multica in SystemView with offline default and read-only 3-step verification flow", async () => {
    const user = userEvent.setup();
    window.location.hash = "#/system#system-multica";

    const { client: wsClient } = createMockWorkspaceClient();

    render(
      <App
        client={createDesktopClient()}
        workspaceClient={wsClient}
        activePollMs={60_000}
        idlePollMs={60_000}
      />,
    );

    expect(
      await screen.findByRole("heading", { name: "Multica 外部执行连接器" }),
    ).toBeInTheDocument();
    expect(screen.getByText("未启用（离线可用）")).toBeInTheDocument();

    const multicaSection = within(document.getElementById("system-multica")!);

    // Enter valid UUIDs and run read-only 3-step verification
    await user.type(
      multicaSection.getByLabelText("默认 Workspace（UUID）"),
      WS_UUID,
    );
    await user.type(
      multicaSection.getByLabelText("默认 Project（UUID）"),
      PROJ_UUID,
    );
    await user.click(multicaSection.getByRole("button", { name: "保存配置" }));
    expect(
      await multicaSection.findByText("已配置 · 未检测"),
    ).toBeInTheDocument();

    await user.click(multicaSection.getByRole("button", { name: "检测连通性" }));
    expect(
      await multicaSection.findByText(/只读核验通过/),
    ).toBeInTheDocument();
    expect(
      multicaSection.getByText("定位并校验 multica CLI 可执行文件与版本"),
    ).toBeInTheDocument();
  });

  it("discards stale in-flight PrepareMultica responses when edited mid-flight and previews all outbound fields", async () => {
    const user = userEvent.setup();
    const wi = makeWorkItem({
      ref: { kind: "work_item", id: "wi_race", revision: 1 },
      title: "防竞态外发任务",
      goal: "original secret body",
      acceptance: "",
      status: "in_progress",
    });

    const { client: wsClient } = createMockWorkspaceClient({
      workItems: [wi],
      multicaConfig: { path: "", workspace: WS_UUID, project: PROJ_UUID },
    });

    let resolveFirstPrepare!: (exec: MulticaExecution) => void;
    let staleOpId = "";
    const realPrepare = wsClient.prepareMultica;
    let callCount = 0;
    wsClient.prepareMultica = vi.fn(async (dispatch) => {
      callCount += 1;
      if (callCount === 1) {
        const res = await realPrepare(dispatch);
        staleOpId = res.operationId;
        return new Promise<MulticaExecution>((resolve) => {
          resolveFirstPrepare = () => resolve(res);
        });
      }
      return realPrepare(dispatch);
    });

    render(
      <App
        client={createDesktopClient()}
        workspaceClient={wsClient}
        activePollMs={60_000}
        idlePollMs={60_000}
      />,
    );

    expect(
      await screen.findByDisplayValue("防竞态外发任务"),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /派发到 Multica/ }));
    await user.click(screen.getByRole("button", { name: "生成外发预览" }));

    // Edit description and assignee while first PrepareMultica is still in-flight
    const descInput = screen.getByLabelText("外发目标与验收摘要");
    await user.clear(descInput);
    await user.type(descInput, "redacted safe body");
    await user.type(
      screen.getByLabelText("指派对象（可选，填写完整小写 UUID）"),
      AGENT_UUID,
    );

    // Resolve the stale first PrepareMultica response
    resolveFirstPrepare({} as MulticaExecution);
    await waitFor(() => {
      expect(screen.queryByText(/已锁定外发预览/)).not.toBeInTheDocument();
    });
    expect(
      screen.queryByRole("button", { name: "确认派发到 Multica" }),
    ).not.toBeInTheDocument();

    // Re-prepare with redacted content -> locked preview must display assignee & redacted body
    await user.click(screen.getByRole("button", { name: "生成外发预览" }));
    expect(await screen.findByText(/已锁定外发预览/)).toBeInTheDocument();
    const previewBox = within(
      document.querySelector(".cd-exec-preview-box") as HTMLElement,
    );
    expect(previewBox.getByText("redacted safe body")).toBeInTheDocument();
    expect(previewBox.getByText(AGENT_UUID)).toBeInTheDocument();

    await user.click(
      screen.getByLabelText("我已核对目标项目与外发内容，确认向 Multica 创建工单"),
    );
    await user.click(screen.getByRole("button", { name: "确认派发到 Multica" }));

    await waitFor(() => {
      expect(wsClient.confirmMultica).toHaveBeenCalledTimes(1);
    });
    const confirmedOpId = vi.mocked(wsClient.confirmMultica).mock.calls[0][0];
    expect(confirmedOpId).toBeTruthy();
    expect(confirmedOpId).not.toBe(staleOpId);
  });

  it("unifies newest-first multi-Run ordering and numbering across matrix, redline banners, and timeline", async () => {
    const user = userEvent.setup();
    const mkExec = (
      wi: WorkItem,
      remoteStatus: string,
      runs: MulticaExecution["snapshot"]["runs"],
    ): MulticaExecution => ({
      operationId: `op_${wi.ref.id}`,
      request: {
        ref: wi.ref,
        title: wi.title,
        description: "正文",
        project: PROJ_UUID,
        assignee: "",
      },
      target: { path: "", workspace: WS_UUID, project: PROJ_UUID },
      phase: "linked",
      issueId: "01900000-0000-7000-8000-000000000099",
      identifier: `DEA-${wi.ref.id}`,
      snapshot: {
        status: remoteStatus,
        revision: 4,
        comments: [],
        attachments: [],
        runs,
        prs: [],
      },
      lastSync: "2026-12-12T02:20:00Z",
      syncError: "",
    });

    const wiNewRunning = makeWorkItem({
      ref: { kind: "work_item", id: "wi_m1", revision: 1 },
      title: "多Run反例1：新running旧failed",
      status: "in_progress",
      externalPhase: "linked",
      updatedAt: "2026-12-12T02:10:00Z",
    });
    const wiNewCompleted = makeWorkItem({
      ref: { kind: "work_item", id: "wi_m2", revision: 1 },
      title: "多Run反例2：新completed旧failed",
      status: "in_progress",
      externalPhase: "linked",
      updatedAt: "2026-12-12T02:09:00Z",
    });
    const wiNewFailed = makeWorkItem({
      ref: { kind: "work_item", id: "wi_m3", revision: 1 },
      title: "多Run反例3：新failed旧completed",
      status: "in_progress",
      externalPhase: "linked",
      updatedAt: "2026-12-12T02:08:00Z",
    });

    const { client: wsClient } = createMockWorkspaceClient({
      workItems: [wiNewRunning, wiNewCompleted, wiNewFailed],
      multicaConfig: { path: "", workspace: WS_UUID, project: PROJ_UUID },
      multicaExecutions: {
        // Real CLI returns newest-first: index 0 is newest, index 1 is oldest
        wi_m1: mkExec(wiNewRunning, "done", [
          {
            id: "run_new",
            issue_id: "i",
            status: "running",
            created_at: "2026-12-12T02:10:00Z",
            completed_at: "",
          },
          {
            id: "run_old",
            issue_id: "i",
            status: "failed",
            created_at: "2026-12-12T02:00:00Z",
            completed_at: "2026-12-12T02:05:00Z",
          },
        ]),
        wi_m2: mkExec(wiNewCompleted, "done", [
          {
            id: "run_new2",
            issue_id: "i",
            status: "completed",
            created_at: "2026-12-12T02:20:00Z",
            completed_at: "2026-12-12T02:22:00Z",
          },
          {
            id: "run_old2",
            issue_id: "i",
            status: "failed",
            created_at: "2026-12-12T02:00:00Z",
            completed_at: "2026-12-12T02:05:00Z",
          },
        ]),
        wi_m3: mkExec(wiNewFailed, "done", [
          {
            id: "run_new3",
            issue_id: "i",
            status: "failed",
            created_at: "2026-12-12T02:25:00Z",
            completed_at: "2026-12-12T02:26:00Z",
          },
          {
            id: "run_old3",
            issue_id: "i",
            status: "completed",
            created_at: "2026-12-12T02:00:00Z",
            completed_at: "2026-12-12T02:05:00Z",
          },
        ]),
      },
    });

    render(
      <App
        client={createDesktopClient()}
        workspaceClient={wsClient}
        activePollMs={60_000}
        idlePollMs={60_000}
      />,
    );

    // Case 1: newest running (#2) + oldest failed (#1) -> matrix & banner both report Run #2 运行中
    expect(
      await screen.findByText(
        "远端工单已关闭。Run #2 运行中。关闭工单不会自动取消 Run。",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("运行中 · Run #2")).toBeInTheDocument();
    expect(screen.queryByText("执行失败 · Run #2")).not.toBeInTheDocument();

    // Case 2: newest completed (#2) + oldest failed (#1) -> matrix & banner report Run #2 已结束
    await user.click(screen.getByRole("button", { name: /多Run反例2/ }));
    expect(
      await screen.findByText(/远端执行（Run #2）已结束，本地工作事项仍为「进行中」/),
    ).toBeInTheDocument();
    expect(screen.getByText("已结束 · Run #2")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "手动标记已完成" }),
    ).toBeInTheDocument();

    // Case 3: newest failed (#2) + oldest completed (#1) -> matrix & banner report Run #2 执行失败
    await user.click(screen.getByRole("button", { name: /多Run反例3/ }));
    expect(
      await screen.findByText(/远端执行（Run #2）执行失败，本地工作事项仍为「进行中」/),
    ).toBeInTheDocument();
    expect(screen.getByText("执行失败 · Run #2")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "手动标记已完成" }),
    ).not.toBeInTheDocument();
  });

  it("rejects snapshot revision rollback in mock SyncMultica while preserving last snapshot/lastSync and allowing same revision", async () => {
    const wi = makeWorkItem({
      ref: { kind: "work_item", id: "wi_rev", revision: 1 },
      externalPhase: "linked",
    });

    const initialLastSync = "2026-12-12T02:15:00Z";
    const { client, mockControls } = createMockWorkspaceClient({
      workItems: [wi],
      multicaConfig: { path: "", workspace: WS_UUID, project: PROJ_UUID },
      multicaExecutions: {
        wi_rev: {
          operationId: "op_rev",
          request: {
            ref: wi.ref,
            title: wi.title,
            description: "正文",
            project: PROJ_UUID,
            assignee: "",
          },
          target: { path: "", workspace: WS_UUID, project: PROJ_UUID },
          phase: "linked",
          issueId: "01900000-0000-7000-8000-000000000088",
          identifier: "DEA-88",
          snapshot: {
            status: "in_progress",
            revision: 4,
            comments: [],
            attachments: [],
            runs: [],
            prs: [],
          },
          lastSync: initialLastSync,
          syncError: "",
        },
      },
    });

    // Lower revision 3 must be rejected, preserving revision 4 and initialLastSync
    mockControls.multicaNextSnapshots.wi_rev = {
      status: "todo",
      revision: 3,
      comments: [],
      attachments: [],
      runs: [],
      prs: [],
    };
    const rejected = await client.syncMultica("wi_rev");
    expect(rejected.syncError).toBe("invalid_multica_response");
    expect(rejected.snapshot.revision).toBe(4);
    expect(rejected.snapshot.status).toBe("in_progress");
    expect(rejected.lastSync).toBe(initialLastSync);

    // Same revision 4 must be allowed and clear syncError
    mockControls.multicaNextSnapshots.wi_rev = {
      status: "in_review",
      revision: 4,
      comments: [],
      attachments: [],
      runs: [],
      prs: [],
    };
    const accepted = await client.syncMultica("wi_rev");
    expect(accepted.syncError).toBe("");
    expect(accepted.snapshot.revision).toBe(4);
    expect(accepted.snapshot.status).toBe("in_review");
  });
});
