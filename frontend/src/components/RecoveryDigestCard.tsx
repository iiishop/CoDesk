import { useCallback, useEffect, useMemo, useState } from "react";
import {
  categoryBadgeClass,
  emptyEventFilter,
  formatNaturalTimeRange,
  formatUnixTimeHHmm,
  labelEventKindCategory,
  labelSubjectAction,
  type Event,
  type EventClient,
  type Item,
} from "../services/eventClient";
import { errorMessage } from "../services/workspaceClient";
import type {
  AppRoute,
  NavigateOptions,
  SystemSectionId,
} from "../state/router";

interface RecoveryDigestCardProps {
  summary: Item;
  eventClient: EventClient;
  eventsTick?: number;
  compactMode?: boolean;
  defaultExpanded?: boolean;
  onMarkRead: (id: string) => Promise<void>;
  onNavigate: (
    next: AppRoute,
    options?: NavigateOptions | SystemSectionId,
  ) => void;
  onOpenSubject?: (subjectType: string, subjectId: string) => void;
}

export function RecoveryDigestCard({
  summary,
  eventClient,
  eventsTick = 0,
  compactMode = false,
  defaultExpanded = false,
  onMarkRead,
  onNavigate,
  onOpenSubject,
}: RecoveryDigestCardProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [events, setEvents] = useState<Event[]>([]);
  const [loadingEvents, setLoadingEvents] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("");
  const [marking, setMarking] = useState(false);

  useEffect(() => {
    setExpanded(defaultExpanded);
  }, [defaultExpanded, summary.id]);

  const loadSummaryEvents = useCallback(async () => {
    setLoadingEvents(true);
    setLoadError("");
    try {
      const rows = await eventClient.timeline({
        ...emptyEventFilter(),
        targetType: "summary",
        targetId: summary.id,
      });
      setEvents(rows);
    } catch (err) {
      setLoadError(errorMessage(err));
    } finally {
      setLoadingEvents(false);
    }
  }, [eventClient, summary.id]);

  useEffect(() => {
    let active = true;
    setLoadingEvents(true);
    setLoadError("");
    eventClient
      .timeline({
        ...emptyEventFilter(),
        targetType: "summary",
        targetId: summary.id,
      })
      .then((rows) => {
        if (!active) return;
        setEvents(rows);
        setLoadingEvents(false);
      })
      .catch((err) => {
        if (!active) return;
        setLoadError(errorMessage(err));
        setLoadingEvents(false);
      });
    return () => {
      active = false;
    };
  }, [eventClient, summary.id, summary.count, eventsTick]);

  const itemCount = Math.max(summary.count, events.length, 1);
  const isUnread = summary.readAt === 0;

  const timeRangeText = useMemo(() => {
    if (events.length === 0) {
      return formatNaturalTimeRange(summary.createdAt, summary.createdAt);
    }
    let minTs = events[0].occurredAt;
    let maxTs = events[0].occurredAt;
    for (const ev of events) {
      if (ev.occurredAt && ev.occurredAt < minTs) minTs = ev.occurredAt;
      if (ev.occurredAt && ev.occurredAt > maxTs) maxTs = ev.occurredAt;
    }
    return formatNaturalTimeRange(minTs, maxTs);
  }, [events, summary.createdAt]);

  const categories = useMemo(() => {
    const map = new Map<
      string,
      { label: string; count: number; badgeClass: string }
    >();
    for (const ev of events) {
      const label = labelEventKindCategory(ev);
      const existing = map.get(label);
      if (existing) {
        existing.count += 1;
      } else {
        map.set(label, {
          label,
          count: 1,
          badgeClass: categoryBadgeClass(ev.kind, ev.providerId),
        });
      }
    }
    return Array.from(map.values());
  }, [events]);

  const filteredEvents = useMemo(() => {
    if (!categoryFilter) return events;
    return events.filter(
      (ev) => labelEventKindCategory(ev) === categoryFilter,
    );
  }, [events, categoryFilter]);

  const handleMarkBatchRead = async () => {
    if (!isUnread || marking) return;
    setMarking(true);
    try {
      await onMarkRead(summary.id);
    } finally {
      setMarking(false);
    }
  };

  return (
    <section
      className={`cd-digest-shell ${expanded ? "is-expanded" : ""}`}
      aria-label="离线恢复摘要"
    >
      <div className="cd-digest-card">
        <div className="cd-digest-head">
          <div className="cd-digest-title-wrap">
            <span className="cd-badge cd-badge--accent">恢复摘要</span>
            <h3 className="cd-digest-title cd-tabular">
              离线期间为你汇总了 {itemCount} 条提醒
            </h3>
            {timeRangeText && (
              <span className="cd-digest-time cd-tabular">{timeRangeText}</span>
            )}
          </div>

          <div className="cd-actions" style={{ gap: 6 }}>
            <button
              type="button"
              className="cd-btn cd-btn--primary cd-btn--sm"
              aria-expanded={expanded}
              onClick={() => setExpanded((prev) => !prev)}
            >
              {expanded ? "收起明细" : `展开全部 ${itemCount} 条`}
            </button>
            {isUnread && (
              <button
                type="button"
                className="cd-btn cd-btn--ghost cd-btn--sm"
                disabled={marking}
                onClick={() => void handleMarkBatchRead()}
              >
                {compactMode ? "知道了" : "标记本批已读"}
              </button>
            )}
          </div>
        </div>

        {categories.length > 0 && (
          <div className="cd-digest-chips" aria-label="提醒分类汇总">
            {categories.map((cat) => (
              <span
                key={cat.label}
                className={`cd-badge ${cat.badgeClass} cd-tabular`}
              >
                {cat.label} {cat.count}
              </span>
            ))}
          </div>
        )}

        <div className={`cd-expand cd-digest-expand ${expanded ? "cd-expand--open" : ""}`}>
          <div className="cd-expand-inner">
            <div className="cd-expand-content">
              <div className="cd-digest-body">
                {categories.length > 1 && (
                  <div
                    className="cd-digest-filter-bar"
                    role="group"
                    aria-label="按分类筛选摘要明细"
                  >
                    <button
                      type="button"
                      className={`cd-kind-chip cd-tabular ${
                        categoryFilter === "" ? "is-active" : ""
                      }`}
                      onClick={() => setCategoryFilter("")}
                    >
                      {events.length < itemCount
                        ? `已加载 (${events.length})`
                        : `全部 (${events.length})`}
                    </button>
                    {categories.map((cat) => (
                      <button
                        key={cat.label}
                        type="button"
                        className={`cd-kind-chip cd-tabular ${
                          categoryFilter === cat.label ? "is-active" : ""
                        }`}
                        onClick={() =>
                          setCategoryFilter((prev) =>
                            prev === cat.label ? "" : cat.label,
                          )
                        }
                      >
                        {cat.label} ({cat.count})
                      </button>
                    ))}
                  </div>
                )}

                {loadError ? (
                  <div className="cd-notice cd-notice--error" role="alert">
                    <span>读取摘要明细失败：{loadError}</span>
                    <button
                      type="button"
                      className="cd-btn cd-btn--sm"
                      onClick={() => void loadSummaryEvents()}
                    >
                      重试
                    </button>
                  </div>
                ) : loadingEvents ? (
                  <div className="cd-digest-list">
                    <div className="cd-skeleton" style={{ height: 42 }} />
                    <div className="cd-skeleton" style={{ height: 42 }} />
                  </div>
                ) : filteredEvents.length === 0 ? (
                  <p className="cd-hint" style={{ margin: "6px 0" }}>
                    暂无可展开的明细记录。
                  </p>
                ) : (
                  <>
                    <ul className="cd-digest-list">
                      {filteredEvents.map((ev, index) => {
                        const subjectAction = labelSubjectAction(ev.subjectType);
                        const staggerClass =
                          index < 5 ? `cd-digest-row--stagger-${index}` : "";
                        return (
                          <li
                            key={ev.id}
                            className={`cd-digest-row ${staggerClass}`}
                          >
                            <div className="cd-digest-row-main">
                              <span
                                className={`cd-badge ${categoryBadgeClass(
                                  ev.kind,
                                  ev.providerId,
                                )}`}
                              >
                                {labelEventKindCategory(ev)}
                              </span>
                              <span className="cd-digest-row-title">
                                {ev.title}
                              </span>
                              <span className="cd-digest-row-time cd-tabular">
                                {formatUnixTimeHHmm(ev.occurredAt)}
                              </span>
                            </div>
                            <div className="cd-digest-row-actions">
                              <button
                                type="button"
                                className="cd-btn cd-btn--ghost cd-btn--sm"
                                onClick={() =>
                                  onNavigate("inbox", {
                                    params: {
                                      tab: "timeline",
                                      event: ev.id,
                                    },
                                  })
                                }
                              >
                                查看原因
                              </button>
                              {subjectAction && ev.subjectId && onOpenSubject && (
                                <button
                                  type="button"
                                  className="cd-btn cd-btn--ghost cd-btn--sm"
                                  onClick={() =>
                                    onOpenSubject(ev.subjectType, ev.subjectId)
                                  }
                                >
                                  打开对象
                                </button>
                              )}
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                    {events.length > 0 && events.length < itemCount && (
                      <p className="cd-hint cd-tabular" style={{ margin: "2px 0 0" }}>
                        已展示最近 {events.length} 条，完整 {itemCount} 条请前往事件脉络查看。
                      </p>
                    )}
                  </>
                )}

                <div className="cd-digest-footer">
                  <button
                    type="button"
                    className="cd-btn cd-btn--ghost cd-btn--sm"
                    onClick={() =>
                      onNavigate("inbox", {
                        params: {
                          tab: "timeline",
                          targetType: "summary",
                          targetId: summary.id,
                        },
                      })
                    }
                  >
                    在事件脉络中查看全部 {itemCount} 条
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      {itemCount >= 2 && (
        <div
          className="cd-digest-stack cd-digest-stack--1"
          aria-hidden="true"
        />
      )}
      {itemCount >= 3 && (
        <div
          className="cd-digest-stack cd-digest-stack--2"
          aria-hidden="true"
        />
      )}
    </section>
  );
}
