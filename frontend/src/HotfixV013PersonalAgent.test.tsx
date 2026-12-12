import { render, screen, waitFor } from "@testing-library/react";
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

    const navLabels = ["收件箱", "工作事项", "组织与人", "文档", "画布", "设置", "工作台"];
    for (const label of navLabels) {
      await user.click(screen.getByRole("link", { name: label }));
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
        expectReconcile: true,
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
      expect(screen.getByText(/附带：当前画布/)).toBeInTheDocument();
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
    await user.type(input, "总结当前画布风险{Enter}");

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
    await waitFor(() => expect(onSubmitPrompt).toHaveBeenCalledWith("标出风险"));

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
});
