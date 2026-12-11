import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Status } from "../bindings/github.com/iiishop/CoDesk/internal/desktop/models";
import type { DesktopClient } from "./services/desktopClient";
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
    setPreviewUpdates: vi.fn(async () => undefined),
  };
  return { client, setSnapshot };
}

beforeEach(() => {
  window.location.hash = "#/workspace";
});

describe("CoDesk v0.1 Workspace First shell", () => {
  it("boots offline without Node.js, calls MarkReady once, and navigates shell placeholders", async () => {
    const user = userEvent.setup();
    const { client } = createMockClient(createStatus());

    render(<App client={client} activePollMs={60_000} idlePollMs={60_000} />);

    expect(
      await screen.findByRole("heading", { name: "Workspace First 主工作台" }),
    ).toBeInTheDocument();
    expect(client.markReady).toHaveBeenCalledTimes(1);
    expect(screen.getAllByText(/v0\.1\.0/).length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText(/macOS \/ arm64/).length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText(/SQLite 正常 · FTS5 正常/)).toBeInTheDocument();
    expect(
      screen.getByText(/本地工作空间与 SQLite 存储仍可离线使用/),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("link", { name: /共享空间/ }));
    expect(
      screen.getByRole("heading", { name: /共享空间与无边画布/ }),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("link", { name: /组织与记忆/ }));
    expect(
      screen.getByRole("heading", { name: /组织认知与双时间线/ }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /深度研究/ })).not.toBeInTheDocument();
  });

  it("handles Node.js one-click install, progress, cancellation, and manual path entry", async () => {
    const user = userEvent.setup();
    window.location.hash = "#/system";
    const base = createStatus();
    const { client, setSnapshot } = createMockClient(base);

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

    await screen.findByRole("heading", { name: "Node.js 运行时探测与安装" });

    await user.click(
      screen.getByRole("button", { name: "一键下载安装 Node.js" }),
    );
    expect(await screen.findByLabelText("Node.js 下载进度")).toBeInTheDocument();
    expect(screen.getByText("25%")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "取消下载" }));
    expect(await screen.findByText(/已取消 — 用户取消了下载/)).toBeInTheDocument();

    const input = screen.getByLabelText("手动指定 Node.js 可执行文件绝对路径");
    await user.type(input, "relative/node");
    await user.click(screen.getByRole("button", { name: "保存路径" }));
    expect(
      await screen.findByText(/enter an absolute Node executable path/),
    ).toBeInTheDocument();

    await user.clear(input);
    await user.type(input, "/usr/local/bin/node");
    await user.click(screen.getByRole("button", { name: "保存路径" }));
    expect(await screen.findByText("手动指定")).toBeInTheDocument();
    expect(screen.getByText("/usr/local/bin/node")).toBeInTheDocument();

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

    expect(await screen.findByText(/Pi Sidecar 异常：ping timeout/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "触发 Pi 心跳与重连" }));
    expect(client.refreshNode).toHaveBeenCalledTimes(1);
    expect(
      await screen.findByText("Pi：在线（心跳正常）"),
    ).toBeInTheDocument();
  });

  it("walks the full in-app update state machine and preview channel toggle", async () => {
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
        lastInstall: "failed: previous update rolled back",
      }),
    );

    vi.mocked(client.setPreviewUpdates).mockImplementation(async (enabled) => {
      setSnapshot(
        createStatus({
          previewUpdates: enabled,
          lastInstall: "failed: previous update rolled back",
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

    vi.mocked(client.downloadUpdate).mockImplementation(async () => {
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
    });

    vi.mocked(client.cancelUpdate).mockImplementation(async () => {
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
      await screen.findByText(/上次更新安装失败并已触发回滚保护：previous update rolled back/),
    ).toBeInTheDocument();

    const previewCheckbox = screen.getByRole("checkbox", {
      name: /接收预发行版/,
    });
    expect(previewCheckbox).not.toBeChecked();
    await user.click(previewCheckbox);
    expect(client.setPreviewUpdates).toHaveBeenCalledWith(true);

    await user.click(screen.getByRole("button", { name: "检查更新" }));
    expect(await screen.findByText("v0.2.0")).toBeInTheDocument();
    expect(screen.getByText(/新增工作台路由/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "确认并下载更新" }));
    expect(await screen.findByLabelText("应用更新下载进度")).toBeInTheDocument();
    expect(screen.getByText("50%")).toBeInTheDocument();

    // Advance mock to ready via cancel button hook, then confirm restart & install
    await user.click(screen.getByRole("button", { name: "取消更新" }));
    expect(
      await screen.findByRole("button", { name: "重启并安装更新" }),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "重启并安装更新" }));
    expect(
      screen.getByText(/若新版本启动或自检失败，将自动回滚原版本/),
    ).toBeInTheDocument();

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
    expect(screen.getByText(/正在比对官方 SHA256SUMS/)).toBeInTheDocument();
    expect(screen.getByText(/v0\.2\.0（预发行版）/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "取消更新" }));
    expect(await screen.findByText(/已取消 — 校验已取消/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "确认并下载更新" }));
    expect(
      await screen.findByText(/更新失败 — SHA256SUMS mismatch/),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "检查更新" }));
    expect(await screen.findByText(/当前更新阶段：已是最新版本/)).toBeInTheDocument();
  });
});
