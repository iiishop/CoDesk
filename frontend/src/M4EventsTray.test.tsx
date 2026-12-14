import { emptyProfile } from "./test/profileFixture";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Events } from "@wailsio/runtime";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Status } from "../bindings/github.com/iiishop/CoDesk/internal/desktop/models";
import { App } from "./App";
import { RecoveryDigestCard } from "./components/RecoveryDigestCard";
import type { DesktopClient } from "./services/desktopClient";
import {
  emptyEventFilter,
  labelSourceCategory,
  wailsEventClient,
  type Edge,
  type Event,
  type Item,
} from "./services/eventClient";

vi.mock("@wailsio/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@wailsio/runtime")>();
  return {
    ...actual,
    Events: {
      ...actual.Events,
      On: vi.fn(() => () => undefined),
    },
  };
});
import { createMockEventClient } from "./test/mockEventClient";
import { createMockWorkspaceClient } from "./test/mockWorkspaceClient";
import { EventsTraySettingsIsland } from "./views/EventsTraySettingsIsland";
import { InboxView } from "./views/InboxView";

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
    setDownloadLanes: vi.fn(async () => undefined),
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
      workItemId: "",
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
      snapshot: "agreed",
      occurredAt: NOW_UNIX - 120,
      receivedAt: NOW_UNIX - 120,
      outcome: "triggered",
    },
    {
      workItemId: "",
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
      snapshot: "agreed",
      occurredAt: NOW_UNIX - 3600,
      receivedAt: NOW_UNIX - 3600,
      outcome: "merged",
    },
    {
      workItemId: "",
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
      workItemId: "",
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
        explanation: "已放入收件箱。",
        ruleId: "overdue",
        ruleVersion: 1,
        enabled: true,
        outcome: "triggered",
        targetType: "inbox",
        targetId: "eff-overdue-2",
        reasonCode: "",
        createdAt: NOW_UNIX - 3600,
      },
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
    expect(await within(nav).findByLabelText("2 项待处理")).toHaveTextContent("2");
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
    expect(screen.getByText("agreed")).toBeInTheDocument();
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
          ...emptyProfile(),
          aliases: null,
          redirectTo: "",
        },
        {
          ref: { kind: "entity", id: "p-2", revision: 1 },
          kind: "person",
          name: "陈默",
          ...emptyProfile(),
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
      expect(window.location.hash).toContain("#/workspace?tab=timeline");
      expect(window.location.hash).toContain("targetType=delivery&targetId=del-1");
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
    const residentToggle = await screen.findByLabelText("关闭主窗口时驻留系统托盘");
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

describe("Wave 3-Fix B permanent regressions (Sentinel QA #2-#6 + Iris P1)", () => {
  it("Sentinel #2: serializes cross-group SaveSettings so turning off native is never overwritten by a rule toggle", async () => {
    const mock = createMockEventClient({
      settings: { native: true, due: true },
      channels: { native: "ready", tray: "ready" },
    });
    const user = userEvent.setup();
    const origSave = mock.client.saveSettings;
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    mock.client.saveSettings = vi.fn(async (s) => {
      await origSave(s);
      if (!s.native && s.due) {
        await gate;
      }
    });

    render(
      <EventsTraySettingsIsland
        eventClient={mock.client}
        eventsTick={0}
        onNavigate={vi.fn()}
        onEventsMutated={vi.fn()}
      />,
    );

    await user.click(await screen.findByLabelText("启用系统原生通知"));
    expect(mock.getSettingsState().native).toBe(false);

    const dueToggle = screen.getByLabelText("启用承诺到期前提醒");
    expect(dueToggle).toBeEnabled();
    // Iris P1-1: rule toggle label is visually hidden with .cd-sr-only
    expect(
      dueToggle.closest("label")?.querySelector(".cd-sr-only"),
    ).toHaveTextContent("启用承诺到期前提醒");
    await user.click(dueToggle);

    resume();
    await waitFor(() => expect(mock.getSettingsState().due).toBe(false));
    expect(mock.getSettingsState().native).toBe(false);
  });

  it("Sentinel #3: refetches open traces on codesk:events and distinguishes error/loading from empty inbox output", async () => {
    const sample = sampleEvents();
    const mock = createMockEventClient(sample);
    const { client: wsClient } = createMockWorkspaceClient();
    const user = userEvent.setup();

    const { rerender } = render(
      <InboxView
        eventClient={mock.client}
        workspace={wsClient}
        params={new URLSearchParams({ tab: "timeline" })}
        eventsTick={0}
        onNavigate={vi.fn()}
        onEventsMutated={vi.fn()}
      />,
    );

    const triggers = await screen.findAllByRole("button", {
      name: /一项承诺将在 24 小时内到期/,
    });
    await user.click(triggers[0]);
    await screen.findByText("定位到提醒");

    // Simulate codesk:events refresh -> open trace must refetch and stay accurate
    rerender(
      <InboxView
        eventClient={mock.client}
        workspace={wsClient}
        params={new URLSearchParams({ tab: "timeline" })}
        eventsTick={1}
        onNavigate={vi.fn()}
        onEventsMutated={vi.fn()}
      />,
    );

    await waitFor(() =>
      expect(document.querySelector(".cd-trace-panel")?.textContent).toContain(
        "本地收件箱：已加入",
      ),
    );
    expect(screen.queryByText("本地收件箱：本次未生成收件箱提醒")).not.toBeInTheDocument();

    // Trace failure shows explicit error + retry, never "本次未生成收件箱提醒"
    vi.mocked(mock.client.trace).mockRejectedValueOnce(
      new Error("storage_unavailable"),
    );
    rerender(
      <InboxView
        eventClient={mock.client}
        workspace={wsClient}
        params={new URLSearchParams({ tab: "timeline" })}
        eventsTick={2}
        onNavigate={vi.fn()}
        onEventsMutated={vi.fn()}
      />,
    );
    expect(
      await screen.findByText(/读取因果详情失败：storage_unavailable/),
    ).toBeInTheDocument();
    expect(screen.queryByText("本地收件箱：本次未生成收件箱提醒")).not.toBeInTheDocument();
  });

  it("Sentinel #4: renders >50th oldest event on deep link and jumps merged trace to top-level summary ID", async () => {
    const user = userEvent.setup();
    const events: Event[] = [];
    const items: Item[] = [];
    const edges: Record<string, Edge[]> = {};

    for (let i = 0; i < 53; i++) {
      const id = `evt-many-${i}`;
      const itemId = `eff-many-${i}`;
      events.push({
        workItemId: "",
        id,
        title: `第 ${i + 1} 条承诺提醒`,
        sourceKey: `sk-${i}`,
        schemaVersion: 1,
        providerId: "local",
        sourceType: "commitment",
        kind: "due",
        subjectType: "commitment",
        subjectId: `comm-${i}`,
        revision: 1,
        snapshot: "agreed",
        occurredAt: NOW_UNIX - i * 60,
        receivedAt: NOW_UNIX - i * 60,
        outcome: "triggered",
      });
      items.push({
        id: itemId,
        title: `第 ${i + 1} 条承诺提醒`,
        eventId: id,
        createdAt: NOW_UNIX - i * 60,
        readAt: 0,
        summaryId: "",
        count: 1,
      });
      edges[id] = [
        {
          ruleTitle: "承诺到期前一天提醒",
          explanation: "已放入收件箱。",
          ruleId: "due",
          ruleVersion: 1,
          enabled: true,
          outcome: "triggered",
          targetType: "inbox",
          targetId: itemId,
          reasonCode: "",
          createdAt: NOW_UNIX - i * 60,
        },
      ];
    }

    const mock = createMockEventClient({ events, items, edges });
    const { client: wsClient } = createMockWorkspaceClient();
    const oldestId = "evt-many-52";

    render(
      <InboxView
        eventClient={mock.client}
        workspace={wsClient}
        params={new URLSearchParams({ tab: "timeline", event: oldestId })}
        eventsTick={0}
        onNavigate={vi.fn()}
        onEventsMutated={vi.fn()}
      />,
    );

    await waitFor(() =>
      expect(document.getElementById(`trace-${oldestId}`)).toHaveTextContent(
        "发生了什么",
      ),
    );

    // Merged trace with both child inbox item + summary item must jump to top-level summary ID
    const sample = sampleEvents();
    const mockMerged = createMockEventClient(sample);
    const nav = vi.fn();
    render(
      <InboxView
        eventClient={mockMerged.client}
        workspace={wsClient}
        params={new URLSearchParams({ tab: "timeline", event: "evt-overdue-2" })}
        eventsTick={0}
        onNavigate={nav}
        onEventsMutated={vi.fn()}
      />,
    );
    await user.click(await screen.findByRole("button", { name: "查看该摘要" }));
    expect(nav).toHaveBeenCalledWith("workspace", {
      params: { tab: "inbox", summary: "sum-1" },
    });
  });

  it("Sentinel #5: matches Go Failure ledger (snapshot=off, enabled=false, attemptAt=0) and explains native_off accurately", async () => {
    const mock = createMockEventClient({
      nativeActivateResult: "permission_denied",
    });
    const base = await mock.client.getSettings();
    await mock.client.saveSettings({ ...base, native: true });
    const chain = await mock.client.trace(mock.events[0].id);
    expect([
      chain.event.snapshot,
      chain.edges![0].enabled,
      chain.deliveries![0].attemptAt,
    ]).toEqual(["off", false, 0]);

    // native_off skipped delivery must not say 前台使用中或频控生效
    const sample = sampleEvents();
    const mockNativeOff = createMockEventClient({
      ...sample,
      deliveries: [
        {
          id: "del-1",
          effectKey: "eff-due-1",
          channel: "native",
          state: "skipped",
          attemptAt: 0,
          errorCode: "native_off",
        },
      ],
    });
    const { client: wsClient } = createMockWorkspaceClient();
    render(
      <InboxView
        eventClient={mockNativeOff.client}
        workspace={wsClient}
        params={new URLSearchParams({ tab: "timeline", event: "evt-due-1" })}
        eventsTick={0}
        onNavigate={vi.fn()}
        onEventsMutated={vi.fn()}
      />,
    );
    expect(
      await screen.findByText(/系统通知未开启，提醒已保存在收件箱/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/前台使用中或频控生效/)).toBeNull();
  });

  it("Sentinel #6 & Standards & Iris P1-2/P1-3: kind filter, :: providerId, historical summary, verified subject error, and digest retry/single button", async () => {
    const user = userEvent.setup();
    expect(labelSourceCategory("acme::corp", "issue")).toBe("Acme::corp · issue");
    expect(labelSourceCategory("acme::corp", "comment")).toBe("Acme::corp · comment");

    const sample = sampleEvents();
    const mock = createMockEventClient({
      ...sample,
      events: [
        ...sample.events,
        {
          workItemId: "",
          id: "evt-ext-1",
          title: "关联事项有了新进展",
          sourceKey: "sk-ext-1",
          schemaVersion: 1,
          providerId: "acme::corp",
          sourceType: "issue",
          kind: "change",
          subjectType: "external",
          subjectId: "ext-1",
          revision: 1,
          snapshot: "open",
          occurredAt: NOW_UNIX - 9000,
          receivedAt: NOW_UNIX - 9000,
          outcome: "triggered",
        },
      ],
      items: [
        ...sample.items,
        {
          id: "sum-old",
          title: "你有 4 条新提醒",
          eventId: "",
          createdAt: NOW_UNIX - 80000,
          readAt: NOW_UNIX - 70000,
          summaryId: "",
          count: 4,
        },
      ],
    });
    const { client: wsClient } = createMockWorkspaceClient();
    const nav = vi.fn();
    const toast = vi.fn();

    // Timeline kind filter passes kind="overdue" and parses providerId with "::"
    const { unmount } = render(
      <InboxView
        eventClient={mock.client}
        workspace={wsClient}
        params={new URLSearchParams({ tab: "timeline" })}
        eventsTick={0}
        onNavigate={nav}
        onEventsMutated={vi.fn()}
        onToast={toast}
      />,
    );

    const kindSelect = await screen.findByLabelText("按事件类型筛选");
    await user.selectOptions(kindSelect, "overdue");
    expect(nav).toHaveBeenCalledWith("workspace", {
      params: expect.objectContaining({ tab: "timeline", kind: "overdue" }),
    });

    const sourceSelect = (await screen.findByLabelText(
      "按事件来源筛选",
    )) as HTMLSelectElement;
    const acmeOpt = Array.from(sourceSelect.options).find((o) =>
      o.text.includes("Acme::corp · issue"),
    );
    expect(acmeOpt).toBeDefined();
    await user.selectOptions(sourceSelect, acmeOpt!.value);
    expect(nav).toHaveBeenLastCalledWith("workspace", {
      params: expect.objectContaining({
        providerId: "acme::corp",
        sourceType: "issue",
      }),
    });
    unmount();

    // Opening deleted/missing commitment aborts navigation and surfaces error toast
    const nav2 = vi.fn();
    const toast2 = vi.fn();
    render(
      <InboxView
        eventClient={mock.client}
        workspace={wsClient}
        params={new URLSearchParams({ tab: "timeline", event: "evt-due-1" })}
        eventsTick={0}
        onNavigate={nav2}
        onEventsMutated={vi.fn()}
        onToast={toast2}
      />,
    );
    await user.click(await screen.findByRole("button", { name: "打开这条承诺" }));
    await waitFor(() =>
      expect(toast2).toHaveBeenCalledWith(
        expect.objectContaining({ title: "无法打开关联对象", tone: "error" }),
      ),
    );
    expect(nav2).not.toHaveBeenCalled();

    // RecoveryDigestCard: single 标记本批已读 button when expanded, partial hint, and error + retry
    const digestMock = createMockEventClient(sample);
    vi.mocked(digestMock.client.timeline).mockRejectedValueOnce(
      new Error("storage_unavailable"),
    );
    render(
      <RecoveryDigestCard
        summary={{
          id: "sum-1",
          title: "你有 5 条新提醒",
          eventId: "",
          createdAt: NOW_UNIX - 3500,
          readAt: 0,
          summaryId: "",
          count: 5,
        }}
        eventClient={digestMock.client}
        defaultExpanded
        onMarkRead={vi.fn(async () => undefined)}
        onNavigate={vi.fn()}
      />,
    );
    expect(
      await screen.findByText(/读取摘要明细失败：storage_unavailable/),
    ).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "标记本批已读" })).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "重试" }));
    expect(
      await screen.findByText(/已展示最近 2 条，完整 5 条请前往事件脉络查看/),
    ).toBeInTheDocument();
  });
});

describe("Wave 3-Fix C monotonic epoch & sequence guard regressions", () => {
  it("Settings #2a: readback storage_unavailable after turning off native never writes native=true back on subsequent rule toggle", async () => {
    const mock = createMockEventClient({
      settings: { native: true, due: true },
      channels: { native: "ready", tray: "ready" },
    });
    const user = userEvent.setup();
    const toast = vi.fn();

    render(
      <EventsTraySettingsIsland
        eventClient={mock.client}
        eventsTick={0}
        onNavigate={vi.fn()}
        onEventsMutated={vi.fn()}
        onToast={toast}
      />,
    );

    const nativeToggle = await screen.findByLabelText("启用系统原生通知");
    expect(nativeToggle).toBeChecked();

    // First SaveSettings succeeds, but immediate readback GetSettings fails
    vi.mocked(mock.client.getSettings).mockRejectedValueOnce(
      new Error("storage_unavailable"),
    );
    await user.click(nativeToggle);
    expect(mock.getSettingsState().native).toBe(false);
    await waitFor(() => expect(toast).toHaveBeenCalled());

    // Subsequent due toggle must refresh truth first and keep native=false
    await user.click(screen.getByLabelText("启用承诺到期前提醒"));
    await waitFor(() => expect(mock.getSettingsState().due).toBe(false));
    expect(mock.getSettingsState().native).toBe(false);

    // If readback fails AND the subsequent pre-write GetSettings truth re-read also fails, SaveSettings must be aborted
    vi.mocked(mock.client.getSettings)
      .mockRejectedValueOnce(new Error("storage_unavailable"))
      .mockRejectedValueOnce(new Error("storage_unavailable"));
    await user.click(screen.getByLabelText("启用逾期承诺跟进提醒"));
    await waitFor(() =>
      expect(screen.getByText(/回读最新状态失败/)).toBeInTheDocument(),
    );
    const saveCallsBefore = vi.mocked(mock.client.saveSettings).mock.calls.length;
    await user.click(screen.getByLabelText("启用未整理交流每日汇总"));
    await waitFor(() =>
      expect(toast).toHaveBeenLastCalledWith(
        expect.objectContaining({ title: "更新提醒规则失败", tone: "error" }),
      ),
    );
    expect(vi.mocked(mock.client.saveSettings).mock.calls.length).toBe(
      saveCallsBefore,
    );
  });

  it("Settings #2b: late eventsTick refresh cannot overwrite newer SaveSettings(native=false), and explicit re-enable still works", async () => {
    const mock = createMockEventClient({
      settings: { native: true, due: true },
      channels: { native: "ready", tray: "ready" },
    });
    const user = userEvent.setup();
    const toast = vi.fn();

    const view = (tick: number) => (
      <EventsTraySettingsIsland
        eventClient={mock.client}
        eventsTick={tick}
        onNavigate={vi.fn()}
        onEventsMutated={vi.fn()}
        onToast={toast}
      />
    );
    const r = render(view(0));
    const nativeToggle = await screen.findByLabelText("启用系统原生通知");
    expect(nativeToggle).toBeChecked();

    // Start a slow refresh that returns stale native=true
    const staleSnapshot = mock.getSettingsState();
    let releaseStale!: () => void;
    vi.mocked(mock.client.getSettings).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseStale = () => resolve(staleSnapshot);
        }),
    );
    r.rerender(view(1));

    // Turn off native while slow refresh is in flight
    await user.click(nativeToggle);
    await waitFor(() => expect(nativeToggle).not.toBeChecked());
    expect(mock.getSettingsState().native).toBe(false);

    // Release stale refresh response -> must be discarded
    await act(async () => {
      releaseStale();
    });
    expect(nativeToggle).not.toBeChecked();

    // Turning off due rule must keep native=false
    await user.click(screen.getByLabelText("启用承诺到期前提醒"));
    await waitFor(() => expect(mock.getSettingsState().due).toBe(false));
    expect(mock.getSettingsState().native).toBe(false);

    // Explicit user re-enable of native=true must still work
    await user.click(nativeToggle);
    await waitFor(() => expect(mock.getSettingsState().native).toBe(true));
    expect(nativeToggle).toBeChecked();
  });

  it("Trace #3: late unread Trace success/failure/finally never reverts newer read state or clobbers loading/error", async () => {
    const sample = sampleEvents();
    const mock = createMockEventClient(sample);
    const { client: wsClient } = createMockWorkspaceClient();
    const user = userEvent.setup();

    const oldChain = await mock.client.trace("evt-due-1");
    let releaseOldSuccess!: () => void;
    vi.mocked(mock.client.trace).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseOldSuccess = () => resolve(oldChain);
        }),
    );

    const view = (params: Record<string, string>, tick: number) => (
      <InboxView
        eventClient={mock.client}
        workspace={wsClient}
        params={new URLSearchParams(params)}
        eventsTick={tick}
        onNavigate={vi.fn()}
        onEventsMutated={vi.fn()}
      />
    );
    const r = render(view({ tab: "timeline" }, 0));
    const trigger = await screen.findByRole("button", {
      name: /一项承诺将在 24 小时内到期.*已触发/,
    });
    await user.click(trigger);
    await screen.findByText("正在加载因果脉络…");

    // Mark read and trigger eventsTick refresh -> newer trace returns readAt > 0
    await mock.client.markRead("eff-due-1");
    r.rerender(view({ tab: "timeline" }, 1));
    await screen.findByText(/本地收件箱：已加入（已读）/);

    // Release stale unread response -> must NOT revert UI to 当前未读
    await act(async () => {
      releaseOldSuccess();
    });
    expect(document.querySelector(".cd-trace-panel")).toHaveTextContent(
      "本地收件箱：已加入（已读）",
    );

    // Also verify late rejected Trace + finally cannot clobber a newer successful Trace
    let rejectOld!: (err: Error) => void;
    vi.mocked(mock.client.trace).mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectOld = reject;
        }),
    );
    r.rerender(view({ tab: "timeline" }, 2));
    await screen.findByText("正在加载因果脉络…");
    r.rerender(view({ tab: "timeline" }, 3));
    await screen.findByText(/本地收件箱：已加入（已读）/);
    await act(async () => {
      rejectOld(new Error("stale_failure"));
    });
    expect(document.querySelector(".cd-trace-panel")).toHaveTextContent(
      "本地收件箱：已加入（已读）",
    );
    expect(screen.queryByText(/stale_failure/)).toBeNull();
  });

  it("Completes permanent coverage: historical summary sum-old visible in All tab, subscribe cleanup reports error, and digest refetches on count/tick", async () => {
    const user = userEvent.setup();
    const sample = sampleEvents();
    const mock = createMockEventClient({
      ...sample,
      items: [
        ...sample.items,
        {
          id: "sum-old",
          title: "你有 4 条新提醒",
          eventId: "",
          createdAt: NOW_UNIX - 80000,
          readAt: NOW_UNIX - 70000,
          summaryId: "",
          count: 4,
        },
      ],
    });
    const { client: wsClient } = createMockWorkspaceClient();
    const nav = vi.fn();

    const { unmount } = render(
      <InboxView
        eventClient={mock.client}
        workspace={wsClient}
        params={new URLSearchParams({ tab: "inbox" })}
        eventsTick={0}
        onNavigate={nav}
        onEventsMutated={vi.fn()}
      />,
    );

    // Switch to 全部 tab -> historical summary sum-old is visible and openable
    await user.click(await screen.findByRole("tab", { name: /全部 \(2\)/ }));
    await user.click(await screen.findByRole("button", { name: "展开该摘要" }));
    expect(nav).toHaveBeenCalledWith("workspace", {
      params: { tab: "inbox", summary: "sum-old" },
    });
    unmount();

    // Digest refetches when same summary id increments count or eventsTick bumps
    const digestMock = createMockEventClient(sample);
    const summary = sample.items[1];
    const renderDigest = (count: number, tick: number) => (
      <RecoveryDigestCard
        summary={{ ...summary, count }}
        eventsTick={tick}
        eventClient={digestMock.client}
        defaultExpanded
        onNavigate={vi.fn()}
        onMarkRead={vi.fn(async () => undefined)}
      />
    );
    const d = render(renderDigest(2, 0));
    await waitFor(() => expect(digestMock.client.timeline).toHaveBeenCalledTimes(1));
    d.rerender(renderDigest(3, 0));
    await waitFor(() => expect(digestMock.client.timeline).toHaveBeenCalledTimes(2));
    d.rerender(renderDigest(3, 1));
    await waitFor(() => expect(digestMock.client.timeline).toHaveBeenCalledTimes(3));
    d.unmount();

    // Subscribe & cleanup both report errors via onError
    const onError = vi.fn();
    vi.mocked(Events.On)
      .mockReturnValueOnce(() => {
        throw new Error("cleanup_failed");
      })
      .mockImplementationOnce(() => {
        throw new Error("subscribe_failed");
      });
    const off = wailsEventClient.subscribe({
      onEvents: vi.fn(),
      onInbox: vi.fn(),
      onError,
    });
    off();
    expect(
      onError.mock.calls.map(([e]) => (e as Error).message),
    ).toEqual(["subscribe_failed", "cleanup_failed"]);
  });

  it("Boundary #2: refresh started while SaveSettings is in flight cannot restore stale native=true after readback failure", async () => {
    const mock = createMockEventClient({
      settings: { native: true, due: true },
      channels: { native: "ready", tray: "ready" },
    });
    const user = userEvent.setup();
    const toast = vi.fn();
    const origSave = mock.client.saveSettings;

    let releaseWrite!: () => void;
    const writeGate = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    let releaseSlowTimeline!: () => void;
    const slowTimelineGate = new Promise<Event[]>((resolve) => {
      releaseSlowTimeline = () => resolve([]);
    });

    mock.client.saveSettings = vi.fn(async (s) => {
      await writeGate;
      await origSave(s);
    });

    const view = (tick: number) => (
      <EventsTraySettingsIsland
        eventClient={mock.client}
        eventsTick={tick}
        onNavigate={vi.fn()}
        onEventsMutated={vi.fn()}
        onToast={toast}
      />
    );
    const r = render(view(0));
    const nativeToggle = await screen.findByLabelText("启用系统原生通知");

    // Click to disable native; SaveSettings is stalled before committing
    await user.click(nativeToggle);
    expect(mock.client.saveSettings).toHaveBeenCalledTimes(1);
    expect(mock.getSettingsState().native).toBe(true);

    // While write is in flight, eventsTick triggers loadAll which reads old native=true and stalls on timeline
    vi.mocked(mock.client.timeline).mockReturnValueOnce(slowTimelineGate);
    r.rerender(view(1));
    expect(mock.client.getSettings).toHaveBeenCalledTimes(2);

    // Next GetSettings (post-save readback) fails with storage_unavailable
    vi.mocked(mock.client.getSettings).mockRejectedValueOnce(
      new Error("storage_unavailable"),
    );
    await act(async () => {
      releaseWrite();
    });
    await screen.findByText(/回读最新状态失败/);
    expect(mock.getSettingsState().native).toBe(false);
    expect(nativeToggle).not.toBeChecked();

    // Release delayed loadAll from before commit -> must NOT restore native=true or clear stale
    await act(async () => {
      releaseSlowTimeline();
    });
    expect(nativeToggle).not.toBeChecked();

    // Subsequent due toggle must keep native=false
    await user.click(screen.getByLabelText("启用承诺到期前提醒"));
    await waitFor(() => expect(mock.getSettingsState().due).toBe(false));
    expect(mock.getSettingsState().native).toBe(false);
  });

  it("Boundary #3: collapsed in-flight unread Trace cannot repopulate invalidated cache after MarkRead + refresh", async () => {
    const sample = sampleEvents();
    const mock = createMockEventClient(sample);
    const { client: wsClient } = createMockWorkspaceClient();
    const user = userEvent.setup();

    const oldUnreadChain = await mock.client.trace("evt-due-1");
    let releaseOldTrace!: () => void;
    const slowTrace = new Promise<typeof oldUnreadChain>((resolve) => {
      releaseOldTrace = () => resolve(oldUnreadChain);
    });

    const view = (params: Record<string, string>, tick: number) => (
      <InboxView
        eventClient={mock.client}
        workspace={wsClient}
        params={new URLSearchParams(params)}
        eventsTick={tick}
        onNavigate={vi.fn()}
        onEventsMutated={vi.fn()}
      />
    );
    const r = render(view({ tab: "timeline" }, 0));
    const trigger = () =>
      document.querySelector('[aria-controls="trace-evt-due-1"]') as HTMLElement;
    await waitFor(() => expect(trigger()).not.toBeNull());

    // Expand (starts slow unread trace), then collapse before it resolves
    vi.mocked(mock.client.trace).mockReturnValueOnce(slowTrace);
    await user.click(trigger());
    await screen.findByText("正在加载因果脉络…");
    await user.click(trigger());
    expect(trigger()).toHaveAttribute("aria-expanded", "false");

    // Switch to inbox, mark read, and bump eventsTick
    r.rerender(view({ tab: "inbox" }, 0));
    await user.click(await screen.findByRole("button", { name: "标为已读" }));
    expect(mock.client.markRead).toHaveBeenCalledWith("eff-due-1");
    r.rerender(view({ tab: "inbox" }, 1));

    // Late unread response arrives while row is collapsed -> must be discarded by global traceEpoch
    await act(async () => {
      releaseOldTrace();
    });

    // Return to timeline and re-expand -> must fetch fresh read state, not stale cached unread
    r.rerender(view({ tab: "timeline" }, 1));
    await waitFor(() => expect(trigger()).not.toBeNull());
    await user.click(trigger());
    await screen.findByText("定位到提醒");
    expect(document.querySelector(".cd-trace-panel")).toHaveTextContent(
      "本地收件箱：已加入（已读）",
    );
  });

  it("Manual refresh & markRead in full App route flow re-fetches expanded timeline trace instead of stalling on loading", async () => {
    window.location.hash = "#/inbox";
    const sample = sampleEvents();
    const mock = createMockEventClient(sample);
    const { client: wsClient } = createMockWorkspaceClient();
    const user = userEvent.setup();

    render(
      <App
        client={createDesktopClient()}
        workspaceClient={wsClient}
        eventClient={mock.client}
        activePollMs={60_000}
        idlePollMs={60_000}
      />,
    );

    const timelineTab = () => screen.findByRole("tab", { name: "事件脉络" });
    await user.click(await timelineTab());
    const trigger = () =>
      document.querySelector('[aria-controls="trace-evt-due-1"]') as HTMLElement;
    await waitFor(() => expect(trigger()).not.toBeNull());

    // Expand normal row -> first Trace call
    await user.click(trigger());
    await screen.findByText("定位到提醒");
    expect(mock.client.trace).toHaveBeenCalledTimes(1);

    // Switch to 待处理提醒, click 刷新, then switch back to 事件脉络 -> must trigger 2nd Trace and render chain
    await user.click(screen.getByRole("tab", { name: /待审批与提醒/ }));
    await user.click(await screen.findByRole("button", { name: "刷新" }));
    await screen.findByRole("button", { name: "标为已读" });
    await user.click(await timelineTab());
    await waitFor(() =>
      expect(document.querySelector(".cd-trace-panel")).toHaveTextContent(
        "本地收件箱：已加入（当前未读）",
      ),
    );
    expect(mock.client.trace).toHaveBeenCalledTimes(2);

    // Also verify 标为已读 flow + stale response cannot overwrite fresh read state
    const staleUnread = await mock.client.trace("evt-due-1");
    let releaseStale!: () => void;
    const stalePromise = new Promise<typeof staleUnread>((resolve) => {
      releaseStale = () => resolve(staleUnread);
    });
    vi.mocked(mock.client.trace).mockReturnValueOnce(stalePromise);
    await user.click(screen.getByRole("tab", { name: /待审批与提醒/ }));
    await user.click(await screen.findByRole("button", { name: "标为已读" }));
    await user.click(await timelineTab());
    await waitFor(() => expect(trigger()).not.toBeNull());
    await act(async () => {
      releaseStale();
    });
    // Fresh trace after markRead must show 已读 or re-fetch cleanly without stale overwrite
    await waitFor(() =>
      expect(document.querySelector(".cd-trace-panel")).toHaveTextContent(
        "本地收件箱：已加入",
      ),
    );
  });

  it("Collapsed RecoveryDigestCard clears stale rows and discards late response when tick/count changes", async () => {
    const sample = sampleEvents();
    const mock = createMockEventClient(sample);
    const user = userEvent.setup();
    const summary = sample.items[1];

    const renderCard = (count: number, tick: number) => (
      <RecoveryDigestCard
        summary={{ ...summary, count }}
        eventsTick={tick}
        eventClient={mock.client}
        onNavigate={vi.fn()}
        onMarkRead={vi.fn(async () => undefined)}
      />
    );
    const r = render(renderCard(2, 0));
    await waitFor(() =>
      expect(document.querySelectorAll(".cd-digest-row")).toHaveLength(2),
    );

    let releaseLate!: () => void;
    vi.mocked(mock.client.timeline).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseLate = () => resolve([sample.events[1], sample.events[2]]);
        }),
    );
    r.rerender(renderCard(2, 1));
    expect(document.querySelectorAll(".cd-digest-row")).toHaveLength(0);

    const thirdEvent: Event = {
      ...sample.events[1],
      id: "evt-third-3",
      title: "新增第 3 条摘要明细",
    };
    vi.mocked(mock.client.timeline).mockResolvedValueOnce([
      sample.events[1],
      sample.events[2],
      thirdEvent,
    ]);
    r.rerender(renderCard(3, 1));
    await screen.findByText("新增第 3 条摘要明细");

    // Late response from tick=1/count=2 must be discarded
    await act(async () => {
      releaseLate();
    });
    await user.click(screen.getByRole("button", { name: "展开全部 3 条" }));
    expect(document.querySelectorAll(".cd-digest-row")).toHaveLength(3);
    expect(screen.getByText("新增第 3 条摘要明细")).toBeInTheDocument();
  });
});

describe("personal work insights", () => {
  function setup(route: string) {
    window.location.hash = "#/" + route;
    const { client } = createMockWorkspaceClient({ modelStatus: {
      provider: "openai-compatible", baseUrl: "http://127.0.0.1:9876/v1",
      model: "模拟模型", hasKey: true, state: "ready",
    } });
    const events = createMockEventClient();
    const mount = () => render(
      <App client={createDesktopClient()} workspaceClient={client} eventClient={events.client} />,
    );
    return { client, events, mount, user: userEvent.setup(), api: client.insights };
  }

  it("requires explicit channel consent and saves frequency and shutdown independently of local reminders", async () => {
    const { client, events, api, mount, user } = setup("system");
    const data = await client.disclosure.AccessCatalog();
    let rule = await api.GetInsightRule();
    api.GetInsightRule = async () => rule;
    api.SaveInsightRule = vi.fn(async (next) => {
      rule = { ...next, version: next.version + 1 };
      return rule;
    });
    mount();
    const panel = within(await screen.findByRole("region", { name: "个人工作建议" }));
    await panel.findByText(data.model);
    await user.selectOptions(panel.getByLabelText("分析频率（至少间隔）"), "hourly");
    expect(api.SaveInsightRule).not.toHaveBeenCalled();
    await user.click(panel.getByText("允许并开启"));
    expect(api.SaveInsightRule).toHaveBeenCalledExactlyOnceWith({
      version: 1, enabled: true, channel: data.channel, frequency: "hourly",
    });
    await panel.findByText("工作建议已开启");
    expect(panel.getByRole("combobox")).toHaveFocus();
    await user.selectOptions(panel.getByLabelText("分析频率（至少间隔）"), "daily");
    await user.click(panel.getByText("保存分析频率"));
    expect(api.SaveInsightRule).toHaveBeenLastCalledWith({
      version: 2, enabled: true, channel: data.channel, frequency: "daily",
    });
    await waitFor(() => expect(panel.getByText("关闭工作建议")).toBeEnabled());
    expect(panel.getByRole("combobox")).toHaveFocus();
    await user.click(panel.getByText("关闭工作建议"));
    expect(api.SaveInsightRule).toHaveBeenLastCalledWith({
      version: 3, enabled: false, channel: "", frequency: "daily",
    });
    await panel.findByText("允许并开启");
    expect(panel.getByRole("combobox")).toHaveFocus();
    expect(events.client.saveReminderRules).not.toHaveBeenCalled();
    expect(events.client.saveSettings).not.toHaveBeenCalled();
  });

  it("blocks unconfigured consent and reloads the channel after a conflict without replaying consent", async () => {
    const { client, api, mount, events, user } = setup("system");
    const catalog = vi.mocked(client.disclosure.AccessCatalog);
    const data = await catalog();
    catalog.mockResolvedValue({ ...data, channel: "", model: "" });
    api.SaveInsightRule = vi.fn().mockRejectedValue(Error("revision_conflict"));
    mount();
    const panel = within(await screen.findByRole("region", { name: "个人工作建议" }));
    expect(await panel.findByText("允许并开启")).toBeDisabled();
    catalog.mockResolvedValue(data);
    act(() => events.emitEvents());
    await panel.findByText(data.model);
    await user.click(panel.getByText("允许并开启"));
    catalog.mockResolvedValue({ ...data, channel: "rotated", model: "新通道" });
    await user.click(await panel.findByText("重新读取"));
    expect(await panel.findByText("新通道")).toBeVisible();
    expect(api.SaveInsightRule).toHaveBeenCalledTimes(1);
  });

  it("does not pull focus back from another control after a delayed settings save", async () => {
    const { api, mount, user } = setup("system");
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    api.SaveInsightRule = async next => {
      await pending;
      const saved = { ...next, version: next.version + 1 };
      api.GetInsightRule = async () => saved;
      return saved;
    };
    mount();
    await user.click(await screen.findByText("允许并开启"));
    const other = screen.getByLabelText("重复频率");
    other.focus();
    await act(async () => release());
    await screen.findByText("工作建议已开启");
    expect(other).toHaveFocus();
  });

  it("withdraws both suggestion and text on access change, stale source response and failed verification", async () => {
    const { api, events, mount, user } = setup("workspace");
    const row = {
      id: "i", kind: "opportunity", reason: "<b>共同需求</b>", next: "核对交期",
      sources: ["a", "b"].map(id => ({ kind: "exchange", id, revision: 1 })),
    };
    const board = vi.mocked(api.InsightBoard).mockResolvedValue([row]);
    let resolve!: (value: string) => void;
    const pending = new Promise<string>(r => { resolve = r; });
    api.OpenInsightSource = vi.fn().mockResolvedValueOnce("原文甲")
      .mockResolvedValueOnce("原文甲").mockReturnValueOnce(pending)
      .mockRejectedValueOnce(Error("PRIVATE"));
    mount();
    await screen.findByText(row.reason);
    await user.click(screen.getByText(/出处 1/));
    expect(api.OpenInsightSource).toHaveBeenCalledWith("i", 0);
    await screen.findByText("原文甲");
    expect(screen.getByText(/收起出处 1/)).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(screen.queryByText("原文甲")).toBeNull();
    await user.keyboard("{Enter}");
    await screen.findByText("原文甲");
    act(() => window.dispatchEvent(new Event("codesk:access-changed")));
    expect(screen.queryByText("原文甲")).toBeNull();
    await user.click(await screen.findByText(/出处 2/));
    expect(api.OpenInsightSource).toHaveBeenCalledWith("i", 1);
    board.mockResolvedValueOnce(null);
    await act(async () => events.emitEvents());
    await act(async () => resolve("迟到原文"));
    expect(screen.queryByText("迟到原文")).toBeNull();
    expect(screen.queryByText(row.next)).toBeNull();
    act(() => events.emitEvents());
    await user.click(await screen.findByText(/出处 1/));
    await screen.findByText(/无法核验工作建议/);
    expect(screen.queryByText(row.reason)).toBeNull();
    expect(screen.queryByText(/PRIVATE/)).toBeNull();
    expect(screen.getByText("重新读取")).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(await screen.findByText(/出处 1/)).toHaveFocus();
  });
});
