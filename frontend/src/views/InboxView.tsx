import { InsightPanel } from "../reminders/InsightPanel";
import { ReminderPanel } from "../reminders/ReminderPanel";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { BatchSummary } from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import { WorkbenchTabs } from "../components/WorkbenchTabs";
import { listPendingBatches } from "../services/pendingBatches";
import { BatchApprovalPanel } from "../components/BatchApprovalPanel";
import { CopyButton } from "../components/CopyButton";
import {
  ChevronDownIcon,
  CloseIcon,
  RefreshIcon,
} from "../components/Icons";
import { RecoveryDigestCard } from "../components/RecoveryDigestCard";
import {
  emptyEventFilter,
  eventOutcomeBadgeClass,
  eventOutcomeDotTone,
  formatNaturalTime,
  formatUnixDateGroup,
  formatUnixTimeHHmm,
  formatUtcIso,
  isSummaryItem,
  labelDeliveryState,
  labelEventOutcome,
  labelSourceCategory,
  labelSubjectAction,
  labelSubjectShort,
  openVerifiedSubject,
  type Chain,
  type Event,
  type EventClient,
  type Item,
} from "../services/eventClient";
import { errorMessage, type WorkspaceClient } from "../services/workspaceClient";
import type {
  AppRoute,
  NavigateOptions,
  SystemSectionId,
} from "../state/router";

interface InboxViewProps {
  overview?: ReactNode;
  onCountChange?: (count: number) => void;
  refreshTick?: number;
  eventClient: EventClient;
  workspace: WorkspaceClient;
  params: URLSearchParams;
  eventsTick: number;
  onNavigate: (
    next: AppRoute,
    options?: NavigateOptions | SystemSectionId,
  ) => void;
  onEventsMutated: () => void;
  onToast?: (toast: {
    title: string;
    detail?: string;
    tone: "ok" | "warn" | "error" | "neutral";
  }) => void;
}

type InboxTab = "today" | "batches" | "inbox" | "timeline";
type InboxReadFilter = "unread" | "read" | "all";
type OutcomeFilter = "" | "triggered" | "merged" | "skipped" | "failed";

const PAGE_SIZE = 50;

function formatSourceOptionKey(providerId: string, sourceType: string): string {
  return JSON.stringify([providerId, sourceType]);
}

function parseSourceOptionKey(key: string): {
  providerId: string;
  sourceType: string;
} {
  if (!key) return { providerId: "", sourceType: "" };
  try {
    const parsed = JSON.parse(key);
    if (
      Array.isArray(parsed) &&
      typeof parsed[0] === "string" &&
      typeof parsed[1] === "string"
    ) {
      return { providerId: parsed[0], sourceType: parsed[1] };
    }
  } catch {
    // fallback for malformed query param
  }
  return { providerId: key, sourceType: "" };
}

function eventTitle(event: Event): string {
  if (event.title || event.subjectType !== "proposal_batch") return event.title;
  return "提案批次" + labelEventOutcome(event.outcome);
}

function summarizeEventLine(event: Event, chain?: Chain): string {
  if (event.subjectType === "proposal_batch") return "批次审批与变更记录";
  const edges = chain?.edges ?? [];
  const primaryRuleEdge =
    edges.find((e) => e.reasonCode) ??
    edges.find((e) => e.targetType === "rule") ??
    edges[0];
  if (primaryRuleEdge) {
    if (event.outcome === "skipped" || event.outcome === "failed") {
      return primaryRuleEdge.explanation;
    }
    const rulePart = primaryRuleEdge.ruleTitle
      ? `命中「${primaryRuleEdge.ruleTitle}」`
      : "";
    if (event.outcome === "merged") {
      return rulePart
        ? `${rulePart} · 已并入离线恢复摘要`
        : "已并入离线恢复摘要";
    }
    if (event.outcome === "triggered") {
      return rulePart
        ? `${rulePart} · 已记入本地收件箱`
        : "已记入本地收件箱";
    }
    return primaryRuleEdge.explanation;
  }
  switch (event.outcome) {
    case "triggered":
      return "符合提醒条件 · 已记入本地收件箱";
    case "merged":
      return "已合并至离线恢复摘要，避免重复打扰";
    case "skipped":
      return "未触发打扰，可展开查看具体原因";
    case "failed":
      return "处理或投递出现异常，本地记录已保留";
    default:
      return "已记录到事件脉络";
  }
}

export function InboxView({
  overview,
  onCountChange,
  refreshTick = 0,
  eventClient,
  workspace,
  params,
  eventsTick,
  onNavigate,
  onEventsMutated,
  onToast,
}: InboxViewProps) {
  const paramsKey = params.toString();
  const parsedParams = useMemo(
    () => new URLSearchParams(paramsKey),
    [paramsKey],
  );

  const focusBatchId = parsedParams.get("batch") ?? "";
  const today = Boolean(overview) && (parsedParams.get("tab") ?? "today") === "today";
  const tab: InboxTab = today ? "today" :
    parsedParams.get("tab") === "timeline"
      ? "timeline"
      : parsedParams.get("tab") === "batches" || Boolean(focusBatchId)
        ? "batches"
        : "inbox";
  useEffect(() => {
    document.getElementById("main-content")?.scrollTo?.(0, 0);
  }, [tab]);

  const outcomeParam = (parsedParams.get("outcome") ?? "") as OutcomeFilter;
  const providerParam = parsedParams.get("providerId") ?? "";
  const sourceTypeParam = parsedParams.get("sourceType") ?? "";
  const kindParam = parsedParams.get("kind") ?? "";
  const subjectTypeParam = parsedParams.get("subjectType") ?? "";
  const subjectIdParam = parsedParams.get("subjectId") ?? "";
  const workItemIdParam = parsedParams.get("workItemId") ?? "";
  const targetTypeParam = parsedParams.get("targetType") ?? "";
  const targetIdParam = parsedParams.get("targetId") ?? "";
  const focusEventId = parsedParams.get("event") ?? "";
  const focusItemId = parsedParams.get("item") ?? "";
  const focusSummaryId = parsedParams.get("summary") ?? "";
  const keywordParam = parsedParams.get("q") ?? "";

  const [readFilter, setReadFilter] = useState<InboxReadFilter>("unread");
  const [boxItems, setBoxItems] = useState<Item[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [hasInbox, setHasInbox] = useState(false);
  const [pending, setPending] = useState<BatchSummary[] | null>(null);
  const [batchError, setBatchError] = useState("");
  const [retry, setRetry] = useState(0);
  const [loadingInbox, setLoadingInbox] = useState(true);
  const [inboxError, setInboxError] = useState("");
  const pendingBatchCount = pending?.length ?? 0;
  const preview = useMemo(() => pending?.slice(0, 3), [pending]);

  useEffect(() => {
    let active = true;
    setBatchError("");
    listPendingBatches(workspace).then(
      rows => { if (active) setPending(rows); },
      err => { if (active) setBatchError(errorMessage(err)); },
    );
    return () => { active = false; };
  }, [workspace, eventsTick, refreshTick, retry]);

  const [allEvents, setAllEvents] = useState<Event[]>([]);
  const [timelineEvents, setTimelineEvents] = useState<Event[]>([]);
  const [loadingTimeline, setLoadingTimeline] = useState(true);
  const [timelineError, setTimelineError] = useState("");
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);

  const [expandedEventIds, setExpandedEventIds] = useState<
    Record<string, boolean>
  >({});
  const [techOpenIds, setTechOpenIds] = useState<Record<string, boolean>>({});
  const [traceEpoch, setTraceEpoch] = useState(0);
  const [traceCache, setTraceCache] = useState<Record<string, Chain>>({});
  const [traceErrors, setTraceErrors] = useState<Record<string, string>>({});
  const [traceLoadingIds, setTraceLoadingIds] = useState<
    Record<string, boolean>
  >({});
  const [flashingEventId, setFlashingEventId] = useState<string | null>(null);
  const [flashingItemId, setFlashingItemId] = useState<string | null>(null);
  const [markingAll, setMarkingAll] = useState(false);

  const mountedRef = useRef(true);
  const inboxSeqRef = useRef(0);
  const timelineSeqRef = useRef(0);
  const traceEpochRef = useRef(0);
  const traceSeqRef = useRef<Map<string, number>>(new Map());
  const eventRowRefs = useRef<Record<string, HTMLElement | null>>({});
  const itemRowRefs = useRef<Record<string, HTMLElement | null>>({});

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      inboxSeqRef.current += 1;
      timelineSeqRef.current += 1;
    };
  }, []);

  const updateRouteParams = useCallback(
    (patch: Record<string, string | undefined>) => {
      const next = new URLSearchParams(paramsKey);
      for (const [k, v] of Object.entries(patch)) {
        if (!v) {
          next.delete(k);
        } else {
          next.set(k, v);
        }
      }
      const record: Record<string, string> = {};
      next.forEach((v, k) => {
        record[k] = v;
      });
      onNavigate("workspace", { params: record });
    },
    [paramsKey, onNavigate],
  );

  // Load inbox items & full timeline metadata for dynamic source discovery (guarded by monotonic inboxSeqRef)
  const loadInboxData = useCallback(async () => {
    const seq = ++inboxSeqRef.current;
    const isCurrent = () => mountedRef.current && inboxSeqRef.current === seq;
    setLoadingInbox(true);
    setInboxError("");
    try {
      const [box, events] = await Promise.all([
        eventClient.inbox(),
        today ? [] : eventClient.timeline(emptyEventFilter()),
      ]);
      if (!isCurrent()) return;
      setHasInbox(true);
      setBoxItems(box.items ?? []);
      setUnreadCount(box.unread ?? 0);
      setAllEvents(events);
    } catch (err) {
      if (!isCurrent()) return;
      setInboxError(errorMessage(err));
    } finally {
      if (isCurrent()) {
        setLoadingInbox(false);
      }
    }
  }, [eventClient, today]);

  useEffect(() => {
    void loadInboxData();
    return () => {
      inboxSeqRef.current += 1;
    };
  }, [loadInboxData, eventsTick, refreshTick, retry]);

  // Load filtered timeline (both workItemEvents and timeline branches share monotonic timelineSeqRef + mountedRef guard)
  const loadTimelineData = useCallback(async () => {
    const seq = ++timelineSeqRef.current;
    const isCurrent = () =>
      mountedRef.current && timelineSeqRef.current === seq;
    setLoadingTimeline(true);
    setTimelineError("");
    try {
      let rows: Event[];
      if (workItemIdParam) {
        const allForWorkItem = await eventClient.workItemEvents(workItemIdParam);
        rows = allForWorkItem.filter((ev) => {
          if (providerParam && ev.providerId !== providerParam) return false;
          if (sourceTypeParam && ev.sourceType !== sourceTypeParam) return false;
          if (kindParam && ev.kind !== kindParam) return false;
          if (outcomeParam && ev.outcome !== outcomeParam) return false;
          return true;
        });
      } else {
        const filter = {
          ...emptyEventFilter(),
          providerId: providerParam,
          sourceType: sourceTypeParam,
          kind: kindParam,
          subjectType: subjectTypeParam,
          subjectId: subjectIdParam,
          outcome: outcomeParam,
          targetType: targetTypeParam && targetIdParam ? targetTypeParam : "",
          targetId: targetTypeParam && targetIdParam ? targetIdParam : "",
        };
        rows = await eventClient.timeline(filter);
      }
      if (!isCurrent()) return;
      setTimelineEvents(rows);
      setVisibleCount((prev) => {
        if (focusEventId) {
          const idx = rows.findIndex((e) => e.id === focusEventId);
          if (idx >= 0) return Math.max(PAGE_SIZE, prev, idx + 1);
        }
        return PAGE_SIZE;
      });
    } catch (err) {
      if (!isCurrent()) return;
      setTimelineError(errorMessage(err));
    } finally {
      if (isCurrent()) {
        setLoadingTimeline(false);
      }
    }
  }, [
    eventClient,
    workItemIdParam,
    providerParam,
    sourceTypeParam,
    kindParam,
    subjectTypeParam,
    subjectIdParam,
    outcomeParam,
    targetTypeParam,
    targetIdParam,
    focusEventId,
  ]);

  useEffect(() => {
    if (tab !== "timeline") return;
    void loadTimelineData();
    return () => {
      timelineSeqRef.current += 1;
    };
  }, [loadTimelineData, eventsTick, tab]);

  const invalidateTraces = useCallback(() => {
    const nextEpoch = traceEpochRef.current + 1;
    traceEpochRef.current = nextEpoch;
    setTraceEpoch(nextEpoch);
    setTraceCache({});
    setTraceErrors({});
    setTraceLoadingIds({});
  }, []);

  const loadTrace = useCallback(
    async (eventId: string) => {
      if (!eventId) return;
      const epoch = traceEpochRef.current;
      const seq = (traceSeqRef.current.get(eventId) ?? 0) + 1;
      traceSeqRef.current.set(eventId, seq);
      const isCurrent = () =>
        mountedRef.current &&
        traceEpochRef.current === epoch &&
        traceSeqRef.current.get(eventId) === seq;
      setTraceLoadingIds((prev) => ({ ...prev, [eventId]: true }));
      setTraceErrors((prev) => {
        if (!prev[eventId]) return prev;
        const next = { ...prev };
        delete next[eventId];
        return next;
      });
      try {
        const chain = await eventClient.trace(eventId);
        if (!isCurrent()) {
          return;
        }
        setTraceCache((prev) => ({ ...prev, [eventId]: chain }));
      } catch (err) {
        if (!isCurrent()) {
          return;
        }
        const msg = errorMessage(err);
        setTraceErrors((prev) => ({ ...prev, [eventId]: msg }));
        onToast?.({
          title: "读取因果详情失败",
          detail: msg,
          tone: "error",
        });
      } finally {
        if (isCurrent()) {
          setTraceLoadingIds((prev) => ({ ...prev, [eventId]: false }));
        }
      }
    },
    [eventClient, onToast],
  );

  // Invalidate all cached/in-flight traces (including collapsed rows) on codesk:events
  useEffect(() => {
    if (eventsTick === 0) return;
    invalidateTraces();
  }, [eventsTick, invalidateTraces]);

  // Single invariant: on timeline tab, every expanded row lacking cache/loading/error loads its trace
  useEffect(() => {
    if (tab !== "timeline") return;
    for (const [id, isOpen] of Object.entries(expandedEventIds)) {
      if (
        isOpen &&
        !traceCache[id] &&
        !traceLoadingIds[id] &&
        !traceErrors[id]
      ) {
        void loadTrace(id);
      }
    }
  }, [
    tab,
    expandedEventIds,
    traceEpoch,
    traceCache,
    traceLoadingIds,
    traceErrors,
    loadTrace,
  ]);

  // Auto-expand and pulse-highlight targeted event from URL
  useEffect(() => {
    if (tab !== "timeline" || !focusEventId) return;
    setExpandedEventIds((prev) => ({ ...prev, [focusEventId]: true }));
    setFlashingEventId(focusEventId);
    const raf = window.requestAnimationFrame(() => {
      eventRowRefs.current[focusEventId]?.scrollIntoView?.({
        behavior: "auto",
        block: "nearest",
      });
    });
    const timer = window.setTimeout(() => setFlashingEventId(null), 1300);
    return () => {
      window.cancelAnimationFrame(raf);
      window.clearTimeout(timer);
    };
  }, [tab, focusEventId, timelineEvents.length]);

  useEffect(() => {
    if (focusSummaryId) setReadFilter("all");
  }, [focusSummaryId]);

  // Auto-highlight targeted inbox item from URL
  useEffect(() => {
    if (tab !== "inbox" || !focusItemId) return;
    setReadFilter("all");
    setFlashingItemId(focusItemId);
    const raf = window.requestAnimationFrame(() => {
      itemRowRefs.current[focusItemId]?.scrollIntoView?.({
        behavior: "auto",
        block: "nearest",
      });
    });
    const timer = window.setTimeout(() => setFlashingItemId(null), 1300);
    return () => {
      window.cancelAnimationFrame(raf);
      window.clearTimeout(timer);
    };
  }, [tab, focusItemId, boxItems.length]);

  const handleOpenSubject = useCallback(
    async (subjectType: string, subjectId: string) => {
      await openVerifiedSubject(
        workspace,
        subjectType,
        subjectId,
        onNavigate,
        (msg) => {
          onToast?.({
            title: "无法打开关联对象",
            detail: msg,
            tone: "error",
          });
        },
      );
    },
    [workspace, onNavigate, onToast],
  );

  const handleMarkRead = useCallback(
    async (id: string) => {
      try {
        await eventClient.markRead(id);
        invalidateTraces();
        await loadInboxData();
        onEventsMutated();
      } catch (err) {
        onToast?.({
          title: "标记已读失败",
          detail: errorMessage(err),
          tone: "error",
        });
      }
    },
    [eventClient, invalidateTraces, loadInboxData, onEventsMutated, onToast],
  );

  const handleMarkAllRead = async () => {
    const unreadItems = boxItems.filter((item) => item.readAt === 0);
    if (unreadItems.length === 0 || markingAll) return;
    setMarkingAll(true);
    try {
      for (const item of unreadItems) {
        await eventClient.markRead(item.id);
      }
      invalidateTraces();
      await loadInboxData();
      onEventsMutated();
      onToast?.({ title: "已将全部提醒标为已读", tone: "ok" });
    } catch (err) {
      await loadInboxData();
      onEventsMutated();
      onToast?.({
        title: "批量标记已读未完成",
        detail: errorMessage(err),
        tone: "error",
      });
    } finally {
      setMarkingAll(false);
    }
  };

  // Map eventId -> Event for enriching inbox cards with natural source & subject
  const eventById = useMemo(() => {
    const map = new Map<string, Event>();
    for (const ev of allEvents) {
      map.set(ev.id, ev);
    }
    return map;
  }, [allEvents]);

  // At most 1 recovery digest card (latest summary item; prefer unread, or focused summary)
  const activeSummary = useMemo(() => {
    const summaries = boxItems.filter((it) => isSummaryItem(it));
    if (summaries.length === 0) return null;
    if (today) return summaries.find(it => it.readAt === 0) ?? null;
    if (focusSummaryId) {
      const found = summaries.find((it) => it.id === focusSummaryId);
      if (found) return found;
    }
    const unreadSummary = summaries.find((it) => it.readAt === 0);
    return unreadSummary ?? (readFilter !== "unread" ? summaries[0] : null);
  }, [boxItems, focusSummaryId, readFilter, today]);

  // Keep historical summaries (other than the 1 top featured card) accessible in the list
  const regularItems = useMemo(
    () =>
      boxItems.filter(
        (it) => !activeSummary || it.id !== activeSummary.id,
      ),
    [boxItems, activeSummary],
  );

  const regularUnreadCount = regularItems.filter(item => !item.readAt).length;

  const visibleInboxItems = useMemo(() => {
    if (readFilter === "read") return regularItems.filter(it => it.readAt !== 0);
    if (readFilter === "unread") {
      return regularItems.filter((it) => it.readAt === 0);
    }
    return regularItems;
  }, [regularItems, readFilter]);

  // Dynamic source options — never hardcode external connectors!
  const sourceOptions = useMemo(() => {
    const map = new Map<string, string>();
    map.set(formatSourceOptionKey("local", "commitment"), "承诺提醒");
    map.set(formatSourceOptionKey("local", "exchange"), "交流整理");
    for (const ev of allEvents) {
      if (ev.providerId && ev.sourceType) {
        const key = formatSourceOptionKey(ev.providerId, ev.sourceType);
        map.set(key, labelSourceCategory(ev.providerId, ev.sourceType));
      }
    }
    return Array.from(map.entries()).map(([value, label]) => ({
      value,
      label,
    }));
  }, [allEvents]);

  const selectedSourceKey =
    providerParam || sourceTypeParam
      ? formatSourceOptionKey(providerParam, sourceTypeParam)
      : "";

  const keywordFilteredTimeline = useMemo(() => {
    const kw = keywordParam.trim().toLowerCase();
    if (!kw) return timelineEvents;
    return timelineEvents.filter((ev) => {
      const sourceLabel = labelSourceCategory(
        ev.providerId,
        ev.sourceType,
      ).toLowerCase();
      return (
        eventTitle(ev).toLowerCase().includes(kw) ||
        sourceLabel.includes(kw) ||
        labelSubjectShort(ev.subjectType).toLowerCase().includes(kw)
      );
    });
  }, [timelineEvents, keywordParam]);

  const hasExternalEvents = useMemo(
    () =>
      allEvents.some(
        (ev) => ev.providerId !== "" && ev.providerId !== "local",
      ),
    [allEvents],
  );

  const pagedTimeline = useMemo(() => {
    const slice = keywordFilteredTimeline.slice(0, visibleCount);
    if (
      focusEventId &&
      !slice.some((ev) => ev.id === focusEventId)
    ) {
      const target = keywordFilteredTimeline.find(
        (ev) => ev.id === focusEventId,
      );
      if (target) {
        return [...slice, target];
      }
    }
    return slice;
  }, [keywordFilteredTimeline, visibleCount, focusEventId]);

  const groupedTimeline = useMemo(() => {
    const groups: Array<{ dateLabel: string; events: Event[] }> = [];
    for (const ev of pagedTimeline) {
      const label = formatUnixDateGroup(ev.occurredAt);
      const last = groups[groups.length - 1];
      if (last && last.dateLabel === label) {
        last.events.push(ev);
      } else {
        groups.push({ dateLabel: label, events: [ev] });
      }
    }
    return groups;
  }, [pagedTimeline]);

  const hasActiveTimelineFilter = Boolean(
    outcomeParam ||
      providerParam ||
      sourceTypeParam ||
      kindParam ||
      workItemIdParam ||
      subjectTypeParam ||
      subjectIdParam ||
      targetTypeParam ||
      targetIdParam ||
      keywordParam,
  );

  const toggleEventExpanded = (eventId: string) => {
    setExpandedEventIds((prev) => ({ ...prev, [eventId]: !prev[eventId] }));
  };

  const count = batchError || inboxError || !pending || !hasInbox
    ? null : pendingBatchCount + unreadCount;
  useEffect(() => {
    if (count !== null) onCountChange?.(count);
  }, [count, onCountChange]);
  const tabs = overview && (
    <WorkbenchTabs
      tab={tab}
      count={count}
      select={value => onNavigate("workspace", { params: {
        tab: value === "batches" && !pendingBatchCount && unreadCount ? "inbox" : value,
      } })}
    />
  );

  const reminders = (today || tab === "inbox") && (
    <ReminderPanel key={tab + eventsTick} workspace={workspace} eventClient={eventClient}
      onNavigate={onNavigate} today={today} inbox={boxItems} />
  );
  if (today) {
    const unread = regularItems.filter(item => !item.readAt);
    return (
      <div className="cd-m4-page cd-workbench">
        {tabs}
        {batchError || inboxError ? (
          <div className="cd-notice cd-notice--error" role="alert">
            待处理列表读取失败，{batchError || inboxError}
            <button className="cd-btn cd-btn--sm" onClick={() => setRetry(n => n + 1)}>重试</button>
          </div>
        ) : count === null ? (
          <div role="status" className="cd-hint">正在读取待办…</div>
        ) : count === 0 ? (
          <div role="status" className="cd-hint">暂无待审批批次或未读提醒</div>
        ) : (
          <section className="cd-island" aria-label="待你处理">
            <div className="cd-island-header">
              <h2 className="cd-island-title">待你处理</h2>
              <div className="cd-actions">
                <button className="cd-btn cd-btn--ghost cd-btn--sm" onClick={() => updateRouteParams({ tab: "batches" })}>
                  待审批 · {pendingBatchCount}
                </button>
                <button className="cd-btn cd-btn--ghost cd-btn--sm" onClick={() => {
                  setReadFilter("unread");
                  updateRouteParams({ tab: "inbox" });
                }}>
                  未读提醒 · {unreadCount}
                </button>
              </div>
            </div>
            {!!preview?.length && (
              <BatchApprovalPanel
                workspace={workspace}
                preview={preview}
                refreshTick={eventsTick}
                onNavigate={onNavigate}
                onMutated={onEventsMutated}
                onToast={onToast}
              />
            )}
            {activeSummary && (
              <RecoveryDigestCard
                summary={activeSummary}
                eventClient={eventClient}
                eventsTick={eventsTick}
                compactMode
                onMarkRead={handleMarkRead}
                onNavigate={onNavigate}
                onOpenSubject={handleOpenSubject}
              />
            )}
            {unread.slice(0, 3).map(item => (
              <div className="cd-island-header cd-workbench-reminder" key={item.id}>
                <span>{item.title}</span>
                <div className="cd-actions">
                  <button className="cd-btn cd-btn--ghost cd-btn--sm" onClick={() =>
                    updateRouteParams(isSummaryItem(item)
                      ? { tab: "inbox", summary: item.id }
                      : item.eventId ? { tab: "timeline", event: item.eventId }
                      : { tab: "timeline", targetType: "inbox", targetId: item.id })
                  }>
                    {isSummaryItem(item) ? "展开该摘要" : "查看来龙去脉"}
                  </button>
                  <button className="cd-btn cd-btn--sm" onClick={() => void handleMarkRead(item.id)}>标为已读</button>
                </div>
              </div>
            ))}
          </section>
        )}
        <InsightPanel key={eventsTick} api={workspace.insights} />
        {reminders}
        {overview}
      </div>
    );
  }

  return (
    <div className={overview ? "cd-m4-page cd-workbench" : "cd-m4-page"}>
      {tabs}
      {(!overview || tab !== "timeline") && (
      <div className="cd-m4-topbar">
        <div className="cd-segmented" role="tablist" aria-label={overview ? "审批与提醒切换" : "收件箱与事件脉络切换"}>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "batches"}
            className="cd-segmented-btn cd-tabular"
            onClick={() => updateRouteParams({ tab: "batches", event: undefined })}
          >
            {pendingBatchCount > 0 ? `待审批批次 · ${pendingBatchCount}` : "待审批批次"}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "inbox"}
            className="cd-segmented-btn cd-tabular"
            onClick={() => updateRouteParams({ tab: "inbox", event: undefined, batch: undefined })}
          >
            {unreadCount > 0 ? `待处理提醒 · ${unreadCount}` : "待处理提醒"}
          </button>
          {!overview && <button
            type="button"
            role="tab"
            aria-selected={tab === "timeline"}
            className="cd-segmented-btn"
            onClick={() => updateRouteParams({ tab: "timeline", batch: undefined })}
          >
            事件脉络
          </button>}
        </div>

        <div className="cd-actions" style={{ gap: 8 }}>
          {tab === "inbox" && (
            <button
              type="button"
              className="cd-btn cd-btn--sm"
              disabled={unreadCount === 0 || markingAll}
              onClick={() => void handleMarkAllRead()}
            >
              {markingAll ? "正在处理…" : "全部标为已读"}
            </button>
          )}
          <button
            type="button"
            className="cd-btn cd-btn--ghost cd-btn--sm"
            onClick={() => onNavigate("system", "system-reminders")}
          >
            提醒设置
          </button>
        </div>
      </div>

      )}

      {reminders}
      {tab === "batches" ? (
        <BatchApprovalPanel
          workspace={workspace}
          focusBatchId={focusBatchId}
          pending={pending ?? undefined}
          onRefresh={() => setRetry(n => n + 1)}
          refreshTick={eventsTick}
          onNavigate={onNavigate}
          onMutated={onEventsMutated}
          onToast={onToast}
        />
      ) : tab === "inbox" ? (
        <>
          {activeSummary && (
            <RecoveryDigestCard
              summary={activeSummary}
              eventClient={eventClient}
              eventsTick={eventsTick}
              defaultExpanded={focusSummaryId === activeSummary.id}
              onMarkRead={handleMarkRead}
              onNavigate={onNavigate}
              onOpenSubject={(st, sid) => void handleOpenSubject(st, sid)}
            />
          )}

          <section className="cd-island" aria-label="本地收件箱列表">
            <div className="cd-island-header">
              <div className="cd-segmented" role="tablist" aria-label="提醒阅读状态筛选">
                <button
                  type="button"
                  role="tab"
                  aria-selected={readFilter === "unread"}
                  className="cd-segmented-btn cd-tabular"
                  onClick={() => setReadFilter("unread")}
                >
                  未读 ({regularUnreadCount})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={readFilter === "read"}
                  className="cd-segmented-btn cd-tabular"
                  onClick={() => setReadFilter("read")}
                >
                  已读 ({regularItems.length - regularUnreadCount})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={readFilter === "all"}
                  className="cd-segmented-btn cd-tabular"
                  onClick={() => setReadFilter("all")}
                >
                  全部 ({regularItems.length})
                </button>
              </div>

              <button
                type="button"
                className="cd-btn cd-btn--ghost cd-btn--sm cd-btn--has-icon"
                onClick={() => {
                  invalidateTraces();
                  setRetry(n => n + 1);
                }}
              >
                <RefreshIcon size={13} />
                <span>刷新</span>
              </button>
            </div>

            {inboxError && (
              <div className="cd-notice cd-notice--error" role="alert">
                <span>读取收件箱失败：{inboxError}</span>
              </div>
            )}

            {loadingInbox ? (
              <div className="cd-inbox-list">
                <div className="cd-skeleton cd-inbox-skeleton" />
                <div className="cd-skeleton cd-inbox-skeleton" />
                <div className="cd-skeleton cd-inbox-skeleton" />
              </div>
            ) : visibleInboxItems.length === 0 ? (
              <div className="cd-empty-state">
                {regularItems.length === 0 && !activeSummary ? (
                  <>
                    <h3 className="cd-empty-title">收件箱还是空的</h3>
                    <p className="cd-empty-desc">
                      当正式承诺临近截止或有待整理交流时，系统会自动在此记录提醒。
                    </p>
                    <button
                      type="button"
                      className="cd-btn cd-btn--sm"
                      onClick={() => onNavigate("system", "system-events-tray")}
                    >
                      前往提醒设置
                    </button>
                  </>
                ) : (
                  <>
                    <h3 className="cd-empty-title">{readFilter === "read" ? "没有已读提醒" : "没有未读提醒"}</h3>
                    <p className="cd-empty-desc">
                      本地提醒与每日交流汇总会显示在这里，离线期间的积压将合并为摘要。
                    </p>
                    <button
                      type="button"
                      className="cd-btn cd-btn--sm"
                      onClick={() => updateRouteParams({ tab: "timeline" })}
                    >
                      查看事件脉络
                    </button>
                  </>
                )}
              </div>
            ) : (
              <div className="cd-inbox-list">
                {visibleInboxItems.map((item) => {
                  const isUnread = item.readAt === 0;
                  const itemIsSummary = isSummaryItem(item);
                  const ev = item.eventId ? eventById.get(item.eventId) : undefined;
                  const sourceLabel = itemIsSummary
                    ? "恢复摘要"
                    : ev
                      ? labelSourceCategory(ev.providerId, ev.sourceType)
                      : "本地提醒";
                  const subjectAction = ev
                    ? labelSubjectAction(ev.subjectType)
                    : null;
                  const isFlashing = flashingItemId === item.id;

                  return (
                    <article
                      key={item.id}
                      ref={(node) => {
                        itemRowRefs.current[item.id] = node;
                      }}
                      className={`cd-inbox-card ${
                        isUnread ? "is-unread" : "is-read"
                      } ${isFlashing ? "is-flashing" : ""}`}
                    >
                      <div className="cd-inbox-card-top">
                        <span
                          className={`cd-unread-dot ${
                            isUnread ? "" : "is-hidden"
                          }`}
                          aria-hidden="true"
                        />
                        <div className="cd-inbox-card-main">
                          <h4 className="cd-inbox-card-title">{item.title}</h4>
                          <p className="cd-inbox-card-sub">
                            {itemIsSummary
                              ? `离线期间汇总的历史摘要（共 ${item.count} 条），可展开或前往事件脉络追溯`
                              : ev
                                ? summarizeEventLine(ev)
                                : "已记入本地收件箱，可查看来龙去脉"}
                          </p>
                        </div>
                        <div className="cd-inbox-card-aside">
                          <span className="cd-inbox-time cd-tabular">
                            {formatNaturalTime(item.createdAt)}
                          </span>
                          <span
                            className={`cd-badge ${
                              itemIsSummary
                                ? "cd-badge--accent"
                                : "cd-badge--neutral"
                            }`}
                          >
                            {sourceLabel}
                          </span>
                        </div>
                      </div>

                      <div className="cd-inbox-card-meta">
                        {subjectAction && ev?.subjectId && (
                          <button
                            type="button"
                            className="cd-entity-link"
                            onClick={() =>
                              void handleOpenSubject(
                                ev.subjectType,
                                ev.subjectId,
                              )
                            }
                          >
                            {subjectAction}
                          </button>
                        )}
                        {!isUnread && (
                          <span className="cd-hint">已读</span>
                        )}

                        <div className="cd-inbox-card-actions">
                          {itemIsSummary && (
                            <button
                              type="button"
                              className="cd-btn cd-btn--ghost cd-btn--sm"
                              onClick={() =>
                                onNavigate("workspace", {
                                  params: {
                                    tab: "inbox",
                                    summary: item.id,
                                  },
                                })
                              }
                            >
                              展开该摘要
                            </button>
                          )}
                          <button
                            type="button"
                            className="cd-btn cd-btn--ghost cd-btn--sm"
                            title="查看该提醒是如何触发的"
                            onClick={() => {
                              if (itemIsSummary) {
                                onNavigate("workspace", {
                                  params: {
                                    tab: "timeline",
                                    targetType: "summary",
                                    targetId: item.id,
                                  },
                                });
                              } else if (item.eventId) {
                                onNavigate("workspace", {
                                  params: {
                                    tab: "timeline",
                                    event: item.eventId,
                                  },
                                });
                              } else {
                                onNavigate("workspace", {
                                  params: {
                                    tab: "timeline",
                                    targetType: "inbox",
                                    targetId: item.id,
                                  },
                                });
                              }
                            }}
                          >
                            查看来龙去脉
                          </button>
                          {isUnread && (
                            <button
                              type="button"
                              className="cd-btn cd-btn--sm"
                              onClick={() => void handleMarkRead(item.id)}
                            >
                              标为已读
                            </button>
                          )}
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        </>
      ) : (
        <section className="cd-island" aria-label="事件脉络">
          {/* Multi-dimensional filter bar */}
          <div className="cd-timeline-filter-bar">
            <div className="cd-segmented" role="tablist" aria-label="按处理结果筛选">
              {(
                [
                  ["", "全部"],
                  ["triggered", "已触发"],
                  ["merged", "已合并"],
                  ["skipped", "已跳过"],
                  ["failed", "失败"],
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value || "all"}
                  type="button"
                  role="tab"
                  aria-selected={outcomeParam === value}
                  className="cd-segmented-btn"
                  onClick={() =>
                    updateRouteParams({
                      tab: "timeline",
                      outcome: value || undefined,
                      event: undefined,
                    })
                  }
                >
                  {label}
                </button>
              ))}
            </div>

            <select
              aria-label="按事件来源筛选"
              className="cd-select cd-m4-select"
              value={selectedSourceKey}
              onChange={(e) => {
                const { providerId, sourceType } = parseSourceOptionKey(
                  e.target.value,
                );
                updateRouteParams({
                  tab: "timeline",
                  providerId: providerId || undefined,
                  sourceType: sourceType || undefined,
                  event: undefined,
                });
              }}
            >
              <option value="">全部来源</option>
              {sourceOptions.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>

            <select
              aria-label="按事件类型筛选"
              className="cd-select cd-m4-select"
              value={kindParam}
              onChange={(e) =>
                updateRouteParams({
                  tab: "timeline",
                  kind: e.target.value || undefined,
                  event: undefined,
                })
              }
            >
              <option value="">全部类型</option>
              <option value="due">承诺临期</option>
              <option value="overdue">承诺逾期</option>
              <option value="daily">交流汇总</option>
              <option value="notification">通知通道</option>
              {["applied", "rejected", "reverted"].map(state =>
                allEvents.some(ev => ev.kind === "batch." + state) && (
                  <option key={state} value={"batch." + state}>批次{labelEventOutcome(state)}</option>
                )
              )}
              {hasExternalEvents && <option value="change">外部进展变化</option>}
            </select>

            {workItemIdParam && (
              <span className="cd-filter-chip">
                <span>关联对象：工作事项（含外部同步）</span>
                <button
                  type="button"
                  className="cd-filter-chip-close"
                  aria-label="清除工作事项筛选"
                  onClick={() =>
                    updateRouteParams({
                      tab: "timeline",
                      workItemId: undefined,
                      event: undefined,
                    })
                  }
                >
                  <CloseIcon size={12} />
                </button>
              </span>
            )}

            {subjectTypeParam && subjectIdParam && (
              <span className="cd-filter-chip">
                <span>关联对象：{labelSubjectShort(subjectTypeParam)}</span>
                <button
                  type="button"
                  className="cd-filter-chip-close"
                  aria-label="清除关联对象筛选"
                  onClick={() =>
                    updateRouteParams({
                      tab: "timeline",
                      subjectType: undefined,
                      subjectId: undefined,
                      event: undefined,
                    })
                  }
                >
                  <CloseIcon size={12} />
                </button>
              </span>
            )}

            {targetTypeParam && targetIdParam && (
              <span className="cd-filter-chip">
                <span>
                  {targetTypeParam === "summary"
                    ? "摘要关联事件"
                    : targetTypeParam === "delivery"
                      ? "通知定位事件"
                      : targetTypeParam === "knowledge_record" ? "知识记录关联事件" : "提醒关联事件"}
                </span>
                <button
                  type="button"
                  className="cd-filter-chip-close"
                  aria-label="清除关联定位筛选"
                  onClick={() =>
                    updateRouteParams({
                      tab: "timeline",
                      targetType: undefined,
                      targetId: undefined,
                      event: undefined,
                    })
                  }
                >
                  <CloseIcon size={12} />
                </button>
              </span>
            )}

            <input
              type="search"
              aria-label="按事件或对象筛选"
              className="cd-recessed-input cd-m4-search"
              value={keywordParam}
              onChange={(e) =>
                updateRouteParams({
                  tab: "timeline",
                  q: e.target.value || undefined,
                })
              }
              placeholder="按事件或对象筛选…"
            />

            {hasActiveTimelineFilter && (
              <button
                type="button"
                className="cd-btn cd-btn--ghost cd-btn--sm"
                onClick={() =>
                  onNavigate("workspace", { params: { tab: "timeline" } })
                }
              >
                清除筛选
              </button>
            )}
          </div>

          {timelineError && (
            <div className="cd-notice cd-notice--error" role="alert">
              <span>读取事件脉络失败：{timelineError}</span>
            </div>
          )}

          {loadingTimeline ? (
            <div className="cd-event-list">
              <div className="cd-skeleton cd-event-skeleton" />
              <div className="cd-skeleton cd-event-skeleton" />
              <div className="cd-skeleton cd-event-skeleton" />
            </div>
          ) : groupedTimeline.length === 0 ? (
            <div className="cd-empty-state">
              <h3 className="cd-empty-title">
                {subjectTypeParam === "commitment"
                  ? "该承诺暂无触发记录"
                  : "当前筛选下暂无事件记录"}
              </h3>
              <p className="cd-empty-desc">
                {subjectTypeParam === "commitment"
                  ? "待定草稿、无截止日期或已结束的承诺不会触发提醒。"
                  : "所有提醒的触发、合并或静默跳过原因都会按时间记录在这里。"}
              </p>
              {hasActiveTimelineFilter && (
                <button
                  type="button"
                  className="cd-btn cd-btn--sm"
                  onClick={() =>
                    onNavigate("workspace", { params: { tab: "timeline" } })
                  }
                >
                  查看全部事件
                </button>
              )}
            </div>
          ) : (
            <div className="cd-event-groups">
              {groupedTimeline.map((group) => (
                <div key={group.dateLabel} className="cd-event-group">
                  <h3 className="cd-event-date-heading">{group.dateLabel}</h3>
                  <div className="cd-event-list">
                    {group.events.map((ev) => {
                      const isOpen = Boolean(expandedEventIds[ev.id]);
                      const isTechOpen = Boolean(techOpenIds[ev.id]);
                      const chain = traceCache[ev.id];
                      const traceError = traceErrors[ev.id] ?? "";
                      const loadingTrace = Boolean(traceLoadingIds[ev.id]);
                      const isFlashing = flashingEventId === ev.id;
                      const dotTone = eventOutcomeDotTone(ev.outcome);
                      const sourceLabel = labelSourceCategory(
                        ev.providerId,
                        ev.sourceType,
                      );
                      const subjectAction = labelSubjectAction(ev.subjectType);
                      const edges = chain?.edges ?? [];
                      const chainItems = chain?.items ?? [];
                      const chainDeliveries = chain?.deliveries ?? [];
                      const primarySummaryItem = chainItems.find((it) =>
                        isSummaryItem(it),
                      );
                      const childSummaryRef = chainItems.find(
                        (it) => it.summaryId !== "",
                      );
                      const targetSummaryId =
                        primarySummaryItem?.id || childSummaryRef?.summaryId || "";
                      const targetSummaryReadAt =
                        primarySummaryItem?.readAt ?? childSummaryRef?.readAt ?? 0;
                      const primaryInboxItem = chainItems.find(
                        (it) => !isSummaryItem(it) && it.summaryId === "",
                      );

                      return (
                        <article
                          key={ev.id}
                          ref={(node) => {
                            eventRowRefs.current[ev.id] = node;
                          }}
                          className={`cd-event-row ${
                            isOpen ? "is-open" : ""
                          } ${isFlashing ? "is-flashing" : ""}`}
                        >
                          <button
                            type="button"
                            className="cd-event-row-trigger"
                            aria-expanded={isOpen}
                            aria-controls={`trace-${ev.id}`}
                            onClick={() => toggleEventExpanded(ev.id)}
                          >
                            <span className="cd-event-time cd-tabular">
                              {formatUnixTimeHHmm(ev.occurredAt)}
                            </span>

                            <span className="cd-event-source-col">
                              <span
                                className={`cd-event-dot cd-event-dot--${dotTone}`}
                                aria-hidden="true"
                              />
                              <span className="cd-badge cd-badge--neutral">
                                {sourceLabel}
                              </span>
                            </span>

                            <span className="cd-event-main-col">
                              <span className="cd-event-title">{eventTitle(ev)}</span>
                              <span className="cd-event-sub">
                                {summarizeEventLine(ev, chain)}
                              </span>
                            </span>

                            <span className="cd-event-aside-col">
                              <span
                                className={`cd-badge ${eventOutcomeBadgeClass(
                                  ev.outcome,
                                )}`}
                              >
                                {labelEventOutcome(ev.outcome)}
                              </span>
                              <ChevronDownIcon
                                size={14}
                                className={`cd-event-chevron ${
                                  isOpen ? "is-rotated" : ""
                                }`}
                              />
                            </span>
                          </button>

                          <div
                            id={`trace-${ev.id}`}
                            className={`cd-expand ${
                              isOpen ? "cd-expand--open" : ""
                            }`}
                          >
                            <div className="cd-expand-inner">
                              {isOpen && (
                                <div className="cd-expand-content">
                                  <div className="cd-trace-panel">
                                    {traceError ? (
                                      <div
                                        className="cd-notice cd-notice--error"
                                        role="alert"
                                      >
                                        <span>读取因果详情失败：{traceError}</span>
                                        <button
                                          type="button"
                                          className="cd-btn cd-btn--sm"
                                          onClick={() => void loadTrace(ev.id)}
                                        >
                                          重试
                                        </button>
                                      </div>
                                    ) : !chain || loadingTrace ? (
                                      <div
                                        role="status"
                                        aria-live="polite"
                                        style={{
                                          display: "flex",
                                          flexDirection: "column",
                                          gap: 8,
                                        }}
                                      >
                                        <span className="cd-hint">正在加载因果脉络…</span>
                                        <div className="cd-skeleton" style={{ width: "60%" }} />
                                        <div className="cd-skeleton" style={{ width: "85%" }} />
                                      </div>
                                    ) : (
                                      <>
                                        {/* Layer 1: 3-step natural language causal chain (ZERO technical fields) */}
                                        <ol className="cd-trace-steps">
                                          {/* Step 1: 发生了什么 */}
                                          <li className="cd-trace-step">
                                            <span
                                              className={`cd-trace-node cd-trace-node--${dotTone}`}
                                              aria-hidden="true"
                                            />
                                            <div className="cd-trace-step-body">
                                              <div className="cd-trace-step-label">
                                                发生了什么
                                              </div>
                                              <p className="cd-trace-step-text">
                                                {eventTitle(ev)}（{formatNaturalTime(ev.occurredAt)}）
                                              </p>
                                              {subjectAction && ev.subjectId && (
                                                <div className="cd-trace-step-actions">
                                                  <button
                                                    type="button"
                                                    className="cd-btn cd-btn--ghost cd-btn--sm"
                                                    onClick={() =>
                                                      void handleOpenSubject(
                                                        ev.subjectType,
                                                        ev.subjectId,
                                                      )
                                                    }
                                                  >
                                                    {subjectAction}
                                                  </button>
                                                </div>
                                              )}
                                            </div>
                                          </li>

                                          {/* Step 2: 命中哪条规则 / 为什么这样处理 */}
                                          <li className="cd-trace-step">
                                            <span
                                              className={`cd-trace-node cd-trace-node--${dotTone}`}
                                              aria-hidden="true"
                                            />
                                            <div className="cd-trace-step-body">
                                              <div className="cd-trace-step-label">
                                                命中规则与处理原因
                                              </div>
                                              {edges.length === 0 ? (
                                                <p className="cd-trace-step-text">
                                                  {summarizeEventLine(ev)}
                                                </p>
                                              ) : (
                                                <ul className="cd-trace-reasons">
                                                  {edges.map((edge, idx) => (
                                                    <li
                                                      key={`${edge.ruleId}-${edge.targetType}-${idx}`}
                                                      className={`cd-trace-reason-item ${
                                                        edge.outcome === "failed"
                                                          ? "is-error"
                                                          : ""
                                                      }`}
                                                    >
                                                      {edge.ruleTitle && (
                                                        <strong className="cd-trace-rule-name">
                                                          {edge.targetType === "delivery"
                                                            ? `系统通知 · ${edge.ruleTitle}`
                                                            : edge.ruleTitle}
                                                        </strong>
                                                      )}
                                                      <span>{edge.ruleId === "manual_review"
                                                        ? labelSubjectShort(edge.targetType) + " · " + labelEventOutcome(edge.outcome)
                                                        : edge.explanation}</span>
                                                    </li>
                                                  ))}
                                                </ul>
                                              )}
                                            </div>
                                          </li>

                                          {/* Step 3: 最终去向与触达情况 */}
                                          <li className="cd-trace-step">
                                            <span
                                              className={`cd-trace-node cd-trace-node--${dotTone}`}
                                              aria-hidden="true"
                                            />
                                            <div className="cd-trace-step-body">
                                              <div className="cd-trace-step-label">
                                                最终去向与触达情况
                                              </div>
                                              <div className="cd-trace-outcomes">
                                                {targetSummaryId ? (
                                                  <div className="cd-trace-outcome-row">
                                                    <span>
                                                      本地收件箱：已并入离线恢复摘要（
                                                      {targetSummaryReadAt === 0
                                                        ? "当前未读"
                                                        : "已读"}
                                                      ）
                                                    </span>
                                                    <button
                                                      type="button"
                                                      className="cd-btn cd-btn--ghost cd-btn--sm"
                                                      onClick={() =>
                                                        onNavigate("workspace", {
                                                          params: {
                                                            tab: "inbox",
                                                            summary: targetSummaryId,
                                                          },
                                                        })
                                                      }
                                                    >
                                                      查看该摘要
                                                    </button>
                                                  </div>
                                                ) : primaryInboxItem ? (
                                                  <div className="cd-trace-outcome-row">
                                                    <span>
                                                      本地收件箱：已加入（
                                                      {primaryInboxItem.readAt === 0
                                                        ? "当前未读"
                                                        : "已读"}
                                                      ）
                                                    </span>
                                                    <button
                                                      type="button"
                                                      className="cd-btn cd-btn--ghost cd-btn--sm"
                                                      onClick={() =>
                                                        onNavigate("workspace", {
                                                          params: {
                                                            tab: "inbox",
                                                            item: primaryInboxItem.id,
                                                          },
                                                        })
                                                      }
                                                    >
                                                      定位到提醒
                                                    </button>
                                                  </div>
                                                ) : (
                                                  <p className="cd-trace-step-text">
                                                    本地收件箱：本次未生成收件箱提醒
                                                  </p>
                                                )}

                                                {chainDeliveries.length > 0 &&
                                                  chainDeliveries.map((del) => {
                                                    const info =
                                                      labelDeliveryState(
                                                        del.state,
                                                        del.errorCode,
                                                      );
                                                    return (
                                                      <div
                                                        key={del.id}
                                                        className="cd-trace-outcome-row"
                                                      >
                                                        <span>
                                                          系统桌面通知：{info.description}
                                                        </span>
                                                        <span
                                                          className={`cd-badge ${info.badgeClass}`}
                                                        >
                                                          {info.label}
                                                        </span>
                                                      </div>
                                                    );
                                                  })}
                                              </div>
                                            </div>
                                          </li>
                                        </ol>

                                        {/* Layer 2: Collapsible technical details drawer (collapsed by default) */}
                                        <div className="cd-tech-drawer-wrap">
                                          <button
                                            type="button"
                                            className="cd-tech-toggle"
                                            aria-expanded={isTechOpen}
                                            aria-controls={`tech-${ev.id}`}
                                            onClick={() =>
                                              setTechOpenIds((prev) => ({
                                                ...prev,
                                                [ev.id]: !isTechOpen,
                                              }))
                                            }
                                          >
                                            <span>
                                              {isTechOpen
                                                ? "收起技术明细"
                                                : "查看技术明细"}
                                            </span>
                                            <ChevronDownIcon
                                              size={12}
                                              className={`cd-event-chevron ${
                                                isTechOpen ? "is-rotated" : ""
                                              }`}
                                            />
                                          </button>

                                          <div
                                            id={`tech-${ev.id}`}
                                            className={`cd-expand ${
                                              isTechOpen
                                                ? "cd-expand--open"
                                                : ""
                                            }`}
                                          >
                                            <div className="cd-expand-inner">
                                              {isTechOpen && (
                                                <div className="cd-expand-content">
                                                  <div
                                                    className="cd-tech-box cd-mono"
                                                    translate="no"
                                                  >
                                                    <dl className="cd-tech-grid">
                                                      <div>
                                                        <dt>event_id</dt>
                                                        <dd className="cd-tech-copy-row">
                                                          <span>{ev.id}</span>
                                                          <CopyButton
                                                            value={ev.id}
                                                            label="复制事件 ID"
                                                          />
                                                        </dd>
                                                      </div>
                                                      <div>
                                                        <dt>source_key</dt>
                                                        <dd className="cd-tech-copy-row">
                                                          <span>{ev.sourceKey || "—"}</span>
                                                          {ev.sourceKey && (
                                                            <CopyButton
                                                              value={ev.sourceKey}
                                                              label="复制来源键"
                                                            />
                                                          )}
                                                        </dd>
                                                      </div>
                                                      <div>
                                                        <dt>provider / source / kind</dt>
                                                        <dd>
                                                          {ev.providerId} / {ev.sourceType} / {ev.kind}
                                                        </dd>
                                                      </div>
                                                      <div>
                                                        <dt>subject / revision</dt>
                                                        <dd>
                                                          {ev.subjectType}:{ev.subjectId || "—"} (rev {ev.revision})
                                                        </dd>
                                                      </div>
                                                      <div>
                                                        <dt>schema_version</dt>
                                                        <dd>{ev.schemaVersion}</dd>
                                                      </div>
                                                      <div>
                                                        <dt>occurred_at (UTC)</dt>
                                                        <dd>{formatUtcIso(ev.occurredAt)}</dd>
                                                      </div>
                                                    </dl>

                                                    {edges.length > 0 && (
                                                      <div className="cd-tech-section">
                                                        <div className="cd-tech-section-title">
                                                          edges ({edges.length})
                                                        </div>
                                                        {edges.map((edge, idx) => (
                                                          <div
                                                            key={`${edge.ruleId}-${idx}`}
                                                            className="cd-tech-line"
                                                          >
                                                            rule={edge.ruleId}@v{edge.ruleVersion} · enabled={String(edge.enabled)} · outcome={edge.outcome} · target={edge.targetType}:{edge.targetId || "—"}
                                                            {edge.reasonCode
                                                              ? ` · reason=${edge.reasonCode}`
                                                              : ""}
                                                          </div>
                                                        ))}
                                                      </div>
                                                    )}

                                                    {chainItems.length > 0 && (
                                                      <div className="cd-tech-section">
                                                        <div className="cd-tech-section-title">
                                                          inbox ({chainItems.length})
                                                        </div>
                                                        {chainItems.map((it) => (
                                                          <div
                                                            key={it.id}
                                                            className="cd-tech-line"
                                                          >
                                                            effect_key={it.id}
                                                            {it.summaryId
                                                              ? ` · summary_id=${it.summaryId}`
                                                              : ""}
                                                            {` · count=${it.count} · read_at=${it.readAt}`}
                                                          </div>
                                                        ))}
                                                      </div>
                                                    )}

                                                    {chainDeliveries.length > 0 && (
                                                      <div className="cd-tech-section">
                                                        <div className="cd-tech-section-title">
                                                          deliveries ({chainDeliveries.length})
                                                        </div>
                                                        {chainDeliveries.map((d) => (
                                                          <div
                                                            key={d.id}
                                                            className="cd-tech-line"
                                                          >
                                                            id={d.id} · channel={d.channel} · state={d.state}
                                                            {d.errorCode
                                                              ? ` · error_code=${d.errorCode}`
                                                              : ""}
                                                            {d.attemptAt
                                                              ? ` · attempt_at=${formatUtcIso(d.attemptAt)}`
                                                              : ""}
                                                          </div>
                                                        ))}
                                                      </div>
                                                    )}

                                                    {ev.snapshot && (
                                                      <div className="cd-tech-section">
                                                        <div className="cd-tech-section-title">
                                                          snapshot
                                                        </div>
                                                        <pre className="cd-tech-snapshot">
                                                          {ev.snapshot}
                                                        </pre>
                                                      </div>
                                                    )}
                                                  </div>
                                                </div>
                                              )}
                                            </div>
                                          </div>
                                        </div>
                                      </>
                                    )}
                                  </div>
                                </div>
                              )}
                            </div>
                          </div>
                        </article>
                      );
                    })}
                  </div>
                </div>
              ))}

              {keywordFilteredTimeline.length > visibleCount && (
                <div style={{ display: "flex", justifyContent: "center", paddingTop: 6 }}>
                  <button
                    type="button"
                    className="cd-btn cd-btn--sm"
                    onClick={() => setVisibleCount((prev) => prev + PAGE_SIZE)}
                  >
                    加载更早的事件（剩余{" "}
                    {keywordFilteredTimeline.length - visibleCount} 条）
                  </button>
                </div>
              )}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
