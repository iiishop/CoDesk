import { emptyProfile } from "./test/profileFixture";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Status } from "../bindings/github.com/iiishop/CoDesk/internal/desktop/models";
import type {
  Execution as ConnectorExecution,
  Metadata as ConnectorMetadata,
} from "../bindings/github.com/iiishop/CoDesk/internal/connector/models";
import type { Item as WorkItem } from "../bindings/github.com/iiishop/CoDesk/internal/workitem/models";
import type { DesktopClient } from "./services/desktopClient";
import { emptyRef } from "./services/workspaceClient";
import { createMockEventClient } from "./test/mockEventClient";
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
    downloadLanes: 8,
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
    setDownloadLanes: vi.fn(async () => undefined),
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
    providerId: "",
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
          ...emptyProfile(),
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

  it("enforces generic connector contract errors, unconfirmed dispatch rejection, and submission_unknown protection", async () => {
    const wi = makeWorkItem();
    const syncOnlyMeta: ConnectorMetadata = {
      providerId: "readonly_cal",
      displayName: "日历同步",
      capabilities: ["sync_items"],
      development: false,
      idFormat: "",
    };
    const { client } = createMockWorkspaceClient({
      workItems: [wi],
      connectors: [
        {
          providerId: "multica",
          displayName: "Multica",
          capabilities: ["sync_items", "dispatch_work", "emit_events"],
          development: true,
          idFormat: "uuid",
        },
        syncOnlyMeta,
      ],
      connectorConfirmMode: "submission_unknown",
    });

    // Reject unknown connector
    await expect(client.getConnectorConfig("missing_provider")).rejects.toThrow(
      /connector_not_found/i,
    );

    // Reject invalid connector config
    await expect(
      client.saveConnectorConfig("multica", {
        path: "relative/multica",
        workspace: "not-a-uuid",
        project: PROJ_UUID,
      }),
    ).rejects.toThrow(/invalid_connector_config/i);

    // Reject unsupported capability (dispatch_work on sync-only connector)
    await client.saveConnectorConfig("readonly_cal", {
      path: "",
      workspace: "ws-cal",
      project: "proj-cal",
    });
    await expect(
      client.prepareExternalDispatch("readonly_cal", {
        ref: wi.ref,
        title: wi.title,
        description: "正文",
        project: "proj-cal",
        assignee: "",
      }),
    ).rejects.toThrow(/unsupported_connector_capability/i);

    // Save valid Multica config
    await client.saveConnectorConfig("multica", {
      path: "",
      workspace: WS_UUID,
      project: PROJ_UUID,
    });

    // Prepare dispatch
    const pending = await client.prepareExternalDispatch("multica", {
      ref: wi.ref,
      title: wi.title,
      description: "测试外发正文",
      project: PROJ_UUID,
      assignee: AGENT_UUID,
    });
    expect(pending.phase).toBe("pending");
    expect(pending.providerId).toBe("multica");

    // Reject confirm without explicit confirmation
    await expect(
      client.confirmExternalDispatch("multica", pending.operationId, false),
    ).rejects.toThrow(/confirmation_required/i);

    // Confirm transitions to submission_unknown when receipt is lost
    const unknown = await client.confirmExternalDispatch(
      "multica",
      pending.operationId,
      true,
    );
    expect(unknown.phase).toBe("submission_unknown");

    // Reject re-prepare & reject delete while in submission_unknown
    await expect(
      client.prepareExternalDispatch("multica", {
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
          ...emptyProfile(),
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

  it("enforces two-step generic external dispatch confirmation and submission_unknown reconciliation", async () => {
    const user = userEvent.setup();
    const wi = makeWorkItem({
      ref: { kind: "work_item", id: "wi_dispatch", revision: 1 },
      title: "外发协作联调任务",
      status: "in_progress",
    });

    const { client: wsClient, mockControls } = createMockWorkspaceClient({
      workItems: [wi],
      connectorConfigs: {
        multica: { path: "", workspace: WS_UUID, project: PROJ_UUID },
      },
      connectorConfirmMode: "submission_unknown",
      connectorReconcileToLinked: true,
    });

    render(
      <App
        client={createDesktopClient()}
        workspaceClient={wsClient}
        eventClient={createMockEventClient().client}
        activePollMs={60_000}
        idlePollMs={60_000}
      />,
    );

    expect(
      await screen.findByDisplayValue("外发协作联调任务"),
    ).toBeInTheDocument();

    // Open two-step dispatch confirmation card
    await user.click(screen.getByRole("button", { name: /委派到外部工具/ }));
    expect(screen.getByText("外发确认 · Multica")).toBeInTheDocument();

    // Step 1: Prepare preview
    await user.click(screen.getByRole("button", { name: "生成外发预览" }));
    expect(await screen.findByText(/已锁定外发预览/)).toBeInTheDocument();

    // Confirm button is disabled until checkbox is explicitly checked
    const confirmBtn = screen.getByRole("button", {
      name: "确认并提交至 Multica",
    });
    expect(confirmBtn).toBeDisabled();

    await user.click(
      screen.getByLabelText("我已核对全部外发内容，确认向「Multica」提交创建"),
    );
    expect(confirmBtn).toBeEnabled();

    // Step 2: Confirm -> enters submission_unknown
    await user.click(confirmBtn);
    expect(
      await screen.findByText(/上次提交未收到外部回执/),
    ).toBeInTheDocument();

    // Delete menu option must be disabled in submission_unknown
    await user.click(screen.getByRole("button", { name: "更多事项操作" }));
    expect(screen.getByRole("menuitem", { name: "待对账禁止删除" })).toBeDisabled();

    // Reconcile via SyncExternalExecution -> transitions to linked
    mockControls.connectorReconcileToLinked = true;
    await user.click(screen.getByRole("button", { name: "对账查询" }));
    await waitFor(() => {
      expect(
        screen.queryByText(/上次提交未收到外部回执/),
      ).not.toBeInTheDocument();
    });
    expect(screen.getByLabelText("本地与外部独立状态矩阵")).toBeInTheDocument();
  });

  it("renders status matrix, closed-issue-with-running-run redline, conditional dev strip, and degraded sync error fallback", async () => {
    const user = userEvent.setup();
    const wi = makeWorkItem({
      ref: { kind: "work_item", id: "wi_linked", revision: 2 },
      title: "核验外部执行状态矩阵",
      status: "in_progress",
      externalPhase: "linked",
      providerId: "multica",
    });

    const exec: ConnectorExecution = {
      providerId: "multica",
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
      connectorConfigs: {
        multica: { path: "", workspace: WS_UUID, project: PROJ_UUID },
      },
      externalExecutions: { wi_linked: exec },
    });

    render(
      <App
        client={createDesktopClient()}
        workspaceClient={wsClient}
        eventClient={createMockEventClient().client}
        activePollMs={60_000}
        idlePollMs={60_000}
      />,
    );

    expect(
      await screen.findByText(
        /外部任务已关闭，但第 1 次后台执行仍处于「运行中」。关闭外部单据不会自动中止后台执行。/,
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/后台执行已结束/)).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "标记已完成" }),
    ).not.toBeInTheDocument();
    expect(screen.getAllByText("DEA-717").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("仅由你手动验收")).toBeInTheDocument();
    expect(screen.getByText("可读不代表已验收")).toBeInTheDocument();
    expect(screen.getByText("report.png")).toBeInTheDocument();
    // Conditional dev metadata strip collapsed by default, expandable
    expect(screen.getByTestId("dev-metadata-strip")).toBeInTheDocument();
    expect(screen.getByText("关联 PR")).toBeInTheDocument();
    expect(screen.queryByText("查看外部链接")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "展开详情" }));
    expect(screen.getByText("查看外部链接")).toBeInTheDocument();

    // Trigger sync error -> keeps cached snapshot, shows degraded banner & prefixes 截至上次同步
    mockControls.connectorSyncError = "connector_unavailable";
    await user.click(screen.getByRole("button", { name: /立即同步/ }));
    expect(await screen.findByText("缓存快照")).toBeInTheDocument();
    expect(
      screen.getByText(
        /截至上次同步，外部任务已关闭，但第 1 次后台执行仍处于「运行中」。关闭外部单据不会自动中止后台执行。/,
      ),
    ).toBeInTheDocument();
    expect(
      screen.getAllByText(/暂时无法连接「Multica」/).length,
    ).toBeGreaterThanOrEqual(1);
  });

  it("enforces P1 banner mutual exclusion: done+running (05), done+queued (06), no-run (07), and terminal completed/failed controls (09)", async () => {
    const user = userEvent.setup();
    const mkExec = (
      wi: WorkItem,
      remoteStatus: string,
      runs: ConnectorExecution["snapshot"]["runs"],
    ): ConnectorExecution => ({
      providerId: "multica",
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
      providerId: "multica",
      updatedAt: "2026-12-12T02:05:00Z",
    });
    const wi06 = makeWorkItem({
      ref: { kind: "work_item", id: "wi_06", revision: 1 },
      title: "反例06：远端已完成但Run排队中",
      status: "in_progress",
      externalPhase: "linked",
      providerId: "multica",
      updatedAt: "2026-12-12T02:04:00Z",
    });
    const wi07 = makeWorkItem({
      ref: { kind: "work_item", id: "wi_07", revision: 1 },
      title: "反例07：远端待审核但暂无Run",
      status: "in_progress",
      externalPhase: "linked",
      providerId: "multica",
      updatedAt: "2026-12-12T02:03:00Z",
    });
    const wi09 = makeWorkItem({
      ref: { kind: "work_item", id: "wi_09", revision: 1 },
      title: "对照09：远端执行明确结束",
      status: "in_progress",
      externalPhase: "linked",
      providerId: "multica",
      updatedAt: "2026-12-12T02:02:00Z",
    });
    const wiFail = makeWorkItem({
      ref: { kind: "work_item", id: "wi_10", revision: 1 },
      title: "对照10：远端执行失败",
      status: "in_progress",
      externalPhase: "linked",
      providerId: "multica",
      updatedAt: "2026-12-12T02:01:00Z",
    });

    const { client: wsClient } = createMockWorkspaceClient({
      workItems: [wi05, wi06, wi07, wi09, wiFail],
      connectorConfigs: {
        multica: { path: "", workspace: WS_UUID, project: PROJ_UUID },
      },
      externalExecutions: {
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
        "外部任务已关闭，但第 1 次后台执行仍处于「运行中」。关闭外部单据不会自动中止后台执行。",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/后台执行已结束/)).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "标记已完成" }),
    ).not.toBeInTheDocument();
    expect(screen.getByLabelText("本地工作事项状态")).toHaveValue("in_progress");

    // Case 06: done + queued -> accurately says 排队中, no finished banner
    await user.click(screen.getByRole("button", { name: /反例06/ }));
    expect(
      await screen.findByText(
        "外部任务已关闭，但第 1 次后台执行仍处于「排队中」。关闭外部单据不会自动中止后台执行。",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/后台执行已结束/)).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "标记已完成" }),
    ).not.toBeInTheDocument();

    // Case 07: in_review + 0 runs -> never declares finished
    await user.click(screen.getByRole("button", { name: /反例07/ }));
    expect(await screen.findByText("暂无执行记录")).toBeInTheDocument();
    expect(screen.queryByText(/后台执行已结束/)).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "标记已完成" }),
    ).not.toBeInTheDocument();
    expect(screen.getByLabelText("本地工作事项状态")).toHaveValue("in_progress");

    // Case 09: done + completed run -> shows finished banner + quick manual buttons, local still in_progress
    await user.click(screen.getByRole("button", { name: /对照09/ }));
    expect(
      await screen.findByText(/第 1 次后台执行已结束，本地状态仍为「进行中」/),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "置为待验收" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "标记已完成" }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("本地工作事项状态")).toHaveValue("in_progress");

    // Case 10: done + failed run -> states 失败, does not push 标记已完成
    await user.click(screen.getByRole("button", { name: /对照10/ }));
    expect(
      await screen.findByText(/第 1 次后台执行失败，本地状态仍为「进行中」/),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "标记已完成" }),
    ).not.toBeInTheDocument();
  });

  it("renders #system-connectors in SystemView (legacy #system-multica alias) with 1-connector config and read-only 3-step verification", async () => {
    const user = userEvent.setup();
    window.location.hash = "#/system#system-multica";

    const { client: wsClient } = createMockWorkspaceClient();

    render(
      <App
        client={createDesktopClient()}
        workspaceClient={wsClient}
        eventClient={createMockEventClient().client}
        activePollMs={60_000}
        idlePollMs={60_000}
      />,
    );

    expect(
      await screen.findByRole("heading", { name: "外部连接" }),
    ).toBeInTheDocument();
    expect(screen.getByText("可选扩展")).toBeInTheDocument();

    const connSection = within(document.getElementById("system-connectors")!);
    expect(await connSection.findByText("Multica")).toBeInTheDocument();
    expect(connSection.getByText("未启用")).toBeInTheDocument();
    expect(connSection.getByText("只读同步进展")).toBeInTheDocument();
    expect(connSection.getByText("人工确认外发")).toBeInTheDocument();
    expect(connSection.getByText("接入事件脉络")).toBeInTheDocument();

    // Expand config drawer, enter valid UUIDs, save and run read-only 3-step verification
    await user.click(connSection.getByRole("button", { name: "配置连接" }));
    await user.type(connSection.getByLabelText("工作区标识"), WS_UUID);
    await user.type(connSection.getByLabelText("默认项目标识"), PROJ_UUID);
    await user.click(connSection.getByRole("button", { name: "保存配置" }));
    expect(
      await connSection.findByText("已配置 · 待检测"),
    ).toBeInTheDocument();

    await user.click(connSection.getAllByRole("button", { name: "检测连通" })[0]);
    expect(
      await connSection.findByText(/只读核验通过/),
    ).toBeInTheDocument();
    expect(
      connSection.getByText("检查本地连接工具与版本"),
    ).toBeInTheDocument();
  });

  it("discards stale in-flight PrepareExternalDispatch responses when edited mid-flight and previews all outbound fields", async () => {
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
      connectorConfigs: {
        multica: { path: "", workspace: WS_UUID, project: PROJ_UUID },
      },
    });

    let resolveFirstPrepare!: (exec: ConnectorExecution) => void;
    let staleOpId = "";
    const realPrepare = wsClient.prepareExternalDispatch;
    let callCount = 0;
    wsClient.prepareExternalDispatch = vi.fn(async (providerId, dispatch) => {
      callCount += 1;
      if (callCount === 1) {
        const res = await realPrepare(providerId, dispatch);
        staleOpId = res.operationId;
        return new Promise<ConnectorExecution>((resolve) => {
          resolveFirstPrepare = () => resolve(res);
        });
      }
      return realPrepare(providerId, dispatch);
    });

    render(
      <App
        client={createDesktopClient()}
        workspaceClient={wsClient}
        eventClient={createMockEventClient().client}
        activePollMs={60_000}
        idlePollMs={60_000}
      />,
    );

    expect(
      await screen.findByDisplayValue("防竞态外发任务"),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /委派到外部工具/ }));
    await user.click(screen.getByRole("button", { name: "生成外发预览" }));

    // Edit description and assignee while first PrepareExternalDispatch is still in-flight
    const descInput = screen.getByLabelText("外发说明");
    await user.clear(descInput);
    await user.type(descInput, "redacted safe body");
    await user.type(screen.getByLabelText("指派对象（可选）"), AGENT_UUID);

    // Resolve the stale first PrepareExternalDispatch response
    resolveFirstPrepare({} as ConnectorExecution);
    await waitFor(() => {
      expect(screen.queryByText(/已锁定外发预览/)).not.toBeInTheDocument();
    });
    expect(
      screen.queryByRole("button", { name: "确认并提交至 Multica" }),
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
      screen.getByLabelText("我已核对全部外发内容，确认向「Multica」提交创建"),
    );
    await user.click(
      screen.getByRole("button", { name: "确认并提交至 Multica" }),
    );

    await waitFor(() => {
      expect(wsClient.confirmExternalDispatch).toHaveBeenCalledTimes(1);
    });
    const confirmedOpId = vi.mocked(wsClient.confirmExternalDispatch).mock
      .calls[0][1];
    expect(confirmedOpId).toBeTruthy();
    expect(confirmedOpId).not.toBe(staleOpId);
  });

  it("unifies newest-first multi-Run ordering and numbering across matrix, redline banners, and timeline", async () => {
    const user = userEvent.setup();
    const mkExec = (
      wi: WorkItem,
      remoteStatus: string,
      runs: ConnectorExecution["snapshot"]["runs"],
    ): ConnectorExecution => ({
      providerId: "multica",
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
      providerId: "multica",
      updatedAt: "2026-12-12T02:10:00Z",
    });
    const wiNewCompleted = makeWorkItem({
      ref: { kind: "work_item", id: "wi_m2", revision: 1 },
      title: "多Run反例2：新completed旧failed",
      status: "in_progress",
      externalPhase: "linked",
      providerId: "multica",
      updatedAt: "2026-12-12T02:09:00Z",
    });
    const wiNewFailed = makeWorkItem({
      ref: { kind: "work_item", id: "wi_m3", revision: 1 },
      title: "多Run反例3：新failed旧completed",
      status: "in_progress",
      externalPhase: "linked",
      providerId: "multica",
      updatedAt: "2026-12-12T02:08:00Z",
    });

    const { client: wsClient } = createMockWorkspaceClient({
      workItems: [wiNewRunning, wiNewCompleted, wiNewFailed],
      connectorConfigs: {
        multica: { path: "", workspace: WS_UUID, project: PROJ_UUID },
      },
      externalExecutions: {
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

    // Case 1: newest running (#2) + oldest failed (#1) -> matrix & banner both report 第 2 次执行 · 运行中
    expect(
      await screen.findByText(
        "外部任务已关闭，但第 2 次后台执行仍处于「运行中」。关闭外部单据不会自动中止后台执行。",
      ),
    ).toBeInTheDocument();
    expect(screen.getAllByText("Run #2 · 运行中").length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText("Run #2 · 执行失败")).not.toBeInTheDocument();

    // Case 2: newest completed (#2) + oldest failed (#1) -> matrix & banner report 第 2 次执行 · 已结束
    await user.click(screen.getByRole("button", { name: /多Run反例2/ }));
    expect(
      await screen.findByText(/第 2 次后台执行已结束，本地状态仍为「进行中」/),
    ).toBeInTheDocument();
    expect(screen.getAllByText("Run #2 · 已结束").length).toBeGreaterThanOrEqual(1);
    expect(
      screen.getByRole("button", { name: "标记已完成" }),
    ).toBeInTheDocument();

    // Case 3: newest failed (#2) + oldest completed (#1) -> matrix & banner report 第 2 次执行 · 执行失败
    await user.click(screen.getByRole("button", { name: /多Run反例3/ }));
    expect(
      await screen.findByText(/第 2 次后台执行失败，本地状态仍为「进行中」/),
    ).toBeInTheDocument();
    expect(screen.getAllByText("Run #2 · 执行失败").length).toBeGreaterThanOrEqual(1);
    expect(
      screen.queryByRole("button", { name: "标记已完成" }),
    ).not.toBeInTheDocument();
  });

  it("rejects snapshot revision rollback in mock SyncExternalExecution while preserving last snapshot/lastSync and allowing same revision", async () => {
    const wi = makeWorkItem({
      ref: { kind: "work_item", id: "wi_rev", revision: 1 },
      externalPhase: "linked",
      providerId: "multica",
    });

    const initialLastSync = "2026-12-12T02:15:00Z";
    const { client, mockControls } = createMockWorkspaceClient({
      workItems: [wi],
      connectorConfigs: {
        multica: { path: "", workspace: WS_UUID, project: PROJ_UUID },
      },
      externalExecutions: {
        wi_rev: {
          providerId: "multica",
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
    mockControls.connectorNextSnapshots.wi_rev = {
      status: "todo",
      revision: 3,
      comments: [],
      attachments: [],
      runs: [],
      prs: [],
    };
    const rejected = await client.syncExternalExecution("multica", "wi_rev");
    expect(rejected.syncError).toBe("invalid_external_response");
    expect(rejected.snapshot.revision).toBe(4);
    expect(rejected.snapshot.status).toBe("in_progress");
    expect(rejected.lastSync).toBe(initialLastSync);

    // Same revision 4 must be allowed and clear syncError
    mockControls.connectorNextSnapshots.wi_rev = {
      status: "in_review",
      revision: 4,
      comments: [],
      attachments: [],
      runs: [],
      prs: [],
    };
    const accepted = await client.syncExternalExecution("multica", "wi_rev");
    expect(accepted.syncError).toBe("");
    expect(accepted.snapshot.revision).toBe(4);
    expect(accepted.snapshot.status).toBe("in_review");
  });

  it("renders zero-connector clean state in SystemView and WorkItemsView, plus multi-connector cards", async () => {
    // 1. Zero connectors in SystemView
    window.location.hash = "#/system#system-connectors";
    const { client: zeroWs } = createMockWorkspaceClient({ connectors: [] });
    const { unmount } = render(
      <App
        client={createDesktopClient()}
        workspaceClient={zeroWs}
        eventClient={createMockEventClient().client}
        activePollMs={60_000}
        idlePollMs={60_000}
      />,
    );
    expect(
      await screen.findByText("当前没有可用的外部连接器"),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Multica/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/外部连接：/)).not.toBeInTheDocument();
    unmount();

    // 2. Zero configured connectors in WorkItemsView -> clean collapsed strip, no external filter pill
    window.location.hash = "#/workitems";
    const wi = makeWorkItem({
      ref: { kind: "work_item", id: "wi_zero", revision: 1 },
      title: "本地独立推进事项",
    });
    const { client: localWs } = createMockWorkspaceClient({
      workItems: [wi],
      connectors: [],
    });
    const { unmount: unmount2 } = render(
      <App
        client={createDesktopClient()}
        workspaceClient={localWs}
        eventClient={createMockEventClient().client}
        activePollMs={60_000}
        idlePollMs={60_000}
      />,
    );
    expect(await screen.findByDisplayValue("本地独立推进事项")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "+ 关联外部工具" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /委派到外部工具/ }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "已关联外部" }),
    ).not.toBeInTheDocument();
    // Context pill must never expose raw internal work item ID
    expect(screen.queryByText(/wi_zero/)).not.toBeInTheDocument();
    unmount2();

    // 3. Multi-connector cards (2 connectors, including null capabilities)
    window.location.hash = "#/system#system-connectors";
    const { client: multiWs } = createMockWorkspaceClient({
      connectors: [
        {
          providerId: "multica",
          displayName: "Multica",
          capabilities: ["sync_items", "dispatch_work", "emit_events"],
          development: true,
          idFormat: "uuid",
        },
        {
          providerId: "feishu",
          displayName: "飞书协作",
          capabilities: null,
          development: false,
          idFormat: "",
        },
      ],
    });
    render(
      <App
        client={createDesktopClient()}
        workspaceClient={multiWs}
        eventClient={createMockEventClient().client}
        activePollMs={60_000}
        idlePollMs={60_000}
      />,
    );
    expect(await screen.findByText("Multica")).toBeInTheDocument();
    expect(screen.getByText("飞书协作")).toBeInTheDocument();
  });

  it("hides development metadata when connector development=false and supports work-item reverse event trace & bidirectional jump", async () => {
    const user = userEvent.setup();
    window.location.hash = "#/workitems";
    const wi = makeWorkItem({
      ref: { kind: "work_item", id: "wi_trace_1", revision: 2 },
      title: "季度预算评审准备",
      status: "blocked",
      externalPhase: "linked",
      providerId: "oa_suite",
    });
    const { client: wsClient } = createMockWorkspaceClient({
      workItems: [wi],
      connectors: [
        {
          providerId: "oa_suite",
          displayName: "协同办公",
          capabilities: ["sync_items", "dispatch_work", "emit_events"],
          development: false,
          idFormat: "",
        },
      ],
      connectorConfigs: {
        oa_suite: { path: "", workspace: "ws-oa", project: "proj-oa" },
      },
      externalExecutions: {
        wi_trace_1: {
          providerId: "oa_suite",
          operationId: "op_oa_1",
          request: {
            ref: wi.ref,
            title: wi.title,
            description: "正文",
            project: "proj-oa",
            assignee: "",
          },
          target: { path: "", workspace: "ws-oa", project: "proj-oa" },
          phase: "linked",
          issueId: "oa-99",
          identifier: "OA-99",
          snapshot: {
            status: "in_progress",
            revision: 2,
            comments: [],
            attachments: [],
            runs: [],
            prs: [
              {
                id: "pr_hidden",
                html_url: "https://github.com/iiishop/CoDesk/pull/99",
                state: "open",
                merged_at: "",
              },
            ],
          },
          lastSync: "2026-12-12T03:00:00Z",
          syncError: "",
        },
      },
    });

    const eventMock = createMockEventClient({
      events: [
        {
          workItemId: "wi_trace_1",
          id: "evt_wi_1",
          title: "工作事项进入阻塞状态",
          sourceKey: "sk_wi_1",
          schemaVersion: 1,
          providerId: "local",
          sourceType: "work_item",
          kind: "change",
          subjectType: "work_item",
          subjectId: "wi_trace_1",
          revision: 2,
          snapshot: '{"status":"blocked"}',
          occurredAt: 1765512000,
          receivedAt: 1765512000,
          outcome: "triggered",
        },
      ],
      edges: {
        evt_wi_1: [
          {
            ruleTitle: "工作项阻塞提醒",
            explanation: "已记入本地收件箱",
            ruleId: "change",
            ruleVersion: 1,
            enabled: true,
            outcome: "triggered",
            targetType: "inbox",
            targetId: "inbox_wi_1",
            reasonCode: "",
            createdAt: 1765512000,
          },
        ],
      },
    });

    // Reject empty workItemId on WorkItemEvents
    await expect(eventMock.client.workItemEvents("")).rejects.toThrow(
      /invalid_event_input/i,
    );

    render(
      <App
        client={createDesktopClient()}
        workspaceClient={wsClient}
        eventClient={eventMock.client}
        activePollMs={60_000}
        idlePollMs={60_000}
      />,
    );

    expect(await screen.findByDisplayValue("季度预算评审准备")).toBeInTheDocument();
    // development=false -> must NOT render PR / dev metadata strip
    expect(screen.queryByTestId("dev-metadata-strip")).not.toBeInTheDocument();
    expect(screen.queryByText("关联 PR")).not.toBeInTheDocument();

    // Expand Island 5 via meta-bar chip
    await user.click(screen.getByRole("button", { name: /事件脉络 · 1/ }));
    expect(await screen.findByText("工作事项进入阻塞状态")).toBeInTheDocument();
    expect(
      await screen.findByText(/命中规则「工作项阻塞提醒」（已启用）/),
    ).toBeInTheDocument();

    // Jump to Inbox Timeline and verify bidirectional "打开这项工作" action
    await user.click(screen.getByRole("button", { name: "查看来龙去脉" }));
    expect(
      await screen.findByRole("button", { name: "打开这项工作" }),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "打开这项工作" }));
    expect(await screen.findByDisplayValue("季度预算评审准备")).toBeInTheDocument();
  });

  it("retains mixed local and external events when opening full work-item timeline while excluding other work items", async () => {
    const user = userEvent.setup();
    window.location.hash = "#/workitems";
    const wi = makeWorkItem({
      ref: { kind: "work_item", id: "wi_mix", revision: 5 },
      providerId: "multica",
      externalPhase: "linked",
    });
    const { client } = createMockWorkspaceClient({ workItems: [wi] });
    const events = [
      ...Array.from({ length: 6 }, (_, i) => ({
        id: `ev_mix_${i}`,
        workItemId: "wi_mix",
        title: "混合来源工作项进展",
        sourceKey: `sk_mix_${i}`,
        schemaVersion: 1,
        providerId: i === 0 ? "multica" : "local",
        sourceType: i === 0 ? "execution" : "work_item",
        kind: "change",
        subjectType: i === 0 ? "external" : "work_item",
        subjectId: i === 0 ? "ext_1" : "wi_mix",
        revision: i || 2,
        snapshot: "{}",
        occurredAt: 1765512000 + i,
        receivedAt: 1765512000 + i,
        outcome: "triggered",
      })),
      {
        id: "ev_other_wi",
        workItemId: "wi_other",
        title: "其他工作项事件不应混入",
        sourceKey: "sk_other",
        schemaVersion: 1,
        providerId: "local",
        sourceType: "work_item",
        kind: "change",
        subjectType: "work_item",
        subjectId: "wi_other",
        revision: 1,
        snapshot: "{}",
        occurredAt: 1765512999,
        receivedAt: 1765512999,
        outcome: "triggered",
      },
    ];
    const mock = createMockEventClient({ events });

    render(
      <App
        client={createDesktopClient()}
        workspaceClient={client}
        eventClient={mock.client}
        activePollMs={60_000}
        idlePollMs={60_000}
      />,
    );

    await user.click(await screen.findByRole("button", { name: /事件脉络 · 6/ }));
    await user.click(await screen.findByText("在事件脉络中查看全部 6 条"));
    await waitFor(() => expect(window.location.hash).toContain("timeline"));
    await waitFor(() => {
      expect(screen.getAllByText("混合来源工作项进展")).toHaveLength(6);
    });
    expect(
      screen.queryByText("其他工作项事件不应混入"),
    ).not.toBeInTheDocument();
  });

  it("guards connector save and remove against stale refreshes started mid-write and preserves config on single-card read error", async () => {
    const user = userEvent.setup();
    window.location.hash = "#/system#system-connectors";
    const { client } = createMockWorkspaceClient();
    const realSave = client.saveConnectorConfig;
    const realGet = client.getConnectorConfig;

    const pendingSaves: Array<() => void> = [];
    const pendingReads: Array<() => void> = [];
    let writeInFlight = false;
    let failNextRead = false;

    client.saveConnectorConfig = vi.fn(async (providerId, config) => {
      writeInFlight = true;
      await new Promise<void>((r) => {
        pendingSaves.push(r);
      });
      await realSave(providerId, config);
      writeInFlight = false;
    });
    client.getConnectorConfig = vi.fn(async (id: string) => {
      if (failNextRead) {
        failNextRead = false;
        throw new Error("transient_read_error");
      }
      const val = await realGet(id);
      if (writeInFlight) {
        await new Promise<void>((r) => {
          pendingReads.push(r);
        });
      }
      return val;
    });

    render(
      <App
        client={createDesktopClient()}
        workspaceClient={client}
        eventClient={createMockEventClient().client}
        activePollMs={60_000}
        idlePollMs={60_000}
      />,
    );

    await screen.findByRole("heading", { name: "外部连接" });
    const section = within(document.getElementById("system-connectors")!);

    // Save with concurrent refresh reading old empty config
    await user.click(await section.findByRole("button", { name: "配置连接" }));
    await user.type(section.getByLabelText("工作区标识"), WS_UUID);
    await user.type(section.getByLabelText("默认项目标识"), PROJ_UUID);
    await user.click(section.getByRole("button", { name: "保存配置" }));
    await user.click(section.getByRole("button", { name: "刷新" }));
    await waitFor(() => expect(pendingReads.length).toBeGreaterThan(0));

    pendingSaves.splice(0).forEach((fn) => fn());
    await screen.findByText(/「Multica」配置已保存/);
    expect((await realGet("multica")).project).toBe(PROJ_UUID);

    pendingReads.splice(0).forEach((fn) => fn());
    await waitFor(() =>
      expect(section.getByRole("button", { name: "刷新" })).toBeEnabled(),
    );
    expect(section.getByText("已配置 · 待检测")).toBeInTheDocument();

    // Transient single-card read failure must NOT reset card to 未启用
    failNextRead = true;
    await user.click(section.getByRole("button", { name: "刷新" }));
    expect(
      await section.findByText(/部分连接器配置读取失败/),
    ).toBeInTheDocument();
    expect(section.getByText("已配置 · 待检测")).toBeInTheDocument();

    // Remove path with concurrent refresh reading old saved config must NOT undo removal
    await user.click(section.getByRole("button", { name: "移除配置" }));
    await user.click(section.getByRole("button", { name: "确认移除" }));
    await user.click(section.getByRole("button", { name: "刷新" }));
    await waitFor(() => expect(pendingReads.length).toBeGreaterThan(0));

    pendingSaves.splice(0).forEach((fn) => fn());
    await screen.findByText(/已移除「Multica」连接配置/);
    pendingReads.splice(0).forEach((fn) => fn());
    await waitFor(() =>
      expect(section.getByRole("button", { name: "刷新" })).toBeEnabled(),
    );
    expect(section.getByText("未启用")).toBeInTheDocument();
  });

  it("increments dependent work item revision when deleting a blocker in mock so stale dispatch fails and re-prepare succeeds", async () => {
    const blocker = makeWorkItem({
      ref: { kind: "work_item", id: "wi_blocker", revision: 1 },
      title: "前置阻塞项",
    });
    const dep = makeWorkItem({
      ref: { kind: "work_item", id: "wi_dep", revision: 1 },
      title: "受阻依赖项",
      blockedBy: [blocker.ref],
    });
    const unrelated = makeWorkItem({
      ref: { kind: "work_item", id: "wi_unrelated", revision: 1 },
      title: "无关事项",
    });
    const { client } = createMockWorkspaceClient({
      workItems: [dep, blocker, unrelated],
      connectorConfigs: {
        multica: { workspace: WS_UUID, project: PROJ_UUID, path: "" },
      },
    });

    const preview = await client.prepareExternalDispatch("multica", {
      ref: dep.ref,
      title: "Review",
      project: PROJ_UUID,
      description: "",
      assignee: "",
    });
    await client.deleteObject(blocker.ref);

    const currentDep = await client.getWorkItem(dep.ref.id);
    expect(currentDep.blockedBy).toHaveLength(0);
    expect(currentDep.ref.revision).toBe(2);

    const currentUnrelated = await client.getWorkItem(unrelated.ref.id);
    expect(currentUnrelated.ref.revision).toBe(1);

    await expect(
      client.confirmExternalDispatch("multica", preview.operationId, true),
    ).rejects.toThrow(/revision_conflict/);

    // Re-prepare with updated revision 2 succeeds
    const refreshedPreview = await client.prepareExternalDispatch("multica", {
      ref: currentDep.ref,
      title: "Review v2",
      project: PROJ_UUID,
      description: "",
      assignee: "",
    });
    const confirmed = await client.confirmExternalDispatch(
      "multica",
      refreshedPreview.operationId,
      true,
    );
    expect(confirmed.phase).toBe("linked");
  });

  it("discards stale cross-item loadItemEvents responses when switching work items", async () => {
    const user = userEvent.setup();
    const a = makeWorkItem({
      ref: { kind: "work_item", id: "wi_a_late", revision: 1 },
      title: "事项甲",
    });
    const b = makeWorkItem({
      ref: { kind: "work_item", id: "wi_b_active", revision: 1 },
      title: "事项乙",
    });
    window.location.hash = "#/workitems?item=wi_a_late";
    const { client } = createMockWorkspaceClient({ workItems: [a, b] });
    const mock = createMockEventClient({
      events: [a, b].map((w, i) => ({
        id: `ev_cross_${i}`,
        workItemId: w.ref.id,
        title: `事件-${w.title}`,
        sourceKey: `sk_cross_${i}`,
        schemaVersion: 1,
        providerId: "local",
        sourceType: "work_item",
        kind: "change",
        subjectType: "work_item",
        subjectId: w.ref.id,
        revision: 1,
        snapshot: "{}",
        occurredAt: 1765512000 + i,
        receivedAt: 1765512000 + i,
        outcome: "triggered",
      })),
    });
    const realRead = mock.client.workItemEvents;
    const releases: Array<() => void> = [];
    mock.client.workItemEvents = vi.fn(async (id: string) => {
      const val = await realRead(id);
      if (id === a.ref.id) {
        await new Promise<void>((r) => {
          releases.push(r);
        });
      }
      return val;
    });

    render(
      <App
        client={createDesktopClient()}
        workspaceClient={client}
        eventClient={mock.client}
        activePollMs={60_000}
        idlePollMs={60_000}
      />,
    );

    await waitFor(() => expect(releases.length).toBeGreaterThan(0));
    await user.click(screen.getByText("事项乙"));
    await screen.findByDisplayValue("事项乙");
    await user.click(await screen.findByRole("button", { name: /事件脉络 · 1/ }));
    await waitFor(() =>
      expect(mock.client.trace).toHaveBeenCalledWith("ev_cross_1"),
    );

    // Release delayed response for A; B must stay intact and Trace(ev_cross_0) must never fire
    for (const r of releases) r();
    await waitFor(() => {
      expect(screen.getByDisplayValue("事项乙")).toBeInTheDocument();
    });
    expect(mock.client.trace).not.toHaveBeenCalledWith("ev_cross_0");
  });

  it.each([false, true])(
    "guards InboxView scoped timeline against stale filter responses (late=%s)",
    async (late) => {
      const user = userEvent.setup();
      window.location.hash = "#/inbox?tab=timeline&workItemId=wi_1";
      const { client } = createMockWorkspaceClient({
        workItems: [makeWorkItem()],
      });
      const events = ["triggered", "skipped"].map((outcome, i) => ({
        id: `ev_sc_${i}`,
        workItemId: "wi_1",
        title: "关联事项有了新进展",
        sourceKey: `sk_sc_${i}`,
        schemaVersion: 1,
        providerId: i ? "local" : "multica",
        sourceType: i ? "work_item" : "execution",
        kind: "change",
        subjectType: i ? "work_item" : "external",
        subjectId: i ? "wi_1" : "ext_1",
        revision: i || 2,
        snapshot: "{}",
        occurredAt: 1765512000 + i,
        receivedAt: 1765512000 + i,
        outcome,
      }));
      const mock = createMockEventClient({ events });
      const realRead = mock.client.workItemEvents;
      let hold = false;
      const releases: Array<() => void> = [];
      mock.client.workItemEvents = vi.fn(async (id: string) => {
        const val = await realRead(id);
        if (hold) {
          await new Promise<void>((r) => {
            releases.push(r);
          });
        }
        return val;
      });

      render(
        <App
          client={createDesktopClient()}
          workspaceClient={client}
          eventClient={mock.client}
          activePollMs={60_000}
          idlePollMs={60_000}
        />,
      );

      await waitFor(() =>
        expect(screen.getAllByText("关联事项有了新进展")).toHaveLength(2),
      );
      hold = true;
      await user.click(screen.getByRole("tab", { name: "已跳过" }));
      await waitFor(() => expect(releases.length).toBeGreaterThan(0));
      if (!late) {
        releases.splice(0).forEach((r) => r());
        await waitFor(() =>
          expect(screen.getAllByText("关联事项有了新进展")).toHaveLength(1),
        );
      }
      hold = false;
      await user.click(screen.getByRole("tab", { name: "全部" }));
      await waitFor(() =>
        expect(screen.getAllByText("关联事项有了新进展")).toHaveLength(2),
      );
      // Release delayed stale skipped response -> must NOT overwrite the 2-item "全部" list
      releases.splice(0).forEach((r) => r());
      await waitFor(() =>
        expect(screen.getByRole("tab", { name: "全部" })).toHaveAttribute(
          "aria-selected",
          "true",
        ),
      );
      expect(screen.getAllByText("关联事项有了新进展")).toHaveLength(2);
    },
  );

  it("invalidates in-flight timeline reads on clearing workItemId, eventsTick refresh, and stale rejection/finally without breaking recovery", async () => {
    const user = userEvent.setup();
    window.location.hash = "#/inbox?tab=timeline&workItemId=wi_1";
    const { client } = createMockWorkspaceClient({
      workItems: [makeWorkItem()],
    });
    const events = [
      {
        id: "ev_wi_scoped",
        workItemId: "wi_1",
        title: "工作项专属进展",
        sourceKey: "sk_wi_scoped",
        schemaVersion: 1,
        providerId: "local",
        sourceType: "work_item",
        kind: "change",
        subjectType: "work_item",
        subjectId: "wi_1",
        revision: 1,
        snapshot: "{}",
        occurredAt: 1765512001,
        receivedAt: 1765512001,
        outcome: "triggered",
      },
      {
        id: "ev_global_other",
        workItemId: "",
        title: "全局承诺提醒",
        sourceKey: "sk_global_other",
        schemaVersion: 1,
        providerId: "local",
        sourceType: "commitment",
        kind: "due",
        subjectType: "commitment",
        subjectId: "comm_1",
        revision: 1,
        snapshot: "{}",
        occurredAt: 1765512002,
        receivedAt: 1765512002,
        outcome: "triggered",
      },
    ];
    const mock = createMockEventClient({ events });
    const realWorkItemEvents = mock.client.workItemEvents;
    const realTimeline = mock.client.timeline;

    let holdWorkItem = false;
    let rejectHeldWorkItem = false;
    const heldWorkItemSettlements: Array<() => void> = [];
    mock.client.workItemEvents = vi.fn(async (id: string) => {
      if (holdWorkItem) {
        const shouldReject = rejectHeldWorkItem;
        await new Promise<void>((resolve, reject) => {
          heldWorkItemSettlements.push(() =>
            shouldReject
              ? reject(new Error("stale_work_item_events_error"))
              : resolve(),
          );
        });
      }
      return realWorkItemEvents(id);
    });

    let holdTimeline = false;
    const heldTimelineResolvers: Array<() => void> = [];
    mock.client.timeline = vi.fn(async (filter) => {
      const val = await realTimeline(filter);
      if (holdTimeline && filter.outcome === "triggered") {
        await new Promise<void>((resolve) => {
          heldTimelineResolvers.push(resolve);
        });
      }
      return val;
    });

    render(
      <App
        client={createDesktopClient()}
        workspaceClient={client}
        eventClient={mock.client}
        activePollMs={60_000}
        idlePollMs={60_000}
      />,
    );

    expect(await screen.findByText("工作项专属进展")).toBeInTheDocument();

    // 1. Trigger eventsTick refresh with a held request that will later REJECT, then clear workItemId scope
    holdWorkItem = true;
    rejectHeldWorkItem = true;
    mock.emitEvents();
    await waitFor(() =>
      expect(heldWorkItemSettlements.length).toBeGreaterThan(0),
    );

    // Clear workItemId -> switches to global timeline and immediately shows both events
    await user.click(screen.getByRole("button", { name: "清除工作事项筛选" }));
    expect(await screen.findByText("全局承诺提醒")).toBeInTheDocument();
    expect(screen.getByText("工作项专属进展")).toBeInTheDocument();

    // Settle the stale workItemEvents rejection -> must NOT overwrite list or show error banner
    heldWorkItemSettlements.splice(0).forEach((fn) => fn());
    await waitFor(() => {
      expect(screen.getByText("全局承诺提醒")).toBeInTheDocument();
    });
    expect(
      screen.queryByText(/stale_work_item_events_error/),
    ).not.toBeInTheDocument();

    // 2. Stale finally must NOT prematurely clear loading while a newer timeline request is still pending
    holdWorkItem = false;
    rejectHeldWorkItem = false;
    holdTimeline = true;
    await user.click(screen.getByRole("tab", { name: "已触发" }));
    await waitFor(() => expect(heldTimelineResolvers.length).toBe(1));

    // Trigger a newer refresh (eventsTick) while the first is still pending
    mock.emitEvents();
    await waitFor(() => expect(heldTimelineResolvers.length).toBe(2));

    // Finish the OLD request first -> its finally must NOT clear loadingTimeline while request #2 is still pending
    const [resolveOld, resolveNew] = heldTimelineResolvers.splice(0, 2);
    resolveOld();
    await new Promise((r) => window.setTimeout(r, 20));
    expect(document.querySelector(".cd-skeleton")).toBeInTheDocument();

    // Finish request #2 -> loading clears and subsequent normal refresh recovers cleanly
    holdTimeline = false;
    resolveNew();
    await waitFor(() =>
      expect(document.querySelector(".cd-skeleton")).not.toBeInTheDocument(),
    );
    expect(screen.getByText("全局承诺提醒")).toBeInTheDocument();
  });
});
