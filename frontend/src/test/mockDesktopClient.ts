import { vi } from "vitest";
import type { Status } from "../../bindings/github.com/iiishop/CoDesk/internal/desktop/models";
import {
  DEFAULT_DOWNLOAD_LANES,
  isValidDownloadLanes,
  type DesktopClient,
} from "../services/desktopClient";

export function createDefaultDesktopStatus(
  overrides: Partial<Status> = {},
): Status {
  return {
    version: "0.1.1",
    os: "darwin",
    architecture: "arm64",
    sqliteHealthy: true,
    fts5Healthy: true,
    storageError: "",
    node: { state: "ready", path: "/usr/local/bin/node", version: "v24.24.0", source: "managed" },
    nodeInstall: { phase: "idle", receivedBytes: 0, totalBytes: 0, message: "" },
    piState: "ready",
    piError: "",
    downloadLanes: DEFAULT_DOWNLOAD_LANES,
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

export function createStrictMockDesktopClient(
  initial: Status = createDefaultDesktopStatus(),
) {
  let current: Status = { ...initial };
  const setSnapshot = (next: Status) => {
    current = { ...next };
  };
  const getSnapshot = () => current;

  const client: DesktopClient = {
    getStatus: vi.fn(async () => ({ ...current })),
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
      if (current.update.phase === "installing") {
        throw new Error("update settings are unavailable");
      }
      current = { ...current, downloadLanes: lanes };
    }),
    setPreviewUpdates: vi.fn(async (enabled: boolean) => {
      if (current.update.phase === "installing") {
        throw new Error("update settings are unavailable");
      }
      current = { ...current, previewUpdates: enabled };
    }),
  };

  return { client, setSnapshot, getSnapshot };
}
