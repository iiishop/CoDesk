import { useCallback, useEffect, useRef, useState } from "react";
import type { Metadata as ConnectorMetadata } from "../../../bindings/github.com/iiishop/CoDesk/internal/connector/models";
import { CopyButton } from "../../components/CopyButton";
import { ChevronDownIcon, HistoryIcon } from "../../components/Icons";
import {
  eventOutcomeBadgeClass,
  formatNaturalTime,
  labelEventOutcome,
  labelSourceCategory,
  type Chain,
  type Event,
  type EventClient,
} from "../../services/eventClient";
import { errorMessage } from "../../services/workspaceClient";
import type {
  AppRoute,
  NavigateOptions,
  SystemSectionId,
} from "../../state/router";

interface WorkItemEventsIslandProps {
  workItemId: string;
  events: Event[];
  loading: boolean;
  error: string;
  eventsTick: number;
  eventClient: EventClient;
  connectors: ConnectorMetadata[];
  expanded: boolean;
  dimmedClass?: string;
  sectionRef?: React.RefObject<HTMLElement | null>;
  onToggleExpanded: () => void;
  onRetryLoad: () => void;
  onNavigate: (
    next: AppRoute,
    options?: NavigateOptions | SystemSectionId,
  ) => void;
}

function summarizeRuleSnapshot(event: Event, chain?: Chain): string {
  const edges = chain?.edges ?? [];
  const primary =
    edges.find((e) => e.reasonCode) ??
    edges.find((e) => e.targetType === "rule") ??
    edges[0];
  if (primary) {
    const enabledLabel = primary.enabled ? "已启用" : "已停用";
    const rulePrefix = primary.ruleTitle
      ? `命中规则「${primary.ruleTitle}」（${enabledLabel}）`
      : `规则状态（${enabledLabel}）`;
    if (primary.explanation) {
      return `${rulePrefix} · ${primary.explanation}`;
    }
    if (event.outcome === "merged") {
      return `${rulePrefix} · 已合并至恢复摘要`;
    }
    if (event.outcome === "triggered") {
      return `${rulePrefix} · 已记入本地收件箱`;
    }
    return rulePrefix;
  }
  switch (event.outcome) {
    case "triggered":
      return "已命中提醒规则 · 已记入本地收件箱";
    case "merged":
      return "处于静默或合并窗口 · 已并入恢复摘要";
    case "skipped":
      return "未触发提醒打扰，可前往事件脉络查看原因";
    case "failed":
      return "处理或投递未完成，原始事件已保留";
    default:
      return "已记录到事件脉络";
  }
}

export function WorkItemEventsIsland({
  workItemId,
  events,
  loading,
  error,
  eventsTick,
  eventClient,
  connectors,
  expanded,
  dimmedClass = "",
  sectionRef,
  onToggleExpanded,
  onRetryLoad,
  onNavigate,
}: WorkItemEventsIslandProps) {
  const [traceEpoch, setTraceEpoch] = useState(0);
  const [traceCache, setTraceCache] = useState<Record<string, Chain>>({});
  const [traceErrors, setTraceErrors] = useState<Record<string, string>>({});
  const [traceLoadingIds, setTraceLoadingIds] = useState<
    Record<string, boolean>
  >({});
  const [techOpenIds, setTechOpenIds] = useState<Record<string, boolean>>({});

  const mountedRef = useRef(true);
  const traceEpochRef = useRef(0);
  const traceSeqRef = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Invalidate trace cache whenever eventsTick or workItemId changes
  useEffect(() => {
    const nextEpoch = traceEpochRef.current + 1;
    traceEpochRef.current = nextEpoch;
    setTraceEpoch(nextEpoch);
    setTraceCache({});
    setTraceErrors({});
    setTraceLoadingIds({});
    setTechOpenIds({});
  }, [workItemId, eventsTick]);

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
        if (!isCurrent()) return;
        setTraceCache((prev) => ({ ...prev, [eventId]: chain }));
      } catch (err) {
        if (!isCurrent()) return;
        setTraceErrors((prev) => ({ ...prev, [eventId]: errorMessage(err) }));
      } finally {
        if (isCurrent()) {
          setTraceLoadingIds((prev) => {
            if (!prev[eventId]) return prev;
            const next = { ...prev };
            delete next[eventId];
            return next;
          });
        }
      }
    },
    [eventClient],
  );

  const visibleEvents = events.slice(0, 5);

  // Declarative missing-cache refetch when expanded or after traceEpoch invalidation
  useEffect(() => {
    if (!expanded) return;
    for (const ev of visibleEvents) {
      if (
        !traceCache[ev.id] &&
        !traceLoadingIds[ev.id] &&
        !traceErrors[ev.id]
      ) {
        void loadTrace(ev.id);
      }
    }
  }, [
    expanded,
    traceEpoch,
    visibleEvents,
    traceCache,
    traceLoadingIds,
    traceErrors,
    loadTrace,
  ]);

  const connectorNameById = new Map<string, string>();
  for (const c of connectors) {
    connectorNameById.set(c.providerId, c.displayName);
  }

  const labelEventSource = (ev: Event): string => {
    if (ev.providerId === "local" || ev.providerId === "") {
      return labelSourceCategory(ev.providerId, ev.sourceType);
    }
    const name = connectorNameById.get(ev.providerId) || ev.providerId;
    return `外部同步 · ${name}`;
  };

  const openWorkItemTimeline = () => {
    onNavigate("workspace", {
      params: {
        tab: "timeline",
        workItemId,
      },
    });
  };

  const drawerId = `wi-events-drawer-${workItemId}`;

  return (
    <section
      ref={sectionRef}
      id="wi-events-island"
      className={`cd-island cd-island--quiet cd-wi-events-island ${dimmedClass}`}
      aria-labelledby="wi-events-title"
    >
      <div className="cd-wi-events-head">
        <div className="cd-island-title-group">
          <HistoryIcon size={14} />
          <h3 id="wi-events-title" className="cd-island-title">
            相关事件与提醒记录
          </h3>
          <span className="cd-badge cd-badge--neutral cd-tabular">
            {events.length > 0 ? `${events.length} 条` : "暂无记录"}
          </span>
        </div>

        <div className="cd-actions">
          <button
            type="button"
            className="cd-btn cd-btn--sm"
            aria-expanded={expanded}
            aria-controls={drawerId}
            onClick={onToggleExpanded}
          >
            {expanded ? "收起" : "展开记录"}
          </button>
          <button
            type="button"
            className="cd-btn cd-btn--ghost cd-btn--sm"
            onClick={openWorkItemTimeline}
          >
            去事件脉络查看
          </button>
        </div>
      </div>

      <div
        id={drawerId}
        className={`cd-expand ${expanded ? "cd-expand--open" : ""}`}
      >
        <div className="cd-expand-inner">
          {expanded && (
            <div className="cd-expand-content" style={{ paddingTop: 12 }}>
              {loading ? (
                <div className="cd-wi-trace-list">
                  <div className="cd-skeleton" style={{ height: 48 }} />
                  <div className="cd-skeleton" style={{ height: 48 }} />
                </div>
              ) : error ? (
                <div className="cd-notice cd-notice--error" role="alert">
                  <span>加载相关事件失败：{error}</span>
                  <button
                    type="button"
                    className="cd-btn cd-btn--sm"
                    onClick={onRetryLoad}
                  >
                    重试
                  </button>
                </div>
              ) : visibleEvents.length === 0 ? (
                <p className="cd-hint" style={{ margin: 0 }}>
                  该工作事项还没有触发过提醒或事件记录。状态变化、阻塞变动或已授权的外部同步会自动记录在这里。
                </p>
              ) : (
                <div className="cd-wi-trace-list">
                  {visibleEvents.map((ev) => {
                    const chain = traceCache[ev.id];
                    const edges = chain?.edges ?? [];
                    const primaryEdge =
                      edges.find((e) => e.reasonCode) ??
                      edges.find((e) => e.targetType === "rule") ??
                      edges[0];
                    const techOpen = Boolean(techOpenIds[ev.id]);
                    const techId = `wi-ev-tech-${ev.id}`;
                    const isExternal =
                      ev.providerId !== "" && ev.providerId !== "local";

                    return (
                      <article key={ev.id} className="cd-wi-trace-row">
                        <div className="cd-wi-trace-row-top">
                          <span className="cd-hint cd-tabular">
                            {formatNaturalTime(ev.occurredAt)}
                          </span>
                          <span
                            className={`cd-badge ${
                              isExternal ? "cd-badge--collab" : "cd-badge--neutral"
                            }`}
                          >
                            {labelEventSource(ev)}
                          </span>
                          <span className="cd-wi-trace-title">{ev.title}</span>
                          <span
                            className={`cd-badge ${eventOutcomeBadgeClass(ev.outcome)}`}
                          >
                            {labelEventOutcome(ev.outcome)}
                          </span>
                        </div>

                        <p className="cd-wi-trace-summary">
                          {traceLoadingIds[ev.id]
                            ? "正在读取规则快照…"
                            : traceErrors[ev.id]
                              ? `读取规则快照失败：${traceErrors[ev.id]}`
                              : summarizeRuleSnapshot(ev, chain)}
                        </p>

                        <div className="cd-wi-trace-actions">
                          <button
                            type="button"
                            className="cd-btn cd-btn--ghost cd-btn--sm"
                            onClick={() =>
                              onNavigate("workspace", {
                                params: {
                                  tab: "timeline",
                                  event: ev.id,
                                },
                              })
                            }
                          >
                            查看来龙去脉
                          </button>
                          <button
                            type="button"
                            className="cd-tech-toggle"
                            aria-expanded={techOpen}
                            aria-controls={techId}
                            onClick={() =>
                              setTechOpenIds((prev) => ({
                                ...prev,
                                [ev.id]: !prev[ev.id],
                              }))
                            }
                          >
                            <span>
                              {techOpen ? "收起技术明细" : "查看技术明细"}
                            </span>
                            <ChevronDownIcon
                              size={12}
                              style={{
                                transform: techOpen
                                  ? "rotate(180deg)"
                                  : undefined,
                              }}
                            />
                          </button>
                        </div>

                        <div
                          id={techId}
                          className={`cd-expand ${techOpen ? "cd-expand--open" : ""}`}
                        >
                          <div className="cd-expand-inner">
                            {techOpen && (
                              <div className="cd-expand-content">
                                <div className="cd-tech-box">
                                  <div className="cd-tech-row">
                                    <span className="cd-tech-key">event_id</span>
                                    <span className="cd-tech-val" translate="no">
                                      {ev.id}
                                    </span>
                                    <CopyButton
                                      value={ev.id}
                                      label="复制事件 ID"
                                    />
                                  </div>
                                  {primaryEdge && (
                                    <>
                                      <div className="cd-tech-row">
                                        <span className="cd-tech-key">rule</span>
                                        <span
                                          className="cd-tech-val"
                                          translate="no"
                                        >
                                          {primaryEdge.ruleId}@v
                                          {primaryEdge.ruleVersion} (enabled=
                                          {String(primaryEdge.enabled)})
                                        </span>
                                        <CopyButton
                                          value={`${primaryEdge.ruleId}@v${primaryEdge.ruleVersion}`}
                                          label="复制规则版本"
                                        />
                                      </div>
                                      {primaryEdge.reasonCode && (
                                        <div className="cd-tech-row">
                                          <span className="cd-tech-key">
                                            reason_code
                                          </span>
                                          <span
                                            className="cd-tech-val"
                                            translate="no"
                                          >
                                            {primaryEdge.reasonCode}
                                          </span>
                                        </div>
                                      )}
                                    </>
                                  )}
                                  <div className="cd-tech-row">
                                    <span className="cd-tech-key">
                                      subject_revision
                                    </span>
                                    <span className="cd-tech-val" translate="no">
                                      {ev.subjectType}:{ev.subjectId}@v
                                      {ev.revision}
                                    </span>
                                  </div>
                                  {ev.snapshot && (
                                    <div className="cd-tech-row">
                                      <span className="cd-tech-key">
                                        snapshot
                                      </span>
                                      <span
                                        className="cd-tech-val"
                                        translate="no"
                                      >
                                        {ev.snapshot}
                                      </span>
                                      <CopyButton
                                        value={ev.snapshot}
                                        label="复制事件快照"
                                      />
                                    </div>
                                  )}
                                </div>
                              </div>
                            )}
                          </div>
                        </div>
                      </article>
                    );
                  })}

                  {events.length > 5 && (
                    <div>
                      <button
                        type="button"
                        className="cd-btn cd-btn--ghost cd-btn--sm"
                        onClick={openWorkItemTimeline}
                      >
                        在事件脉络中查看全部 {events.length} 条
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
