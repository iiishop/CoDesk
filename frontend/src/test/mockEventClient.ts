import { vi } from "vitest";
import {
  type Board,
  type ReminderRules,
  type Box,
  type Chain,
  type Channels,
  type Delivery,
  type Edge,
  type Event,
  type EventClient,
  type Filter,
  type Item,
  type Organization,
  type Settings,
  validateEventFilter,
  validateEventSettings,
} from "../services/eventClient";

export interface MockEventSeed {
  board?: Board;
  rules?: ReminderRules;
  events?: Event[];
  edges?: Record<string, Edge[]>;
  items?: Item[];
  deliveries?: Delivery[];
  organizations?: Record<string, Organization>;
  settings?: Partial<Settings>;
  channels?: Partial<Channels>;
  nativeActivateResult?: string | (() => string);
  supportedNative?: boolean;
  nowUnix?: () => number;
}

const DEFAULT_SETTINGS: Settings = {
  quietStart: "22:00",
  quietEnd: "08:00",
  resident: false,
  native: false,
  due: true,
  overdue: true,
  daily: true,
  change: true,
};

export function createMockEventClient(seed: MockEventSeed = {}) {
  const events: Event[] = structuredClone(seed.events ?? []);
  const edgesByEvent = new Map<string, Edge[]>();
  for (const [eventId, list] of Object.entries(seed.edges ?? {})) {
    edgesByEvent.set(eventId, structuredClone(list));
  }
  const items: Item[] = structuredClone(seed.items ?? []);
  const deliveries: Delivery[] = structuredClone(seed.deliveries ?? []);
  const organizations = new Map<string, Organization>();
  for (const [id, org] of Object.entries(seed.organizations ?? {})) {
    organizations.set(id, structuredClone(org));
  }

  let settings: Settings = {
    ...DEFAULT_SETTINGS,
    ...(seed.settings ?? {}),
  };
  const supportedNative = seed.supportedNative ?? true;
  let channels: Channels = {
    tray: seed.channels?.tray ?? "ready",
    native: seed.channels?.native ?? (supportedNative ? "off" : "unavailable"),
  };
  const nowUnix = seed.nowUnix ?? (() => Math.floor(Date.now() / 1000));

  const eventListeners = new Set<() => void>();
  const inboxListeners = new Set<(deliveryId: string) => void>();
  const trayListeners = new Set<() => void>();

  const emitEvents = () => {
    for (const cb of eventListeners) cb();
  };
  const emitInbox = (deliveryId: string) => {
    for (const cb of inboxListeners) cb(deliveryId);
  };
  const emitTray = () => {
    for (const cb of trayListeners) cb();
  };

  let rules: ReminderRules = seed.rules ?? {
    version: 1, enabled: false, brief: true, briefTime: "08:30",
    time: "09:30", leadDays: 2, repeat: "once", scope: "all",
    conditions: ["near", "waiting", "blocked", "report", "decision"],
  };
  const client: EventClient = {
    reminderBoard: vi.fn(async (): Promise<Board> => structuredClone(seed.board ?? {
      day: new Date(nowUnix() * 1000).toLocaleDateString("sv-SE"),
      briefDay: "", items: null, brief: null,
    })),
    getReminderRules: vi.fn(async () => structuredClone(rules)),
    saveReminderRules: vi.fn(async (draft: ReminderRules) => {
      if (draft.version !== rules.version) throw Error("revision_conflict");
      rules = structuredClone({ ...draft, version: rules.version + 1 });
      emitEvents();
      return structuredClone(rules);
    }),
    timeline: vi.fn(async (filter: Filter): Promise<Event[]> => {
      validateEventFilter(filter);
      const indexed = events.map((ev, idx) => ({ ev, idx }));
      const matched = indexed.filter(({ ev }) => {
        if (filter.providerId && ev.providerId !== filter.providerId) return false;
        if (filter.sourceType && ev.sourceType !== filter.sourceType) return false;
        if (filter.kind && ev.kind !== filter.kind) return false;
        if (filter.subjectType && ev.subjectType !== filter.subjectType) return false;
        if (filter.subjectId && ev.subjectId !== filter.subjectId) return false;
        if (filter.outcome && ev.outcome !== filter.outcome) return false;
        if (filter.targetType) {
          const edges = edgesByEvent.get(ev.id) ?? [];
          const hasEdge = edges.some(
            (edge) =>
              edge.targetType === filter.targetType &&
              edge.targetId === filter.targetId,
          );
          if (!hasEdge) return false;
        }
        return true;
      });
      matched.sort((a, b) => {
        if (b.ev.occurredAt !== a.ev.occurredAt) {
          return b.ev.occurredAt - a.ev.occurredAt;
        }
        return b.idx - a.idx;
      });
      return structuredClone(matched.map((m) => m.ev));
    }),

    workItemEvents: vi.fn(async (workItemId: string): Promise<Event[]> => {
      if (!workItemId.trim()) {
        throw new Error("invalid_event_input: workItemId is required");
      }
      const matched = events
        .map((ev, idx) => ({ ev, idx }))
        .filter(
          ({ ev }) =>
            ev.workItemId === workItemId ||
            (ev.subjectType === "work_item" && ev.subjectId === workItemId),
        )
        .sort((a, b) => {
          if (b.ev.occurredAt !== a.ev.occurredAt) {
            return b.ev.occurredAt - a.ev.occurredAt;
          }
          return b.idx - a.idx;
        });
      return structuredClone(matched.map((m) => m.ev));
    }),

    trace: vi.fn(async (id: string): Promise<Chain> => {
      const ev = events.find((e) => e.id === id);
      if (!ev) {
        throw new Error(`event_not_found: ${id}`);
      }
      const edges = edgesByEvent.get(id) ?? [];
      const itemTargetIds = new Set(
        edges
          .filter((e) => e.targetType === "inbox" || e.targetType === "summary")
          .map((e) => e.targetId),
      );
      const deliveryTargetIds = new Set(
        edges
          .filter((e) => e.targetType === "delivery")
          .map((e) => e.targetId),
      );
      const matchedItems = items.filter((it) => itemTargetIds.has(it.id));
      const matchedDeliveries = deliveries.filter((d) =>
        deliveryTargetIds.has(d.id),
      );
      return structuredClone({
        event: ev,
        edges,
        items: matchedItems,
        deliveries: matchedDeliveries,
      });
    }),

    inbox: vi.fn(async (): Promise<Box> => {
      const topLevel = items
        .map((it, idx) => ({ it, idx }))
        .filter(({ it }) => it.summaryId === "")
        .sort((a, b) => {
          if (b.it.createdAt !== a.it.createdAt) {
            return b.it.createdAt - a.it.createdAt;
          }
          return b.idx - a.idx;
        })
        .map(({ it }) => it);
      const unread = topLevel.filter((it) => it.readAt === 0).length;
      return structuredClone({
        items: topLevel,
        unread,
      });
    }),

    markRead: vi.fn(async (id: string): Promise<void> => {
      if (!id) {
        throw new Error("invalid_event_input: id is required");
      }
      const targets = items.filter((it) => it.id === id || it.summaryId === id);
      if (targets.length === 0) {
        throw new Error(`event_not_found: ${id}`);
      }
      const ts = nowUnix();
      for (const item of targets) {
        if (item.readAt === 0) {
          item.readAt = ts;
        }
      }
      emitEvents();
    }),

    organization: vi.fn(async (id: string): Promise<Organization> => {
      const org = organizations.get(id);
      if (!org) {
        throw new Error(`event_not_found: ${id}`);
      }
      return structuredClone(org);
    }),

    setPending: vi.fn(
      async (
        id: string,
        expected: Organization,
        pending: boolean,
      ): Promise<void> => {
        const current = organizations.get(id);
        if (
          !current ||
          current.revision !== expected.revision ||
          current.pendingRevision !== expected.pendingRevision ||
          current.organizedRevision !== expected.organizedRevision
        ) {
          throw new Error("revision_conflict: exchange organization changed");
        }
        if (pending) {
          current.pendingRevision =
            Math.max(current.pendingRevision, current.organizedRevision) + 1;
        } else {
          current.organizedRevision = current.pendingRevision;
        }
        emitEvents();
      },
    ),

    getSettings: vi.fn(async (): Promise<Settings> => structuredClone(settings)),

    saveSettings: vi.fn(async (next: Settings): Promise<void> => {
      validateEventSettings(next);
      const saved: Settings = { ...next };
      if (saved.native && channels.native !== "ready") {
        const code =
          typeof seed.nativeActivateResult === "function"
            ? seed.nativeActivateResult()
            : (seed.nativeActivateResult ??
              (supportedNative ? "" : "unavailable"));
        if (code) {
          saved.native = false;
          channels = { ...channels, native: code };
          const failEventId = `evt-native-fail-${events.length + 1}`;
          const failDeliveryId = `del-native-fail-${deliveries.length + 1}`;
          const ts = nowUnix();
          events.push({
            workItemId: "",
            title: "系统通知未能开启",
            sourceKey: failEventId,
            schemaVersion: 1,
            id: failEventId,
            providerId: "local",
            sourceType: "settings",
            kind: "notification",
            subjectType: "channel",
            subjectId: "native",
            revision: 1,
            snapshot: "off",
            occurredAt: ts,
            receivedAt: ts,
            outcome: "failed",
          });
          deliveries.push({
            id: failDeliveryId,
            effectKey: "",
            channel: "native",
            state: "failed",
            attemptAt: 0,
            errorCode: code,
          });
          edgesByEvent.set(failEventId, [
            {
              ruleTitle: "开启系统通知",
              explanation:
                code === "permission_denied"
                  ? "系统未允许通知，提醒仍可在收件箱查看。"
                  : code === "unavailable"
                    ? "当前环境不支持系统通知。"
                    : "系统通知暂时不可用，提醒已保留。",
              ruleId: "notification",
              ruleVersion: 1,
              enabled: false,
              outcome: "failed",
              targetType: "delivery",
              targetId: failDeliveryId,
              reasonCode: code,
              createdAt: ts,
            },
          ]);
        } else {
          channels = { ...channels, native: "ready" };
        }
      } else if (!saved.native && supportedNative) {
        channels = { ...channels, native: "off" };
      }
      settings = saved;
      emitEvents();
    }),

    channels: vi.fn(async (): Promise<Channels> => structuredClone(channels)),

    subscribe: vi.fn(({ onEvents, onInbox, onTray }) => {
      if (onEvents) eventListeners.add(onEvents);
      if (onInbox) inboxListeners.add(onInbox);
      if (onTray) trayListeners.add(onTray);
      return () => {
        if (onEvents) eventListeners.delete(onEvents);
        if (onInbox) inboxListeners.delete(onInbox);
        if (onTray) trayListeners.delete(onTray);
      };
    }),
  };

  return {
    client,
    events,
    edgesByEvent,
    items,
    deliveries,
    organizations,
    getSettingsState: () => structuredClone(settings),
    setChannelsState: (next: Partial<Channels>) => {
      channels = { ...channels, ...next };
    },
    emitEvents,
    emitInbox,
    emitTray,
  };
}
