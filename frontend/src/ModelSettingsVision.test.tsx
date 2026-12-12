import { useState } from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { Status } from "../bindings/github.com/iiishop/CoDesk/internal/desktop/models";
import type { ModelStatus } from "../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import { createMockWorkspaceClient } from "./test/mockWorkspaceClient";
import {
  mapModelError,
  ModelSettingsIsland,
} from "./views/ModelSettingsIsland";

function readyDesktopStatus(): Status {
  return {
    version: "0.1.1",
    os: "linux",
    architecture: "amd64",
    sqliteHealthy: true,
    fts5Healthy: true,
    storageError: "",
    node: {
      state: "ready",
      source: "managed",
      version: "24.24.0",
      path: "/opt/node/bin/node",
    },
    nodeInstall: {
      phase: "idle",
      receivedBytes: 0,
      totalBytes: 0,
      message: "",
    },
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
  };
}

function Harness({ initial }: { initial: ModelStatus }) {
  const [{ client }] = useState(() =>
    createMockWorkspaceClient({ modelStatus: initial }),
  );
  const [modelStatus, setModelStatus] = useState<ModelStatus>(initial);
  return (
    <ModelSettingsIsland
      status={readyDesktopStatus()}
      modelStatus={modelStatus}
      workspace={client}
      onModelStatusChange={setModelStatus}
    />
  );
}

describe("ModelSettingsIsland Vision toggle", () => {
  it("supports tri-state supportsVision (auto / true / false) while preserving saved API key on empty input", async () => {
    const user = userEvent.setup();
    const initial: ModelStatus = {
      provider: "openai-compatible",
      baseUrl: "https://api.deepseek.com/v1",
      model: "deepseek-flash",
      hasKey: true,
      state: "ready",
    };
    const { client } = createMockWorkspaceClient({ modelStatus: initial });
    let latest: ModelStatus = initial;
    const onModelStatusChange = vi.fn((next: ModelStatus) => {
      latest = next;
    });

    const { rerender } = render(
      <ModelSettingsIsland
        status={readyDesktopStatus()}
        modelStatus={latest}
        workspace={client}
        onModelStatusChange={onModelStatusChange}
      />,
    );

    const autoBtn = screen.getByRole("button", { name: "自动识别" });
    const enableBtn = screen.getByRole("button", { name: "显式启用" });
    const disableBtn = screen.getByRole("button", { name: "强制禁用" });

    expect(autoBtn).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText(/兼容接口默认不假定支持识图/)).toBeInTheDocument();
    expect(screen.getByText(/每次发送图片仍需单独确认/)).toBeInTheDocument();

    // Switch to explicit enable without touching API Key
    await user.click(enableBtn);
    expect(enableBtn).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText(/显式启用：允许当前模型处理图片/)).toBeInTheDocument();

    const saveBtn = screen.getByRole("button", { name: "保存配置" });
    expect(saveBtn).toHaveClass("cd-btn--primary");
    await user.click(saveBtn);

    await waitFor(() => {
      expect(client.setModelConfig).toHaveBeenLastCalledWith({
        provider: "openai-compatible",
        baseUrl: "https://api.deepseek.com/v1",
        model: "deepseek-flash",
        supportsVision: true,
        apiKey: "",
        clearKey: false,
      });
    });
    expect(latest.hasKey).toBe(true);
    expect(latest.supportsVision).toBe(true);

    rerender(
      <ModelSettingsIsland
        status={readyDesktopStatus()}
        modelStatus={latest}
        workspace={client}
        onModelStatusChange={onModelStatusChange}
      />,
    );

    // Switch to force disable with empty key
    await user.click(disableBtn);
    await user.click(screen.getByRole("button", { name: "保存配置" }));
    await waitFor(() => {
      expect(client.setModelConfig).toHaveBeenLastCalledWith({
        provider: "openai-compatible",
        baseUrl: "https://api.deepseek.com/v1",
        model: "deepseek-flash",
        supportsVision: false,
        apiKey: "",
        clearKey: false,
      });
    });
    expect(latest.hasKey).toBe(true);
    expect(latest.supportsVision).toBe(false);

    rerender(
      <ModelSettingsIsland
        status={readyDesktopStatus()}
        modelStatus={latest}
        workspace={client}
        onModelStatusChange={onModelStatusChange}
      />,
    );

    // Switch back to auto (omits supportsVision) with empty key
    await user.click(autoBtn);
    await user.click(screen.getByRole("button", { name: "保存配置" }));
    await waitFor(() => {
      const lastCall = vi.mocked(client.setModelConfig).mock.calls.at(-1)?.[0];
      expect(lastCall).toEqual({
        provider: "openai-compatible",
        baseUrl: "https://api.deepseek.com/v1",
        model: "deepseek-flash",
        apiKey: "",
        clearKey: false,
      });
      expect(lastCall && "supportsVision" in lastCall).toBe(false);
    });
    expect(latest.hasKey).toBe(true);
    expect("supportsVision" in latest).toBe(false);
  });

  it("switches auto-detection hint for official OpenAI preset and persists supportsVision via test button", async () => {
    const user = userEvent.setup();
    render(
      <Harness
        initial={{
          provider: "openai",
          baseUrl: "https://api.openai.com/v1",
          model: "gpt-4o-mini",
          hasKey: true,
          state: "ready",
        }}
      />,
    );

    expect(
      screen.getByText(/按 OpenAI 已知视觉模型目录自动判断/),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "显式启用" }));
    await user.click(screen.getByRole("button", { name: "测试连通性" }));

    expect(
      await screen.findByText(/模型接口已连通/),
    ).toBeInTheDocument();
  });

  it("maps re-enter API key error clearly", () => {
    expect(
      mapModelError(
        "re-enter the API key when changing providers or endpoints",
        "deepseek-flash",
      ),
    ).toBe("切换服务商或 API Base URL 时，请重新输入 API Key。");
  });
});
