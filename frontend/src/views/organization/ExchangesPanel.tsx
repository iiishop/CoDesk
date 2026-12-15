import { useEffect, useMemo, useRef, useState } from "react";
import type {
  Entity,
  ExchangeDraft,
} from "../../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import { HistoryIcon, PlusIcon, SparklesIcon } from "../../components/Icons";
import type { EventClient, Organization } from "../../services/eventClient";
import {
  byteRangeToCharRange,
  emptyRef,
  errorMessage,
  formatDateTime,
  toRfc3339Date,
  type WorkspaceClient,
} from "../../services/workspaceClient";

export interface ExchangeAnchorHighlight {
  exchangeId: string;
  startByte: number;
  endByte: number;
  nonce: number;
}

interface ExchangesPanelProps {
  entity: Entity | null;
  entities: Entity[];
  exchanges: ExchangeDraft[];
  readError?: boolean;
  workspace: WorkspaceClient;
  eventClient?: EventClient;
  eventsTick?: number;
  initialCompose?: boolean;
  highlightAnchor?: ExchangeAnchorHighlight | null;
  canRunAgent: boolean;
  onSelectEntity: (entityId: string) => void;
  onFocusExchange: (exchange: ExchangeDraft) => void;
  onExtractProposals: (exchange: ExchangeDraft) => void;
  onOpenTimeline?: (exchangeId: string) => void;
  onMutated: () => void;
  onEventsMutated?: () => void;
  onToast?: (toast: {
    title: string;
    detail?: string;
    tone: "ok" | "warn" | "error" | "neutral";
  }) => void;
}

export function ExchangesPanel({
  entity,
  entities,
  exchanges,
  readError,
  workspace,
  eventClient,
  eventsTick = 0,
  initialCompose = false,
  highlightAnchor,
  canRunAgent,
  onSelectEntity,
  onFocusExchange,
  onExtractProposals,
  onOpenTimeline,
  onMutated,
  onEventsMutated,
  onToast,
}: ExchangesPanelProps) {
  const [composeOpen, setComposeOpen] = useState(initialCompose);
  const [title, setTitle] = useState("");
  const [occurredDate, setOccurredDate] = useState(() =>
    new Date().toISOString().slice(0, 10),
  );
  const [contextText, setContextText] = useState("");
  const [body, setBody] = useState("");
  const [participants, setParticipants] = useState<string[]>(() =>
    entity?.kind === "person" ? [entity.ref.id] : [],
  );
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState("");
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [flashingId, setFlashingId] = useState<string | null>(null);
  const [orgByExchange, setOrgByExchange] = useState<
    Record<string, Organization>
  >({});
  const [togglingOrgId, setTogglingOrgId] = useState<string | null>(null);
  const cardRefs = useRef<Record<string, HTMLElement | null>>({});

  useEffect(() => {
    if (!eventClient || exchanges.length === 0) return;
    let active = true;
    Promise.all(
      exchanges.map(async (ex) => {
        try {
          const org = await eventClient.organization(ex.ref.id);
          return [ex.ref.id, org] as const;
        } catch {
          return null;
        }
      }),
    ).then((entries) => {
      if (!active) return;
      const next: Record<string, Organization> = {};
      for (const pair of entries) {
        if (pair) next[pair[0]] = pair[1];
      }
      setOrgByExchange(next);
    });
    return () => {
      active = false;
    };
  }, [eventClient, exchanges, eventsTick]);

  const handleTogglePending = async (exId: string, nextPending: boolean) => {
    if (!eventClient || togglingOrgId) return;
    const expected = orgByExchange[exId];
    if (!expected) return;
    setTogglingOrgId(exId);
    try {
      await eventClient.setPending(exId, expected, nextPending);
      const fresh = await eventClient.organization(exId);
      setOrgByExchange((prev) => ({ ...prev, [exId]: fresh }));
      onEventsMutated?.();
      onToast?.({
        title: nextPending ? "已标记为待整理交流" : "已标记为已整理",
        tone: "ok",
      });
    } catch (err) {
      try {
        const fresh = await eventClient.organization(exId);
        setOrgByExchange((prev) => ({ ...prev, [exId]: fresh }));
      } catch {
        // ignore refresh error
      }
      onToast?.({
        title: "更新整理状态失败",
        detail: errorMessage(err),
        tone: "error",
      });
    } finally {
      setTogglingOrgId(null);
    }
  };

  useEffect(() => {
    if (initialCompose) {
      setComposeOpen(true);
    }
  }, [initialCompose]);

  useEffect(() => {
    if (!highlightAnchor) return;
    setExpandedIds((prev) => ({ ...prev, [highlightAnchor.exchangeId]: true }));
    setFlashingId(highlightAnchor.exchangeId);
    const el = cardRefs.current[highlightAnchor.exchangeId];
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
    }
    const timer = window.setTimeout(() => setFlashingId(null), 1300);
    return () => window.clearTimeout(timer);
  }, [highlightAnchor]);

  const entityMap = useMemo(() => {
    const m = new Map<string, Entity>();
    for (const e of entities) m.set(e.ref.id, e);
    return m;
  }, [entities]);

  const people = useMemo(
    () => entities.filter((e) => e.kind === "person"),
    [entities],
  );

  const toggleParticipant = (id: string) => {
    setParticipants((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  const handleSave = async (andExtract: boolean) => {
    setFormError("");
    if (!title.trim() || !body.trim()) {
      setFormError("请填写交流主题和原始记录正文。");
      return;
    }
    if (!participants.length || participants.some(id => entityMap.get(id)?.kind !== "person")) {
      setFormError("请选择至少一位参与人员。");
      return;
    }
    setSaving(true);
    try {
      const saved = await workspace.saveExchange({
        ref: emptyRef(),
        title: title.trim(),
        body: body.trim(),
        context: contextText.trim(),
        occurredAt: toRfc3339Date(occurredDate),
        participants,
      });
      setTitle("");
      setContextText("");
      setBody("");
      setComposeOpen(false);
      onMutated();
      if (entity && saved.participants?.includes(entity.ref.id)) onFocusExchange(saved);
      setParticipants(entity?.kind === "person" ? [entity.ref.id] : []);
      onToast?.({ title: "已保存工作交流记录", tone: "ok" });
      if (andExtract) {
        onExtractProposals(saved);
      }
    } catch (err) {
      setFormError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const renderHighlightedBody = (ex: ExchangeDraft) => {
    if (
      highlightAnchor &&
      highlightAnchor.exchangeId === ex.ref.id &&
      highlightAnchor.endByte > highlightAnchor.startByte
    ) {
      const { start, end } = byteRangeToCharRange(
        ex.body,
        highlightAnchor.startByte,
        highlightAnchor.endByte,
      );
      return (
        <>
          {ex.body.slice(0, start)}
          <mark className="cd-anchor-mark">{ex.body.slice(start, end)}</mark>
          {ex.body.slice(end)}
        </>
      );
    }
    return ex.body;
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div className="cd-island-header">
        <span className="cd-hint cd-tabular">
          {entity?.kind === "person" ? "仅显示该人员参与的交流" : "仅显示直接关联当前档案且版本一致的交流"}
          {!readError && ` · 共 ${exchanges.length} 条交流记录`}
        </span>
        <button
          type="button"
          className="cd-btn cd-btn--primary cd-btn--sm cd-btn--has-icon"
          onClick={() => setComposeOpen((prev) => !prev)}
        >
          <PlusIcon size={14} />
          <span>记录交流</span>
        </button>
      </div>

      {/* Inline #7 Exchange Composer */}
      <div className={`cd-expand ${composeOpen ? "cd-expand--open" : ""}`}>
        <div className="cd-expand-inner">
          {composeOpen && (
            <div className="cd-expand-content">
              <div className="cd-inline-card">
                <div className="cd-model-grid">
                  <div className="cd-field">
                    <label htmlFor="ex-title">交流主题</label>
                    <input
                      id="ex-title"
                      type="text"
                      className="cd-recessed-input"
                      value={title}
                      onChange={(e) => setTitle(e.target.value)}
                      placeholder="例如：03-04 视觉定位技术对齐"
                    />
                  </div>
                  <div className="cd-field">
                    <label htmlFor="ex-date">发生日期</label>
                    <input
                      id="ex-date"
                      type="date"
                      className="cd-recessed-input cd-tabular"
                      value={occurredDate}
                      onChange={(e) => setOccurredDate(e.target.value)}
                    />
                  </div>
                </div>

                <div className="cd-field">
                  <label htmlFor="ex-context">背景 / 项目情境（可选）</label>
                  <input
                    id="ex-context"
                    type="text"
                    className="cd-recessed-input"
                    value={contextText}
                    onChange={(e) => setContextText(e.target.value)}
                    placeholder="例如：工业定位预研 · 技术选型评审"
                  />
                </div>

                <p className="cd-hint">保存后可在参与人员的档案中查看，不会自动关联单位。</p>
                {people.length === 0 && <p>请先创建人物档案。</p>}
                {people.length > 0 && (
                  <div className="cd-field">
                    <span className="cd-kv-label">参与者</span>
                    <div className="cd-alias-bar">
                      {people.map((p) => {
                        const selected = participants.includes(p.ref.id);
                        return (
                          <button
                            key={p.ref.id}
                            aria-pressed={selected}
                            type="button"
                            className={`cd-kind-chip ${selected ? "is-active" : ""}`}
                            onClick={() => toggleParticipant(p.ref.id)}
                          >
                            {p.name}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div className="cd-field">
                  <label htmlFor="ex-body">原始记录 / 摘要</label>
                  <textarea
                    id="ex-body"
                    className="cd-textarea"
                    value={body}
                    onChange={(e) => setBody(e.target.value)}
                    placeholder="记录本次交流的关键事实、双方约定与待确认事项…"
                  />
                </div>

                {formError && (
                  <p className="cd-field-error" role="alert">
                    {formError}
                  </p>
                )}

                <div className="cd-actions">
                  <button
                    type="button"
                    className="cd-btn cd-btn--sm"
                    disabled={saving}
                    onClick={() => void handleSave(false)}
                  >
                    {saving ? "正在保存…" : "保存交流"}
                  </button>
                  <button
                    type="button"
                    className="cd-btn cd-btn--primary cd-btn--sm cd-btn--has-icon"
                    disabled={saving}
                    title={
                      canRunAgent
                        ? "保存并由 Personal Agent 提取关系与承诺提案"
                        : "当前离线或未配置模型 API，将打开离线引导"
                    }
                    onClick={() => void handleSave(true)}
                  >
                    <SparklesIcon size={14} />
                    <span>保存并提取提案</span>
                  </button>
                  <button
                    type="button"
                    className="cd-btn cd-btn--ghost cd-btn--sm"
                    onClick={() => setComposeOpen(false)}
                  >
                    取消
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {readError ? <p role="alert">无法核对交流记录，请重新打开档案。</p> : exchanges.length === 0 ? (
        <div className="cd-empty-state">
          <h3 className="cd-empty-title">还没有工作交流记录</h3>
          <p className="cd-empty-desc">
            记录一次会议或沟通摘要，所有关系与承诺都可锚定到原文段落。
          </p>
        </div>
      ) : (
        exchanges.map((ex) => {
          const isExpanded = Boolean(expandedIds[ex.ref.id]);
          const isFlashing = flashingId === ex.ref.id;
          return (
            <article
              key={ex.ref.id}
              ref={(node) => {
                cardRefs.current[ex.ref.id] = node;
              }}
              className={`cd-exchange-card ${isFlashing ? "is-flashing" : ""}`}
              onClick={() => onFocusExchange(ex)}
            >
              <div className="cd-island-header">
                <div style={{ minWidth: 0, flex: 1 }}>
                  <h4
                    style={{
                      margin: 0,
                      fontSize: 15,
                      fontWeight: 620,
                      overflowWrap: "anywhere",
                    }}
                  >
                    {ex.title}
                  </h4>
                  <div className="cd-claim-meta" style={{ marginTop: 4 }}>
                    <span className="cd-tabular">
                      {formatDateTime(ex.occurredAt)}
                    </span>
                    {ex.context && <span>{ex.occurredAt && "· "}{ex.context}</span>}
                    <span className="cd-mono">rev {ex.ref.revision}</span>
                    {(() => {
                      const org = orgByExchange[ex.ref.id];
                      return org && org.pendingRevision > org.organizedRevision ? (
                        <span className="cd-badge cd-badge--warn">待整理</span>
                      ) : null;
                    })()}
                  </div>
                </div>

                <button
                  type="button"
                  className="cd-btn cd-btn--sm cd-btn--has-icon"
                  onClick={(e) => {
                    e.stopPropagation();
                    onFocusExchange(ex);
                    onExtractProposals(ex);
                  }}
                >
                  <SparklesIcon size={14} />
                  <span>提取关系与承诺</span>
                </button>
              </div>

              {ex.participants && ex.participants.length > 0 && (
                <div className="cd-alias-bar">
                  {ex.participants.map((pid) => (
                    <button
                      key={pid}
                      type="button"
                      className="cd-entity-link"
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelectEntity(pid);
                      }}
                    >
                      {entityMap.get(pid)?.name ?? pid}
                    </button>
                  ))}
                </div>
              )}

              <p
                className={`cd-exchange-body ${
                  isExpanded ? "" : "cd-exchange-body--clamped"
                }`}
              >
                {renderHighlightedBody(ex)}
              </p>

              <div className="cd-actions">
                <button
                  type="button"
                  className="cd-btn cd-btn--ghost cd-btn--sm"
                  onClick={(e) => {
                    e.stopPropagation();
                    setExpandedIds((prev) => ({
                      ...prev,
                      [ex.ref.id]: !isExpanded,
                    }));
                  }}
                >
                  {isExpanded ? "收起正文" : "展开全文"}
                </button>
                {onOpenTimeline && (
                  <button
                    type="button"
                    className="cd-btn cd-btn--ghost cd-btn--sm cd-btn--has-icon"
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenTimeline(ex.ref.id);
                    }}
                  >
                    <HistoryIcon size={13} />
                    <span>查看提醒脉络</span>
                  </button>
                )}
                {eventClient && orgByExchange[ex.ref.id] && (() => {
                  const org = orgByExchange[ex.ref.id];
                  const isPending = org.pendingRevision > org.organizedRevision;
                  return (
                    <button
                      type="button"
                      className="cd-btn cd-btn--ghost cd-btn--sm"
                      disabled={togglingOrgId === ex.ref.id}
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleTogglePending(ex.ref.id, !isPending);
                      }}
                    >
                      {isPending ? "标记已整理" : "标记待整理"}
                    </button>
                  );
                })()}
              </div>
            </article>
          );
        })
      )}
    </div>
  );
}
