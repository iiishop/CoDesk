import type {
  Config as ConnectorConfig,
  Metadata as ConnectorMetadata,
  Run as ConnectorRun,
} from "../../bindings/github.com/iiishop/CoDesk/internal/connector/models";

export const CONNECTOR_CAPABILITIES = [
  "sync_items",
  "dispatch_work",
  "emit_events",
] as const;

export type ConnectorCapability = (typeof CONNECTOR_CAPABILITIES)[number];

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

export function hasConnectorCapability(
  meta: Pick<ConnectorMetadata, "capabilities"> | null | undefined,
  capability: ConnectorCapability,
): boolean {
  return (meta?.capabilities ?? []).includes(capability);
}

export function labelConnectorCapability(capability: string): string {
  switch (capability) {
    case "sync_items":
      return "只读同步进展";
    case "dispatch_work":
      return "人工确认外发";
    case "emit_events":
      return "接入事件脉络";
    default:
      return capability;
  }
}

export function isEmptyConnectorConfig(c: ConnectorConfig): boolean {
  return c.path === "" && c.workspace === "" && c.project === "";
}

export function isValidConnectorId(value: string, idFormat: string): boolean {
  if (!value || value.includes("\0")) return false;
  if (idFormat === "uuid") {
    return UUID_LOWER_RE.test(value);
  }
  return value.trim().length > 0 && utf8ByteLength(value) <= 256;
}

export function isValidConnectorConfig(
  c: ConnectorConfig,
  idFormat = "uuid",
): boolean {
  if ((c.path + c.workspace + c.project).includes("\0")) return false;
  const pathOk = c.path === "" || isAbsoluteCliPath(c.path);
  return (
    pathOk &&
    isValidConnectorId(c.workspace, idFormat) &&
    isValidConnectorId(c.project, idFormat)
  );
}

export function sortConnectorRuns(
  runs: readonly ConnectorRun[] | null | undefined,
): ConnectorRun[] {
  return [...(runs ?? [])].sort((a, b) => {
    const tA = a.created_at || a.completed_at || "";
    const tB = b.created_at || b.completed_at || "";
    if (tA !== tB) return tA.localeCompare(tB);
    return a.id.localeCompare(b.id);
  });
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
      return status || "暂无执行记录";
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

export function mapConnectorError(
  raw: string,
  displayName = "外部工具",
): string {
  const lower = raw.toLowerCase();
  if (lower.includes("connector_not_found")) {
    return `未找到外部连接器「${displayName}」，请刷新外部连接列表后重试。`;
  }
  if (lower.includes("unsupported_connector_capability")) {
    return `外部工具「${displayName}」未声明该操作能力，当前操作已取消。`;
  }
  if (
    lower.includes("invalid_connector_config") ||
    lower.includes("invalid_multica_config")
  ) {
    return `「${displayName}」连接配置格式有误：请核对工作区标识、默认项目标识，及可选的本地程序绝对路径。`;
  }
  if (lower.includes("workspace_mismatch")) {
    return `本机「${displayName}」当前登录工作区与配置目标不一致，请在设置页核对或重新登录后重试。`;
  }
  if (lower.includes("project_mismatch")) {
    return `目标项目不存在或不属于当前工作区，请核对默认项目标识后重试。`;
  }
  if (lower.includes("confirmation_required")) {
    return "外发操作必须由你显式勾选确认当前预览后才会提交。";
  }
  if (lower.includes("invalid_dispatch")) {
    return `外发内容未通过校验：请确认已保存有效的「${displayName}」连接配置，且标题与目标项目格式正确。`;
  }
  if (lower.includes("revision_conflict")) {
    return "工作事项或外部同步状态已变化，已停止写入，请刷新最新内容后重试。";
  }
  if (
    lower.includes("401") ||
    lower.includes("403") ||
    lower.includes("unauthorized") ||
    lower.includes("forbidden")
  ) {
    return `「${displayName}」登录会话已失效或权限不足，请重新登录后点击重试，本地工作事项不受影响。`;
  }
  if (
    lower.includes("multica_unavailable") ||
    lower.includes("connector_unavailable") ||
    lower.includes("unavailable")
  ) {
    return `暂时无法连接「${displayName}」，请检查本机登录状态与网络后重试，本地工作事项不受影响。`;
  }
  if (
    lower.includes("invalid_external_response") ||
    lower.includes("invalid_multica_response")
  ) {
    return `「${displayName}」返回数据格式异常，未自动覆写本地状态，请稍后重试。`;
  }
  return raw || `「${displayName}」连接或同步未完成，请稍后重试。`;
}
