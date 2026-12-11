import type { Status } from "../../bindings/github.com/iiishop/CoDesk/internal/desktop/models";

export type HealthTone = "ok" | "warn" | "error" | "neutral";

const NODE_STATE_LABELS: Record<string, string> = {
  ready: "已就绪",
  missing: "未检测到",
  incompatible: "版本不兼容",
};

const NODE_SOURCE_LABELS: Record<string, string> = {
  manual: "手动指定",
  managed: "托管私有安装",
  path: "系统 PATH",
  common: "常见安装位置",
};

const NODE_INSTALL_PHASE_LABELS: Record<string, string> = {
  idle: "未开始",
  downloading: "正在下载与校验…",
  connecting: "正在连接 Pi Sidecar…",
  ready: "安装完成",
  failed: "安装失败",
  cancelled: "已取消",
};

const PI_STATE_LABELS: Record<string, string> = {
  offline: "离线",
  starting: "正在启动与握手…",
  ready: "在线（心跳正常）",
  failed: "启动或握手失败",
};

const UPDATE_PHASE_LABELS: Record<string, string> = {
  idle: "未检查",
  unsupported: "当前平台不支持应用内更新",
  checking: "正在检查更新…",
  current: "已是最新版本",
  available: "发现新版本",
  downloading: "正在下载更新…",
  verifying: "正在校验 SHA-256…",
  ready: "已就绪，等待重启安装",
  installing: "正在移交更新进程并重启…",
  failed: "更新失败",
  cancelled: "已取消",
};

const PLATFORM_OS_LABELS: Record<string, string> = {
  darwin: "macOS",
  windows: "Windows",
  linux: "Linux",
};

const numberFormatter = new Intl.NumberFormat("zh-CN", {
  maximumFractionDigits: 1,
});

export function labelNodeState(state: string): string {
  return NODE_STATE_LABELS[state] ?? state;
}

export function labelNodeSource(source: string): string {
  if (!source) return "未匹配";
  return NODE_SOURCE_LABELS[source] ?? source;
}

export function labelNodeInstallPhase(phase: string): string {
  return NODE_INSTALL_PHASE_LABELS[phase] ?? phase;
}

export function labelPiState(state: string): string {
  return PI_STATE_LABELS[state] ?? state;
}

export function labelUpdatePhase(phase: string): string {
  return UPDATE_PHASE_LABELS[phase] ?? phase;
}

export function labelPlatform(os: string, arch: string): string {
  const osLabel = PLATFORM_OS_LABELS[os] ?? os;
  return `${osLabel} / ${arch}`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0\u00A0B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${numberFormatter.format(value)}\u00A0${units[idx]}`;
}

export function formatProgressPercent(received: number, total: number): number | null {
  if (!Number.isFinite(total) || total <= 0) return null;
  const clamped = Math.max(0, Math.min(received, total));
  return Math.round((clamped / total) * 100);
}

export type LastInstallKind =
  | "none"
  | "installing"
  | "installed"
  | "failed"
  | "rolled_back"
  | "recovery_required";

export interface LastInstallInfo {
  kind: LastInstallKind;
  detail: string;
}

export function parseLastInstall(lastInstall: string): LastInstallInfo {
  if (!lastInstall) return { kind: "none", detail: "" };
  if (lastInstall === "installing") {
    return {
      kind: "installing",
      detail: "上次更新已开始安装，尚未记录终态。",
    };
  }
  if (lastInstall === "installed") {
    return { kind: "installed", detail: "上一次应用更新已完成安装并顺利启动。" };
  }
  if (lastInstall.startsWith("failed: ")) {
    return {
      kind: "failed",
      detail: lastInstall.slice("failed: ".length),
    };
  }
  if (lastInstall.startsWith("rolled_back: ")) {
    return {
      kind: "rolled_back",
      detail: lastInstall.slice("rolled_back: ".length),
    };
  }
  if (lastInstall.startsWith("recovery_required: ")) {
    return {
      kind: "recovery_required",
      detail: lastInstall.slice("recovery_required: ".length),
    };
  }
  return { kind: "failed", detail: lastInstall };
}

export interface RuntimeViewModel {
  storageHealthy: boolean;
  storageTone: HealthTone;
  nodeBusy: boolean;
  nodeTone: HealthTone;
  piTone: HealthTone;
  updateBusy: boolean;
  updateTone: HealthTone;
  canDownloadUpdate: boolean;
  canCancelUpdate: boolean;
  canInstallUpdate: boolean;
  installBlockedReason: string | null;
  lastInstall: LastInstallInfo;
  isDegradedWithoutNode: boolean;
}

export function deriveRuntimeViewModel(status: Status): RuntimeViewModel {
  const storageHealthy = status.sqliteHealthy && status.fts5Healthy;
  const nodeBusy =
    status.nodeInstall.phase === "downloading" ||
    status.nodeInstall.phase === "connecting";
  const updateBusy =
    status.update.phase === "checking" ||
    status.update.phase === "downloading" ||
    status.update.phase === "verifying" ||
    status.update.phase === "installing";

  const nodeTone: HealthTone =
    status.node.state === "ready"
      ? "ok"
      : status.node.state === "incompatible"
        ? "warn"
        : "neutral";

  const piTone: HealthTone =
    status.piState === "ready"
      ? "ok"
      : status.piState === "starting"
        ? "warn"
        : status.piState === "failed"
          ? "error"
          : "neutral";

  const updateTone: HealthTone =
    status.update.phase === "available" || status.update.phase === "ready"
      ? "warn"
      : status.update.phase === "failed"
        ? "error"
        : status.update.phase === "current"
          ? "ok"
          : "neutral";

  const canDownloadUpdate =
    status.update.release !== null &&
    (status.update.phase === "available" ||
      status.update.phase === "cancelled" ||
      status.update.phase === "failed");

  const canCancelUpdate =
    status.update.phase === "checking" ||
    status.update.phase === "downloading" ||
    status.update.phase === "verifying";

  let installBlockedReason: string | null = null;
  if (!storageHealthy) {
    installBlockedReason = "本地存储（SQLite/FTS5）健康检查未通过，暂不可执行更新安装。";
  } else if (nodeBusy) {
    installBlockedReason = "Node.js 安装或连接操作进行中，完成后再重启安装更新。";
  }

  const canInstallUpdate =
    status.update.phase === "ready" &&
    status.update.release !== null &&
    installBlockedReason === null;

  return {
    storageHealthy,
    storageTone: storageHealthy ? "ok" : "error",
    nodeBusy,
    nodeTone,
    piTone,
    updateBusy,
    updateTone,
    canDownloadUpdate,
    canCancelUpdate,
    canInstallUpdate,
    installBlockedReason,
    lastInstall: parseLastInstall(status.lastInstall),
    isDegradedWithoutNode: storageHealthy && status.node.state !== "ready",
  };
}
