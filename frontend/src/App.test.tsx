import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Status } from "../bindings/github.com/iiishop/CoDesk/internal/desktop/models";
import { isValidDownloadLanes, type DesktopClient } from "./services/desktopClient";
import { createMockCanvasClient } from "./test/mockCanvasClient";
import { createStrictMockDesktopClient } from "./test/mockDesktopClient";
import { createMockWorkspaceClient } from "./test/mockWorkspaceClient";
import { App } from "./App";

function createStatus(overrides: Partial<Status> = {}): Status {
  return {
    version: "0.1.0",
    os: "darwin",
    architecture: "arm64",
    sqliteHealthy: true,
    fts5Healthy: true,
    storageError: "",
    node: { state: "missing", path: "", version: "", source: "" },
    nodeInstall: { phase: "idle", receivedBytes: 0, totalBytes: 0, message: "" },
    piState: "offline",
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

function createMockClient(initial: Status) {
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
    setDownloadLanes: vi.fn(async (lanes: number) => {
      if (!isValidDownloadLanes(lanes)) {
        throw new Error("invalid download lanes");
      }
      current = { ...current, downloadLanes: lanes };
    }),
    setPreviewUpdates: vi.fn(async () => undefined),
  };
  return { client, setSnapshot };
}

beforeEach(() => {
  window.location.hash = "#/workspace";
});

describe("CoDesk v0.1 Workspace First shell", () => {
  it("boots offline without Node.js, calls MarkReady once, and navigates shell routes", async () => {
    const user = userEvent.setup();
    const { client } = createMockClient(createStatus());
    const { client: wsClient } = createMockWorkspaceClient();
    const { client: cvClient } = createMockCanvasClient();

    render(
      <App
        client={client}
        workspaceClient={wsClient}
        canvasClient={cvClient}
        activePollMs={60_000}
        idlePollMs={60_000}
      />,
    );

    expect(
      await screen.findByRole("heading", { name: "今日工作台" }),
    ).toBeInTheDocument();
    expect(client.markReady).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/v0\.1\.0/)).toBeInTheDocument();
    expect(screen.getByText(/macOS \/ arm64/)).toBeInTheDocument();
    expect(screen.getByText("本地数据：正常")).toBeInTheDocument();
    expect(screen.getByText("Agent：需安装组件")).toBeInTheDocument();
    expect(screen.queryByText(/外部连接：/)).not.toBeInTheDocument();

    await user.click(screen.getByRole("link", { name: /^画布/ }));
    expect(
      await screen.findByRole("heading", { name: "把资料摆到同一张桌面上", level: 2 }),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "档案库" }));
    await user.click(screen.getByRole("button", { name: "人物" }));
    expect(
      await screen.findByRole("heading", { name: "档案库暂无档案", level: 2 }),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("link", { name: /^文档/ }));
    expect(
      await screen.findByRole("heading", { name: "文档库还是空的", level: 2 }),
    ).toBeInTheDocument();

    expect(screen.queryByRole("link", { name: /深度研究/ })).not.toBeInTheDocument();
  });

  it("handles Node.js one-click install, progress, cancellation, inline manual path, error state, and copy button", async () => {
    const user = userEvent.setup();
    window.location.hash = "#/system";
    const { client, setSnapshot } = createMockClient(createStatus());

    vi.mocked(client.installNode).mockImplementation(async () => {
      setSnapshot(
        createStatus({
          nodeInstall: {
            phase: "downloading",
            receivedBytes: 5 * 1024 * 1024,
            totalBytes: 20 * 1024 * 1024,
            message: "下载 Node 24.24.0",
          },
        }),
      );
    });

    vi.mocked(client.cancelNodeInstall).mockImplementation(async () => {
      setSnapshot(
        createStatus({
          nodeInstall: {
            phase: "cancelled",
            receivedBytes: 0,
            totalBytes: 0,
            message: "用户取消了下载",
          },
        }),
      );
    });

    vi.mocked(client.setNodePath).mockImplementation(async (path: string) => {
      if (path === "relative/node") {
        throw new Error("enter an absolute Node executable path");
      }
      setSnapshot(
        createStatus({
          node: path
            ? { state: "ready", path, version: "v24.24.0", source: "manual" }
            : { state: "missing", path: "", version: "", source: "" },
        }),
      );
    });

    render(<App client={client} activePollMs={60_000} idlePollMs={60_000} />);

    await screen.findByRole("heading", { name: "智能助理运行环境" });

    await user.click(
      screen.getByRole("button", { name: "一键安装 Node.js" }),
    );
    expect(
      await screen.findByRole("progressbar", { name: "Node.js 下载进度" }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("25%")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "取消下载" }));
    expect(await screen.findByText(/已取消 — 用户取消了下载/)).toBeInTheDocument();

    const toggleBtn = screen.getByRole("button", { name: "手动指定路径" });
    expect(toggleBtn).toHaveAttribute("aria-expanded", "false");
    await user.click(toggleBtn);
    expect(toggleBtn).toHaveAttribute("aria-expanded", "true");

    const input = screen.getByLabelText("手动指定 Node.js 可执行文件绝对路径");
    await user.type(input, "relative/node");
    await user.click(screen.getByRole("button", { name: "保存路径" }));
    expect(
      await screen.findAllByText(/enter an absolute Node executable path/),
    ).not.toHaveLength(0);
    expect(input).toHaveClass("is-error");

    await user.clear(input);
    expect(input).not.toHaveClass("is-error");

    await user.type(input, "/usr/local/bin/node");
    await user.click(screen.getByRole("button", { name: "保存路径" }));
    expect(await screen.findByText("手动指定")).toBeInTheDocument();
    expect(screen.getByText("/usr/local/bin/node")).toBeInTheDocument();

    const copyBtn = screen.getByRole("button", { name: "复制 Node.js 路径" });
    await user.click(copyBtn);
    await user.click(copyBtn);
    expect(screen.getByText("已复制")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "恢复自动探测" }));
    expect(client.setNodePath).toHaveBeenLastCalledWith("");
  });

  it("displays Pi sidecar heartbeat state, errors, and triggers heartbeat reconnect", async () => {
    const user = userEvent.setup();
    window.location.hash = "#/system";
    const { client, setSnapshot } = createMockClient(
      createStatus({
        node: {
          state: "ready",
          path: "/usr/local/bin/node",
          version: "v24.24.0",
          source: "path",
        },
        piState: "failed",
        piError: "ping timeout",
      }),
    );

    vi.mocked(client.refreshNode).mockImplementation(async () => {
      setSnapshot(
        createStatus({
          node: {
            state: "ready",
            path: "/usr/local/bin/node",
            version: "v24.24.0",
            source: "path",
          },
          piState: "ready",
          piError: "",
        }),
      );
    });

    render(<App client={client} activePollMs={60_000} idlePollMs={60_000} />);

    expect(
      await screen.findByText(/智能助理本地服务异常：ping timeout/),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "检测心跳并重连" }));
    expect(client.refreshNode).toHaveBeenCalledTimes(1);
    expect(
      (await screen.findAllByText("在线（心跳正常）")).length,
    ).toBeGreaterThanOrEqual(1);
  });

  it("walks the full in-app update state machine, inline confirm card (Escape & confirm), and preview toggle", async ({ onTestFinished }) => {
    // jsdom lacks scrolling. Exercise the delayed effect before pressing Escape.
    const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
    const scroll = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scroll });
    onTestFinished(() => {
      if (original) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", original);
      else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
    });
    const user = userEvent.setup();
    window.location.hash = "#/system";
    const release = {
      version: "0.2.0",
      tag: "v0.2.0",
      notes: "1. 新增工作台路由\n2. 修复校验回滚",
      page: "https://github.com/iiishop/CoDesk/releases/tag/v0.2.0",
      prerelease: false,
      asset: "CoDesk-0.2.0-macos-arm64.zip",
      bytes: 12 * 1024 * 1024,
    };

    const { client, setSnapshot } = createMockClient(
      createStatus({
        lastInstall: "failed: checksum mismatch",
      }),
    );

    vi.mocked(client.setPreviewUpdates).mockImplementation(async (enabled) => {
      setSnapshot(
        createStatus({
          previewUpdates: enabled,
          lastInstall: "failed: checksum mismatch",
        }),
      );
    });

    vi.mocked(client.checkUpdate).mockImplementation(async () => {
      setSnapshot(
        createStatus({
          previewUpdates: true,
          update: {
            phase: "available",
            release,
            receivedBytes: 0,
            totalBytes: release.bytes,
            message: "",
          },
        }),
      );
    });

    let downloadAttempt = 0;
    vi.mocked(client.downloadUpdate).mockImplementation(async () => {
      downloadAttempt += 1;
      if (downloadAttempt === 1) {
        setSnapshot(
          createStatus({
            previewUpdates: true,
            update: {
              phase: "downloading",
              release,
              receivedBytes: 6 * 1024 * 1024,
              totalBytes: release.bytes,
              message: "",
            },
          }),
        );
        return;
      }
      setSnapshot(
        createStatus({
          previewUpdates: true,
          update: {
            phase: "ready",
            release,
            receivedBytes: release.bytes,
            totalBytes: release.bytes,
            message: "",
          },
        }),
      );
    });

    vi.mocked(client.cancelUpdate).mockImplementation(async () => {
      setSnapshot(
        createStatus({
          previewUpdates: true,
          update: {
            phase: "cancelled",
            release,
            receivedBytes: 0,
            totalBytes: release.bytes,
            message: "下载已取消",
          },
        }),
      );
    });

    vi.mocked(client.installUpdate).mockImplementation(async () => {
      setSnapshot(
        createStatus({
          previewUpdates: true,
          update: {
            phase: "installing",
            release,
            receivedBytes: release.bytes,
            totalBytes: release.bytes,
            message: "",
          },
        }),
      );
    });

    render(<App client={client} activePollMs={60_000} idlePollMs={60_000} />);

    expect(
      await screen.findByText(/上次更新失败：checksum mismatch/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/自动回滚/)).not.toBeInTheDocument();

    const previewCheckbox = screen.getByRole("checkbox", {
      name: /接收预发行版本/,
    });
    expect(previewCheckbox).not.toBeChecked();
    await user.click(previewCheckbox);
    expect(client.setPreviewUpdates).toHaveBeenCalledWith(true);

    await user.click(screen.getByRole("button", { name: "检查更新" }));
    expect(await screen.findByText("v0.2.0")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "检查更新" }),
    ).not.toHaveClass("cd-btn--primary");
    expect(screen.getByText(/新增工作台路由/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "下载更新" }));
    expect(
      await screen.findByRole("progressbar", { name: "应用更新下载进度" }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("50%")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "取消更新" }));
    expect(await screen.findByText(/已取消 — 下载已取消/)).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "重启并安装" }),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "重新下载更新" }));
    const restartBtn = await screen.findByRole("button", {
      name: "重启并安装",
    });

    await user.click(restartBtn);
    expect(
      screen.getByRole("region", { name: "安全重启确认" }),
    ).toBeInTheDocument();

    await waitFor(() => expect(scroll).toHaveBeenCalledWith({ behavior: "smooth", block: "nearest" }));
    // Escape closes inline confirm card cleanly
    await user.keyboard("{Escape}");
    expect(
      screen.queryByRole("region", { name: "安全重启确认" }),
    ).not.toBeInTheDocument();

    // Re-open and confirm restart & install
    await user.click(screen.getByRole("button", { name: "重启并安装" }));
    await user.click(screen.getByRole("button", { name: "确认重启并安装" }));
    await waitFor(() => {
      expect(client.installUpdate).toHaveBeenCalledTimes(1);
    });
    expect(
      await screen.findByText(/正在移交外置更新进程并重启 CoDesk/),
    ).toBeInTheDocument();
  });

  it("covers verifying, failed, cancelled, current update phases and installed receipt", async () => {
    const user = userEvent.setup();
    window.location.hash = "#/system";
    const release = {
      version: "0.2.0",
      tag: "v0.2.0",
      notes: "Security patch",
      page: "",
      prerelease: true,
      asset: "CoDesk-0.2.0-windows-x64.zip",
      bytes: 8 * 1024 * 1024,
    };

    const { client, setSnapshot } = createMockClient(
      createStatus({
        os: "windows",
        architecture: "amd64",
        lastInstall: "installed",
        update: {
          phase: "verifying",
          release,
          receivedBytes: release.bytes,
          totalBytes: release.bytes,
          message: "",
        },
      }),
    );

    vi.mocked(client.cancelUpdate).mockImplementation(async () => {
      setSnapshot(
        createStatus({
          os: "windows",
          architecture: "amd64",
          lastInstall: "installed",
          update: {
            phase: "cancelled",
            release,
            receivedBytes: 0,
            totalBytes: release.bytes,
            message: "校验已取消",
          },
        }),
      );
    });

    vi.mocked(client.downloadUpdate).mockImplementation(async () => {
      setSnapshot(
        createStatus({
          os: "windows",
          architecture: "amd64",
          update: {
            phase: "failed",
            release,
            receivedBytes: 0,
            totalBytes: release.bytes,
            message: "SHA256SUMS mismatch",
          },
        }),
      );
    });

    vi.mocked(client.checkUpdate).mockImplementation(async () => {
      setSnapshot(
        createStatus({
          os: "windows",
          architecture: "amd64",
          update: {
            phase: "current",
            release: null,
            receivedBytes: 0,
            totalBytes: 0,
            message: "",
          },
        }),
      );
    });

    render(<App client={client} activePollMs={60_000} idlePollMs={60_000} />);

    expect(
      await screen.findByText(/上一次应用更新已完成安装并顺利启动/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/比对官方 SHA256SUMS 摘要与包体大小/),
    ).toBeInTheDocument();
    expect(screen.getByText("预发行版")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "取消更新" }));
    expect(await screen.findByText(/已取消 — 校验已取消/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "重新下载更新" }));
    expect(
      await screen.findByText(/更新失败 — SHA256SUMS mismatch/),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "检查更新" }));
    expect(await screen.findByText("已是最新版本")).toBeInTheDocument();
    expect(screen.queryByText(/当前阶段：/)).not.toBeInTheDocument();
  });

  it("renders installing, rolled_back, and recovery_required lastInstall contract states", async () => {
    window.location.hash = "#/system";
    const { client: installingClient } = createMockClient(
      createStatus({ lastInstall: "installing" }),
    );
    const { unmount } = render(
      <App client={installingClient} activePollMs={60_000} idlePollMs={60_000} />,
    );
    expect(
      await screen.findByText(/上次更新已开始安装，尚未记录终态/),
    ).toBeInTheDocument();
    unmount();

    const { client: rolledBackClient } = createMockClient(
      createStatus({
        lastInstall: "rolled_back: ready timeout: restored app",
      }),
    );
    const { unmount: unmountRolledBack } = render(
      <App client={rolledBackClient} activePollMs={60_000} idlePollMs={60_000} />,
    );
    expect(
      await screen.findByText(
        /上次更新未完成，原应用与本地数据已恢复：ready timeout: restored app/,
      ),
    ).toBeInTheDocument();
    unmountRolledBack();

    const { client: recoveryClient } = createMockClient(
      createStatus({
        lastInstall:
          "recovery_required: keep /tmp/CoDesk.codesk-backup\nand /tmp/workspace.sqlite.pre-update",
      }),
    );
    render(
      <App client={recoveryClient} activePollMs={60_000} idlePollMs={60_000} />,
    );
    expect(
      await screen.findByText(/上次更新中断，需要人工检查恢复副本或残留文件/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/\/tmp\/CoDesk\.codesk-backup/),
    ).toBeInTheDocument();
  });

  it("renders download concurrency lanes segmented control and persists valid selections", async () => {
    const user = userEvent.setup();
    window.location.hash = "#/system";
    const { client } = createStrictMockDesktopClient(createStatus());

    render(<App client={client} activePollMs={60_000} idlePollMs={60_000} />);

    const group = await screen.findByRole("group", { name: "下载并发线程" });
    const btn1 = within(group).getByRole("button", { name: "1" });
    const btn2 = within(group).getByRole("button", { name: "2" });
    const btn4 = within(group).getByRole("button", { name: "4" });
    const btn8 = within(group).getByRole("button", { name: "8（默认）" });
    const btn16 = within(group).getByRole("button", { name: "16" });

    expect(btn8).toHaveAttribute("aria-pressed", "true");
    expect(btn16).toHaveAttribute("aria-pressed", "false");
    expect(btn1).toHaveAttribute("aria-pressed", "false");

    await user.click(btn16);
    await waitFor(() => {
      expect(client.setDownloadLanes).toHaveBeenCalledWith(16);
      expect(btn16).toHaveAttribute("aria-pressed", "true");
    });
    expect(btn8).toHaveAttribute("aria-pressed", "false");

    await user.click(btn2);
    await waitFor(() => {
      expect(client.setDownloadLanes).toHaveBeenCalledWith(2);
      expect(btn2).toHaveAttribute("aria-pressed", "true");
    });
    expect(btn4).toHaveAttribute("aria-pressed", "false");
  });

  it("rejects invalid download lanes in strict mock matching Go service contract", async () => {
    const { client, getSnapshot } = createStrictMockDesktopClient(
      createStatus({ downloadLanes: 8 }),
    );

    for (const invalid of [0, 3, 32, -1, 1.5, Number.NaN]) {
      await expect(client.setDownloadLanes(invalid)).rejects.toThrow(
        "invalid download lanes",
      );
      expect(getSnapshot().downloadLanes).toBe(8);
    }

    for (const valid of [1, 2, 4, 8, 16]) {
      await expect(client.setDownloadLanes(valid)).resolves.toBeUndefined();
      expect(getSnapshot().downloadLanes).toBe(valid);
    }
  });

  it("prevents stale poll snapshot from reverting a newly saved downloadLanes value", async () => {
    const user = userEvent.setup();
    window.location.hash = "#/system";
    const { client, getSnapshot } = createStrictMockDesktopClient(
      createStatus({ downloadLanes: 8 }),
    );

    render(<App client={client} activePollMs={60_000} idlePollMs={60_000} />);

    const group = await screen.findByRole("group", { name: "下载并发线程" });
    expect(
      within(group).getByRole("button", { name: "8（默认）" }),
    ).toHaveAttribute("aria-pressed", "true");

    // Start a slow refresh snapshot carrying stale downloadLanes=8
    let releaseStalePoll!: (value: Status) => void;
    const stalePollPromise = new Promise<Status>((resolve) => {
      releaseStalePoll = resolve;
    });
    vi.mocked(client.getStatus).mockImplementationOnce(() => stalePollPromise);

    // Trigger manual refresh (starts slow getStatus)
    await user.click(screen.getByRole("button", { name: "刷新状态" }));

    // While slow poll is in flight, switch download lanes to 16
    const btn16 = within(group).getByRole("button", { name: "16" });
    await user.click(btn16);

    await waitFor(() => {
      expect(getSnapshot().downloadLanes).toBe(16);
      expect(btn16).toHaveAttribute("aria-pressed", "true");
    });

    // Now resolve the stale poll with downloadLanes=8 -> must be discarded
    await act(async () => {
      releaseStalePoll(createStatus({ downloadLanes: 8 }));
      await stalePollPromise;
    });

    expect(btn16).toHaveAttribute("aria-pressed", "true");
    expect(
      within(group).getByRole("button", { name: "8（默认）" }),
    ).toHaveAttribute("aria-pressed", "false");
  });

  it("serializes rapid downloadLanes switches and ignores superseded failure", async () => {
    const user = userEvent.setup();
    window.location.hash = "#/system";
    const { client, setSnapshot, getSnapshot } = createStrictMockDesktopClient(
      createStatus({ downloadLanes: 8 }),
    );

    let rejectFirst!: (reason?: unknown) => void;
    vi.mocked(client.setDownloadLanes)
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectFirst = reject;
          }),
      )
      .mockImplementationOnce(async (lanes: number) => {
        setSnapshot({ ...getSnapshot(), downloadLanes: lanes });
      });

    render(<App client={client} activePollMs={60_000} idlePollMs={60_000} />);

    const group = await screen.findByRole("group", { name: "下载并发线程" });
    const btn16 = within(group).getByRole("button", { name: "16" });
    const btn4 = within(group).getByRole("button", { name: "4" });

    // Rapidly click 16 then 4 while 16 is still pending
    await user.click(btn16);
    await user.click(btn4);

    // Only the first write is dispatched until it finishes
    expect(client.setDownloadLanes).toHaveBeenCalledTimes(1);
    expect(client.setDownloadLanes).toHaveBeenNthCalledWith(1, 16);

    // First write fails; queued second write (4) should run and win cleanly
    await act(async () => {
      rejectFirst(new Error("transient sqlite busy"));
    });

    await waitFor(() => {
      expect(client.setDownloadLanes).toHaveBeenCalledTimes(2);
      expect(client.setDownloadLanes).toHaveBeenNthCalledWith(2, 4);
      expect(btn4).toHaveAttribute("aria-pressed", "true");
    });

    expect(screen.queryByText(/transient sqlite busy/)).not.toBeInTheDocument();
  });

  it("reverts selection and shows inline error when SetDownloadLanes fails", async () => {
    const user = userEvent.setup();
    window.location.hash = "#/system";
    const { client } = createStrictMockDesktopClient(
      createStatus({ downloadLanes: 8 }),
    );
    vi.mocked(client.setDownloadLanes).mockRejectedValueOnce(
      new Error("update settings are unavailable"),
    );

    render(<App client={client} activePollMs={60_000} idlePollMs={60_000} />);

    const group = await screen.findByRole("group", { name: "下载并发线程" });
    const btn8 = within(group).getByRole("button", { name: "8（默认）" });
    const btn16 = within(group).getByRole("button", { name: "16" });

    await user.click(btn16);

    expect(
      await screen.findByText(/下载并发线程保存失败：update settings are unavailable/),
    ).toBeInTheDocument();
    expect(btn8).toHaveAttribute("aria-pressed", "true");
    expect(btn16).toHaveAttribute("aria-pressed", "false");
  });

  it("keeps Node install progress and cancel button visible while InstallNode is in flight", async () => {
    const user = userEvent.setup();
    window.location.hash = "#/system";
    const { client, setSnapshot, getSnapshot } = createStrictMockDesktopClient(
      createStatus({
        node: { state: "missing", path: "", version: "", source: "" },
      }),
    );

    let finishInstall!: () => void;
    vi.mocked(client.installNode).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishInstall = resolve;
          setSnapshot({
            ...getSnapshot(),
            nodeInstall: {
              phase: "downloading",
              receivedBytes: 3 * 1024 * 1024,
              totalBytes: 12 * 1024 * 1024,
              message: "downloading node",
            },
          });
        }),
    );

    render(<App client={client} activePollMs={25} idlePollMs={25} />);

    const installBtn = await screen.findByRole("button", {
      name: "一键安装 Node.js",
    });
    await user.click(installBtn);

    // Wait across multiple live GetStatus polls while InstallNode remains in flight
    expect(
      await screen.findByRole("progressbar", { name: "Node.js 下载进度" }),
    ).toBeInTheDocument();
    const cancelBtn = screen.getByRole("button", { name: "取消下载" });
    expect(cancelBtn).toBeInTheDocument();
    await user.click(cancelBtn);
    expect(client.cancelNodeInstall).toHaveBeenCalledTimes(1);

    await act(async () => {
      setSnapshot({
        ...getSnapshot(),
        nodeInstall: {
          phase: "cancelled",
          receivedBytes: 0,
          totalBytes: 12 * 1024 * 1024,
          message: "cancelled",
        },
      });
      finishInstall();
    });
  });

  it("keeps update download progress and cancel button visible while DownloadUpdate is in flight", async () => {
    const user = userEvent.setup();
    window.location.hash = "#/system";
    const release = {
      version: "0.1.2",
      tag: "v0.1.2",
      notes: "multithread download",
      page: "https://github.com/iiishop/CoDesk/releases/tag/v0.1.2",
      prerelease: false,
      asset: "CoDesk-0.1.2-macos-arm64.zip",
      bytes: 12 * 1024 * 1024,
    };
    const { client, setSnapshot, getSnapshot } = createStrictMockDesktopClient(
      createStatus({
        update: {
          phase: "available",
          release,
          receivedBytes: 0,
          totalBytes: release.bytes,
          message: "",
        },
      }),
    );

    let finishDownload!: () => void;
    vi.mocked(client.downloadUpdate).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishDownload = resolve;
          setSnapshot({
            ...getSnapshot(),
            update: {
              phase: "downloading",
              release,
              receivedBytes: 3 * 1024 * 1024,
              totalBytes: release.bytes,
              message: "downloading update",
            },
          });
        }),
    );

    render(<App client={client} activePollMs={25} idlePollMs={25} />);

    const downloadBtn = await screen.findByRole("button", { name: "下载更新" });
    await user.click(downloadBtn);

    expect(
      await screen.findByRole("progressbar", { name: "应用更新下载进度" }),
    ).toBeInTheDocument();
    const cancelBtn = screen.getByRole("button", { name: "取消更新" });
    expect(cancelBtn).toBeInTheDocument();
    await user.click(cancelBtn);
    expect(client.cancelUpdate).toHaveBeenCalledTimes(1);

    await act(async () => {
      setSnapshot({
        ...getSnapshot(),
        update: {
          phase: "cancelled",
          release,
          receivedBytes: 0,
          totalBytes: release.bytes,
          message: "cancelled",
        },
      });
      finishDownload();
    });
  });

  it("retains saved lanes during in-flight Node install across subsequent status polls", async () => {
    const user = userEvent.setup();
    window.location.hash = "#/system";
    const { client, setSnapshot, getSnapshot } = createStrictMockDesktopClient(
      createStatus({
        downloadLanes: 8,
        node: { state: "missing", path: "", version: "", source: "" },
      }),
    );

    let finishInstall!: () => void;
    vi.mocked(client.installNode).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishInstall = resolve;
          setSnapshot({
            ...getSnapshot(),
            nodeInstall: {
              phase: "downloading",
              receivedBytes: 3 * 1024 * 1024,
              totalBytes: 12 * 1024 * 1024,
              message: "downloading node",
            },
          });
        }),
    );

    render(<App client={client} activePollMs={25} idlePollMs={25} />);

    await user.click(
      await screen.findByRole("button", { name: "一键安装 Node.js" }),
    );
    expect(
      await screen.findByRole("progressbar", { name: "Node.js 下载进度" }),
    ).toBeInTheDocument();

    // Switch download lanes to 16 while InstallNode is still in flight
    const group = screen.getByRole("group", { name: "下载并发线程" });
    const btn16 = within(group).getByRole("button", { name: "16" });
    const btn8 = within(group).getByRole("button", { name: "8（默认）" });
    await user.click(btn16);

    await waitFor(() => {
      expect(getSnapshot().downloadLanes).toBe(16);
      expect(btn16).toHaveAttribute("aria-pressed", "true");
    });

    // Wait for at least two more GetStatus polls while InstallNode is still running
    const callsAfterSave = vi.mocked(client.getStatus).mock.calls.length;
    await waitFor(() => {
      expect(vi.mocked(client.getStatus).mock.calls.length).toBeGreaterThanOrEqual(
        callsAfterSave + 2,
      );
    });

    expect(btn16).toHaveAttribute("aria-pressed", "true");
    expect(btn8).toHaveAttribute("aria-pressed", "false");

    await act(async () => {
      finishInstall();
    });
  });

  it("keeps live update during Node reconnect when checking updates while SetNodePath is in flight", async () => {
    const user = userEvent.setup();
    window.location.hash = "#/system";
    const { client, setSnapshot, getSnapshot } = createStrictMockDesktopClient(
      createStatus({
        node: { state: "missing", path: "", version: "", source: "" },
        piState: "offline",
      }),
    );

    let finishSetNodePath!: () => void;
    vi.mocked(client.setNodePath).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishSetNodePath = resolve;
          setSnapshot({
            ...getSnapshot(),
            node: {
              state: "ready",
              path: "/usr/local/bin/node",
              version: "v24.24.0",
              source: "manual",
            },
            piState: "starting",
          });
        }),
    );

    let finishCheck!: () => void;
    vi.mocked(client.checkUpdate).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishCheck = resolve;
          setSnapshot({
            ...getSnapshot(),
            update: {
              phase: "checking",
              release: null,
              receivedBytes: 0,
              totalBytes: 0,
              message: "checking releases",
            },
          });
        }),
    );

    render(<App client={client} activePollMs={25} idlePollMs={25} />);

    // Open manual node path form and save a valid absolute path (stays in flight during Pi handshake)
    await user.click(await screen.findByRole("button", { name: "手动指定路径" }));
    await user.type(
      screen.getByLabelText("手动指定 Node.js 可执行文件绝对路径"),
      "/usr/local/bin/node",
    );
    await user.click(screen.getByRole("button", { name: "保存路径" }));
    expect(client.setNodePath).toHaveBeenCalledWith("/usr/local/bin/node");

    // While SetNodePath Pi handshake is still in flight, click 检查更新
    await user.click(screen.getByRole("button", { name: "检查更新" }));
    expect(client.checkUpdate).toHaveBeenCalledTimes(1);

    // Live polling must surface checking state and 取消更新 button
    const cancelBtn = await screen.findByRole("button", { name: "取消更新" });
    expect(cancelBtn).toBeInTheDocument();

    await act(async () => {
      finishCheck();
      finishSetNodePath();
    });
  });

  it("keeps live update during Node reconnect when downloading update while SetNodePath is in flight", async () => {
    const user = userEvent.setup();
    window.location.hash = "#/system";
    const release = {
      version: "0.1.2",
      tag: "v0.1.2",
      notes: "multithread download",
      page: "https://github.com/iiishop/CoDesk/releases/tag/v0.1.2",
      prerelease: false,
      asset: "CoDesk-0.1.2-macos-arm64.zip",
      bytes: 12 * 1024 * 1024,
    };
    const { client, setSnapshot, getSnapshot } = createStrictMockDesktopClient(
      createStatus({
        node: { state: "missing", path: "", version: "", source: "" },
        piState: "offline",
        update: {
          phase: "available",
          release,
          receivedBytes: 0,
          totalBytes: release.bytes,
          message: "",
        },
      }),
    );

    let finishSetNodePath!: () => void;
    vi.mocked(client.setNodePath).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishSetNodePath = resolve;
          setSnapshot({
            ...getSnapshot(),
            node: {
              state: "ready",
              path: "/usr/local/bin/node",
              version: "v24.24.0",
              source: "manual",
            },
            piState: "starting",
          });
        }),
    );

    let finishDownload!: () => void;
    vi.mocked(client.downloadUpdate).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishDownload = resolve;
          setSnapshot({
            ...getSnapshot(),
            update: {
              phase: "downloading",
              release,
              receivedBytes: 3 * 1024 * 1024,
              totalBytes: release.bytes,
              message: "downloading update",
            },
          });
        }),
    );

    render(<App client={client} activePollMs={25} idlePollMs={25} />);

    await user.click(await screen.findByRole("button", { name: "手动指定路径" }));
    await user.type(
      screen.getByLabelText("手动指定 Node.js 可执行文件绝对路径"),
      "/usr/local/bin/node",
    );
    await user.click(screen.getByRole("button", { name: "保存路径" }));

    await user.click(screen.getByRole("button", { name: "下载更新" }));
    expect(client.downloadUpdate).toHaveBeenCalledTimes(1);

    expect(
      await screen.findByRole("progressbar", { name: "应用更新下载进度" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "取消更新" })).toBeInTheDocument();

    await act(async () => {
      finishDownload();
      finishSetNodePath();
    });
  });

  it("retains saved lanes during manual Node reconnect across subsequent status polls", async () => {
    const user = userEvent.setup();
    window.location.hash = "#/system";
    const { client, setSnapshot, getSnapshot } = createStrictMockDesktopClient(
      createStatus({
        downloadLanes: 8,
        node: { state: "missing", path: "", version: "", source: "" },
        piState: "offline",
      }),
    );

    let finishSetNodePath!: () => void;
    vi.mocked(client.setNodePath).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishSetNodePath = resolve;
          setSnapshot({
            ...getSnapshot(),
            node: {
              state: "ready",
              path: "/usr/local/bin/node",
              version: "v24.24.0",
              source: "manual",
            },
            piState: "starting",
          });
        }),
    );

    render(<App client={client} activePollMs={25} idlePollMs={25} />);

    await user.click(await screen.findByRole("button", { name: "手动指定路径" }));
    await user.type(
      screen.getByLabelText("手动指定 Node.js 可执行文件绝对路径"),
      "/usr/local/bin/node",
    );
    await user.click(screen.getByRole("button", { name: "保存路径" }));
    expect(client.setNodePath).toHaveBeenCalledWith("/usr/local/bin/node");

    // While SetNodePath Pi handshake is still in flight, switch download lanes to 16
    const group = screen.getByRole("group", { name: "下载并发线程" });
    const btn16 = within(group).getByRole("button", { name: "16" });
    const btn8 = within(group).getByRole("button", { name: "8（默认）" });
    await user.click(btn16);

    await waitFor(() => {
      expect(getSnapshot().downloadLanes).toBe(16);
      expect(btn16).toHaveAttribute("aria-pressed", "true");
    });

    const callsAfterSave = vi.mocked(client.getStatus).mock.calls.length;
    await waitFor(() => {
      expect(vi.mocked(client.getStatus).mock.calls.length).toBeGreaterThanOrEqual(
        callsAfterSave + 2,
      );
    });

    expect(btn16).toHaveAttribute("aria-pressed", "true");
    expect(btn8).toHaveAttribute("aria-pressed", "false");

    await act(async () => {
      finishSetNodePath();
    });
  });
});
