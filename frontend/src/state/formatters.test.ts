import { describe, expect, it } from "vitest";
import type { Status } from "../../bindings/github.com/iiishop/CoDesk/internal/desktop/models";
import {
  deriveRuntimeViewModel,
  formatBytes,
  formatProgressPercent,
  labelNodeSource,
  parseLastInstall,
} from "./formatters";
import { APP_ROUTES, parseRouteFromHash } from "./router";

function makeStatus(overrides: Partial<Status> = {}): Status {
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

describe("formatters and runtime view model", () => {
  it("formats byte sizes and progress percentages cleanly", () => {
    expect(formatBytes(0)).toBe("0\u00A0B");
    expect(formatBytes(1536)).toBe("1.5\u00A0KB");
    expect(formatBytes(10 * 1024 * 1024)).toBe("10\u00A0MB");
    expect(formatProgressPercent(50, 200)).toBe(25);
    expect(formatProgressPercent(50, 0)).toBeNull();
  });

  it("maps tiered Node.js sources and lastInstall results", () => {
    expect(labelNodeSource("manual")).toBe("手动指定");
    expect(labelNodeSource("managed")).toBe("托管私有安装");
    expect(labelNodeSource("path")).toBe("系统 PATH");
    expect(labelNodeSource("common")).toBe("常见安装位置");
    expect(labelNodeSource("")).toBe("未匹配");

    expect(parseLastInstall("")).toEqual({ kind: "none", detail: "" });
    expect(parseLastInstall("installed").kind).toBe("installed");
    expect(parseLastInstall("failed: checksum mismatch")).toEqual({
      kind: "failed",
      detail: "checksum mismatch",
    });
  });

  it("blocks update install when storage is unhealthy or Node install is busy", () => {
    const readyRelease = {
      version: "0.2.0",
      tag: "v0.2.0",
      notes: "Fix",
      page: "",
      prerelease: false,
      asset: "CoDesk-0.2.0-macos-arm64.zip",
      bytes: 1024,
    };

    const unhealthy = deriveRuntimeViewModel(
      makeStatus({
        fts5Healthy: false,
        update: {
          phase: "ready",
          release: readyRelease,
          receivedBytes: 1024,
          totalBytes: 1024,
          message: "",
        },
      }),
    );
    expect(unhealthy.canInstallUpdate).toBe(false);
    expect(unhealthy.installBlockedReason).toContain("SQLite/FTS5");

    const busyNode = deriveRuntimeViewModel(
      makeStatus({
        nodeInstall: {
          phase: "downloading",
          receivedBytes: 10,
          totalBytes: 100,
          message: "",
        },
        update: {
          phase: "ready",
          release: readyRelease,
          receivedBytes: 1024,
          totalBytes: 1024,
          message: "",
        },
      }),
    );
    expect(busyNode.canInstallUpdate).toBe(false);
    expect(busyNode.installBlockedReason).toContain("Node.js");
  });

  it("parses shell routes and excludes deep research in v0.1", () => {
    expect(parseRouteFromHash("")).toBe("workspace");
    expect(parseRouteFromHash("#/canvas")).toBe("canvas");
    expect(parseRouteFromHash("#/organization")).toBe("organization");
    expect(parseRouteFromHash("#/system")).toBe("system");
    expect(parseRouteFromHash("#/research")).toBe("workspace");
    expect(APP_ROUTES.some((route) => route.label.includes("研究"))).toBe(false);
  });
});
