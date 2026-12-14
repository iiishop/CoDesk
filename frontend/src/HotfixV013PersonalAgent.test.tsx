import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { PersonalAgentDock } from "./components/PersonalAgentDock";
import { classifyAgentError } from "./services/workspaceClient";
import { createMockCanvasClient } from "./test/mockCanvasClient";
import {
  createDefaultDesktopStatus,
  createStrictMockDesktopClient,
} from "./test/mockDesktopClient";
import { createMockEventClient } from "./test/mockEventClient";
import { createMockWorkspaceClient } from "./test/mockWorkspaceClient";

const READY_STATUS = createDefaultDesktopStatus({
  version: "0.1.2",
  os: "linux",
  architecture: "amd64",
  node: {
    state: "ready",
    path: "/usr/bin/node",
    version: "v26.8.2",
    source: "managed",
  },
  piState: "ready",
});

const READY_MODEL = {
  provider: "openai-compatible",
  baseUrl: "https://api.deepseek.com/v1",
  model: "deepseek-chat",
  supportsVision: true,
  hasKey: true,
  state: "ready",
};

describe("DEA-732 Personal Agent hotfix regressions", () => {
  beforeEach(() => {
    window.location.hash = "#/workspace";
  });

  it("keeps the exact same PersonalAgentDock instance mounted across all 7 pages without losing history or unsent draft", async () => {
    const user = userEvent.setup();
    const { client: desktopClient } = createStrictMockDesktopClient(READY_STATUS);
    const { client: workspaceClient } = createMockWorkspaceClient({
      modelStatus: READY_MODEL,
      onChat: async (req) => ({
        text: `已回复：${req.question}`,
        evidence: { mode: "hybrid", citations: [], objects: [] },
        batch: null,
        truncated: false,
      }),
    });
    const { client: canvasClient } = createMockCanvasClient({
      agent: {
        state: "ready",
        provider: "openai-compatible",
        baseUrl: "https://api.deepseek.com/v1",
        model: "deepseek-chat",
        supportsVision: true,
      },
    });
    const { client: eventClient } = createMockEventClient();

    render(
      <App
        client={desktopClient}
        workspaceClient={workspaceClient}
        canvasClient={canvasClient}
        eventClient={eventClient}
        activePollMs={60_000}
        idlePollMs={60_000}
      />,
    );

    const input = await screen.findByLabelText("Personal Agent 指令输入");
    await user.type(input, "跨页测试消息{Enter}");
    await user.click(await screen.findByRole("button", { name: "确认授权并发送" }));
    expect(await screen.findByText("已回复：跨页测试消息")).toBeInTheDocument();

    // Type an unsent draft
    await user.type(input, "未发送的草稿内容");

    const navLabels = ["工作事项", "档案库", "文档", "画布", "设置", "工作台"];
    for (const label of navLabels) {
      if (label === "档案库") {
        await user.click(screen.getByRole("button", { name: label }));
        await user.click(screen.getByRole("button", { name: "人物" }));
        await screen.findByRole("heading", { name: "人物目录" });
      } else {
        await user.click(screen.getByRole("link", { name: label }));
      }
      const sameInput = screen.getByLabelText("Personal Agent 指令输入") as HTMLInputElement;
      expect(sameInput).toBe(input);
      expect(sameInput.value).toBe("未发送的草稿内容");
    }

    // History is still intact and getChatHistory was only called once on initial mount
    expect(screen.getByText("已回复：跨页测试消息")).toBeInTheDocument();
    expect(workspaceClient.getChatHistory).toHaveBeenCalledTimes(1);
  });

  it("restores persisted SQLite history on mount, shows 全局对话 badge, and clears/reconciles atomically", async () => {
    const user = userEvent.setup();
    const { client } = createMockWorkspaceClient({
      modelStatus: READY_MODEL,
      chatHistory: {
        sessionId: "sess_restored_1",
        messages: [
          { id: "u_1", sender: "user", text: "重启前的提问", scopeLabel: "全局对话" },
          { id: "a_1", sender: "assistant", text: "重启前的回答内容", scopeLabel: "全局对话" },
        ],
      },
    });

    render(
      <PersonalAgentDock
        workspace={client}
        status={READY_STATUS}
        modelStatus={READY_MODEL}
        contextSnapshot={null}
        entities={[]}
        onNavigate={vi.fn()}
        onLocateSource={vi.fn()}
        onMutated={vi.fn()}
        onToast={vi.fn()}
      />,
    );

    const input = screen.getByLabelText("Personal Agent 指令输入");
    await waitFor(() => expect(client.getChatHistory).toHaveBeenCalledTimes(1));
    await user.click(input);

    expect(await screen.findByText("重启前的提问")).toBeInTheDocument();
    expect(screen.getByText("重启前的回答内容")).toBeInTheDocument();
    // Header badge says 全局对话, not 全库检索
    const badges = screen.getAllByText("全局对话");
    expect(badges.length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText("全库检索")).not.toBeInTheDocument();

    // Clear chat history calls ClearChatHistory with restored sessionId
    await user.click(screen.getByRole("button", { name: "清空对话" }));
    await waitFor(() => {
      expect(client.clearChatHistory).toHaveBeenCalledWith("sess_restored_1");
    });
    expect(screen.queryByText("重启前的回答内容")).not.toBeInTheDocument();
  });

  it("classifies backend gateway errors accurately and never shows 核查批次状态 on ordinary errors", async () => {
    const cases: Array<{
      raw: string;
      expectText: RegExp;
      expectSettings: boolean;
      expectReconcile: boolean;
    }> = [
      {
        raw: "capability_denied",
        expectText: /超出 Agent 授权能力范围/,
        expectSettings: false,
        expectReconcile: false,
      },
      {
        raw: "model_http_error: HTTP 401",
        expectText: /鉴权失败（HTTP 401）/,
        expectSettings: true,
        expectReconcile: false,
      },
      {
        raw: "model_http_error: HTTP 404",
        expectText: /HTTP 404/,
        expectSettings: true,
        expectReconcile: false,
      },
      {
        raw: "model_http_error: HTTP 429",
        expectText: /HTTP 429/,
        expectSettings: false,
        expectReconcile: false,
      },
      {
        raw: "model_output_limit",
        expectText: /输出超出安全上限/,
        expectSettings: false,
        expectReconcile: false,
      },
      {
        raw: "sse_parse_error",
        expectText: /流式响应格式异常/,
        expectSettings: true,
        expectReconcile: false,
      },
      {
        raw: "budget_exceeded",
        expectText: /调用预算上限/,
        expectSettings: false,
        expectReconcile: false,
      },
      {
        raw: "stale_revision",
        expectText: /已发生变更/,
        expectSettings: false,
        expectReconcile: false,
      },
      {
        raw: "model_response_blocked",
        expectText: /敏感信息保护拦截/,
        expectSettings: false,
        expectReconcile: false,
      },
      {
        raw: "model_config_error",
        expectText: /模型配置不完整或无效/,
        expectSettings: true,
        expectReconcile: false,
      },
      {
        raw: "invalid_model_request",
        expectText: /模型请求参数无效/,
        expectSettings: true,
        expectReconcile: false,
      },
      {
        raw: "model_delivery_unknown",
        expectText: /传输结果未知/,
        expectSettings: false,
        expectReconcile: false,
      },
    ];

    for (const tc of cases) {
      const res = classifyAgentError(new Error(tc.raw));
      expect(res.message).toMatch(tc.expectText);
      expect(res.showSettings).toBe(tc.expectSettings);
      expect(res.needsReconcile).toBe(tc.expectReconcile);
    }

    // Verify in rendered PersonalAgentDock: HTTP 401 shows 检查模型设置 + 重试, NO 核查批次状态
    const user = userEvent.setup();
    const { client } = createMockWorkspaceClient({
      modelStatus: READY_MODEL,
      onChat: async () => {
        throw new Error("model_http_error: HTTP 401");
      },
    });
    const onNavigate = vi.fn();
    render(
      <PersonalAgentDock
        workspace={client}
        status={READY_STATUS}
        modelStatus={READY_MODEL}
        contextSnapshot={null}
        entities={[]}
        onNavigate={onNavigate}
        onLocateSource={vi.fn()}
        onMutated={vi.fn()}
        onToast={vi.fn()}
      />,
    );

    const input = screen.getByLabelText("Personal Agent 指令输入");
    await user.type(input, "测试 401 报错{Enter}");
    await user.click(await screen.findByRole("button", { name: "确认授权并发送" }));

    expect(await screen.findByText(/鉴权失败（HTTP 401）/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "核查批次状态" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重试" })).toBeInTheDocument();
    const settingsBtn = screen.getByRole("button", { name: "检查模型设置" });
    await user.click(settingsBtn);
    expect(onNavigate).toHaveBeenCalledWith("system", "system-model");

    // Verify in rendered PersonalAgentDock: model_delivery_unknown also NEVER shows 核查批次状态
    vi.mocked(client.chat).mockRejectedValueOnce(new Error("model_delivery_unknown"));
    await user.type(input, "测试传输未知报错{Enter}");
    await user.click(await screen.findByRole("button", { name: "确认授权并发送" }));
    expect(await screen.findByText(/传输结果未知/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "核查批次状态" })).not.toBeInTheDocument();
  });

  it("mounts canvas selection onto the unified PersonalAgentDock without rendering a duplicate SelectionComposer", async () => {
    const user = userEvent.setup();
    window.location.hash = "#/canvas";
    const { client: desktopClient } = createStrictMockDesktopClient(READY_STATUS);
    const { client: workspaceClient } = createMockWorkspaceClient({
      modelStatus: READY_MODEL,
    });
    const { client: canvasClient } = createMockCanvasClient({
      agent: {
        state: "ready",
        provider: "openai-compatible",
        baseUrl: "https://api.deepseek.com/v1",
        model: "deepseek-chat",
        supportsVision: true,
      },
    });
    const { client: eventClient } = createMockEventClient();

    render(
      <App
        client={desktopClient}
        workspaceClient={workspaceClient}
        canvasClient={canvasClient}
        eventClient={eventClient}
        activePollMs={60_000}
        idlePollMs={60_000}
      />,
    );

    // Wait for canvas to load with 当前画布 context on the unified dock
    await waitFor(() => {
      expect(screen.queryByText(/附带：当前画布/)).toBeNull();
      expect(screen.getByRole("button", { name: "询问画布" })).toBeInTheDocument();
    });
    expect(screen.queryByRole("button", { name: "空白处自由提问" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("向 Agent 提问")).not.toBeInTheDocument();

    // Select the frame header button or quick-ask if available, or verify toolbar is present
    const toolbar = screen.getByRole("toolbar", { name: "画布工具栏" });
    expect(toolbar).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "快捷搜索 (⌘K)" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "发送对话" })).toBeInTheDocument();

    // Submit directly through unified dock
    const input = screen.getByLabelText("Personal Agent 指令输入");
    await user.click(screen.getByRole("button", { name: "询问画布" }));
    await user.type(input, "总结当前画布风险{Enter}");
    await user.click(await screen.findByRole("button", { name: "确认画布授权" }));

    await waitFor(() => {
      expect(canvasClient.ask).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByLabelText("向 Agent 提问")).not.toBeInTheDocument();
  });

  it("mounts canvas selection pill & scope strip on PersonalAgentDock and reconciles history when ClearChatHistory fails", async () => {
    const user = userEvent.setup();
    const { client } = createMockWorkspaceClient({
      modelStatus: READY_MODEL,
      chatHistory: {
        sessionId: "sess_keep_1",
        messages: [
          { id: "u_keep", sender: "user", text: "保留的提问", scopeLabel: "全局对话" },
          { id: "a_keep", sender: "assistant", text: "保留的回答", scopeLabel: "全局对话" },
        ],
      },
    });
    vi.mocked(client.clearChatHistory).mockRejectedValueOnce(new Error("revision_conflict"));

    const onClearSelection = vi.fn();
    const onSubmitPrompt = vi.fn(async () => ({
      status: "ok" as const,
      summary: "已在画布生成 1 条标注建议，请在画布中确认或撤销。",
    }));

    const { rerender } = render(
      <PersonalAgentDock
        workspace={client}
        status={READY_STATUS}
        modelStatus={READY_MODEL}
        contextSnapshot={null}
        entities={[]}
        canvasBridge={{
          canvasId: "c_1",
          canvasTitle: "复盘画布",
          selectionItems: [
            {
              frameId: "fr_1",
              frameKind: "frame",
              frameLabel: "Q4 复盘文档",
              selectedKeys: ["k_1"],
              preview: {
                hostEpoch: "ep_1",
                question: "",
                questionDigest: "qd",
                cropDigest: "cd",
                ticket: "tkt_1",
                state: "ready",
                message: "",
                model: "deepseek-chat",
                provider: "openai-compatible",
                baseUrl: "https://api.deepseek.com/v1",
                vision: true,
                candidates: [
                  {
                    elementKey: "k_1",
                    role: "paragraph",
                    excerpt: "关键风险：发布窗口调整至 12 月 20 日",
                    entityRef: { kind: "document", id: "doc_1", revision: 1 },
                    localBounds: { x: 16, y: 48, w: 280, h: 40 },
                    rects: [{ x: 16, y: 48, w: 280, h: 40 }],
                    z: 1,
                    clip: { x: 0, y: 0, w: 320, h: 200 },
                  },
                ],
                paths: [],
                crop: { x: 0, y: 0, w: 0, h: 0 },
                png: "",
              },
            },
          ],
          selectionNonce: 1,
          includeMargin: false,
          includeOverview: false,
          submitting: false,
          offline: false,
          errorText: null,
          onToggleMargin: vi.fn(),
          onToggleOverview: vi.fn(),
          onToggleCandidate: vi.fn(),
          onRemoveFrame: vi.fn(),
          onClearSelection,
          onAbort: vi.fn(),
          onOpenWidgetPrompt: vi.fn(),
          onSubmitPrompt,
        }}
        onNavigate={vi.fn()}
        onLocateSource={vi.fn()}
        onMutated={vi.fn()}
        onToast={vi.fn()}
      />,
    );

    // Selection pill and scope strip appear on unified dock with zero duplicate input
    expect(screen.getAllByText(/画布选区 · Q4 复盘文档/).length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByLabelText("向 Agent 提问")).not.toBeInTheDocument();

    const input = screen.getByLabelText("Personal Agent 指令输入");
    await user.type(input, "标出风险{Enter}");
    await user.click(await screen.findByRole("button", { name: "确认画布授权" }));
    await waitFor(() => expect(onSubmitPrompt).toHaveBeenCalledWith("标出风险", "annotate"));

    // Detach pill clears canvas selection
    await user.click(screen.getByRole("button", { name: "取消画布选区" }));
    expect(onClearSelection).toHaveBeenCalledTimes(1);

    rerender(
      <PersonalAgentDock
        workspace={client}
        status={READY_STATUS}
        modelStatus={READY_MODEL}
        contextSnapshot={null}
        entities={[]}
        canvasBridge={null}
        onNavigate={vi.fn()}
        onLocateSource={vi.fn()}
        onMutated={vi.fn()}
        onToast={vi.fn()}
      />,
    );

    // Open chat sheet and trigger failed clear -> reconciles instead of blindly clearing
    await user.click(input);
    expect(await screen.findByText("保留的回答")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "清空对话" }));
    await waitFor(() => expect(client.clearChatHistory).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(client.getChatHistory).toHaveBeenCalledTimes(2));
    expect(screen.getByText("保留的回答")).toBeInTheDocument();
  });

  it("merges delayed GetChatHistory with startup Q&A, persists both in order, and isolates late responses after ClearChatHistory", async () => {
    const user = userEvent.setup();
    let resolveHistory!: (h: {
      sessionId: string;
      messages: Array<{ id: string; sender: string; text: string; scopeLabel?: string }>;
    }) => void;
    const delayedHistory = new Promise<{
      sessionId: string;
      messages: Array<{ id: string; sender: string; text: string; scopeLabel?: string }>;
    }>((resolve) => {
      resolveHistory = resolve;
    });

    const { client } = createMockWorkspaceClient({
      modelStatus: READY_MODEL,
      chatHistory: {
        sessionId: "sess_delayed_1",
        messages: [{ id: "old_1", sender: "assistant", text: "启动前已存在的旧记录" }],
      },
      onChat: async (req) => ({
        text: `启动中回复：${req.question}`,
        evidence: { mode: "hybrid", citations: [], objects: [] },
        batch: null,
        truncated: false,
      }),
    });
    vi.mocked(client.getChatHistory).mockImplementationOnce(() => delayedHistory);

    render(
      <PersonalAgentDock
        workspace={client}
        status={READY_STATUS}
        modelStatus={READY_MODEL}
        contextSnapshot={null}
        entities={[]}
        onNavigate={vi.fn()}
        onLocateSource={vi.fn()}
        onMutated={vi.fn()}
        onToast={vi.fn()}
      />,
    );

    const input = screen.getByLabelText("Personal Agent 指令输入");
    await user.type(input, "启动中先发一条{Enter}");
    // A preview must bind the actual session, even during a delayed startup.
    expect(client.previewChat).not.toHaveBeenCalled();
    expect(client.chat).not.toHaveBeenCalled();
    expect(input).toHaveValue("启动中先发一条");
    resolveHistory({
      sessionId: "sess_delayed_1",
      messages: [{ id: "old_1", sender: "assistant", text: "启动前已存在的旧记录" }],
    });

    await user.click(await screen.findByRole("button", { name: "确认授权并发送" }));
    expect(await screen.findByText("启动中回复：启动中先发一条")).toBeInTheDocument();

    // Both old history and new Q&A must be visible, and both new messages persisted in order
    expect(await screen.findByText("启动前已存在的旧记录")).toBeInTheDocument();
    expect(screen.getByText("启动中先发一条")).toBeInTheDocument();
    expect(screen.getByText("启动中回复：启动中先发一条")).toBeInTheDocument();
    await waitFor(() => {
      expect(client.appendChatMessage).toHaveBeenCalledTimes(2);
    });
    expect(client.appendChatMessage).toHaveBeenNthCalledWith(
      1,
      "sess_delayed_1",
      expect.objectContaining({ sender: "user", text: "启动中先发一条" }),
    );
    expect(client.appendChatMessage).toHaveBeenNthCalledWith(
      2,
      "sess_delayed_1",
      expect.objectContaining({ sender: "assistant", text: "启动中回复：启动中先发一条" }),
    );

    // Late response after ClearChatHistory must be isolated
    let resolveLate!: (ans: {
      text: string;
      evidence: { mode: string; citations: never[]; objects: never[] };
      batch: null;
      truncated: false;
    }) => void;
    vi.mocked(client.chat).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLate = resolve;
        }),
    );
    await user.type(input, "清空前的在途请求{Enter}");
    await user.click(await screen.findByRole("button", {name:"确认授权并发送"}));
    await waitFor(() => expect(client.chat).toHaveBeenCalledTimes(2));
    await user.click(screen.getByRole("button", { name: "清空对话" }));
    await waitFor(() => expect(client.clearChatHistory).toHaveBeenCalledTimes(1));

    resolveLate({
      text: "绝不应泄漏到新会话的迟到回复",
      evidence: { mode: "hybrid", citations: [], objects: [] },
      batch: null,
      truncated: false,
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByText("绝不应泄漏到新会话的迟到回复")).not.toBeInTheDocument();
  });

  it("retries failed canvas prompts on the original canvas scope instead of falling back to global chat, and supports unselected widget generation from the unified dock", async () => {
    const user = userEvent.setup();
    window.location.hash = "#/canvas";
    const { client: desktopClient } = createStrictMockDesktopClient(READY_STATUS);
    const { client: workspaceClient } = createMockWorkspaceClient({
      modelStatus: READY_MODEL,
    });
    const { client: canvasClient } = createMockCanvasClient({
      agent: {
        state: "ready",
        provider: "openai-compatible",
        baseUrl: "https://api.deepseek.com/v1",
        model: "deepseek-chat",
        supportsVision: true,
      },
    });
    const { client: eventClient } = createMockEventClient();

    vi.mocked(canvasClient.ask).mockRejectedValueOnce(new Error("model_http_error: HTTP 401"));

    render(
      <App
        client={desktopClient}
        workspaceClient={workspaceClient}
        canvasClient={canvasClient}
        eventClient={eventClient}
        activePollMs={60_000}
        idlePollMs={60_000}
      />,
    );

    const input = await screen.findByLabelText("Personal Agent 指令输入");
    await waitFor(() => {
      expect(screen.queryByText(/附带：当前画布/)).toBeNull();
      expect(screen.getByRole("button", { name: "询问画布" })).toBeInTheDocument();
    });

    // 1. Canvas ask fails with 401 -> clicking 重试 must re-run canvas ask (NEVER workspace.chat)
    await user.click(screen.getByRole("button", { name: "询问画布" }));
    await user.type(input, "生成实时联动控件{Enter}");
    expect(canvasClient.prepare).not.toHaveBeenCalled();
    await user.keyboard("{Escape}");
    expect(input).toHaveValue("生成实时联动控件");
    await user.keyboard("{Enter}");
    await user.click(await screen.findByRole("button", { name: "确认画布授权" }));
    expect(await screen.findByText(/鉴权失败（HTTP 401）/)).toBeInTheDocument();
    expect(canvasClient.ask).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole("button", { name: "重试" }));
    await user.click(await screen.findByRole("button", { name: "确认画布授权" }));
    await waitFor(() => {
      expect(canvasClient.ask).toHaveBeenCalledTimes(2);
    });
    expect(workspaceClient.chat).not.toHaveBeenCalled();
    expect(screen.queryByText("确认向远端模型发送本次提问")).not.toBeInTheDocument();

    for (const [q] of vi.mocked(canvasClient.prepare).mock.calls) {
      expect(q.intent).toBe("annotate");
      expect(q.search).toBeUndefined();
    }
    // 2. Unselected canvas widget generation from unified dock calls prepare(intent: "widget")
    await user.click(screen.getByRole("button", { name: "询问画布" }));
    await user.type(input, "生成实时联动控件{Enter}");
    await user.click(await screen.findByRole("button", { name: "改为生成联动控件" }));
    await user.click(await screen.findByRole("button", { name: "确认画布授权" }));
    await waitFor(() => {
      expect(canvasClient.prepare).toHaveBeenCalledWith(
        expect.objectContaining({ intent: "widget", question: "生成实时联动控件" }),
      );
    });
    await waitFor(() => {
      expect(workspaceClient.appendChatMessage).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          sender: "assistant",
          text: expect.stringContaining("已生成实时联动控件预览"),
        }),
      );
    });
  });

  it("reports history read/write/clear-reconcile failures explicitly and supports retry recovery", async () => {
    const user = userEvent.setup();
    const { client } = createMockWorkspaceClient({
      modelStatus: READY_MODEL,
      chatHistory: {
        sessionId: "sess_err_1",
        messages: [{ id: "u_old", sender: "user", text: "恢复后的历史记录" }],
      },
    });
    vi.mocked(client.getChatHistory).mockRejectedValueOnce(new Error("sqlite_busy"));
    const onToast = vi.fn();

    render(
      <PersonalAgentDock
        workspace={client}
        status={READY_STATUS}
        modelStatus={READY_MODEL}
        contextSnapshot={null}
        entities={[]}
        onNavigate={vi.fn()}
        onLocateSource={vi.fn()}
        onMutated={vi.fn()}
        onToast={onToast}
      />,
    );

    // Initial read failure surfaces explicitly with 重试同步 button
    expect(await screen.findByText(/无法读取本地对话历史/)).toBeInTheDocument();
    expect(screen.queryByText(/sqlite_busy/)).toBeNull();
    await user.click(screen.getByRole("button", { name: "重试同步" }));
    await waitFor(() => {
      expect(screen.queryByText(/无法读取本地对话历史/)).not.toBeInTheDocument();
    });

    // Clear + fallback GetChatHistory both fail -> NEVER claims 已重新同步本地记录
    const input = screen.getByLabelText("Personal Agent 指令输入");
    await user.click(input);
    expect(await screen.findByText("恢复后的历史记录")).toBeInTheDocument();

    vi.mocked(client.clearChatHistory).mockRejectedValueOnce(new Error("disk_io_error"));
    vi.mocked(client.getChatHistory).mockRejectedValueOnce(new Error("disk_io_error"));
    await user.click(screen.getByRole("button", { name: "清空对话" }));

    const warning = "暂时无法确认对话是否已清空，请重试同步";
    expect(await screen.findByText(warning)).toBeInTheDocument();
    expect(screen.queryByText(/disk_io_error/)).toBeNull();
    expect(onToast).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "收起对话面板" }));
    expect(screen.getByText(warning)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "重试同步" }));
    expect(screen.queryByText(warning)).toBeNull();
  });

  it("blocks canvas retry when selection drifts (Region A -> Region B) or whole-canvas adds a selection, and allows retry when fingerprint is unchanged", async () => {
    const user = userEvent.setup();
    const { client } = createMockWorkspaceClient({ modelStatus: READY_MODEL });
    const onSubmitPrompt = vi.fn(async () => ({
      status: "error" as const,
      error: "model_http_error: HTTP 401",
    }));

    const makeBridge = (
      selectionNonce: number,
      selectionItems: Array<{
        frameId: string;
        frameKind: "frame";
        frameLabel: string;
        selectedKeys: string[];
        preview: {
          hostEpoch: string;
          question: string;
          questionDigest: string;
          cropDigest: string;
          ticket: string;
          state: string;
          message: string;
          model: string;
          provider: string;
          baseUrl: string;
          vision: boolean;
          candidates: Array<{
            elementKey: string;
            role: string;
            excerpt: string;
            entityRef: { kind: string; id: string; revision: number };
            localBounds: { x: number; y: number; w: number; h: number };
            rects: Array<{ x: number; y: number; w: number; h: number }>;
            z: number;
            clip: { x: number; y: number; w: number; h: number };
          }>;
          paths: never[];
          crop: { x: number; y: number; w: number; h: number };
          png: string;
        };
      }>,
    ) => ({
      canvasId: "c_fp",
      canvasTitle: "指纹校验画布",
      selectionItems,
      selectionNonce,
      includeMargin: false,
      includeOverview: false,
      submitting: false,
      offline: false,
      errorText: null,
      onToggleMargin: vi.fn(),
      onToggleOverview: vi.fn(),
      onToggleCandidate: vi.fn(),
      onRemoveFrame: vi.fn(),
      onClearSelection: vi.fn(),
      onAbort: vi.fn(),
      onOpenWidgetPrompt: vi.fn(),
      onSubmitPrompt,
    });

    const regionA = [
      {
        frameId: "fr_a",
        frameKind: "frame" as const,
        frameLabel: "甲区文档",
        selectedKeys: ["k_a"],
        preview: {
          hostEpoch: "ep_1",
          question: "",
          questionDigest: "qd_a",
          cropDigest: "cd_a",
          ticket: "tkt_a",
          state: "ready",
          message: "",
          model: "deepseek-chat",
          provider: "openai-compatible",
          baseUrl: "https://api.deepseek.com/v1",
          vision: true,
          candidates: [
            {
              elementKey: "k_a",
              role: "paragraph",
              excerpt: "甲区内容",
              entityRef: { kind: "document", id: "doc_a", revision: 1 },
              localBounds: { x: 0, y: 0, w: 100, h: 40 },
              rects: [{ x: 0, y: 0, w: 100, h: 40 }],
              z: 1,
              clip: { x: 0, y: 0, w: 100, h: 40 },
            },
          ],
          paths: [],
          crop: { x: 0, y: 0, w: 100, h: 40 },
          png: "",
        },
      },
    ];
    const regionB = [
      {
        ...regionA[0],
        frameId: "fr_b",
        frameLabel: "乙区文档",
        selectedKeys: ["k_b"],
      },
    ];

    const { rerender } = render(
      <PersonalAgentDock
        workspace={client}
        status={READY_STATUS}
        modelStatus={READY_MODEL}
        contextSnapshot={null}
        entities={[]}
        canvasBridge={makeBridge(1, regionA)}
        onNavigate={vi.fn()}
        onLocateSource={vi.fn()}
        onMutated={vi.fn()}
        onToast={vi.fn()}
      />,
    );

    const input = screen.getByLabelText("Personal Agent 指令输入");
    await user.type(input, "分析甲区{Enter}");
    await user.click(await screen.findByRole("button", { name: "确认画布授权" }));
    expect(await screen.findByText(/鉴权失败（HTTP 401）/)).toBeInTheDocument();
    expect(onSubmitPrompt).toHaveBeenCalledTimes(1);

    // 1. Switch selection from Region A -> Region B, then click 重试 -> MUST block
    rerender(
      <PersonalAgentDock
        workspace={client}
        status={READY_STATUS}
        modelStatus={READY_MODEL}
        contextSnapshot={null}
        entities={[]}
        canvasBridge={makeBridge(2, regionB)}
        onNavigate={vi.fn()}
        onLocateSource={vi.fn()}
        onMutated={vi.fn()}
        onToast={vi.fn()}
      />,
    );
    await user.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText(/原画布选区已变更/)).toBeInTheDocument();
    expect(onSubmitPrompt).toHaveBeenCalledTimes(1);

    // 2. Whole-canvas fails -> user adds a selection -> clicking 重试 MUST block
    rerender(
      <PersonalAgentDock
        workspace={client}
        status={READY_STATUS}
        modelStatus={READY_MODEL}
        contextSnapshot={null}
        entities={[]}
        canvasBridge={makeBridge(2, [])}
        onNavigate={vi.fn()}
        onLocateSource={vi.fn()}
        onMutated={vi.fn()}
        onToast={vi.fn()}
      />,
    );
    await user.click(screen.getByRole("button", { name: "询问画布" }));
    await user.type(input, "全画布分析{Enter}");
    await user.click(await screen.findByRole("button", { name: "确认画布授权" }));
    expect(await screen.findByText(/鉴权失败（HTTP 401）/)).toBeInTheDocument();
    expect(onSubmitPrompt).toHaveBeenCalledTimes(2);

    rerender(
      <PersonalAgentDock
        workspace={client}
        status={READY_STATUS}
        modelStatus={READY_MODEL}
        contextSnapshot={null}
        entities={[]}
        canvasBridge={makeBridge(3, regionA)}
        onNavigate={vi.fn()}
        onLocateSource={vi.fn()}
        onMutated={vi.fn()}
        onToast={vi.fn()}
      />,
    );
    await user.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText(/与原全画布范围不一致/)).toBeInTheDocument();
    expect(onSubmitPrompt).toHaveBeenCalledTimes(2);

    // 3. Same fingerprint unchanged -> retry succeeds
    await user.type(input, "同选区重试{Enter}");
    await user.click(await screen.findByRole("button", { name: "确认画布授权" }));
    expect(await screen.findByText(/鉴权失败（HTTP 401）/)).toBeInTheDocument();
    expect(onSubmitPrompt).toHaveBeenCalledTimes(3);
    await user.click(screen.getByRole("button", { name: "重试" }));
    await user.click(await screen.findByRole("button", { name: "确认画布授权" }));
    await waitFor(() => expect(onSubmitPrompt).toHaveBeenCalledTimes(4));
  });

  it("enforces strict FIFO head-of-line blocking on AppendChatMessage failure so assistant never overtakes user, then replays in exact order on retry sync", async () => {
    const user = userEvent.setup();
    const { client } = createMockWorkspaceClient({
      modelStatus: READY_MODEL,
      onChat: async (req) => ({
        text: `严格顺序回复：${req.question}`,
        evidence: { mode: "hybrid", citations: [], objects: [] },
        batch: null,
        truncated: false,
      }),
    });

    // Fail the very first AppendChatMessage (the user message)
    vi.mocked(client.appendChatMessage).mockRejectedValueOnce(new Error("sqlite_busy"));

    render(
      <PersonalAgentDock
        workspace={client}
        status={READY_STATUS}
        modelStatus={READY_MODEL}
        contextSnapshot={null}
        entities={[]}
        onNavigate={vi.fn()}
        onLocateSource={vi.fn()}
        onMutated={vi.fn()}
        onToast={vi.fn()}
      />,
    );

    const input = screen.getByLabelText("Personal Agent 指令输入");
    await user.type(input, "第一条用户提问{Enter}");
    await user.click(await screen.findByRole("button", { name: "确认授权并发送" }));
    expect(await screen.findByText("严格顺序回复：第一条用户提问")).toBeInTheDocument();

    // Head-of-line blocked: assistant message MUST NOT overtake the failed user message
    expect(await screen.findByText(/后续记录已暂停写入以保持顺序/)).toBeInTheDocument();
    expect(client.appendChatMessage).toHaveBeenCalledTimes(1);
    const beforeRetry = await client.getChatHistory();
    expect(beforeRetry.messages ?? []).toHaveLength(0);

    // Clicking 重试同步 replays strictly user -> assistant
    await user.click(screen.getByRole("button", { name: "重试同步" }));
    await waitFor(() => {
      expect(screen.queryByText(/后续记录已暂停写入以保持顺序/)).not.toBeInTheDocument();
    });
    const afterRetry = await client.getChatHistory();
    expect((afterRetry.messages ?? []).map((m) => `${m.sender}:${m.text}`)).toEqual([
      "user:第一条用户提问",
      "assistant:严格顺序回复：第一条用户提问",
    ]);
  });

  it("isolates late CancelChat(false) result when ClearChatHistory completes while CancelChat is in flight", async () => {
    const user = userEvent.setup();
    let resolveCancel!: (ok: boolean) => void;
    const { client } = createMockWorkspaceClient({
      modelStatus: READY_MODEL,
      onChat: () => new Promise(() => undefined),
    });
    vi.mocked(client.cancelChat).mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          resolveCancel = resolve;
        }),
    );

    render(
      <PersonalAgentDock
        workspace={client}
        status={READY_STATUS}
        modelStatus={READY_MODEL}
        contextSnapshot={null}
        entities={[]}
        onNavigate={vi.fn()}
        onLocateSource={vi.fn()}
        onMutated={vi.fn()}
        onToast={vi.fn()}
      />,
    );

    const input = screen.getByLabelText("Personal Agent 指令输入");
    await user.type(input, "取消后立刻清空的提问{Enter}");
    await user.click(await screen.findByRole("button", { name: "确认授权并发送" }));
    await waitFor(() => expect(client.chat).toHaveBeenCalledTimes(1));

    // Trigger CancelChat (stays pending)
    await user.click(screen.getByRole("button", { name: "停止本次回答" }));
    await waitFor(() => expect(client.cancelChat).toHaveBeenCalledTimes(1));

    // Clear chat history BEFORE CancelChat returns
    await user.click(screen.getByRole("button", { name: "清空对话" }));
    await waitFor(() => expect(client.clearChatHistory).toHaveBeenCalledTimes(1));

    // Now resolve late CancelChat(false) -> MUST NOT pollute new session
    resolveCancel(false);
    await new Promise((r) => setTimeout(r, 30));

    expect(screen.queryByText(/取消未确认/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "核查批次状态" })).not.toBeInTheDocument();
    const afterClear = await client.getChatHistory();
    expect(afterClear.messages ?? []).toHaveLength(0);
  });

  describe.each([
    { switched: true, offline: false },
    { switched: false, offline: false },
    { switched: true, offline: true },
    { switched: false, offline: true },
  ])("clear receipt lost (switched=$switched, reread fails=$offline)", ({ switched, offline }) => {
    it.each([false, true])("keeps failed writes with their session (late cancel=%s)", async (cancel) => {
      const user = userEvent.setup();
      const { client } = createMockWorkspaceClient({
        modelStatus: READY_MODEL,
        onChat: async (req) => ({
          text: `答：${req.question}`,
          evidence: { mode: "hybrid", citations: [], objects: [] },
          batch: null,
          truncated: false,
        }),
      });
      const clear = vi.mocked(client.clearChatHistory).getMockImplementation()!;
      const append = vi.mocked(client.appendChatMessage);
      const read = vi.mocked(client.getChatHistory);
      const original = (await read()).sessionId;
      append.mockRejectedValueOnce(new Error("busy"));
      vi.mocked(client.clearChatHistory).mockImplementationOnce(async (sid) => {
        if (switched) await clear(sid);
        if (offline) read.mockRejectedValueOnce(new Error("offline"));
        throw new Error("unknown");
      });
      let finishCancel!: (confirmed: boolean) => void;
      if (cancel) {
        vi.mocked(client.chat).mockImplementationOnce(() => new Promise(() => {}));
        vi.mocked(client.cancelChat).mockImplementationOnce(
          () => new Promise((resolve) => { finishCancel = resolve; }),
        );
      }

      render(
        <PersonalAgentDock
          workspace={client}
          status={READY_STATUS}
          modelStatus={READY_MODEL}
          contextSnapshot={null}
          entities={[]}
          onNavigate={vi.fn()}
          onLocateSource={vi.fn()}
          onMutated={vi.fn()}
          onToast={vi.fn()}
        />,
      );
      const input = screen.getByLabelText("Personal Agent 指令输入");
      const click = async (name: string) => user.click(await screen.findByRole("button", { name }));
      const visible = () => Array.from(
        document.querySelectorAll(".cd-dock-chat-user, .cd-dock-chat-card"),
        (node) => node.textContent,
      );
      await user.type(input, "原问题{Enter}");
      await click("确认授权并发送");
      if (cancel) await click("停止本次回答");
      else await screen.findByText("答：原问题");
      await click("清空对话");
      if (cancel) await act(async () => finishCancel(false));

      if (offline) {
        expect(visible()).toHaveLength(2);
        read.mockRejectedValueOnce(new Error("still offline"));
        await click("重试同步");
        expect(append).toHaveBeenCalledTimes(1);
        const reads = read.mock.calls.length;
        await click("重试同步");
        expect(read).toHaveBeenCalledTimes(reads + 1);
      } else if (!switched) {
        await click("重试同步");
      }

      const history = await read();
      expect(history.sessionId !== original).toBe(switched);
      expect(append.mock.calls.map(([sid]) => sid)).toEqual(
        switched ? [original] : [original, original, original],
      );
      if (switched) {
        expect(history.messages).toEqual([]);
        expect(visible()).toEqual([]);
        expect(screen.queryByText("核查批次状态")).toBeNull();
        expect(screen.queryByText("重试同步")).toBeNull();
        await user.type(input, "新问题{Enter}");
        await user.click(await screen.findByRole("button", { name: "确认授权并发送" }));
        await screen.findByText("答：新问题");
        expect(visible()).toEqual(["新问题", "答：新问题"]);
        expect(append.mock.calls.slice(1).map(([sid]) => sid)).toEqual([history.sessionId, history.sessionId]);
        expect((await read()).messages?.map((m) => m.text)).toEqual(visible());
      } else {
        const expected = ["原问题", cancel ? expect.stringContaining("取消未确认") : "答：原问题"];
        expect(visible()).toEqual(expected);
        expect(history.messages?.map((m) => m.text || m.statusNote)).toEqual(expected);
        expect(screen.queryAllByText("核查批次状态")).toHaveLength(cancel ? 1 : 0);
      }
    });
  });

  it("deduplicates a committed write after receipt loss and appends new turns behind the retry", async () => {
    const user = userEvent.setup();
    const { client } = createMockWorkspaceClient({
      modelStatus: READY_MODEL,
      onChat: async ({ question }) => ({
        text: `答：${question}`,
        evidence: { mode: "hybrid", citations: [], objects: [] },
        batch: null,
        truncated: false,
      }),
    });
    const append = vi.mocked(client.appendChatMessage);
    const write = append.getMockImplementation()!;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    append.mockImplementationOnce(async (sid, msg) => {
      await write(sid, msg);
      throw new Error("receipt lost");
    }).mockImplementationOnce(async (sid, msg) => {
      await gate;
      await write(sid, msg);
    });
    vi.mocked(client.clearChatHistory).mockRejectedValueOnce(new Error("rollback"));

    render(
      <PersonalAgentDock
        workspace={client}
        status={READY_STATUS}
        modelStatus={READY_MODEL}
        contextSnapshot={null}
        entities={[]}
        onNavigate={vi.fn()}
        onLocateSource={vi.fn()}
        onMutated={vi.fn()}
        onToast={vi.fn()}
      />,
    );
    const input = screen.getByLabelText("Personal Agent 指令输入");
    await user.type(input, "甲{Enter}");
    await user.click(await screen.findByRole("button", { name: "确认授权并发送" }));
    await screen.findByText("答：甲");
    await user.click(screen.getByRole("button", { name: "清空对话" }));
    await user.click(screen.getByRole("button", { name: "重试同步" }));
    await user.type(input, "乙{Enter}");
    await user.click(await screen.findByRole("button", { name: "确认授权并发送" }));
    await screen.findByText("答：乙");
    expect(append).toHaveBeenCalledTimes(2);
    await act(async () => release());
    const history = await client.getChatHistory();
    const expected = ["甲", "答：甲", "乙", "答：乙"];
    expect(append.mock.calls.map(([sid, msg]) => [sid, msg.text])).toEqual(
      expected.map((text) => [history.sessionId, text]),
    );
    expect(history.messages?.map((m) => m.text)).toEqual(expected);
    expect(Array.from(
      document.querySelectorAll(".cd-dock-chat-user, .cd-dock-chat-card"),
      (node) => node.textContent,
    )).toEqual(expected);
  });
});

describe("DEA-761 单轮授权与任务对账", () => {
  function setup() {
    const user = userEvent.setup();
    const { client, batches } = createMockWorkspaceClient({
      modelStatus: READY_MODEL,
      onChat: ({ question }) => ({
        text: "答：" + question,
        evidence: { mode: "keyword", citations: [], objects: [] },
        batch: null,
        truncated: false,
      }),
    });
    const props = {
      workspace: client,
      status: READY_STATUS,
      modelStatus: READY_MODEL,
      contextSnapshot: null,
      entities: [],
      onNavigate: vi.fn(),
      onLocateSource: vi.fn(),
      onMutated: vi.fn(),
    };
    const view = render(<PersonalAgentDock {...props} />);
    const input = screen.getByLabelText("Personal Agent 指令输入");
    const click = async (name: string) => user.click(await screen.findByRole("button", { name }));
    return { client, batches, user, input, click, view, props, chat: vi.mocked(client.chat) };
  }

  it("requires fresh consent for each question and invalidates a changed draft", async () => {
    const { user, input, click, chat } = setup();
    await user.type(input, "第一轮{Enter}");
    await click("确认授权并发送");
    await screen.findByText("答：第一轮");
    await user.type(input, "第二轮{Enter}");
    expect(chat).toHaveBeenCalledTimes(1);
    await screen.findByRole("button", { name: "确认授权并发送" });
    await user.type(input, "补充");
    expect(screen.queryByText("确认授权并发送")).toBeNull();
    expect(input).toHaveValue("第二轮补充");
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it.each(["重试", "回车"])(
    "checks the original task before %s and keeps one question after reload",
    async (action) => {
      const { user, input, click, chat, client, view, props } = setup();
      chat.mockRejectedValueOnce(Error("revision_conflict"));
      await user.type(input, "甲公司{Enter}");
      await click("确认授权并发送");
      await screen.findByText(/已发生变更/);
      expect(input).toHaveValue("甲公司");
      if (action === "重试") await click("重试");
      if (action === "回车") await user.type(input, "{Enter}");
      const task = chat.mock.calls[0][0].task;
      await waitFor(() => expect(client.batchesByTask).toHaveBeenCalledWith(task));
      expect(chat).toHaveBeenCalledTimes(1);
      await click("确认授权并发送");
      await screen.findByText("答：甲公司");
      expect(chat).toHaveBeenCalledTimes(2);
      expect(screen.getAllByText("甲公司")).toHaveLength(1);
      expect(screen.queryByText(/已发生变更/)).toBeNull();
      view.unmount();
      render(<PersonalAgentDock {...props} />);
      await user.click(screen.getByLabelText("Personal Agent 指令输入"));
      await screen.findByText("答：甲公司");
      expect(screen.getAllByText("甲公司")).toHaveLength(1);
      expect(screen.queryByText(/已发生变更/)).toBeNull();
    },
  );

  it("blocks blind resend on lookup failure or an existing proposal, including Enter", async () => {
    const { user, input, click, chat, client, batches } = setup();
    chat.mockRejectedValueOnce(Error("model_delivery_unknown"));
    await user.type(input, "补充记录{Enter}");
    await click("确认授权并发送");
    await screen.findByText(/传输结果未知/);
    vi.mocked(client.batchesByTask).mockRejectedValueOnce(Error("private-detail"));
    await user.type(input, "{Enter}");
    await screen.findByText(/核查批次失败/);
    expect(screen.queryByText(/private-detail/)).toBeNull();
    batches.push({
      task: chat.mock.calls[0][0].task,
      batchId: "found",
      rev: 1,
      state: "pending",
      digest: "one",
      items: [],
      skipped: [],
    });
    await click("重试");
    await screen.findByText(/已查到 1 个关联批次/);
    await user.type(input, "{Enter}");
    expect(screen.queryByText("确认授权并发送")).toBeNull();
    expect(chat).toHaveBeenCalledTimes(1);
    expect(screen.getAllByText("补充记录")).toHaveLength(1);
  });

  it.each(["running", "completed", "unknown"])(
    "checks %s before issuing a fresh task",
    async (state) => {
      const { user, input, click, chat, client } = setup();
      chat.mockRejectedValueOnce(Error("lost_receipt"));
      await user.type(input, "原话{Enter}");
      await click("确认授权并发送");
      await screen.findByText(/请求结果未知/);
      const first = chat.mock.calls[0][0];
      vi.mocked(client.chatStatus).mockResolvedValueOnce(state);
      await click("重试");
      expect(client.chatStatus).toHaveBeenCalledWith(first.task);
      expect(client.batchesByTask).toHaveBeenCalledWith(first.task);
      expect(chat).toHaveBeenCalledTimes(1);
      if (state === "unknown") {
        await screen.findByText(/上次请求可能已发送/);
        await click("确认授权并发送");
        await screen.findByText("答：原话");
        expect(chat.mock.calls[1][0].task).not.toBe(first.task);
        expect(chat.mock.calls[1][0].token).not.toBe(first.token);
      } else {
        await screen.findByText(state === "running" ? /仍在处理中/ : /本轮已完成/);
        expect(screen.queryByText("确认授权并发送")).toBeNull();
        expect(input).toHaveValue("原话");
      }
      expect(screen.getAllByText("原话")).toHaveLength(1);
    },
  );

  it.each([
    ["restricted", /授权不可用/],
    ["invalid_proposal", /建议格式有误/],
    ["clarification_required", /补充本人身份/],
  ] as const)("keeps the draft and never echoes internal fields for %s", async (error, message) => {
    const { user, input, click, chat } = setup();
    chat.mockRejectedValueOnce(Error(error + ": temporary_id"));
    await user.type(input, "保留草稿{Enter}");
    await click("确认授权并发送");
    await screen.findByText(message);
    expect(screen.queryByText(/temporary_id/)).toBeNull();
    expect(input).toHaveValue("保留草稿");
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it("recovers a user-only history row by task instead of resending", async () => {
    const { user, client, view, props, chat } = setup();
    view.unmount();
    const { sessionId } = await client.getChatHistory();
    await client.appendChatMessage(sessionId, {
      id: "u1",
      sender: "user",
      task: "chat_before",
      text: "恢复原话",
    });
    vi.mocked(client.chatStatus).mockResolvedValueOnce("completed");
    render(<PersonalAgentDock {...props} />);
    await user.type(screen.getByLabelText("Personal Agent 指令输入"), "恢复原话{Enter}");
    await screen.findByText(/本轮已完成/);
    expect(client.chatStatus).toHaveBeenCalledWith("chat_before");
    expect(screen.getAllByText("恢复原话")).toHaveLength(1);
    expect(chat).not.toHaveBeenCalled();
    expect(client.previewChat).not.toHaveBeenCalled();
  });
});
