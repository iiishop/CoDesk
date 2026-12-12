import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Events } from "@wailsio/runtime";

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
import type { Status } from "../bindings/github.com/iiishop/CoDesk/internal/desktop/models";
import { App } from "./App";
import { TOAST_DURATION_MS, ToastStack, type ToastMessage } from "./components/ToastStack";
import type { DesktopClient } from "./services/desktopClient";
import { wailsEventClient } from "./services/eventClient";
import { createMockCanvasClient } from "./test/mockCanvasClient";
import { createMockEventClient } from "./test/mockEventClient";
import { createMockWorkspaceClient } from "./test/mockWorkspaceClient";
import { mapModelError } from "./views/ModelSettingsIsland";
import { buildNodeSteps } from "./views/SystemView";

function createStatus(overrides: Partial<Status> = {}): Status {
  return {
    version: "0.1.1",
    os: "windows",
    architecture: "amd64",
    sqliteHealthy: true,
    fts5Healthy: true,
    storageError: "",
    node: { state: "ready", path: "C:\\CoDesk\\node\\node.exe", version: "v24.24.0", source: "managed" },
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

function createDesktopClient(initial: Status) {
  let current = initial;
  const setSnapshot = (next: Status) => {
    current = next;
  };
  const client: DesktopClient = {
    getStatus: vi.fn(async () => current),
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
  return { client, setSnapshot };
}

beforeEach(() => {
  window.location.hash = "#/system";
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("DEA-727 v0.1.1 frontend hotfix regressions", () => {
  it("maps nodeInstall.failedPhase deterministically for steps 1-4 and marks only step 4 red on connecting failure", async () => {
    const step4Failed = createStatus({
      piState: "failed",
      piError: "context deadline exceeded",
      nodeInstall: {
        phase: "failed",
        failedPhase: "connecting",
        receivedBytes: 0,
        totalBytes: 0,
        message: "context deadline exceeded",
      },
    });

    expect(buildNodeSteps(step4Failed).map((s) => s.status)).toEqual([
      "done",
      "done",
      "done",
      "error",
    ]);

    expect(
      buildNodeSteps(
        createStatus({
          node: { state: "missing", path: "", version: "", source: "" },
          piState: "offline",
          nodeInstall: { phase: "failed", failedPhase: "downloading", receivedBytes: 0, totalBytes: 0, message: "net" },
        }),
      ).map((s) => s.status),
    ).toEqual(["error", "pending", "pending", "pending"]);

    expect(
      buildNodeSteps(
        createStatus({
          node: { state: "missing", path: "", version: "", source: "" },
          piState: "offline",
          nodeInstall: { phase: "failed", failedPhase: "verifying", receivedBytes: 0, totalBytes: 0, message: "sha" },
        }),
      ).map((s) => s.status),
    ).toEqual(["done", "error", "pending", "pending"]);

    expect(
      buildNodeSteps(
        createStatus({
          node: { state: "missing", path: "", version: "", source: "" },
          piState: "offline",
          nodeInstall: { phase: "failed", failedPhase: "extracting", receivedBytes: 0, totalBytes: 0, message: "zip" },
        }),
      ).map((s) => s.status),
    ).toEqual(["done", "done", "error", "pending"]);

    expect(
      buildNodeSteps(
        createStatus({
          piState: "offline",
          nodeInstall: { phase: "cancelled", failedPhase: "connecting", receivedBytes: 0, totalBytes: 0, message: "cancelled" },
        }),
      ).map((s) => s.status),
    ).toEqual(["done", "done", "done", "cancelled"]);

    const { client } = createDesktopClient(step4Failed);
    const { client: wsClient } = createMockWorkspaceClient();
    const { client: cvClient } = createMockCanvasClient();
    const { client: evClient } = createMockEventClient();

    const { container } = render(
      <App
        client={client}
        workspaceClient={wsClient}
        canvasClient={cvClient}
        eventClient={evClient}
        activePollMs={60_000}
        idlePollMs={60_000}
      />,
    );

    expect(await screen.findByText(/安装失败 — context deadline exceeded/)).toBeInTheDocument();
    const nodeSection = container.querySelector("#system-node");
    const stepEls = Array.from(nodeSection?.querySelectorAll(".cd-verify-step") ?? []);
    expect(stepEls).toHaveLength(4);
    expect(stepEls[0]).toHaveClass("cd-verify-step--done");
    expect(stepEls[1]).toHaveClass("cd-verify-step--done");
    expect(stepEls[2]).toHaveClass("cd-verify-step--done");
    expect(stepEls[3]).toHaveClass("cd-verify-step--error");
  });

  it("hides stale installation failure banner when both node and Pi are ready, and clears on refreshNode", async () => {
    const user = userEvent.setup();
    const staleDualReady = createStatus({
      node: { state: "ready", path: "C:\\CoDesk\\node\\node.exe", version: "v24.24.0", source: "managed" },
      piState: "ready",
      nodeInstall: {
        phase: "failed",
        failedPhase: "connecting",
        receivedBytes: 0,
        totalBytes: 0,
        message: "context deadline exceeded",
      },
    });

    const { client, setSnapshot } = createDesktopClient(staleDualReady);
    const { client: wsClient } = createMockWorkspaceClient();
    const { client: cvClient } = createMockCanvasClient();
    const { client: evClient } = createMockEventClient();

    const { unmount } = render(
      <App
        client={client}
        workspaceClient={wsClient}
        canvasClient={cvClient}
        eventClient={evClient}
        activePollMs={60_000}
        idlePollMs={60_000}
      />,
    );

    await screen.findByRole("heading", { name: "智能助理运行环境" });
    expect(screen.queryByText(/安装失败 — context deadline exceeded/)).not.toBeInTheDocument();
    unmount();

    // Now start in failed state, click 重新探测, and confirm recovery clears the error banner.
    setSnapshot(
      createStatus({
        node: { state: "ready", path: "C:\\CoDesk\\node\\node.exe", version: "v24.24.0", source: "managed" },
        piState: "failed",
        piError: "context deadline exceeded",
        nodeInstall: {
          phase: "failed",
          failedPhase: "connecting",
          receivedBytes: 0,
          totalBytes: 0,
          message: "context deadline exceeded",
        },
      }),
    );

    vi.mocked(client.refreshNode).mockImplementation(async () => {
      setSnapshot(
        createStatus({
          node: { state: "ready", path: "C:\\CoDesk\\node\\node.exe", version: "v24.24.0", source: "managed" },
          piState: "ready",
          piError: "",
          nodeInstall: { phase: "idle", receivedBytes: 0, totalBytes: 0, message: "" },
        }),
      );
    });

    render(
      <App
        client={client}
        workspaceClient={wsClient}
        canvasClient={cvClient}
        eventClient={evClient}
        activePollMs={60_000}
        idlePollMs={60_000}
      />,
    );

    expect(await screen.findByText(/安装失败 — context deadline exceeded/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "重新探测" }));
    await waitFor(() => {
      expect(screen.queryByText(/安装失败 — context deadline exceeded/)).not.toBeInTheDocument();
    });
  });

  it("subscribes to codesk:tray, fetches channels on initial subscribe, and updates tray state live on transitions", async () => {
    const mockEvents = createMockEventClient({
      channels: { tray: "unavailable", native: "off" },
    });
    const { client } = createDesktopClient(createStatus());
    const { client: wsClient } = createMockWorkspaceClient();
    const { client: cvClient } = createMockCanvasClient();

    render(
      <App
        client={client}
        workspaceClient={wsClient}
        canvasClient={cvClient}
        eventClient={mockEvents.client}
        activePollMs={60_000}
        idlePollMs={60_000}
      />,
    );

    expect(
      await screen.findByText(/当前环境不支持系统托盘/),
    ).toBeInTheDocument();
    const residentToggle = screen.getByLabelText("关闭主窗口时驻留系统托盘");
    expect(residentToggle).toBeDisabled();
    expect(mockEvents.client.channels).toHaveBeenCalled();

    // Transition: unavailable -> ready via payloadless codesk:tray event
    mockEvents.setChannelsState({ tray: "ready" });
    act(() => {
      mockEvents.emitTray();
    });

    await waitFor(() => {
      expect(screen.queryByText(/当前环境不支持系统托盘/)).not.toBeInTheDocument();
      expect(residentToggle).not.toBeDisabled();
    });

    // Transition: ready -> unavailable (lost) via codesk:tray event
    mockEvents.setChannelsState({ tray: "unavailable" });
    act(() => {
      mockEvents.emitTray();
    });

    await waitFor(() => {
      expect(screen.getByText(/当前环境不支持系统托盘/)).toBeInTheDocument();
      expect(residentToggle).toBeDisabled();
    });

    // Verify wailsEventClient registers & cleans up codesk:tray listener
    const offMock = vi.fn();
    vi.mocked(Events.On).mockImplementationOnce((_name, cb) => {
      cb({ name: "codesk:tray", data: null } as never);
      return offMock;
    });
    const onTray = vi.fn();
    const unsub = wailsEventClient.subscribe({ onTray });
    expect(Events.On).toHaveBeenCalledWith("codesk:tray", expect.any(Function));
    expect(onTray).toHaveBeenCalledTimes(1);
    unsub();
    expect(offMock).toHaveBeenCalledTimes(1);
  });

  it("maps model errors accurately without misclassifying 'API' as missing Pi runtime", () => {
    expect(
      mapModelError("model provider rejected the API key or permissions", "deepseek-chat"),
    ).toBe("API Key 无效或权限不足，请核对密钥后重试。");

    expect(
      mapModelError("HTTP 401: unauthorized", "deepseek-chat"),
    ).toBe("API Key 无效或权限不足，请核对密钥后重试。");

    expect(
      mapModelError("HTTP 403: forbidden", "deepseek-chat"),
    ).toBe("API Key 无效或权限不足，请核对密钥后重试。");

    expect(
      mapModelError("HTTP 404: model or API endpoint was not found", "deepseek-reasoner"),
    ).toBe("当前接口未找到模型「deepseek-reasoner」，请检查模型名称或服务地址。");

    expect(
      mapModelError("HTTP 429: model provider is rate limited or has insufficient quota", "deepseek-chat"),
    ).toBe("模型接口请求频率受限或额度不足，请稍后再试。");

    expect(
      mapModelError("API error: upstream 502", "deepseek-chat"),
    ).toBe("API error: upstream 502");

    expect(
      mapModelError("pi sidecar is not ready", "deepseek-chat"),
    ).toContain("尚未检测到可用的智能助理运行环境");

    expect(
      mapModelError("node.js runtime missing", "deepseek-chat"),
    ).toContain("尚未检测到可用的智能助理运行环境");
  });

  it("auto-dismisses all toast tones, pauses on hover, resumes on leave, supports manual close, and cleans up timers", () => {
    vi.useFakeTimers();
    const onDismiss = vi.fn();
    const okToast: ToastMessage = { id: "t-ok", title: "保存成功", tone: "ok" };
    const errToast: ToastMessage = {
      id: "t-err",
      title: "操作未完成",
      detail: "HTTP 403",
      tone: "error",
      persistent: true,
    };

    const { rerender, unmount } = render(
      <ToastStack toasts={[okToast, errToast]} onDismiss={onDismiss} />,
    );

    // Advance 3999ms -> neither dismissed
    act(() => {
      vi.advanceTimersByTime(TOAST_DURATION_MS.ok - 1);
    });
    expect(onDismiss).not.toHaveBeenCalled();

    // Advance 1ms -> okToast dismissed at 4000ms, errToast still alive
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(onDismiss).toHaveBeenCalledWith("t-ok");

    // Hover pauses errToast countdown (remaining 3000ms)
    const list = screen.getByLabelText("系统状态通知").querySelector(".cd-toast-list")!;
    fireEvent.mouseEnter(list);
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(onDismiss).toHaveBeenCalledTimes(1);

    // Mouse leave resumes remaining 3000ms
    fireEvent.mouseLeave(list);
    act(() => {
      vi.advanceTimersByTime(TOAST_DURATION_MS.error - TOAST_DURATION_MS.ok - 1);
    });
    expect(onDismiss).toHaveBeenCalledTimes(1);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(onDismiss).toHaveBeenCalledTimes(2);
    expect(onDismiss).toHaveBeenLastCalledWith("t-err");

    // Manual close button & replacement/unmount cleanup
    onDismiss.mockClear();
    const warnToast: ToastMessage = { id: "t-warn", title: "注意", tone: "warn" };
    rerender(<ToastStack toasts={[warnToast]} onDismiss={onDismiss} />);
    fireEvent.click(screen.getByRole("button", { name: "关闭通知" }));
    expect(onDismiss).toHaveBeenCalledWith("t-warn");

    // Unmount clears pending timer so onDismiss is never called afterwards
    onDismiss.mockClear();
    const freshToast: ToastMessage = { id: "t-fresh", title: "新提示", tone: "neutral" };
    rerender(<ToastStack toasts={[freshToast]} onDismiss={onDismiss} />);
    unmount();
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(onDismiss).not.toHaveBeenCalled();
  });
});
