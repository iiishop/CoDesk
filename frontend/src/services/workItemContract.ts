import type { Config as MulticaConfig } from "../../bindings/github.com/iiishop/CoDesk/internal/multica/models";

export const WORK_ITEM_STATUSES = [
  "backlog",
  "todo",
  "in_progress",
  "in_review",
  "blocked",
  "done",
  "cancelled",
] as const;

export type WorkItemStatus = (typeof WORK_ITEM_STATUSES)[number];

export const WORK_ITEM_PRIORITIES = [
  "none",
  "low",
  "medium",
  "high",
  "urgent",
] as const;

export type WorkItemPriority = (typeof WORK_ITEM_PRIORITIES)[number];

export const WORK_ITEM_LINK_ROLES = [
  "related",
  "mentions",
  "evidence",
] as const;

export type WorkItemLinkRole = (typeof WORK_ITEM_LINK_ROLES)[number];

export const WORK_ITEM_LINKABLE_KINDS = [
  "entity",
  "exchange",
  "commitment",
  "document",
] as const;

export const UUID_LOWER_RE =
  /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

const textEncoder = new TextEncoder();

export function utf8ByteLength(value: string): number {
  return textEncoder.encode(value).length;
}

export function isAbsoluteCliPath(value: string): boolean {
  if (!value) return false;
  if (value.startsWith("/")) return true;
  if (/^[A-Za-z]:[\\/]/.test(value)) return true;
  if (value.startsWith("\\\\")) return true;
  return false;
}

export function isEmptyMulticaConfig(c: MulticaConfig): boolean {
  return c.path === "" && c.workspace === "" && c.project === "";
}

export function isValidMulticaConfig(c: MulticaConfig): boolean {
  const pathOk = c.path === "" || isAbsoluteCliPath(c.path);
  return (
    pathOk &&
    UUID_LOWER_RE.test(c.workspace) &&
    UUID_LOWER_RE.test(c.project)
  );
}

export function isActiveRunStatus(status: string): boolean {
  return (
    status === "running" ||
    status === "queued" ||
    status === "dispatched" ||
    status === "cancel_requested"
  );
}

export function labelWorkItemStatus(status: string): string {
  switch (status) {
    case "backlog":
      return "待规划";
    case "todo":
      return "待开始";
    case "in_progress":
      return "进行中";
    case "in_review":
      return "待验收";
    case "blocked":
      return "已阻塞";
    case "done":
      return "已完成";
    case "cancelled":
      return "已取消";
    default:
      return status || "未知状态";
  }
}

export function labelWorkItemPriority(priority: string): string {
  switch (priority) {
    case "urgent":
      return "紧急";
    case "high":
      return "高";
    case "medium":
      return "中";
    case "low":
      return "低";
    case "none":
      return "无优先级";
    default:
      return priority || "无优先级";
  }
}

export function labelRemoteIssueStatus(status: string): string {
  switch (status) {
    case "backlog":
      return "待规划";
    case "todo":
      return "待开始";
    case "in_progress":
      return "进行中";
    case "in_review":
      return "待审核";
    case "blocked":
      return "已阻塞";
    case "done":
      return "已完成";
    case "cancelled":
      return "已取消";
    default:
      return status || "暂无状态";
  }
}

export function labelRunStatus(status: string): string {
  switch (status) {
    case "queued":
      return "排队中";
    case "dispatched":
      return "已派发";
    case "running":
      return "运行中";
    case "cancel_requested":
      return "已请求取消";
    case "completed":
    case "succeeded":
      return "已结束";
    case "failed":
      return "执行失败";
    case "cancelled":
      return "已取消";
    default:
      return status || "暂无 Run";
  }
}

export function labelPrState(state: string, mergedAt: string): string {
  if (mergedAt || state === "merged") return "已合并";
  if (state === "open") return "开放";
  if (state === "closed") return "已关闭";
  return state || "未知";
}

export function labelLinkRole(role: string): string {
  switch (role) {
    case "related":
      return "关联";
    case "mentions":
      return "提及";
    case "evidence":
      return "依据";
    default:
      return role || "关联";
  }
}

export function workItemStatusBadgeClass(status: string): string {
  switch (status) {
    case "backlog":
      return "cd-wi-badge--backlog";
    case "todo":
      return "cd-wi-badge--todo";
    case "in_progress":
      return "cd-wi-badge--in-progress";
    case "in_review":
      return "cd-wi-badge--in-review";
    case "blocked":
      return "cd-wi-badge--blocked";
    case "done":
      return "cd-wi-badge--done";
    case "cancelled":
      return "cd-wi-badge--cancelled";
    default:
      return "cd-wi-badge--backlog";
  }
}

export function formatSyncTime(iso: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(d);
}

export function formatFullDateTime(iso: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(d);
}

export function formatShortLocaleDate(iso: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

export function mapMulticaError(raw: string): string {
  const lower = raw.toLowerCase();
  if (lower.includes("invalid_multica_config")) {
    return "Multica 配置格式有误：CLI 路径须为绝对路径（或留空自动探测 PATH），Workspace 与 Project 均须为完整小写 UUID。";
  }
  if (lower.includes("workspace_mismatch")) {
    return "本机 multica CLI 当前工作区与配置的目标 Workspace 不一致，请核对配置或在终端切换工作区后重试。";
  }
  if (lower.includes("project_mismatch")) {
    return "目标 Project 不存在或不属于当前 Workspace，请核对 Project UUID。";
  }
  if (lower.includes("confirmation_required")) {
    return "外发操作必须由你显式勾选确认当前预览后才会执行。";
  }
  if (lower.includes("invalid_dispatch")) {
    return "外发参数未通过校验：请确认已保存有效 Multica 配置、标题与 Project UUID 非空、且指派对象为空或合法小写 UUID。";
  }
  if (lower.includes("revision_conflict")) {
    return "工作事项或外部执行状态已变化（版本冲突），已停止写入，请刷新最新数据后重试。";
  }
  if (
    lower.includes("401") ||
    lower.includes("403") ||
    lower.includes("unauthorized") ||
    lower.includes("forbidden")
  ) {
    return "同步已暂停（权限失效）：请在终端重新登录 multica CLI 后点击重试，本地工作事项状态不受影响。";
  }
  if (lower.includes("multica_unavailable")) {
    return "无法连接 multica CLI 或命令执行失败：请确认本机已安装并登录 multica，网络正常后重试；本地工作事项不受影响。";
  }
  if (lower.includes("invalid_multica_response")) {
    return "远端返回数据格式异常，未自动覆写本地状态，请稍后重试或前往 Multica 核查。";
  }
  return raw || "Multica 连接或同步未完成，请稍后重试。";
}
