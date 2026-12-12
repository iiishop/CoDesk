import { useEffect, useMemo, useRef, useState } from "react";
import type {
  Commitment,
  Entity,
  Evidence,
  ExchangeDraft,
} from "../../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import { SendToCanvasPopover } from "../../components/SendToCanvasPopover";
import { wailsCanvasClient, type CanvasClient } from "../../services/canvasClient";
import type {
  AppRoute,
  NavigateOptions,
  SystemSectionId,
} from "../../state/router";
import { HistoryIcon, PlusIcon } from "../../components/Icons";
import {
  daysOverdue,
  emptyRef,
  errorMessage,
  formatShortDate,
  toRfc3339Date,
  utf8ByteRange,
  type WorkspaceClient,
} from "../../services/workspaceClient";
import { labelCommitmentStatus } from "./orgLabels";

export interface CommitmentHighlight {
  commitmentId: string;
  nonce: number;
}

interface CommitmentsPanelProps {
  entity: Entity;
  entities: Entity[];
  exchanges: ExchangeDraft[];
  workspace: WorkspaceClient;
  canvasClient?: CanvasClient;
  refreshTick: number;
  highlightCommitment?: CommitmentHighlight | null;
  onLocateEvidence: (ev: Evidence) => void;
  onNavigate?: (
    next: AppRoute,
    options?: NavigateOptions | SystemSectionId,
  ) => void;
  onOpenTimeline?: (commitmentId: string) => void;
  onMutated: () => void;
  onToast?: (toast: {
    title: string;
    detail?: string;
    tone: "ok" | "warn" | "error" | "neutral";
  }) => void;
}

type DirectionFilter = "all" | "outgoing" | "incoming";
type StatusFilter = "open" | "agreed" | "tentative" | "fulfilled" | "cancelled";

export function CommitmentsPanel({
  entity,
  entities,
  exchanges,
  workspace,
  canvasClient = wailsCanvasClient,
  refreshTick,
  highlightCommitment,
  onLocateEvidence,
  onNavigate,
  onOpenTimeline,
  onMutated,
  onToast,
}: CommitmentsPanelProps) {
  const [direction, setDirection] = useState<DirectionFilter>("all");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("open");
  const [commitments, setCommitments] = useState<Commitment[]>([]);
  const [loading, setLoading] = useState(true);
  const [flashingId, setFlashingId] = useState<string | null>(null);
  const cardRefs = useRef<Record<string, HTMLElement | null>>({});

  // Composer
  const [composeOpen, setComposeOpen] = useState(false);
  const [composeDir, setComposeDir] = useState<"outgoing" | "incoming">(
    "outgoing",
  );
  const [counterpartyId, setCounterpartyId] = useState("");
  const [body, setBody] = useState("");
  const [dueDate, setDueDate] = useState("");
  const [status, setStatus] = useState<"agreed" | "tentative">("agreed");
  const [exchangeId, setExchangeId] = useState("");
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState("");

  // Fulfill inline input
  const [fulfillingId, setFulfillingId] = useState<string | null>(null);
  const [completionNote, setCompletionNote] = useState("");
  const [completionExchangeId, setCompletionExchangeId] = useState("");

  const entityMap = useMemo(() => {
    const m = new Map<string, Entity>();
    for (const e of entities) m.set(e.ref.id, e);
    return m;
  }, [entities]);

  const people = useMemo(
    () => entities.filter((e) => e.kind === "person" && e.ref.id !== entity.ref.id),
    [entities, entity.ref.id],
  );

  useEffect(() => {
    let active = true;
    setLoading(true);
    workspace
      .listCommitments({
        personId: entity.ref.id,
        direction: direction === "all" ? "" : direction,
        openOnly: statusFilter === "open",
        overdueAt: "",
      })
      .then((rows) => {
        if (!active) return;
        setCommitments(rows);
        setLoading(false);
      })
      .catch(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [workspace, entity.ref.id, direction, statusFilter, refreshTick]);

  const filtered = useMemo(() => {
    if (statusFilter === "open") {
      return commitments.filter(
        (c) => c.status === "agreed" || c.status === "tentative",
      );
    }
    return commitments.filter((c) => c.status === statusFilter);
  }, [commitments, statusFilter]);

  useEffect(() => {
    if (!highlightCommitment) return;
    const targetId = highlightCommitment.commitmentId;
    const present = filtered.some((c) => c.ref.id === targetId);
    if (!present) {
      let active = true;
      workspace
        .getCommitment(targetId)
        .then((target) => {
          if (!active) return;
          setDirection("all");
          if (
            target.status === "agreed" ||
            target.status === "tentative" ||
            target.status === "fulfilled" ||
            target.status === "cancelled"
          ) {
            setStatusFilter(target.status);
          }
        })
        .catch(() => undefined);
      return () => {
        active = false;
      };
    }
    setFlashingId(targetId);
    const raf = window.requestAnimationFrame(() => {
      cardRefs.current[targetId]?.scrollIntoView?.({
        behavior: "smooth",
        block: "center",
      });
    });
    const timer = window.setTimeout(() => setFlashingId(null), 1300);
    return () => {
      window.cancelAnimationFrame(raf);
      window.clearTimeout(timer);
    };
  }, [highlightCommitment, filtered, workspace]);

  const handleCreate = async () => {
    setFormError("");
    const otherId = counterpartyId || people[0]?.ref.id || "";
    if (!otherId) {
      setFormError("请先创建另一位人物实体作为承诺对象。");
      return;
    }
    if (!body.trim()) {
      setFormError("请填写承诺内容。");
      return;
    }
    const chosenExchange = exchanges.find((ex) => ex.ref.id === exchangeId);
    const evidence = chosenExchange
      ? {
          source: chosenExchange.ref,
          ...utf8ByteRange(chosenExchange.body, chosenExchange.body.slice(0, 48)),
          quote: chosenExchange.body.slice(0, 48) || chosenExchange.title,
          stance: "support",
        }
      : null;

    setSaving(true);
    try {
      await workspace.saveCommitment({
        ref: emptyRef(),
        promisorId: composeDir === "outgoing" ? entity.ref.id : otherId,
        promiseeId: composeDir === "outgoing" ? otherId : entity.ref.id,
        exchangeId: chosenExchange?.ref.id ?? "",
        body: body.trim(),
        dueAt: dueDate ? toRfc3339Date(dueDate, true) : "",
        status,
        evidence,
        completion: null,
      });
      setBody("");
      setDueDate("");
      setComposeOpen(false);
      onToast?.({ title: "已记录双向承诺", tone: "ok" });
      onMutated();
    } catch (err) {
      setFormError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const handleTransition = async (
    c: Commitment,
    nextStatus: "agreed" | "cancelled",
  ) => {
    try {
      await workspace.saveCommitment({
        ref: c.ref,
        promisorId: c.promisorId,
        promiseeId: c.promiseeId,
        exchangeId: c.exchangeId,
        body: c.body,
        dueAt: c.dueAt,
        status: nextStatus,
        evidence: null,
        completion: null,
      });
      onToast?.({
        title: nextStatus === "agreed" ? "已转为正式约定" : "已取消承诺",
        tone: "ok",
      });
      onMutated();
    } catch (err) {
      onToast?.({
        title: "更新承诺状态失败",
        detail: errorMessage(err),
        tone: "error",
      });
    }
  };

  const handleFulfill = async (c: Commitment) => {
    const note = completionNote.trim();
    if (!note) {
      onToast?.({ title: "请填写履约完成说明", tone: "warn" });
      return;
    }
    try {
      const chosenEx = exchanges.find(
        (ex) => ex.ref.id === (completionExchangeId || c.exchangeId),
      );
      let sourceRef = chosenEx?.ref;
      let startByte = 0;
      let endByte = new TextEncoder().encode(note).length;
      if (!sourceRef) {
        sourceRef = await workspace.recordConversationMessage({
          sessionId: `fulfill-${c.ref.id}`,
          position: 1,
          body: note,
        });
      } else {
        const range = utf8ByteRange(chosenEx!.body, note);
        startByte = range.startByte;
        endByte = range.endByte;
      }

      await workspace.saveCommitment({
        ref: c.ref,
        promisorId: c.promisorId,
        promiseeId: c.promiseeId,
        exchangeId: c.exchangeId,
        body: c.body,
        dueAt: c.dueAt,
        status: "fulfilled",
        evidence: null,
        completion: {
          source: sourceRef,
          startByte,
          endByte,
          quote: note,
          stance: "support",
        },
      });
      setFulfillingId(null);
      setCompletionNote("");
      onToast?.({ title: "已人工确认履约", tone: "ok" });
      onMutated();
    } catch (err) {
      onToast?.({
        title: "标记履约失败",
        detail: errorMessage(err),
        tone: "error",
      });
    }
  };

  const handleOpenEvidence = async (evId: string) => {
    try {
      const ev = await workspace.getEvidence(evId);
      onLocateEvidence(ev);
    } catch (err) {
      onToast?.({
        title: "无法定位证据原文",
        detail: errorMessage(err),
        tone: "error",
      });
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div className="cd-timeline-controls">
        <div className="cd-segmented" role="tablist" aria-label="承诺方向">
          {(
            [
              ["all", "全部"],
              ["outgoing", "我承诺他人"],
              ["incoming", "他人承诺我"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={direction === id}
              className="cd-segmented-btn"
              onClick={() => setDirection(id)}
            >
              {label}
            </button>
          ))}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <select
            aria-label="按承诺状态筛选"
            className="cd-select"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as StatusFilter)}
          >
            <option value="open">全部活跃</option>
            <option value="agreed">正式约定 agreed</option>
            <option value="tentative">待定 tentative</option>
            <option value="fulfilled">已履约 fulfilled</option>
            <option value="cancelled">已取消 cancelled</option>
          </select>

          {filtered.length > 0 && (
            <SendToCanvasPopover
              canvasClient={canvasClient}
              getPayload={() => ({
                kind: "commitment",
                primary: filtered[0],
                all: filtered,
                title: `${entity.name} · 双向承诺`,
              })}
              onNavigate={onNavigate}
              onToast={onToast}
            />
          )}

          <button
            type="button"
            className="cd-btn cd-btn--sm cd-btn--has-icon"
            onClick={() => {
              setCounterpartyId(people[0]?.ref.id ?? "");
              setExchangeId(exchanges[0]?.ref.id ?? "");
              setComposeOpen((prev) => !prev);
            }}
          >
            <PlusIcon size={13} />
            <span>新增承诺</span>
          </button>
        </div>
      </div>

      {/* Inline #7 Composer */}
      <div className={`cd-expand ${composeOpen ? "cd-expand--open" : ""}`}>
        <div className="cd-expand-inner">
          {composeOpen && (
            <div className="cd-expand-content">
              <div className="cd-inline-card">
                <div className="cd-model-grid">
                  <div className="cd-field">
                    <label htmlFor="comm-dir">承诺方向</label>
                    <select
                      id="comm-dir"
                      className="cd-select"
                      value={composeDir}
                      onChange={(e) =>
                        setComposeDir(
                          e.target.value as "outgoing" | "incoming",
                        )
                      }
                    >
                      <option value="outgoing">{entity.name} 承诺对方</option>
                      <option value="incoming">对方承诺 {entity.name}</option>
                    </select>
                  </div>
                  <div className="cd-field">
                    <label htmlFor="comm-other">对方人物</label>
                    <select
                      id="comm-other"
                      className="cd-select"
                      value={counterpartyId}
                      onChange={(e) => setCounterpartyId(e.target.value)}
                    >
                      <option value="">请选择人物…</option>
                      {people.map((p) => (
                        <option key={p.ref.id} value={p.ref.id}>
                          {p.name}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div className="cd-field">
                  <label htmlFor="comm-body">承诺内容</label>
                  <input
                    id="comm-body"
                    type="text"
                    className="cd-recessed-input"
                    value={body}
                    onChange={(e) => setBody(e.target.value)}
                    placeholder="例如：周五前发出传感器方案对比表"
                  />
                </div>

                <div className="cd-model-grid">
                  <div className="cd-field">
                    <label htmlFor="comm-status">确定性</label>
                    <select
                      id="comm-status"
                      className="cd-select"
                      value={status}
                      onChange={(e) =>
                        setStatus(e.target.value as "agreed" | "tentative")
                      }
                    >
                      <option value="agreed">正式约定（agreed）</option>
                      <option value="tentative">口头待定（tentative · 不计逾期）</option>
                    </select>
                  </div>
                  <div className="cd-field">
                    <label htmlFor="comm-due">参考/截止日期（可选）</label>
                    <input
                      id="comm-due"
                      type="date"
                      className="cd-recessed-input cd-tabular"
                      value={dueDate}
                      onChange={(e) => setDueDate(e.target.value)}
                    />
                  </div>
                </div>

                {formError && (
                  <p className="cd-field-error" role="alert">
                    {formError}
                  </p>
                )}

                <div className="cd-actions">
                  <button
                    type="button"
                    className="cd-btn cd-btn--primary cd-btn--sm"
                    disabled={saving}
                    onClick={() => void handleCreate()}
                  >
                    {saving ? "正在保存…" : "保存承诺"}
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

      {loading ? (
        <div className="cd-tint-box">
          <div className="cd-skeleton" style={{ width: "80%", height: 54 }} />
        </div>
      ) : filtered.length === 0 ? (
        <div className="cd-empty-state">
          <h3 className="cd-empty-title">当前筛选下暂无双向承诺</h3>
          <p className="cd-empty-desc">
            关联文档或任务完成不会自动核销承诺，所有履约均需人工显式确认。
          </p>
        </div>
      ) : (
        filtered.map((c) => {
          const isOutgoing = c.promisorId === entity.ref.id;
          const promisorName = entityMap.get(c.promisorId)?.name ?? c.promisorId;
          const promiseeName = entityMap.get(c.promiseeId)?.name ?? c.promiseeId;
          const isTentative = c.status === "tentative";
          const isAgreed = c.status === "agreed";
          // CRITICAL: tentative NEVER triggers overdue alert!
          const overdueDays = isAgreed ? daysOverdue(c.dueAt) : 0;

          return (
            <article
              key={c.ref.id}
              ref={(node) => {
                cardRefs.current[c.ref.id] = node;
              }}
              className={`cd-commitment-card ${
                isTentative
                  ? "cd-commitment-card--tentative"
                  : isAgreed
                    ? "cd-commitment-card--agreed"
                    : "cd-commitment-card--closed"
              } ${flashingId === c.ref.id ? "is-flashing" : ""}`}
            >
              <div className="cd-claim-row-top">
                <div className="cd-claim-semantic">
                  <span
                    className={`cd-badge ${
                      isOutgoing ? "cd-badge--accent" : "cd-badge--collab"
                    }`}
                  >
                    {promisorName} → {promiseeName}
                  </span>
                  <span style={{ fontSize: 14, fontWeight: 560, overflowWrap: "anywhere" }}>
                    {c.body}
                  </span>
                </div>

                <div className="cd-actions" style={{ gap: 6 }}>
                  {isTentative ? (
                    <span className="cd-badge cd-badge--dashed">
                      待定（不计逾期）
                    </span>
                  ) : (
                    <span
                      className={`cd-badge ${
                        c.status === "fulfilled"
                          ? "cd-badge--ok"
                          : c.status === "cancelled"
                            ? "cd-badge--strike"
                            : "cd-badge--neutral"
                      }`}
                    >
                      {labelCommitmentStatus(c.status)}
                    </span>
                  )}

                  {overdueDays > 0 && (
                    <span className="cd-badge cd-badge--error cd-tabular">
                      已逾期 {overdueDays} 天
                    </span>
                  )}
                </div>
              </div>

              <div className="cd-claim-meta">
                {c.dueAt && (
                  <span>
                    {isTentative ? "参考日期：" : "截止："}
                    {formatShortDate(c.dueAt)}
                  </span>
                )}
                {c.evidenceId && (
                  <button
                    type="button"
                    className="cd-evidence-chip"
                    onClick={() => void handleOpenEvidence(c.evidenceId)}
                  >
                    来源证据
                  </button>
                )}
                {onOpenTimeline && (
                  <button
                    type="button"
                    className="cd-trace-chip"
                    onClick={() => onOpenTimeline(c.ref.id)}
                  >
                    <HistoryIcon size={12} />
                    <span>提醒脉络</span>
                  </button>
                )}

                <div className="cd-actions" style={{ marginLeft: "auto", gap: 6 }}>
                  <SendToCanvasPopover
                    canvasClient={canvasClient}
                    compactIconOnly
                    ariaLabel="将此承诺放入画布"
                    getPayload={() => ({
                      kind: "commitment",
                      primary: c,
                      all: [c],
                    })}
                    onNavigate={onNavigate}
                    onToast={onToast}
                  />
                  {isTentative && (
                    <>
                      <button
                        type="button"
                        className="cd-btn cd-btn--sm"
                        onClick={() => void handleTransition(c, "agreed")}
                      >
                        转为正式约定
                      </button>
                      <button
                        type="button"
                        className="cd-btn cd-btn--ghost cd-btn--sm"
                        onClick={() => void handleTransition(c, "cancelled")}
                      >
                        取消
                      </button>
                    </>
                  )}
                  {isAgreed && (
                    <>
                      <button
                        type="button"
                        className="cd-btn cd-btn--sm"
                        onClick={() => {
                          setFulfillingId(
                            fulfillingId === c.ref.id ? null : c.ref.id,
                          );
                          setCompletionNote("");
                          setCompletionExchangeId(c.exchangeId || "");
                        }}
                      >
                        标记已履约
                      </button>
                      <button
                        type="button"
                        className="cd-btn cd-btn--ghost cd-btn--sm"
                        onClick={() => void handleTransition(c, "cancelled")}
                      >
                        取消承诺
                      </button>
                    </>
                  )}
                </div>
              </div>

              {fulfillingId === c.ref.id && (
                <div className="cd-inline-card" style={{ marginTop: 6 }}>
                  <div className="cd-field">
                    <label htmlFor={`fulfill-${c.ref.id}`}>
                      人工履约说明 / 证据摘要
                    </label>
                    <input
                      id={`fulfill-${c.ref.id}`}
                      type="text"
                      className="cd-recessed-input"
                      value={completionNote}
                      onChange={(e) => setCompletionNote(e.target.value)}
                      placeholder="例如：已通过邮件发送对比表并经对方确认"
                    />
                  </div>
                  <div className="cd-actions">
                    <button
                      type="button"
                      className="cd-btn cd-btn--primary cd-btn--sm"
                      onClick={() => void handleFulfill(c)}
                    >
                      确认已履约
                    </button>
                    <button
                      type="button"
                      className="cd-btn cd-btn--ghost cd-btn--sm"
                      onClick={() => setFulfillingId(null)}
                    >
                      取消
                    </button>
                  </div>
                </div>
              )}
            </article>
          );
        })
      )}
    </div>
  );
}
