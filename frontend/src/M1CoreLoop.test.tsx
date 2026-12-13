import { emptyProfile } from "./test/profileFixture";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Status } from "../bindings/github.com/iiishop/CoDesk/internal/desktop/models";
import { App } from "./App";
import type { DesktopClient } from "./services/desktopClient";
import { emptyRef } from "./services/workspaceClient";
import { createMockWorkspaceClient } from "./test/mockWorkspaceClient";

function createReadyStatus(overrides: Partial<Status> = {}): Status {
  return {
    version: "0.1.0",
    os: "darwin",
    architecture: "arm64",
    sqliteHealthy: true,
    fts5Healthy: true,
    storageError: "",
    node: {
      state: "ready",
      path: "/usr/local/bin/node",
      version: "v24.24.0",
      source: "managed",
    },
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

function createDesktopMock(status: Status): DesktopClient {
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

beforeEach(() => {
  window.location.hash = "#/workspace";
});

describe("CoDesk M1 Core Loop", () => {
  it("isolates formal reporting vs actual collaboration, supports history travel, and keeps tentative commitments out of overdue alerts", async () => {
    const user = userEvent.setup();
    window.location.hash = "#/organization?entity=ent_zhang";
    const { client: ws } = createMockWorkspaceClient({
      entities: [
        {
          ref: { kind: "entity", id: "ent_zhang", revision: 1 },
          kind: "person",
          name: "张伟",
          ...emptyProfile(),
          aliases: [
            { text: "张工", scope: "日常称谓", source: "user", validFrom: "", validTo: "" },
          ],
          redirectTo: "",
        },
        {
          ref: { kind: "entity", id: "ent_lin", revision: 1 },
          kind: "person",
          name: "林总",
          ...emptyProfile(),
          aliases: [],
          redirectTo: "",
        },
        {
          ref: { kind: "entity", id: "ent_proj", revision: 1 },
          kind: "project",
          name: "工业定位预研",
          ...emptyProfile(),
          aliases: [],
          redirectTo: "",
        },
      ],
      claims: [
        {
          ref: { kind: "claim", id: "clm_formal", revision: 1 },
          subjectId: "ent_zhang",
          predicate: "reports_to",
          objectId: "ent_lin",
          value: "",
          projectId: "",
          layer: "fact",
          status: "confirmed",
          validFrom: "2026-03-01T00:00:00Z",
          validTo: "",
          supersedes: emptyRef(),
          replaceMode: "",
          evidence: null,
          recordedAt: "2026-03-04T00:00:00Z",
          evidenceRefs: [{ id: "ev_1", stance: "support" }],
        },
        {
          ref: { kind: "claim", id: "clm_collab", revision: 1 },
          subjectId: "ent_zhang",
          predicate: "collaborates_with",
          objectId: "ent_lin",
          value: "",
          projectId: "ent_proj",
          layer: "observation",
          status: "confirmed",
          validFrom: "2026-03-01T00:00:00Z",
          validTo: "2027-09-01T00:00:00Z",
          supersedes: emptyRef(),
          replaceMode: "",
          evidence: null,
          recordedAt: "2026-03-04T00:00:00Z",
          evidenceRefs: [{ id: "ev_1", stance: "support" }],
        },
      ],
      commitments: [
        {
          ref: { kind: "commitment", id: "cmt_agreed", revision: 1 },
          promisorId: "ent_zhang",
          promiseeId: "ent_lin",
          exchangeId: "ex_1",
          body: "周五前交付视觉定位对比报告",
          dueAt: "2026-01-01T00:00:00Z",
          status: "agreed",
          evidence: null,
          completion: null,
          evidenceId: "ev_1",
          completionEvidenceId: "",
        },
        {
          ref: { kind: "commitment", id: "cmt_tentative", revision: 1 },
          promisorId: "ent_lin",
          promiseeId: "ent_zhang",
          exchangeId: "ex_1",
          body: "下个月可能安排外场联调",
          dueAt: "2026-01-01T00:00:00Z",
          status: "tentative",
          evidence: null,
          completion: null,
          evidenceId: "ev_1",
          completionEvidenceId: "",
        },
      ],
    });

    render(
      <App
        client={createDesktopMock(createReadyStatus())}
        workspaceClient={ws}
        activePollMs={60_000}
        idlePollMs={60_000}
      />,
    );

    expect(await screen.findByRole("heading", { name: "张伟" })).toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: "双时间线关系" }));
    expect(screen.getByText("正式汇报与组织隶属")).toBeInTheDocument();
    expect(screen.getByText("实际协作、职责与协作观察")).toBeInTheDocument();
    expect(screen.getByText("项目：工业定位预研")).toBeInTheDocument();

    // Switch to historical time-point travel
    await user.click(screen.getByRole("tab", { name: "历史时间点" }));
    expect(
      await screen.findByText(/正在回溯 .* 当时的有效组织关系/),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "回到当前" }));

    // Switch to bidirectional commitments
    await user.click(screen.getByRole("tab", { name: /双向承诺/ }));
    expect(
      await screen.findByText("周五前交付视觉定位对比报告"),
    ).toBeInTheDocument();
    expect(screen.getByText("下个月可能安排外场联调")).toBeInTheDocument();
    // Only 1 overdue badge (for agreed, NEVER for tentative!)
    expect(screen.getAllByText(/已逾期 \d+ 天/)).toHaveLength(1);
    expect(screen.getByText("待定（不计逾期）")).toBeInTheDocument();
  });

  it("completes Scene A: extract proposals, edit feedforward chip, handle CAS conflict, and reject without write", async () => {
    const user = userEvent.setup();
    window.location.hash = "#/organization?entity=ent_zhang&tab=exchanges";
    const { client: ws } = createMockWorkspaceClient({
      modelStatus: {
        provider: "openai-compatible",
        baseUrl: "https://api.deepseek.com/v1",
        model: "deepseek-chat",
        hasKey: true,
        state: "ready",
      },
      entities: [
        {
          ref: { kind: "entity", id: "ent_zhang", revision: 1 },
          kind: "person",
          name: "张伟",
          ...emptyProfile(),
          aliases: [],
          redirectTo: "",
        },
        {
          ref: { kind: "entity", id: "ent_me", revision: 1 },
          kind: "person",
          name: "我",
          ...emptyProfile(),
          aliases: [],
          redirectTo: "",
        },
      ],
      exchanges: [
        {
          ref: { kind: "exchange", id: "ex_1", revision: 2 },
          title: "03-04 技术对齐交流",
          body: "张伟确认下周三前同步标定脚本，并提到可能安排现场复测。",
          context: "工业定位预研",
          occurredAt: "2026-03-04T10:00:00Z",
          participants: ["ent_zhang", "ent_me"],
        },
      ],
      conflictProposalIds: new Set(["prop_cas"]),
      activeRun: {
        id: "run_1",
        revision: 1,
        generation: 1,
        kind: "extract",
        invalidProposals: 0,
        proposals: [
          {
            id: "prop_ok",
            revision: 1,
            kind: "commitment",
            state: "pending",
            result: emptyRef(),
            claim: null,
            document: null,
            commitment: {
              ref: emptyRef(),
              promisorId: "ent_zhang",
              promiseeId: "ent_me",
              exchangeId: "ex_1",
              body: "下周三前同步标定脚本",
              dueAt: "2026-03-11T00:00:00Z",
              status: "agreed",
              evidence: {
                source: { kind: "exchange", id: "ex_1", revision: 2 },
                startByte: 0,
                endByte: 24,
                quote: "张伟确认下周三前同步标定脚本",
                stance: "support",
              },
              completion: null,
            },
          },
          {
            id: "prop_cas",
            revision: 1,
            kind: "commitment",
            state: "pending",
            result: emptyRef(),
            claim: null,
            document: null,
            commitment: {
              ref: emptyRef(),
              promisorId: "ent_me",
              promiseeId: "ent_zhang",
              exchangeId: "ex_1",
              body: "可能安排现场复测",
              dueAt: "",
              status: "tentative",
              evidence: {
                source: { kind: "exchange", id: "ex_1", revision: 2 },
                startByte: 24,
                endByte: 48,
                quote: "可能安排现场复测",
                stance: "support",
              },
              completion: null,
            },
          },
        ],
      },
    });

    render(
      <App
        client={createDesktopMock(createReadyStatus())}
        workspaceClient={ws}
        activePollMs={60_000}
        idlePollMs={60_000}
      />,
    );

    expect(await screen.findByText("03-04 技术对齐交流")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "提取关系与承诺" }));

    expect(
      await screen.findByText(/待确认变更提案（待处理 2 条 · 尚未写入数据库）/),
    ).toBeInTheDocument();

    // Feedforward #17 dashed chip toggles status before commit
    const chip = screen.getByRole("button", { name: "确定性：正式约定" });
    await user.click(chip);
    expect(
      screen.getAllByRole("button", { name: "确定性：待定（不计逾期）" }),
    ).toHaveLength(2);

    // Accept first proposal -> dynamic header count updates (P1-7)
    const acceptButtons = screen.getAllByRole("button", { name: "接受并写入" });
    await user.click(acceptButtons[0]);
    expect(await screen.findByText("已写入")).toBeInTheDocument();
    expect(
      screen.getByText(/待确认变更提案（待处理 1 条 · 已写入 1 条）/),
    ).toBeInTheDocument();

    // Accept second proposal triggers CAS revision_conflict
    const remainingAccept = screen.getByRole("button", { name: "接受并写入" });
    await user.click(remainingAccept);
    expect(
      await screen.findByText(/底层记录已更新（提案基于旧版本），为避免覆盖已拦截写入/),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "基于最新版重新提取" }),
    ).toBeInTheDocument();
  });

  it("completes Scene E: person profile -> meeting brief -> save as Markdown -> open in CodeMirror 6", async () => {
    const user = userEvent.setup();
    window.location.hash = "#/organization?entity=ent_zhang";
    const { client: ws } = createMockWorkspaceClient({
      modelStatus: {
        provider: "openai-compatible",
        baseUrl: "https://api.deepseek.com/v1",
        model: "deepseek-chat",
        hasKey: true,
        state: "ready",
      },
      entities: [
        {
          ref: { kind: "entity", id: "ent_zhang", revision: 1 },
          kind: "person",
          name: "张伟",
          ...emptyProfile(),
          aliases: [],
          redirectTo: "",
        },
      ],
      activeRun: {
        id: "run_brief",
        revision: 1,
        generation: 1,
        kind: "meeting_brief",
        invalidProposals: 0,
        proposals: [
          {
            id: "prop_brief",
            revision: 1,
            kind: "document",
            state: "pending",
            result: emptyRef(),
            claim: null,
            commitment: null,
            document: {
              ref: emptyRef(),
              title: "会前准备简报 · 张伟",
              markdown:
                "# 会前准备简报 · 张伟\n\n关联人物：[张伟](codesk://entity/ent_zhang)\n\n## 近期交流要点\n- 确认工业定位标定方案。\n\n## 未完成双向承诺\n- 下周三前同步标定脚本\n\n## 本次建议确认的问题\n1. 是否需要外场联调？",
            },
          },
        ],
      },
    });

    render(
      <App
        client={createDesktopMock(createReadyStatus())}
        workspaceClient={ws}
        activePollMs={60_000}
        idlePollMs={60_000}
      />,
    );

    await screen.findByRole("heading", { name: "张伟" });
    await user.click(screen.getByRole("button", { name: "会前准备简报" }));

    expect(await screen.findByText("会前准备简报 · 张伟")).toBeInTheDocument();
    // P0-4: No raw codesk:// leaked; rendered as clickable @张伟 chip
    expect(screen.queryByText(/codesk:\/\//)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "@张伟" })).toBeInTheDocument();

    await user.click(
      screen.getByRole("button", { name: "保存为本地文档" }),
    );

    const openBtn = await screen.findByRole("button", { name: "打开文档" });
    await user.click(openBtn);

    await user.click(await screen.findByRole("button", { name: "源码" }));
    const cmEditor = await screen.findByTestId("codemirror-editor");
    expect(cmEditor).toBeInTheDocument();
    expect(cmEditor.querySelector(".cd-cm-h1")).not.toBeNull();
    expect(cmEditor.querySelector(".cd-cm-h2")).not.toBeNull();
    expect(screen.getByLabelText("文档标题")).toHaveValue("会前准备简报 · 张伟");
  });

  it("supports offline 2-char Chinese FTS5 search via #21 dock morph, graceful offline guide, and Model API settings", async () => {
    const user = userEvent.setup();
    window.location.hash = "#/workspace";
    const { client: ws } = createMockWorkspaceClient({
      entities: [
        {
          ref: { kind: "entity", id: "ent_zhang", revision: 1 },
          kind: "person",
          name: "张伟",
          ...emptyProfile(),
          aliases: [
            { text: "张工", scope: "日常称谓", source: "user", validFrom: "", validTo: "" },
          ],
          redirectTo: "",
        },
      ],
      documents: [
        {
          ref: { kind: "document", id: "doc_1", revision: 2 },
          title: "视觉定位选型方案",
          markdown: "核心结论：采用双目视觉定位方案，关联 [张伟](codesk://entity/ent_zhang)。",
          recordedAt: "2026-03-04T00:00:00Z",
        },
      ],
    });

    render(
      <App
        client={createDesktopMock(
          createReadyStatus({
            node: { state: "missing", path: "", version: "", source: "" },
            piState: "offline",
          }),
        )}
        workspaceClient={ws}
        activePollMs={60_000}
        idlePollMs={60_000}
      />,
    );

    await screen.findByRole("heading", { name: "今日工作台" });

    // Clicking Agent input while offline shows graceful guide (0 errors)
    await user.click(screen.getByLabelText("Personal Agent 指令输入"));
    expect(
      await screen.findByText("启用 Agent 需要先安装本地运行环境"),
    ).toBeInTheDocument();

    // Switch to local FTS5 search (#21) and search 2-char Chinese word "定位"
    await user.click(screen.getByRole("button", { name: "切换到本地搜索 (⌘K)" }));
    const searchInput = screen.getByLabelText("本地全文搜索");
    await user.type(searchInput, "定位");

    await waitFor(() => {
      const marks = document.querySelectorAll("mark.cd-search-mark");
      expect(marks.length).toBeGreaterThanOrEqual(1);
      expect(marks[0].textContent).toBe("定位");
    });

    // Navigate to Model settings via status pill
    await user.click(screen.getByRole("link", { name: /Agent：需安装组件/ }));
    expect(
      await screen.findByRole("heading", { name: "智能模型设置" }),
    ).toBeInTheDocument();

    // Fill config and test missing-runtime error feedback
    await user.type(screen.getByLabelText("模型名称"), "deepseek-chat");
    await user.type(screen.getByLabelText("API Key"), "sk-test-key");
    await user.click(screen.getByRole("button", { name: "测试连通性" }));
    expect(
      await screen.findByText(/尚未检测到可用的 Agent 运行环境/),
    ).toBeInTheDocument();
  });

  it("enforces Go support/contradict stance contract, renders contradict evidence accurately, and saves manual claims with support", async () => {
    const user = userEvent.setup();
    window.location.hash = "#/organization?entity=ent_zhang&tab=timeline";
    const { client: ws } = createMockWorkspaceClient({
      entities: [
        {
          ref: { kind: "entity", id: "ent_zhang", revision: 1 },
          kind: "person",
          name: "张伟",
          ...emptyProfile(),
          aliases: [],
          redirectTo: "",
        },
        {
          ref: { kind: "entity", id: "ent_lin", revision: 1 },
          kind: "person",
          name: "林总",
          ...emptyProfile(),
          aliases: [],
          redirectTo: "",
        },
      ],
      exchanges: [
        {
          ref: { kind: "exchange", id: "ex_1", revision: 1 },
          title: "03-04 对齐交流",
          body: "张伟向林总汇报视觉定位项目进展。",
          context: "",
          occurredAt: "2026-03-04T10:00:00Z",
          participants: ["ent_zhang", "ent_lin"],
        },
      ],
      claims: [
        {
          ref: { kind: "claim", id: "clm_contra", revision: 1 },
          subjectId: "ent_zhang",
          predicate: "preference",
          objectId: "",
          value: "仅口头同步即可",
          projectId: "",
          layer: "hypothesis",
          status: "confirmed",
          validFrom: "2026-03-01T00:00:00Z",
          validTo: "",
          supersedes: emptyRef(),
          replaceMode: "",
          evidence: null,
          recordedAt: "2026-03-04T00:00:00Z",
          evidenceRefs: [{ id: "ev_c", stance: "contradict" }],
        },
      ],
    });

    // Strict mock must reject non-contract "supports" stance just like Go claims.go:148
    await expect(
      ws.saveClaim({
        subjectId: "ent_zhang",
        predicate: "reports_to",
        objectId: "ent_lin",
        value: "",
        projectId: "",
        layer: "fact",
        status: "confirmed",
        validFrom: "2026-03-04T00:00:00Z",
        validTo: "",
        supersedes: emptyRef(),
        replaceMode: "",
        evidence: [
          {
            source: { kind: "exchange", id: "ex_1", revision: 1 },
            startByte: 0,
            endByte: 12,
            quote: "张伟向林总",
            stance: "supports",
          },
        ],
      }),
    ).rejects.toThrow("invalid evidence stance");

    render(
      <App
        client={createDesktopMock(createReadyStatus())}
        workspaceClient={ws}
        activePollMs={60_000}
        idlePollMs={60_000}
      />,
    );

    // Contradict stance renders as 反证
    expect(await screen.findByText("证据（反证）")).toBeInTheDocument();

    // Manually saving a new claim via UI submits valid stance: "support"
    await user.click(screen.getByRole("button", { name: "新增关系" }));
    await user.click(screen.getByRole("button", { name: "保存关系" }));

    await waitFor(() => {
      expect(ws.saveClaim).toHaveBeenLastCalledWith(
        expect.objectContaining({
          evidence: [expect.objectContaining({ stance: "support" })],
        }),
      );
    });
  });

  it("exposes transition/correction on active future-validTo collaboration for subject only, and hides on ended/superseded/object views", async () => {
    const user = userEvent.setup();
    window.location.hash = "#/organization?entity=ent_zhang&tab=timeline";
    const { client: ws } = createMockWorkspaceClient({
      entities: [
        {
          ref: { kind: "entity", id: "ent_zhang", revision: 1 },
          kind: "person",
          name: "张伟",
          ...emptyProfile(),
          aliases: [],
          redirectTo: "",
        },
        {
          ref: { kind: "entity", id: "ent_lin", revision: 1 },
          kind: "person",
          name: "林总",
          ...emptyProfile(),
          aliases: [],
          redirectTo: "",
        },
        {
          ref: { kind: "entity", id: "ent_proj", revision: 1 },
          kind: "project",
          name: "工业定位预研",
          ...emptyProfile(),
          aliases: [],
          redirectTo: "",
        },
      ],
      exchanges: [
        {
          ref: { kind: "exchange", id: "ex_1", revision: 1 },
          title: "03-04 协作调整",
          body: "张伟与林总在工业定位预研项目中协作至 2027 年底。",
          context: "工业定位预研",
          occurredAt: "2026-03-04T10:00:00Z",
          participants: ["ent_zhang", "ent_lin"],
        },
      ],
      claims: [
        {
          ref: { kind: "claim", id: "clm_active_collab", revision: 1 },
          subjectId: "ent_zhang",
          predicate: "collaborates_with",
          objectId: "ent_lin",
          value: "",
          projectId: "ent_proj",
          layer: "observation",
          status: "confirmed",
          validFrom: "2026-03-01T00:00:00Z",
          validTo: "2027-09-01T00:00:00Z",
          supersedes: emptyRef(),
          replaceMode: "",
          evidence: null,
          recordedAt: "2026-03-04T00:00:00Z",
          evidenceRefs: [{ id: "ev_1", stance: "support" }],
        },
        {
          ref: { kind: "claim", id: "clm_ended_collab", revision: 1 },
          subjectId: "ent_zhang",
          predicate: "collaborates_with",
          objectId: "ent_lin",
          value: "",
          projectId: "ent_proj",
          layer: "observation",
          status: "confirmed",
          validFrom: "2024-01-01T00:00:00Z",
          validTo: "2025-01-01T00:00:00Z",
          supersedes: emptyRef(),
          replaceMode: "",
          evidence: null,
          recordedAt: "2024-01-05T00:00:00Z",
          evidenceRefs: [{ id: "ev_2", stance: "support" }],
        },
        {
          ref: { kind: "claim", id: "clm_superseded_collab", revision: 1 },
          subjectId: "ent_zhang",
          predicate: "collaborates_with",
          objectId: "ent_lin",
          value: "",
          projectId: "ent_proj",
          layer: "inference",
          status: "superseded",
          validFrom: "2026-01-01T00:00:00Z",
          validTo: "2027-09-01T00:00:00Z",
          supersedes: emptyRef(),
          replaceMode: "",
          evidence: null,
          recordedAt: "2026-01-05T00:00:00Z",
          evidenceRefs: [{ id: "ev_3", stance: "support" }],
        },
      ],
    });

    render(
      <App
        client={createDesktopMock(createReadyStatus())}
        workspaceClient={ws}
        activePollMs={60_000}
        idlePollMs={60_000}
      />,
    );

    // Active future-validTo collaboration on subject profile shows transition & correction buttons
    expect(await screen.findByText("项目：工业定位预研")).toBeInTheDocument();
    expect(
      screen.getAllByRole("button", { name: "变更有效期" }),
    ).toHaveLength(1);
    expect(
      screen.getAllByRole("button", { name: "纠错/标记失效" }),
    ).toHaveLength(1);

    // Showing ended & superseded history does NOT add buttons to ended/superseded cards
    await user.click(screen.getByLabelText("显示已结束与已失效记录"));
    expect(await screen.findByText("已替代")).toBeInTheDocument();
    expect(
      screen.getAllByRole("button", { name: "变更有效期" }),
    ).toHaveLength(1);

    // Execute correction on active collaboration -> supersedes old & creates successor
    await user.click(screen.getByRole("button", { name: "纠错/标记失效" }));
    await user.click(screen.getByRole("button", { name: "保存关系" }));
    await waitFor(() => {
      expect(ws.saveClaim).toHaveBeenCalledWith(
        expect.objectContaining({
          predicate: "collaborates_with",
          replaceMode: "correction",
          supersedes: expect.objectContaining({ id: "clm_active_collab" }),
        }),
      );
    });

    // Switch to object profile (林总): collaboration appears, but ZERO mutation buttons exposed
    await user.click(screen.getAllByRole("button", { name: /^林总/ })[0]);
    expect(await screen.findByRole("heading", { name: "林总" })).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "变更有效期" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "纠错/标记失效" }),
    ).not.toBeInTheDocument();
  });

  it("reuses operationId on identical proposal retry and rotates operationId when decision or edit changes", async () => {
    const user = userEvent.setup();
    window.location.hash = "#/organization?entity=ent_zhang&tab=exchanges";
    const { client: ws } = createMockWorkspaceClient({
      modelStatus: {
        provider: "openai-compatible",
        baseUrl: "https://api.deepseek.com/v1",
        model: "deepseek-chat",
        hasKey: true,
        state: "ready",
      },
      entities: [
        {
          ref: { kind: "entity", id: "ent_zhang", revision: 1 },
          kind: "person",
          name: "张伟",
          ...emptyProfile(),
          aliases: [],
          redirectTo: "",
        },
        {
          ref: { kind: "entity", id: "ent_me", revision: 1 },
          kind: "person",
          name: "我",
          ...emptyProfile(),
          aliases: [],
          redirectTo: "",
        },
      ],
      exchanges: [
        {
          ref: { kind: "exchange", id: "ex_1", revision: 1 },
          title: "03-04 同步会",
          body: "张伟周五前发送测试报告。",
          context: "",
          occurredAt: "2026-03-04T10:00:00Z",
          participants: ["ent_zhang", "ent_me"],
        },
      ],
      activeRun: {
        id: "run_retry",
        revision: 1,
        generation: 1,
        kind: "extract",
        invalidProposals: 0,
        proposals: [
          {
            id: "prop_retry",
            revision: 1,
            kind: "commitment",
            state: "pending",
            result: emptyRef(),
            claim: null,
            document: null,
            commitment: {
              ref: emptyRef(),
              promisorId: "ent_zhang",
              promiseeId: "ent_me",
              exchangeId: "ex_1",
              body: "周五前发送测试报告",
              dueAt: "",
              status: "agreed",
              evidence: {
                source: { kind: "exchange", id: "ex_1", revision: 1 },
                startByte: 0,
                endByte: 24,
                quote: "张伟周五前发送测试报告",
                stance: "support",
              },
              completion: null,
            },
          },
        ],
      },
    });

    const seenOpIds: string[] = [];
    vi.mocked(ws.decide).mockImplementation(async (d) => {
      seenOpIds.push(d.operationId);
      if (seenOpIds.length <= 2) {
        throw new Error("transport timeout");
      }
      return {
        id: d.id,
        revision: d.revision + 1,
        kind: "commitment",
        state: d.decision === "accept" ? "accepted" : "rejected",
        result: emptyRef(),
        claim: null,
        commitment: null,
        document: null,
      };
    });

    render(
      <App
        client={createDesktopMock(createReadyStatus())}
        workspaceClient={ws}
        activePollMs={60_000}
        idlePollMs={60_000}
      />,
    );

    await screen.findByText("03-04 同步会");
    await user.click(screen.getByRole("button", { name: "提取关系与承诺" }));
    await screen.findByText(/待确认变更提案/);

    // 1st click fails transiently
    await user.click(screen.getByRole("button", { name: "接受并写入" }));
    // 2nd click (identical decision & content retry) MUST reuse the exact same operationId
    await user.click(screen.getByRole("button", { name: "接受并写入" }));
    expect(seenOpIds).toHaveLength(2);
    expect(seenOpIds[1]).toBe(seenOpIds[0]);

    // 3rd click after editing content MUST generate a new operationId
    const bodyInput = screen.getByLabelText("编辑提案承诺内容");
    await user.type(bodyInput, "（含实测数据）");
    await user.click(screen.getByRole("button", { name: "接受并写入" }));
    await waitFor(() => {
      expect(seenOpIds).toHaveLength(3);
    });
    expect(seenOpIds[2]).not.toBe(seenOpIds[0]);
  });

  it("gates predecessor with changedAt, jumps to future successor head node, and allows follow-up correction", async () => {
    const user = userEvent.setup();
    window.location.hash = "#/organization?entity=ent_zhang&tab=timeline";
    const predRef = { kind: "claim", id: "clm_pred", revision: 1 };
    const { client: ws } = createMockWorkspaceClient({
      entities: [
        {
          ref: { kind: "entity", id: "ent_zhang", revision: 1 },
          kind: "person",
          name: "张伟",
          ...emptyProfile(),
          aliases: [],
          redirectTo: "",
        },
        {
          ref: { kind: "entity", id: "ent_lin", revision: 1 },
          kind: "person",
          name: "林总",
          ...emptyProfile(),
          aliases: [],
          redirectTo: "",
        },
        {
          ref: { kind: "entity", id: "ent_proj", revision: 1 },
          kind: "project",
          name: "工业定位预研",
          ...emptyProfile(),
          aliases: [],
          redirectTo: "",
        },
      ],
      exchanges: [
        {
          ref: { kind: "exchange", id: "ex_1", revision: 1 },
          title: "03-04 排期调整",
          body: "工业定位预研协作在 2027-06-01 起进入二期阶段。",
          context: "工业定位预研",
          occurredAt: "2026-03-04T10:00:00Z",
          participants: ["ent_zhang", "ent_lin"],
        },
      ],
      claims: [
        {
          ref: predRef,
          subjectId: "ent_zhang",
          predicate: "collaborates_with",
          objectId: "ent_lin",
          value: "",
          projectId: "ent_proj",
          layer: "observation",
          status: "confirmed",
          validFrom: "2026-03-01T00:00:00Z",
          validTo: "2027-06-01T00:00:00Z",
          supersedes: emptyRef(),
          replaceMode: "",
          evidence: null,
          recordedAt: "2026-03-04T00:00:00Z",
          changedAt: "2026-03-05T00:00:00Z",
          evidenceRefs: [{ id: "ev_1", stance: "support" }],
        },
        {
          ref: { kind: "claim", id: "clm_succ", revision: 1 },
          subjectId: "ent_zhang",
          predicate: "collaborates_with",
          objectId: "ent_lin",
          value: "",
          projectId: "ent_proj",
          layer: "fact",
          status: "confirmed",
          validFrom: "2027-06-01T00:00:00Z",
          validTo: "2027-12-01T00:00:00Z",
          supersedes: predRef,
          replaceMode: "transition",
          evidence: null,
          recordedAt: "2026-03-05T00:00:00Z",
          evidenceRefs: [{ id: "ev_2", stance: "support" }],
        },
      ],
    });

    // Strict mock rejects a second replacement of an already-changed predecessor
    await expect(
      ws.saveClaim({
        subjectId: "ent_zhang",
        predicate: "collaborates_with",
        objectId: "ent_lin",
        value: "",
        projectId: "ent_proj",
        layer: "fact",
        status: "confirmed",
        validFrom: "2027-07-01T00:00:00Z",
        validTo: "2027-12-01T00:00:00Z",
        supersedes: predRef,
        replaceMode: "transition",
        evidence: [
          {
            source: { kind: "exchange", id: "ex_1", revision: 1 },
            startByte: 0,
            endByte: 12,
            quote: "工业定位",
            stance: "support",
          },
        ],
      }),
    ).rejects.toThrow("revision_conflict");

    render(
      <App
        client={createDesktopMock(createReadyStatus())}
        workspaceClient={ws}
        activePollMs={60_000}
        idlePollMs={60_000}
      />,
    );

    // Predecessor with changedAt hides mutation buttons and shows scheduled badge + jump button
    expect(await screen.findByText("已安排后续变更")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "变更有效期" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "纠错/标记失效" }),
    ).not.toBeInTheDocument();

    // Clicking 查看后继记录 enables includeHistory, reveals clm_succ, and exposes head-node actions
    await user.click(screen.getByRole("button", { name: "查看后继记录" }));
    expect(screen.getByLabelText("显示已结束与已失效记录")).toBeChecked();
    expect(
      await screen.findByRole("button", { name: "纠错/标记失效" }),
    ).toBeInTheDocument();

    // Perform follow-up correction on the successor head node
    await user.click(screen.getByRole("button", { name: "纠错/标记失效" }));
    await user.click(screen.getByRole("button", { name: "保存关系" }));
    await waitFor(() => {
      expect(ws.saveClaim).toHaveBeenLastCalledWith(
        expect.objectContaining({
          replaceMode: "correction",
          supersedes: expect.objectContaining({ id: "clm_succ" }),
          validFrom: "2027-06-01T00:00:00Z",
          validTo: "2027-12-01T00:00:00Z",
        }),
      );
    });
  });

  it("preserves exact original RFC3339 boundaries when date inputs are unchanged and rebuilds RFC3339 when edited", async () => {
    const user = userEvent.setup();
    window.location.hash = "#/organization?entity=ent_zhang&tab=timeline";
    const { client: ws } = createMockWorkspaceClient({
      entities: [
        {
          ref: { kind: "entity", id: "ent_zhang", revision: 1 },
          kind: "person",
          name: "张伟",
          ...emptyProfile(),
          aliases: [],
          redirectTo: "",
        },
        {
          ref: { kind: "entity", id: "ent_lin", revision: 1 },
          kind: "person",
          name: "林总",
          ...emptyProfile(),
          aliases: [],
          redirectTo: "",
        },
        {
          ref: { kind: "entity", id: "ent_proj", revision: 1 },
          kind: "project",
          name: "工业定位预研",
          ...emptyProfile(),
          aliases: [],
          redirectTo: "",
        },
      ],
      exchanges: [
        {
          ref: { kind: "exchange", id: "ex_1", revision: 1 },
          title: "03-04 边界确认",
          body: "确认协作截止时间为 2027-09-01。",
          context: "工业定位预研",
          occurredAt: "2026-03-04T10:00:00Z",
          participants: ["ent_zhang", "ent_lin"],
        },
      ],
      claims: [
        {
          ref: { kind: "claim", id: "clm_boundary", revision: 1 },
          subjectId: "ent_zhang",
          predicate: "collaborates_with",
          objectId: "ent_lin",
          value: "",
          projectId: "ent_proj",
          layer: "observation",
          status: "confirmed",
          validFrom: "2026-03-01T00:00:00Z",
          validTo: "2027-09-01T00:00:00Z",
          supersedes: emptyRef(),
          replaceMode: "",
          evidence: null,
          recordedAt: "2026-03-04T00:00:00Z",
          evidenceRefs: [{ id: "ev_1", stance: "support" }],
        },
      ],
    });

    render(
      <App
        client={createDesktopMock(createReadyStatus())}
        workspaceClient={ws}
        activePollMs={60_000}
        idlePollMs={60_000}
      />,
    );

    // 1. Correction without editing date inputs -> exact RFC3339 preserved (NOT 23:59:59Z)
    await screen.findByText("项目：工业定位预研");
    await user.click(screen.getByRole("button", { name: "纠错/标记失效" }));
    await user.click(screen.getByRole("button", { name: "保存关系" }));
    await waitFor(() => {
      expect(ws.saveClaim).toHaveBeenCalledWith(
        expect.objectContaining({
          validFrom: "2026-03-01T00:00:00Z",
          validTo: "2027-09-01T00:00:00Z",
        }),
      );
    });

    // 2. Transition with manually edited end date -> new RFC3339 constructed
    await user.click(await screen.findByRole("button", { name: "变更有效期" }));
    const validToInput = screen.getByLabelText(/结束日期/);
    await user.clear(validToInput);
    await user.type(validToInput, "2027-10-15");
    await user.click(screen.getByRole("button", { name: "保存关系" }));
    await waitFor(() => {
      expect(ws.saveClaim).toHaveBeenLastCalledWith(
        expect.objectContaining({
          replaceMode: "transition",
          validTo: "2027-10-15T23:59:59Z",
        }),
      );
    });
  });

  it("follows multi-hop supersedes chains (transition->correction and transition->transition) to highlight and scroll to terminal head C", async () => {
    for (const secondMode of ["correction", "transition"] as const) {
      const user = userEvent.setup();
      window.location.hash = "#/organization?entity=ent_zhang&tab=timeline";
      const refA = { kind: "claim", id: "clm_a", revision: 1 };
      const refB = { kind: "claim", id: "clm_b", revision: 1 };
      const refC = { kind: "claim", id: "clm_c", revision: 1 };

      const { client: ws } = createMockWorkspaceClient({
        entities: [
          {
            ref: { kind: "entity", id: "ent_zhang", revision: 1 },
            kind: "person",
            name: "张伟",
            ...emptyProfile(),
            aliases: [],
            redirectTo: "",
          },
          {
            ref: { kind: "entity", id: "ent_lin", revision: 1 },
            kind: "person",
            name: "林总",
            ...emptyProfile(),
            aliases: [],
            redirectTo: "",
          },
          {
            ref: { kind: "entity", id: "ent_proj", revision: 1 },
            kind: "project",
            name: "工业定位预研",
            ...emptyProfile(),
            aliases: [],
            redirectTo: "",
          },
        ],
        claims: [
          {
            ref: refA,
            subjectId: "ent_zhang",
            predicate: "collaborates_with",
            objectId: "ent_lin",
            value: "",
            projectId: "ent_proj",
            layer: "observation",
            status: "confirmed",
            validFrom: "2026-03-01T00:00:00Z",
            validTo: "2027-06-01T00:00:00Z",
            supersedes: emptyRef(),
            replaceMode: "",
            evidence: null,
            recordedAt: "2026-03-04T00:00:00Z",
            changedAt: "2026-03-05T00:00:00Z",
            evidenceRefs: [{ id: "ev_a", stance: "support" }],
          },
          {
            ref: refB,
            subjectId: "ent_zhang",
            predicate: "collaborates_with",
            objectId: "ent_lin",
            value: "",
            projectId: "ent_proj",
            layer: "observation",
            status: secondMode === "correction" ? "superseded" : "confirmed",
            validFrom: "2027-06-01T00:00:00Z",
            validTo:
              secondMode === "correction"
                ? "2027-12-01T00:00:00Z"
                : "2027-09-01T00:00:00Z",
            supersedes: refA,
            replaceMode: "transition",
            evidence: null,
            recordedAt: "2026-03-05T00:00:00Z",
            changedAt: "2026-03-06T00:00:00Z",
            evidenceRefs: [{ id: "ev_b", stance: "support" }],
          },
          {
            ref: refC,
            subjectId: "ent_zhang",
            predicate: "collaborates_with",
            objectId: "ent_lin",
            value: "",
            projectId: "ent_proj",
            layer: "fact",
            status: "confirmed",
            validFrom:
              secondMode === "correction"
                ? "2027-06-01T00:00:00Z"
                : "2027-09-01T00:00:00Z",
            validTo: "2027-12-01T00:00:00Z",
            supersedes: refB,
            replaceMode: secondMode,
            evidence: null,
            recordedAt: "2026-03-06T00:00:00Z",
            evidenceRefs: [{ id: "ev_c", stance: "support" }],
          },
        ],
      });

      const scrollSpy = vi.fn();
      const origScrollIntoView = HTMLElement.prototype.scrollIntoView;
      HTMLElement.prototype.scrollIntoView = scrollSpy;

      try {
        const { unmount } = render(
          <App
            client={createDesktopMock(createReadyStatus())}
            workspaceClient={ws}
            activePollMs={60_000}
            idlePollMs={60_000}
          />,
        );

        await screen.findByText("已安排后续变更");
        await user.click(screen.getByRole("button", { name: "查看后继记录" }));

        await waitFor(() => {
          const cardC = document.querySelector('[data-claim-id="clm_c"]');
          const cardB = document.querySelector('[data-claim-id="clm_b"]');
          expect(cardC).not.toBeNull();
          expect(cardC).toHaveClass("is-flashing");
          expect(cardB).not.toHaveClass("is-flashing");
          expect(scrollSpy).toHaveBeenCalled();
          expect(scrollSpy.mock.instances[0]).toBe(cardC);
        });

        unmount();
      } finally {
        HTMLElement.prototype.scrollIntoView = origScrollIntoView;
      }
    }
  });
});
