import { Events } from "@wailsio/runtime";
import * as EventService from "../../bindings/github.com/iiishop/CoDesk/internal/desktop/eventservice";
import type { Channels } from "../../bindings/github.com/iiishop/CoDesk/internal/desktop/models";
import type {
  Board,
  Reminder,
  ReminderRules,
  Box,
  Chain,
  Delivery,
  Edge,
  Event,
  Filter,
  Item,
  Organization,
  Settings,
} from "../../bindings/github.com/iiishop/CoDesk/internal/events/models";
import type {
  AppRoute,
  NavigateOptions,
  SystemSectionId,
} from "../state/router";
import { errorMessage, type WorkspaceClient } from "./workspaceClient";

export type {
  Board,
  Reminder,
  ReminderRules,
  Box,
  Chain,
  Channels,
  Delivery,
  Edge,
  Event,
  Filter,
  Item,
  Organization,
  Settings,
};

export interface EventClient {
  timeline(filter: Filter): Promise<Event[]>;
  workItemEvents(workItemId: string): Promise<Event[]>;
  trace(id: string): Promise<Chain>;
  inbox(): Promise<Box>;
  markRead(id: string): Promise<void>;
  organization(id: string): Promise<Organization>;
  setPending(
    id: string,
    expected: Organization,
    pending: boolean,
  ): Promise<void>;
  reminderBoard(): Promise<Board>;
  getReminderRules(): Promise<ReminderRules>;
  saveReminderRules(rules: ReminderRules): Promise<ReminderRules>;
  getSettings(): Promise<Settings>;
  saveSettings(settings: Settings): Promise<void>;
  channels(): Promise<Channels>;
  subscribe(handlers: {
    onEvents?: () => void;
    onInbox?: (deliveryId: string) => void;
    onTray?: () => void;
    onError?: (err: unknown) => void;
  }): () => void;
}

export const EVENT_OUTCOMES = [
  "triggered",
  "merged",
  "skipped",
  "failed",
] as const;

export const EVENT_KINDS = [
  "due",
  "overdue",
  "daily",
  "change",
  "reminder",
  "brief",
  "notification",
] as const;

export const EVENT_TARGET_TYPES = [
  "rule",
  "inbox",
  "summary",
  "delivery",
] as const;

export const DELIVERY_STATES = [
  "pending",
  "attempted",
  "submitted",
  "failed",
  "unknown",
  "skipped",
  "merged",
] as const;

export const REASON_CODES = [
  "disabled",
  "stale",
  "expired",
  "revoked",
  "duplicate",
  "cooldown",
  "quiet",
  "rate_limit",
  "native_off",
  "foreground",
  "invalidated",
  "daily_group",
  "digest",
  "interrupted",
  "unconfirmed",
  "permission_denied",
  "init_failed",
  "send_failed",
  "unavailable",
] as const;

export function emptyEventFilter(): Filter {
  return {
    providerId: "",
    sourceType: "",
    kind: "",
    subjectType: "",
    subjectId: "",
    outcome: "",
    targetType: "",
    targetId: "",
  };
}

export function isValidHHmm(value: string): boolean {
  if (value.length !== 5 || value[2] !== ":") return false;
  const hh = Number(value.slice(0, 2));
  const mm = Number(value.slice(3, 5));
  if (!Number.isInteger(hh) || !Number.isInteger(mm)) return false;
  if (!/^\d{2}:\d{2}$/.test(value)) return false;
  return hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59;
}

export function validateEventFilter(filter: Filter): void {
  const hasType = filter.targetType !== "";
  const hasId = filter.targetId !== "";
  if (hasType !== hasId) {
    throw new Error("invalid_event_input: targetType and targetId must be paired");
  }
}

export function validateEventSettings(settings: Settings): void {
  if (!isValidHHmm(settings.quietStart) || !isValidHHmm(settings.quietEnd)) {
    throw new Error("invalid_event_input: quiet hours must be HH:mm");
  }
}

function normalizeBox(box: Box): Box {
  return {
    items: box.items ?? [],
    unread: box.unread ?? 0,
  };
}

function normalizeChain(chain: Chain): Chain {
  return {
    event: chain.event,
    edges: chain.edges ?? [],
    items: chain.items ?? [],
    deliveries: chain.deliveries ?? [],
  };
}

function extractInboxDeliveryId(data: unknown): string {
  if (typeof data === "string") return data;
  if (Array.isArray(data) && typeof data[0] === "string") return data[0];
  return "";
}

export const wailsEventClient: EventClient = {
  timeline: async (filter) => (await EventService.Timeline(filter)) ?? [],
  workItemEvents: async (workItemId) =>
    (await EventService.WorkItemEvents(workItemId)) ?? [],
  trace: async (id) => normalizeChain(await EventService.Trace(id)),
  inbox: async () => normalizeBox(await EventService.Inbox()),
  markRead: (id) => EventService.MarkRead(id),
  organization: (id) => EventService.Organization(id),
  setPending: (id, expected, pending) =>
    EventService.SetPending(id, expected, pending),
  reminderBoard: EventService.ReminderBoard,
  getReminderRules: EventService.GetReminderRules,
  saveReminderRules: EventService.SaveReminderRules,
  getSettings: () => EventService.GetSettings(),
  saveSettings: (settings) => EventService.SaveSettings(settings),
  channels: () => EventService.Channels(),
  subscribe: ({ onEvents, onInbox, onTray, onError }) => {
    const cleanups: Array<() => void> = [];
    const report = (err: unknown) => {
      if (onError) {
        onError(err);
      } else {
        console.error("[CoDesk] event subscription error:", err);
      }
    };
    try {
      if (onEvents) {
        cleanups.push(
          Events.On("codesk:events", () => {
            onEvents();
          }),
        );
      }
      if (onInbox) {
        cleanups.push(
          Events.On("codesk:inbox", (ev) => {
            onInbox(extractInboxDeliveryId(ev?.data));
          }),
        );
      }
      if (onTray) {
        cleanups.push(
          Events.On("codesk:tray", () => {
            onTray();
          }),
        );
      }
    } catch (err) {
      report(err);
    }
    return () => {
      for (const off of cleanups) {
        try {
          off();
        } catch (err) {
          report(err);
        }
      }
    };
  },
};

export function isSummaryItem(item: Item): boolean {
  return item.eventId === "" || item.count > 1;
}

export function labelEventOutcome(outcome: string): string {
  switch (outcome) {
    case "applied":
      return "已生效";
    case "reverted":
      return "已撤销";
    case "rejected":
      return "已驳回";
    case "compensated":
      return "已补偿";
    case "triggered":
      return "已触发";
    case "merged":
      return "已合并";
    case "skipped":
      return "已跳过";
    case "failed":
      return "失败";
    default:
      return "已记录";
  }
}

export function eventOutcomeBadgeClass(outcome: string): string {
  switch (outcome) {
    case "triggered":
      return "cd-badge--ok";
    case "merged":
      return "cd-badge--collab";
    case "skipped":
      return "cd-badge--neutral";
    case "failed":
      return "cd-badge--error";
    default:
      return "cd-badge--neutral";
  }
}

export function eventOutcomeDotTone(outcome: string): "ok" | "collab" | "neutral" | "error" {
  switch (outcome) {
    case "triggered":
      return "ok";
    case "merged":
      return "collab";
    case "failed":
      return "error";
    default:
      return "neutral";
  }
}

export function labelSourceCategory(providerId: string, sourceType: string): string {
  if (providerId === "local" || providerId === "") {
    switch (sourceType) {
      case "proposal_batch":
        return "批次审批";
      case "commitment":
        return "承诺提醒";
      case "exchange":
        return "交流整理";
      case "work_item":
        return "工作事项";
      case "assignment":
        return "交办提醒与简报";
      case "settings":
        return "提醒设置";
      default:
        return "本地工作台";
    }
  }
  const readableProvider = providerId.replace(/[_-]+/g, " ").trim();
  const providerTitle = readableProvider
    ? readableProvider.charAt(0).toUpperCase() + readableProvider.slice(1)
    : "外部来源";
  if (sourceType === "execution") {
    return `外部同步 · ${providerTitle}`;
  }
  const readableSource = sourceType.replace(/[_-]+/g, " ").trim();
  if (
    readableSource &&
    readableSource.toLowerCase() !== readableProvider.toLowerCase()
  ) {
    return `${providerTitle} · ${readableSource}`;
  }
  return providerTitle;
}

export function labelEventKindCategory(event: Pick<Event, "providerId" | "sourceType" | "kind">): string {
  if (event.providerId === "local" || event.providerId === "") {
    switch (event.kind) {
      case "reminder":
        return "交办提醒";
      case "brief":
        return "每日简报";
      case "overdue":
        return "承诺已逾期";
      case "due":
        return "承诺临近截止";
      case "daily":
        return "待整理交流";
      case "change":
        return event.sourceType === "work_item" ? "工作事项变更" : "状态变更";
      case "notification":
        return "通知通道提醒";
      default:
        return labelSourceCategory(event.providerId, event.sourceType);
    }
  }
  return labelSourceCategory(event.providerId, event.sourceType);
}

export function categoryBadgeClass(kind: string, providerId: string): string {
  if (providerId !== "local" && providerId !== "") return "cd-badge--collab";
  switch (kind) {
    case "overdue":
    case "notification":
      return "cd-badge--error";
    case "due":
      return "cd-badge--warn";
    case "daily":
      return "cd-badge--neutral";
    default:
      return "cd-badge--neutral";
  }
}

export function labelDeliveryState(
  state: string,
  errorCode = "",
): {
  label: string;
  badgeClass: string;
  description: string;
} {
  switch (state) {
    case "attempted":
      return {
        label: "提交中",
        badgeClass: "cd-badge--warn",
        description: "正在提交给系统桌面通知",
      };
    case "submitted":
      return {
        label: "已提交",
        badgeClass: "cd-badge--ok",
        description: "已提交给系统，是否显示横幅取决于系统勿扰设置，请以本地收件箱为准",
      };
    case "failed":
      if (errorCode === "permission_denied") {
        return {
          label: "权限未开启",
          badgeClass: "cd-badge--warn",
          description: "系统未允许通知，提醒仍完整保留在本地收件箱",
        };
      }
      if (errorCode === "unavailable") {
        return {
          label: "环境不支持",
          badgeClass: "cd-badge--neutral",
          description: "当前环境不支持系统通知，提醒已保留在本地收件箱",
        };
      }
      return {
        label: "投递失败",
        badgeClass: "cd-badge--error",
        description: "发送失败已降级关闭，本地收件箱已完整留痕",
      };
    case "unknown":
      return {
        label: "状态不明",
        badgeClass: "cd-badge--warn",
        description: "上次发送未获系统回执，为免重复打扰未再重发",
      };
    case "skipped":
      switch (errorCode) {
        case "native_off":
          return {
            label: "未开启",
            badgeClass: "cd-badge--neutral",
            description: "系统通知未开启，提醒已保存在收件箱",
          };
        case "foreground":
          return {
            label: "前台静默",
            badgeClass: "cd-badge--neutral",
            description: "你正在使用工作台，无需额外弹窗",
          };
        case "rate_limit":
          return {
            label: "频控静默",
            badgeClass: "cd-badge--neutral",
            description: "过去 15 分钟内已尝试过系统通知，本次仅保留在收件箱",
          };
        case "invalidated":
          return {
            label: "已失效",
            badgeClass: "cd-badge--neutral",
            description: "提醒已读或最新记录已变化，无需再发系统弹窗",
          };
        case "quiet":
          return {
            label: "静默时段",
            badgeClass: "cd-badge--neutral",
            description: "处于静默时段，稍后统一检查通知",
          };
        default:
          return {
            label: "未弹窗",
            badgeClass: "cd-badge--neutral",
            description: "未发送系统弹窗，提醒仅保留在本地收件箱",
          };
      }
    case "merged":
      return {
        label: "已合并通知",
        badgeClass: "cd-badge--collab",
        description: "已并入静默结束后的汇总通知",
      };
    case "pending":
    default:
      return {
        label: "待检查",
        badgeClass: "cd-badge--neutral",
        description: "等待检查系统通知条件",
      };
  }
}

export function labelNativeChannelState(state: string): {
  label: string;
  badgeClass: string;
  degraded: boolean;
} {
  switch (state) {
    case "ready":
      return { label: "通知可用", badgeClass: "cd-badge--ok", degraded: false };
    case "permission_denied":
      return {
        label: "系统权限未开启",
        badgeClass: "cd-badge--warn",
        degraded: true,
      };
    case "init_failed":
    case "send_failed":
    case "unconfirmed":
      return {
        label: "已降级关闭",
        badgeClass: "cd-badge--error",
        degraded: true,
      };
    case "unavailable":
      return {
        label: "当前环境不支持",
        badgeClass: "cd-badge--neutral",
        degraded: false,
      };
    case "off":
    default:
      return { label: "", badgeClass: "cd-badge--neutral", degraded: false };
  }
}

export function labelTrayChannelState(state: string): {
  label: string;
  badgeClass: string;
  ready: boolean;
} {
  if (state === "ready") {
    return { label: "托盘可用", badgeClass: "cd-badge--ok", ready: true };
  }
  return {
    label: "当前环境不可用",
    badgeClass: "cd-badge--neutral",
    ready: false,
  };
}

export function formatUnixTimeHHmm(unixSec: number): string {
  if (!unixSec) return "—";
  const date = new Date(unixSec * 1000);
  if (Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
}

export function formatUnixDateGroup(unixSec: number, now = new Date()): string {
  if (!unixSec) return "更早";
  const date = new Date(unixSec * 1000);
  if (Number.isNaN(date.getTime())) return "更早";
  const startOfToday = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
  ).getTime();
  const startOfDate = new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate(),
  ).getTime();
  const diffDays = Math.round((startOfToday - startOfDate) / 86_400_000);
  const md = `${date.getMonth() + 1} 月 ${date.getDate()} 日`;
  if (diffDays === 0) return `今天 · ${md}`;
  if (diffDays === 1) return `昨天 · ${md}`;
  if (date.getFullYear() === now.getFullYear()) return md;
  return `${date.getFullYear()} 年 ${md}`;
}

export function formatNaturalTime(unixSec: number, now = new Date()): string {
  if (!unixSec) return "—";
  const date = new Date(unixSec * 1000);
  if (Number.isNaN(date.getTime())) return "—";
  const hhmm = formatUnixTimeHHmm(unixSec);
  const startOfToday = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
  ).getTime();
  const startOfDate = new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate(),
  ).getTime();
  const diffDays = Math.round((startOfToday - startOfDate) / 86_400_000);
  if (diffDays === 0) return `今天 ${hhmm}`;
  if (diffDays === 1) return `昨天 ${hhmm}`;
  return `${date.getMonth() + 1}月${date.getDate()}日 ${hhmm}`;
}

export function formatNaturalTimeRange(
  startSec: number,
  endSec: number,
  now = new Date(),
): string {
  if (!startSec && !endSec) return "";
  if (!startSec || startSec === endSec) return formatNaturalTime(endSec || startSec, now);
  const startDate = new Date(startSec * 1000);
  const endDate = new Date(endSec * 1000);
  const sameDay =
    startDate.getFullYear() === endDate.getFullYear() &&
    startDate.getMonth() === endDate.getMonth() &&
    startDate.getDate() === endDate.getDate();
  if (sameDay) {
    return `${formatNaturalTime(startSec, now)} 至 ${formatUnixTimeHHmm(endSec)}`;
  }
  return `${formatNaturalTime(startSec, now)} 至 ${formatNaturalTime(endSec, now)}`;
}

export function formatUtcIso(unixSec: number): string {
  if (!unixSec) return "—";
  const date = new Date(unixSec * 1000);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toISOString();
}

export function labelSubjectAction(subjectType: string): string | null {
  switch (subjectType) {
    case "proposal_batch":
      return "查看审批批次";
    case "commitment":
      return "打开这条承诺";
    case "exchange":
      return "打开这条交流";
    case "work_item":
      return "打开这项工作";
    default:
      return null;
  }
}

export function labelSubjectShort(subjectType: string): string {
  switch (subjectType) {
    case "knowledge_record":
      return "知识记录";
    case "knowledge_type":
      return "知识类型";
    case "proposal_batch":
      return "提案批次";
    case "commitment":
      return "承诺";
    case "exchange":
      return "交流";
    case "work_item":
      return "工作事项";
    case "channel":
      return "通知通道";
    case "external":
      return "外部事项";
    default:
      return "工作对象";
  }
}

export async function openVerifiedSubject(
  workspace: WorkspaceClient,
  subjectType: string,
  subjectId: string,
  onNavigate: (
    next: AppRoute,
    options?: NavigateOptions | SystemSectionId,
  ) => void,
  onError?: (message: string) => void,
): Promise<boolean> {
  if (!subjectId) return false;
  if (subjectType === "proposal_batch") {
    try {
      await workspace.showBatch(subjectId);
      onNavigate("workspace", { params: { tab: "batches", batch: subjectId } });
      return true;
    } catch (err) {
      onError?.("无法打开审批批次：" + errorMessage(err));
      return false;
    }
  }
  if (subjectType === "commitment") {
    try {
      const comm = await workspace.getCommitment(subjectId);
      onNavigate("organization", {
        params: {
          entity: comm.promisorId || comm.promiseeId,
          tab: "commitments",
          commitment: subjectId,
        },
      });
      return true;
    } catch (err) {
      onError?.(`无法打开承诺对象（可能已删除或不可访问）：${errorMessage(err)}`);
      return false;
    }
  }
  if (subjectType === "exchange") {
    try {
      const ex = await workspace.getExchange(subjectId);
      onNavigate("organization", {
        params: {
          entity: ex.participants?.[0] ?? "",
          tab: "exchanges",
          exchange: subjectId,
        },
      });
      return true;
    } catch (err) {
      onError?.(`无法打开交流记录（可能已删除或不可访问）：${errorMessage(err)}`);
      return false;
    }
  }
  if (subjectType === "work_item") {
    try {
      await workspace.getWorkItem(subjectId);
      onNavigate("workitems", {
        params: {
          item: subjectId,
        },
      });
      return true;
    } catch (err) {
      onError?.(`无法打开工作事项（可能已删除或不可访问）：${errorMessage(err)}`);
      return false;
    }
  }
  return false;
}
