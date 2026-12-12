import { Events } from "@wailsio/runtime";
import * as EventService from "../../bindings/github.com/iiishop/CoDesk/internal/desktop/eventservice";
import type { Channels } from "../../bindings/github.com/iiishop/CoDesk/internal/desktop/models";
import type {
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

export type {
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
  trace(id: string): Promise<Chain>;
  inbox(): Promise<Box>;
  markRead(id: string): Promise<void>;
  organization(id: string): Promise<Organization>;
  setPending(
    id: string,
    expected: Organization,
    pending: boolean,
  ): Promise<void>;
  getSettings(): Promise<Settings>;
  saveSettings(settings: Settings): Promise<void>;
  channels(): Promise<Channels>;
  subscribe(handlers: {
    onEvents?: () => void;
    onInbox?: (deliveryId: string) => void;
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
  trace: async (id) => normalizeChain(await EventService.Trace(id)),
  inbox: async () => normalizeBox(await EventService.Inbox()),
  markRead: (id) => EventService.MarkRead(id),
  organization: (id) => EventService.Organization(id),
  setPending: (id, expected, pending) =>
    EventService.SetPending(id, expected, pending),
  getSettings: () => EventService.GetSettings(),
  saveSettings: (settings) => EventService.SaveSettings(settings),
  channels: () => EventService.Channels(),
  subscribe: ({ onEvents, onInbox }) => {
    const cleanups: Array<() => void> = [];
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
    } catch {
      // Browser preview / test environments without Wails runtime
    }
    return () => {
      for (const off of cleanups) {
        try {
          off();
        } catch {
          // ignore cleanup errors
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
      case "commitment":
        return "承诺提醒";
      case "exchange":
        return "交流整理";
      case "settings":
        return "提醒设置";
      default:
        return "本地工作台";
    }
  }
  const readableProvider = providerId.replace(/[_-]+/g, " ").trim();
  if (!readableProvider) return "外部来源";
  return readableProvider.charAt(0).toUpperCase() + readableProvider.slice(1);
}

export function labelEventKindCategory(event: Pick<Event, "providerId" | "sourceType" | "kind">): string {
  if (event.providerId === "local" || event.providerId === "") {
    switch (event.kind) {
      case "overdue":
        return "承诺已逾期";
      case "due":
        return "承诺临近截止";
      case "daily":
        return "待整理交流";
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

export function labelDeliveryState(state: string): {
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
      return {
        label: "未弹窗",
        badgeClass: "cd-badge--neutral",
        description: "前台使用中或频控生效，仅保留在本地收件箱",
      };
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
    case "commitment":
      return "打开这条承诺";
    case "exchange":
      return "打开这条交流";
    default:
      return null;
  }
}

export function labelSubjectShort(subjectType: string): string {
  switch (subjectType) {
    case "commitment":
      return "承诺";
    case "exchange":
      return "交流";
    case "channel":
      return "通知通道";
    case "external":
      return "外部事项";
    default:
      return "工作对象";
  }
}
