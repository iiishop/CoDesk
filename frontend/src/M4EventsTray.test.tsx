import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Status } from "../bindings/github.com/iiishop/CoDesk/internal/desktop/models";
import { App } from "./App";
import type { DesktopClient } from "./services/desktopClient";
import { emptyEventFilter, type Event, type Edge, type Item } from "./services/eventClient";
import { createMockEventClient } from "./test/mockEventClient";
import { createMockWorkspaceClient } from "./test/mockWorkspaceClient";

function createStatus(overrides: Partial<Status> = {}): Status {
  return {
    version: "0.1.0",
    os: "darwin",
    architecture: "arm64",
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

function createDesktopClient(status = createStatus()): DesktopClient {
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

const NOW_UNIX = 1_797_050_000;

function sampleEvents(): {
  events: Event[];
  edges: Record<string, Edge[]>;
  items: Item[];
} {
  const events: Event[] = [
    {
      id: "evt-due-1",
      title: "一项承诺将在 24 小时内到期",
      sourceKey: "src-commitment-due-1",
      schemaVersion: 1,
      providerId: "local",
      sourceType: "commitment",
      kind: "due",
      subjectType: "commitment",
      subjectId: "comm-1",
      revision: 3,
      snapshot: '{"dueAt":"2026-12-13T10:00:00Z","status":"agreed"}',
      occurredAt: NOW_UNIX - 120,
      receivedAt: NOW_UNIX - 120,
      outcome: "triggered",
    },
    {
      id: "evt-overdue-2",
      title: "一项承诺已过期，仍待履行",
      sourceKey: "src-commitment-overdue-2",
      schemaVersion: 1,
      providerId: "local",
      sourceType: "commitment",
      kind: "overdue",
      subjectType: "commitment",
      subjectId: "comm-1",
      revision: 3,
      snapshot: '{"dueAt":"2026-12-10T10:00:00Z"}',
      occurredAt: NOW_UNIX - 3600,
      receivedAt: NOW_UNIX - 3600,
      outcome: "merged",
    },
    {
      id: "evt-daily-3",
      title: "有一条交流待整理",
      sourceKey: "src-exchange-daily-3",
      schemaVersion: 1,
      providerId: "local",
      sourceType: "exchange",
      kind: "daily",
      subjectType: "exchange",
      subjectId: "ex-1",
      revision: 1,
      snapshot: "",
      occurredAt: NOW_UNIX - 5400,
      receivedAt: NOW_UNIX - 5400,
      outcome: "merged",
    },
    {
      id: "evt-quiet-skip-4",
      title: "一项承诺将在 24 小时内到期",
      sourceKey: "src-commitment-quiet-4",
      schemaVersion: 1,
      providerId: "local",
      sourceType: "commitment",
      kind: "due",
      subjectType: "commitment",
      subjectId: "comm-1",
      revision: 2,
      snapshot: "",
      occurredAt: NOW_UNIX - 7200,
      receivedAt: NOW_UNIX - 7200,
      outcome: "skipped",
    },
  ];

  const edges: Record<string, Edge[]> = {
    "evt-due-1": [
      {
        ruleTitle: "承诺到期前一天提醒",
        explanation: "这件事符合你的提醒设置。",
        ruleId: "due",
        ruleVersion: 1,
        enabled: true,
        outcome: "triggered",
        targetType: "inbox",
        targetId: "eff-due-1",
        reasonCode: "",
        createdAt: NOW_UNIX - 120,
      },
      {
        ruleTitle: "承诺到期前一天提醒",
        explanation: "已提交给系统，是否显示取决于系统设置。",
        ruleId: "due",
        ruleVersion: 1,
        enabled: true,
        outcome: "submitted",
        targetType: "delivery",
        targetId: "del-1",
        reasonCode: "",
        createdAt: NOW_UNIX - 119,
      },
    ],
    "evt-overdue-2": [
      {
        ruleTitle: "提醒我跟进逾期承诺",
        explanation: "已与其他提醒合并，可以展开查看。",
        ruleId: "overdue",
        ruleVersion: 1,
        enabled: true,
        outcome: "merged",
        targetType: "summary",
        targetId: "sum-1",
        reasonCode: "digest",
        createdAt: NOW_UNIX - 3600,
      },
    ],
    "evt-daily-3": [
      {
        ruleTitle: "每天汇总待整理的交流",
        explanation: "已与其他提醒合并，可以展开查看。",
        ruleId: "daily",
        ruleVersion: 1,
        enabled: true,
        outcome: "merged",
        targetType: "summary",
        targetId: "sum-1",
        reasonCode: "digest",
        createdAt: NOW_UNIX - 5400,
      },
    ],
    "evt-quiet-skip-4": [
      {
        ruleTitle: "承诺到期前一天提醒",
        explanation: "现在是静默时段，稍后再检查是否需要通知。",
        ruleId: "due",
        ruleVersion: 1,
        enabled: true,
        outcome: "skipped",
        targetType: "rule",
        targetId: "due",
        reasonCode: "quiet",
        createdAt: NOW_UNIX - 7200,
      },
    ],
  };

  const items: Item[] = [
    {
      id: "eff-due-1",
      title: "一项承诺将在 24 小时内到期",
      eventId: "evt-due-1",
      createdAt: NOW_UNIX - 120,
      readAt: 0,
      summaryId: "",
      count: 1,
    },
    {
      id: "sum-1",
      title: "你有 2 条新提醒",
      eventId: "",
      createdAt: NOW_UNIX - 3500,
      readAt: 0,
      summaryId: "",
      count: 2,
    },
    {
      id: "eff-overdue-2",
      title: "一项承诺已过期，仍待履行",
      eventId: "evt-overdue-2",
      createdAt: NOW_UNIX - 3600,
      readAt: 0,
      summaryId: "sum-1",
      count: 1,
    },
    {
      id: "eff-daily-3",
      title: "有一条交流待整理",
      eventId: "evt-daily-3",
      createdAt: NOW_UNIX - 5400,
      readAt: 0,
      summaryId: "sum-1",
      count: 1,
    },
  ];

  return { events, edges, items };
}

beforeEach(() => {
  window.location.hash = "#/inbox";
});

describe("M4 strict mock Go contract alignment (DEA-715)", () => {
  it("validates paired targetType/targetId, MarkRead cascade & idempotence, SetPending conflict, and Settings validation", async () => {
    let clock = 1000;
    const sample = sampleEvents();
    const mock = createMockEventClient({
      ...sample,
      organizations: {
        "ex-1": { revision: 1, pendingRevision: 0, organizedRevision: 0 },
      },
      nativeActivateResult: "permission_denied",
      nowUnix: () => ++clock,
    });

    // Unpaired targetType/targetId must reject with invalid_event_input
    await expect(
      mock.client.timeline({
        ...emptyEventFilter(),
        targetType: "summary",
        targetId: "",
      }),
    ).rejects.toThrow("invalid_event_input");
    await expect(
      mock.client.timeline({
        ...emptyEventFilter(),
        targetType: "",
        targetId: "sum-1",
      }),
    ).rejects.toThrow("invalid_event_input");

    // Unknown trace rejects event_not_found
    await expect(mock.client.trace("missing")).rejects.toThrow("event_not_found");

    // MarkRead validation, summary cascade, and first-read timestamp preservation
    await expect(mock.client.markRead("")).rejects.toThrow("invalid_event_input");
    await expect(mock.client.markRead("missing")).rejects.toThrow("event_not_found");
    await mock.client.markRead("sum-1");
    const firstReadAt = mock.items.find((i) => i.id === "sum-1")?.readAt;
    expect(firstReadAt).toBe(1001);
    expect(mock.items.find((i) => i.id === "eff-overdue-2")?.readAt).toBe(1001);
    await mock.client.markRead("sum-1");
    expect(mock.items.find((i) => i.id === "sum-1")?.readAt).toBe(1001);

    // SetPending concurrency control
    const org0 = await mock.client.organization("ex-1");
    await mock.client.setPending("ex-1", org0, true);
    const org1 = await mock.client.organization("ex-1");
    expect(org1.pendingRevision).toBe(1);
    await expect(mock.client.setPending("ex-1", org0, false)).rejects.toThrow(
      "revision_conflict",
    );
    await mock.client.setPending("ex-1", org1, false);
    const org2 = await mock.client.organization("ex-1");
    expect(org2.organizedRevision).toBe(1);

    // SaveSettings strict HH:mm validation, equal quiet hours allowed, native failure fallback
    const base = await mock.client.getSettings();
    await expect(
      mock.client.saveSettings({ ...base, quietStart: "25:00" }),
    ).rejects.toThrow("invalid_event_input");
    await expect(
      mock.client.saveSettings({ ...base, quietEnd: "8:00" }),
    ).rejects.toThrow("invalid_event_input");
    await mock.client.saveSettings({
      ...base,
      quietStart: "00:00",
      quietEnd: "00:00",
    });
    expect((await mock.client.getSettings()).quietStart).toBe("00:00");

    await mock.client.saveSettings({ ...base, native: true });
    expect((await mock.client.getSettings()).native).toBe(false);
    expect((await mock.client.channels()).native).toBe("permission_denied");
  });
});

describe("M4 Inbox, Recovery Digest, Event Timeline & Progressive Disclosure", () => {
  it("renders at most 1 digest card, zero technical fields by default, explicit MarkRead only, and reveals technical details drawer on demand", async () => {
    const user = userEvent.setup();
    const sample = sampleEvents();
    const mockEvents = createMockEventClient({
      ...sample,
      deliveries: [
        {
          id: "del-1",
          effectKey: "eff-due-1",
          channel: "native",
          state: "submitted",
          attemptAt: NOW_UNIX - 119,
          errorCode: "",
        },
      ],
    });
    const { client: wsClient } = createMockWorkspaceClient();

    render(
      <App
        client={createDesktopClient()}
        workspaceClient={wsClient}
        eventClient={mockEvents.client}
        activePollMs={60_000}
        idlePollMs={60_000}
      />,
    );

    // Sidebar badge shows unread count (2 top-level unread items), topbar has NO 5th pill
    const nav = await screen.findByRole("navigation", { name: "主导航" });
    expect(within(nav).getByLabelText("2 条未读提醒")).toHaveTextContent("2");
    const statusStrip = screen.getByLabelText("系统状态摘要");
    expect(within(statusStrip).queryByText(/托盘|提醒|通知/)).not.toBeInTheDocument();

    // Digest card rendered once, zero technical IDs in default view
    expect(
      await screen.findByText("离线期间为你汇总了 2 条提醒"),
    ).toBeInTheDocument();
    expect(screen.queryByText(/evt-due-1|eff-due-1|src-commitment|sum-1/)).not.toBeInTheDocument();

    // Expand digest card -> shows natural rows -> click 查看原因 jumps to timeline
    await user.click(screen.getByRole("button", { name: "展开全部 2 条" }));
    expect(await screen.findByText("一项承诺已过期，仍待履行")).toBeInTheDocument();

    // Regular inbox item: MarkRead NOT called until user clicks 标为已读, no fake 标为未读 button
    expect(screen.queryByRole("button", { name: "标为未读" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "标为已读" }));
    expect(mockEvents.client.markRead).toHaveBeenCalledWith("eff-due-1");

    // Switch to 事件脉络 tab
    await user.click(screen.getByRole("tab", { name: "事件脉络" }));

    // Source dropdown has zero hardcoded Multica / M3 / PR when no external events exist
    const sourceSelect = (await screen.findByLabelText(
      "按事件来源筛选",
    )) as HTMLSelectElement;
    const optionTexts = Array.from(sourceSelect.options, (o) => o.text);
    expect(optionTexts.join(" ")).not.toMatch(/Multica|M3|\bPR\b/i);

    // Expand first event -> default 3-step natural language chain, zero technical codes exposed
    const triggers = await screen.findAllByRole("button", {
      name: /一项承诺将在 24 小时内到期/,
    });
    await user.click(triggers[0]);
    expect(await screen.findByText("发生了什么")).toBeInTheDocument();
    expect(screen.getByText("命中规则与处理原因")).toBeInTheDocument();
    expect(screen.getByText("最终去向与触达情况")).toBeInTheDocument();
    expect(screen.queryByText("src-commitment-due-1")).not.toBeInTheDocument();
    expect(screen.queryByText("eff-due-1")).not.toBeInTheDocument();

    // Expand 查看技术明细 -> reveals real binding fields
    await user.click(screen.getByRole("button", { name: "查看技术明细" }));
    expect(await screen.findByText("src-commitment-due-1")).toBeInTheDocument();
    expect(screen.getAllByText(/rule=due@v1/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/state=submitted/)).toBeInTheDocument();
    expect(screen.getByText(/"status":"agreed"/)).toBeInTheDocument();
  });

  it("handles codesk:inbox delivery reverse lookup, codesk:events refresh, and M1 reverse links + SetPending", async () => {
    const user = userEvent.setup();
    const sample = sampleEvents();
    const mockEvents = createMockEventClient({
      ...sample,
      deliveries: [
        {
          id: "del-1",
          effectKey: "eff-due-1",
          channel: "native",
          state: "submitted",
          attemptAt: NOW_UNIX - 119,
          errorCode: "",
        },
      ],
      organizations: {
        "ex-1": { revision: 1, pendingRevision: 1, organizedRevision: 0 },
      },
    });

    const { client: wsClient } = createMockWorkspaceClient({
      entities: [
        {
          ref: { kind: "entity", id: "p-1", revision: 1 },
          kind: "person",
          name: "林澜",
          aliases: null,
          redirectTo: "",
        },
        {
          ref: { kind: "entity", id: "p-2", revision: 1 },
          kind: "person",
          name: "陈默",
          aliases: null,
          redirectTo: "",
        },
      ],
      commitments: [
        {
          ref: { kind: "commitment", id: "comm-1", revision: 3 },
          promisorId: "p-1",
          promiseeId: "p-2",
          exchangeId: "ex-1",
          body: "周五前发出方案对比表",
          dueAt: "2026-12-13T10:00:00Z",
          status: "agreed",
          evidence: null,
          completion: null,
          evidenceId: "",
          completionEvidenceId: "",
        },
      ],
      exchanges: [
        {
          ref: { kind: "exchange", id: "ex-1", revision: 1 },
          title: "架构对齐会",
          body: "讨论本周交付计划。",
          context: "周会",
          occurredAt: "2026-12-12T08:00:00Z",
          participants: ["p-1", "p-2"],
        },
      ],
    });

    window.location.hash = "#/workspace";
    render(
      <App
        client={createDesktopClient()}
        workspaceClient={wsClient}
        eventClient={mockEvents.client}
        activePollMs={60_000}
        idlePollMs={60_000}
      />,
    );

    // Workspace hero shows unread digest card
    expect(
      await screen.findByText("离线期间为你汇总了 2 条提醒"),
    ).toBeInTheDocument();

    // codesk:inbox with deliveryId reverse-looks up and opens timeline event
    act(() => {
      mockEvents.emitInbox("del-1");
    });
    await waitFor(() => {
      expect(window.location.hash).toContain("tab=timeline");
      expect(window.location.hash).toContain("event=evt-due-1");
    });
    expect(await screen.findByText("发生了什么")).toBeInTheDocument();

    // Jump from timeline to M1 commitment
    await user.click(screen.getByRole("button", { name: "打开这条承诺" }));
    expect(await screen.findByText("周五前发出方案对比表")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "提醒脉络" })).toBeInTheDocument();

    // Switch to Exchanges tab -> shows 待整理 badge & toggle + 查看提醒脉络
    await user.click(screen.getByRole("tab", { name: /交流与证据/ }));
    expect(await screen.findByText("待整理")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "查看提醒脉络" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "标记已整理" }));
    expect(mockEvents.client.setPending).toHaveBeenCalledWith(
      "ex-1",
      { revision: 1, pendingRevision: 1, organizedRevision: 0 },
      false,
    );
  });

  it("renders #system-events-tray with quiet hours validation, degraded tray/native states, diagnostic disclosure, and ZERO test notification button", async () => {
    const user = userEvent.setup();
    const mockEvents = createMockEventClient({
      channels: { tray: "unavailable", native: "off" },
      nativeActivateResult: "permission_denied",
    });
    const { client: wsClient } = createMockWorkspaceClient();

    window.location.hash = "#/system";
    render(
      <App
        client={createDesktopClient()}
        workspaceClient={wsClient}
        eventClient={mockEvents.client}
        activePollMs={60_000}
        idlePollMs={60_000}
      />,
    );

    expect(
      await screen.findByRole("heading", { name: "提醒与桌面驻留" }),
    ).toBeInTheDocument();

    // Security redline: ZERO test notification button
    expect(screen.queryByRole("button", { name: /测试通知|发送通知/ })).not.toBeInTheDocument();

    // Tray unavailable: resident toggle disabled, raw diagnostic hidden until clicked
    const residentToggle = screen.getByLabelText("关闭主窗口时驻留系统托盘");
    expect(residentToggle).toBeDisabled();
    expect(screen.queryByText("tray=unavailable")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "查看诊断信息" }));
    expect(screen.getByText("tray=unavailable")).toBeInTheDocument();

    // Native notification default off -> enabling triggers permission_denied degradation
    const nativeToggle = screen.getByLabelText("启用系统原生通知");
    expect(nativeToggle).not.toBeChecked();
    await user.click(nativeToggle);
    expect(await screen.findByText("部分通道已降级")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "重新检查权限" }),
    ).toBeInTheDocument();
    expect(nativeToggle).not.toBeChecked();

    // Quiet hours toggle off saves equal 00:00/00:00
    const quietToggle = screen.getByLabelText("启用静默时段");
    expect(quietToggle).toBeChecked();
    await user.click(quietToggle);
    await waitFor(() => {
      expect(mockEvents.getSettingsState().quietStart).toBe("00:00");
      expect(mockEvents.getSettingsState().quietEnd).toBe("00:00");
    });
  });
});
