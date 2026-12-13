import { useEffect, useMemo, useRef, useState } from "react";
import type {
  Claim,
  Entity,
  Evidence,
  ExchangeDraft,
} from "../../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import { PlusIcon } from "../../components/Icons";
import {
  emptyRef,
  errorMessage,
  formatShortDate,
  toRfc3339Date,
  utf8ByteRange,
  type WorkspaceClient,
} from "../../services/workspaceClient";
import {
  isFormalPredicate,
  labelClaimLayer,
  labelClaimStatus,
  labelPredicate,
} from "./orgLabels";

interface DualTimelinePanelProps {
  entity: Entity;
  entities: Entity[];
  exchanges: ExchangeDraft[];
  workspace: WorkspaceClient;
  refreshTick: number;
  onSelectEntity: (entityId: string) => void;
  onLocateEvidence: (ev: Evidence) => void;
  onMutated: () => void;
  onToast?: (toast: {
    title: string;
    detail?: string;
    tone: "ok" | "warn" | "error" | "neutral";
  }) => void;
}

function nextDateString(shortDate: string): string {
  const d = new Date(`${shortDate}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return shortDate;
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/** Traverse supersedes.id chain with cycle guard to find the terminal editable head node. */
function resolveSuccessorHead(
  claims: Claim[],
  predecessorId: string,
): Claim | undefined {
  const visited = new Set<string>([predecessorId]);
  let currentId = predecessorId;
  let head: Claim | undefined;
  while (true) {
    const next = claims.find(
      (c) => c.supersedes?.id === currentId && !visited.has(c.ref.id),
    );
    if (!next) break;
    visited.add(next.ref.id);
    head = next;
    currentId = next.ref.id;
  }
  return head;
}

export function DualTimelinePanel({
  entity,
  entities,
  exchanges,
  workspace,
  refreshTick,
  onSelectEntity,
  onLocateEvidence,
  onMutated,
  onToast,
}: DualTimelinePanelProps) {
  const [timeMode, setTimeMode] = useState<"current" | "history">("current");
  const [historyDate, setHistoryDate] = useState<string>(() =>
    new Date().toISOString().slice(0, 10),
  );
  const [includeHistory, setIncludeHistory] = useState(false);

  const [formalClaims, setFormalClaims] = useState<Claim[]>([]);
  const [collabClaims, setCollabClaims] = useState<Claim[]>([]);
  const [loading, setLoading] = useState(true);

  const [expandedEvidenceId, setExpandedEvidenceId] = useState<string | null>(
    null,
  );
  const [evidenceCache, setEvidenceCache] = useState<Record<string, Evidence>>(
    {},
  );

  // Add or replace claim inline form
  const [composerOpen, setComposerOpen] = useState(false);
  const [replaceTarget, setReplaceTarget] = useState<{
    claim: Claim;
    mode: "transition" | "correction";
    origValidFromIso: string;
    origValidFromDate: string;
    origValidToIso: string;
    origValidToDate: string;
  } | null>(null);
  const [jumpSuccessorFor, setJumpSuccessorFor] = useState<string | null>(null);
  const [flashingClaimId, setFlashingClaimId] = useState<string | null>(null);
  const claimCardRefs = useRef<Record<string, HTMLElement | null>>({});
  const [predicate, setPredicate] = useState<string>("reports_to");
  const [objectId, setObjectId] = useState<string>("");
  const [valueText, setValueText] = useState<string>("");
  const [projectId, setProjectId] = useState<string>("");
  const [layer, setLayer] = useState<string>("fact");
  const [validFrom, setValidFrom] = useState<string>(() =>
    new Date().toISOString().slice(0, 10),
  );
  const [validTo, setValidTo] = useState<string>("");
  const [sourceExchangeId, setSourceExchangeId] = useState<string>("");
  const [evidenceQuote, setEvidenceQuote] = useState<string>("");
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState("");

  const entityMap = useMemo(() => {
    const map = new Map<string, Entity>();
    for (const e of entities) map.set(e.ref.id, e);
    return map;
  }, [entities]);

  const people = useMemo(
    () => entities.filter((e) => e.kind === "person" && e.ref.id !== entity.ref.id),
    [entities, entity.ref.id],
  );
  const projects = useMemo(
    () => entities.filter((e) => e.kind === "project"),
    [entities],
  );

  useEffect(() => {
    let active = true;
    setLoading(true);
    const validAt =
      timeMode === "history" && historyDate
        ? toRfc3339Date(historyDate, true)
        : "";
    const knownAt =
      timeMode === "history" && historyDate
        ? toRfc3339Date(historyDate, true)
        : "";

    workspace.claimTimeline({
      entityId: entity.ref.id, predicate: "", validAt, knownAt, includeHistory,
    }).then(claims => {
      if (!active) return;
      setFormalClaims(claims.filter(c => isFormalPredicate(c.predicate)));
      setCollabClaims(claims.filter(c => !isFormalPredicate(c.predicate)));
      setLoading(false);
    }).catch(() => {
      if (!active) return;
      setFormalClaims([]);
      setCollabClaims([]);
      setLoading(false);
    });

    return () => {
      active = false;
    };
  }, [
    workspace,
    entity.ref.id,
    timeMode,
    historyDate,
    includeHistory,
    refreshTick,
  ]);

  const keyDates = useMemo(() => {
    const dates = new Set<string>();
    for (const c of [...formalClaims, ...collabClaims]) {
      if (c.validFrom) dates.add(formatShortDate(c.validFrom));
      if (c.validTo) dates.add(formatShortDate(c.validTo));
    }
    return Array.from(dates).sort().slice(-4);
  }, [formalClaims, collabClaims]);

  const handleToggleEvidence = async (evId: string) => {
    if (expandedEvidenceId === evId) {
      setExpandedEvidenceId(null);
      return;
    }
    setExpandedEvidenceId(evId);
    if (!evidenceCache[evId]) {
      try {
        const ev = await workspace.getEvidence(evId);
        setEvidenceCache((prev) => ({ ...prev, [evId]: ev }));
      } catch {
        // ignore
      }
    }
  };

  const openNewClaimForm = () => {
    setReplaceTarget(null);
    setPredicate("reports_to");
    setObjectId(people[0]?.ref.id ?? "");
    setValueText("");
    setProjectId(projects[0]?.ref.id ?? "");
    setLayer("fact");
    setValidFrom(new Date().toISOString().slice(0, 10));
    setValidTo("");
    setSourceExchangeId(exchanges[0]?.ref.id ?? "");
    setEvidenceQuote("");
    setFormError("");
    setComposerOpen(true);
  };

  // Scroll and flash terminal successor head claim when navigated from a predecessor with changedAt
  useEffect(() => {
    if (!jumpSuccessorFor) return;
    const all = [...formalClaims, ...collabClaims];
    const successor = resolveSuccessorHead(all, jumpSuccessorFor);
    if (!successor) return;
    setJumpSuccessorFor(null);
    setFlashingClaimId(successor.ref.id);
    claimCardRefs.current[successor.ref.id]?.scrollIntoView?.({
      behavior: "smooth",
      block: "center",
    });
    const timer = window.setTimeout(() => setFlashingClaimId(null), 1300);
    return () => window.clearTimeout(timer);
  }, [jumpSuccessorFor, formalClaims, collabClaims]);

  const handleViewSuccessor = (predecessorId: string) => {
    setIncludeHistory(true);
    setJumpSuccessorFor(predecessorId);
  };

  const openReplaceForm = (claim: Claim, mode: "transition" | "correction") => {
    const origValidFromIso = claim.validFrom;
    const origValidFromDate = claim.validFrom
      ? formatShortDate(claim.validFrom)
      : "";
    const origValidToIso = claim.validTo;
    const origValidToDate = claim.validTo ? formatShortDate(claim.validTo) : "";

    setReplaceTarget({
      claim,
      mode,
      origValidFromIso,
      origValidFromDate,
      origValidToIso,
      origValidToDate,
    });
    setPredicate(claim.predicate);
    setObjectId(claim.objectId);
    setValueText(claim.value);
    setProjectId(claim.projectId);
    setLayer(claim.layer);
    if (mode === "correction") {
      setValidFrom(origValidFromDate);
    } else {
      const today = new Date().toISOString().slice(0, 10);
      setValidFrom(
        !origValidFromDate || today > origValidFromDate
          ? today
          : nextDateString(origValidFromDate),
      );
    }
    setValidTo(origValidToDate);
    setSourceExchangeId(exchanges[0]?.ref.id ?? "");
    setEvidenceQuote("");
    setFormError("");
    setComposerOpen(true);
  };

  const usesObject = replaceTarget ? !!replaceTarget.claim.objectId :
    predicate === "reports_to" || predicate === "collaborates_with";
  const handleSaveClaim = async () => {
    setFormError("");
    if (usesObject && !objectId) {
      setFormError("请选择目标人物实体。");
      return;
    }
    if (!usesObject && !valueText.trim()) {
      setFormError("请填写具体内容。");
      return;
    }
    if (predicate === "collaborates_with" && (!projectId || !validTo)) {
      setFormError("实际协作关系必须指定关联项目和有效截止日期。");
      return;
    }

    const chosenExchange = exchanges.find((ex) => ex.ref.id === sourceExchangeId);
    if (!chosenExchange) {
      setFormError("每条关系/声明必须关联一条交流原文作为证据，请先记录一次交流。");
      return;
    }

    const quote =
      evidenceQuote.trim() || chosenExchange.body.slice(0, 60) || chosenExchange.title;
    const range = utf8ByteRange(chosenExchange.body, quote);

    const finalValidFrom =
      replaceTarget &&
      validFrom === replaceTarget.origValidFromDate &&
      replaceTarget.origValidFromIso
        ? replaceTarget.origValidFromIso
        : toRfc3339Date(validFrom);

    const finalValidTo = !validTo
      ? ""
      : replaceTarget &&
          validTo === replaceTarget.origValidToDate &&
          replaceTarget.origValidToIso
        ? replaceTarget.origValidToIso
        : toRfc3339Date(validTo, true);

    setSaving(true);
    try {
      await workspace.saveClaim({
        subjectId: entity.ref.id,
        predicate,
        objectId: usesObject ? objectId : "",
        value: usesObject ? "" : valueText.trim(),
        projectId: predicate === "collaborates_with" ? projectId : "",
        layer,
        status: "confirmed",
        validFrom: finalValidFrom,
        validTo: finalValidTo,
        supersedes: replaceTarget ? replaceTarget.claim.ref : emptyRef(),
        replaceMode: replaceTarget ? replaceTarget.mode : "",
        evidence: [
          {
            source: chosenExchange.ref,
            startByte: range.startByte,
            endByte: range.endByte,
            quote,
            stance: "support",
          },
        ],
      });
      setComposerOpen(false);
      setReplaceTarget(null);
      onToast?.({
        title: replaceTarget
          ? replaceTarget.mode === "transition"
            ? "已关闭旧有效期并写入新关系"
            : "已标记旧条目失效并写入纠错记录"
          : "已写入组织关系",
        tone: "ok",
      });
      onMutated();
    } catch (err) {
      setFormError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const renderClaimCard = (claim: Claim, track: "formal" | "collab") => {
    const nowIso = new Date().toISOString();
    const isEnded =
      (Boolean(claim.validTo) && claim.validTo <= nowIso) ||
      claim.status === "superseded" ||
      claim.status === "rejected";
    const isSubjectView = claim.subjectId === entity.ref.id;
    const isWithinOpenOrFuture = !claim.validTo || claim.validTo > nowIso;
    const hasScheduledChange =
      isSubjectView &&
      claim.status === "confirmed" &&
      Boolean(claim.changedAt) &&
      isWithinOpenOrFuture;
    const canMutateClaim =
      isSubjectView &&
      claim.status === "confirmed" &&
      !claim.changedAt &&
      isWithinOpenOrFuture;
    const isFlashing = flashingClaimId === claim.ref.id;
    const targetEntity = claim.objectId ? entityMap.get(claim.objectId) : null;
    const projectEntity = claim.projectId ? entityMap.get(claim.projectId) : null;
    const isDashedLayer =
      claim.layer === "inference" || claim.layer === "hypothesis";
    const expandedRef = claim.evidenceRefs?.find(ev => ev.id === expandedEvidenceId);
    const expandedEv = expandedRef ? evidenceCache[expandedRef.id] : undefined;

    return (
      <article
        key={claim.ref.id}
        ref={(node) => {
          claimCardRefs.current[claim.ref.id] = node;
        }}
        data-claim-id={claim.ref.id}
        className={`cd-claim-card ${
          track === "formal" ? "cd-claim-card--formal" : "cd-claim-card--collab"
        } ${isEnded ? "cd-claim-card--ended" : ""} ${
          isFlashing ? "is-flashing" : ""
        }`}
      >
        <div className="cd-claim-row-top">
          <div className="cd-claim-semantic">
            <strong style={{ fontSize: 13.5 }}>
              {labelPredicate(claim.predicate)}
            </strong>
            {claim.objectId ? (
              <button
                type="button"
                className="cd-entity-link"
                onClick={() => onSelectEntity(claim.objectId)}
              >
                {targetEntity?.name ?? claim.objectId}
              </button>
            ) : (
              <span style={{ fontSize: 13.5, overflowWrap: "anywhere" }}>
                {claim.value}
              </span>
            )}
            {track === "collab" && (
              <span className="cd-badge cd-badge--collab">
                {projectEntity
                  ? `项目：${projectEntity.name}`
                  : `情境：${labelPredicate(claim.predicate)}`}
              </span>
            )}
          </div>

          <div className="cd-actions" style={{ gap: 6 }}>
            <span
              className={`cd-badge ${
                isDashedLayer
                  ? "cd-badge--dashed"
                  : claim.layer === "observation"
                    ? "cd-badge--accent"
                    : "cd-badge--neutral"
              }`}
            >
              {labelClaimLayer(claim.layer)}
            </span>
            <span
              className={`cd-badge ${
                claim.status === "confirmed"
                  ? "cd-badge--ok"
                  : claim.status === "pending"
                    ? "cd-badge--warn"
                    : "cd-badge--strike"
              }`}
            >
              {labelClaimStatus(claim.status)}
            </span>
          </div>
        </div>

        <div className="cd-claim-meta">
          {(claim.validFrom || claim.validTo) && <span>
            生效：{formatShortDate(claim.validFrom)} —{" "}
            {claim.validTo
              ? `${formatShortDate(claim.validTo)}${claim.validTo <= nowIso ? " · 已结束" : ""}`
              : "至今"}
          </span>}
          <span>记录于 {formatShortDate(claim.recordedAt)}</span>

          {claim.evidenceRefs?.length ? claim.evidenceRefs.map((ev, index) => (
            <button
              type="button"
              key={ev.id}
              className="cd-evidence-chip"
              aria-expanded={ev.id === expandedEvidenceId}
              onClick={() => void handleToggleEvidence(ev.id)}
            >
              <span>
                证据（{ev.stance === "contradict" ? "反证" : "支持"}）{claim.evidenceRefs!.length > 1 && index + 1}
              </span>
            </button>
          )) : (
            <span>暂无原文证据</span>
          )}

          {hasScheduledChange && (
            <div className="cd-actions" style={{ marginLeft: "auto", gap: 6 }}>
              <span className="cd-badge cd-badge--neutral">已安排后续变更</span>
              <button
                type="button"
                className="cd-btn cd-btn--ghost cd-btn--sm"
                onClick={() => handleViewSuccessor(claim.ref.id)}
              >
                查看后继记录
              </button>
            </div>
          )}

          {canMutateClaim && (
            <div className="cd-actions" style={{ marginLeft: "auto", gap: 6 }}>
              <button
                type="button"
                className="cd-btn cd-btn--ghost cd-btn--sm"
                onClick={() => openReplaceForm(claim, "transition")}
              >
                变更有效期
              </button>
              <button
                type="button"
                className="cd-btn cd-btn--ghost cd-btn--sm"
                onClick={() => openReplaceForm(claim, "correction")}
              >
                纠错/标记失效
              </button>
            </div>
          )}
        </div>

        {expandedRef && expandedEvidenceId === expandedRef.id && (
          <div className="cd-evidence-quote">
            <span>
              {expandedEv
                ? `「${expandedEv.quote}」`
                : "正在加载原文证据摘录…"}
            </span>
            {expandedEv?.source.kind === "conversation_message" ? <small>对话原话</small> : expandedEv && (
              <div>
                <button
                  type="button"
                  className="cd-btn cd-btn--sm cd-btn--ghost"
                  onClick={() => onLocateEvidence(expandedEv)}
                >
                  定位原交流/文档
                </button>
              </div>
            )}
          </div>
        )}
      </article>
    );
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      {/* Time travel controls */}
      <div className="cd-timeline-controls">
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 10,
            flexWrap: "wrap",
          }}
        >
          <div className="cd-segmented" role="tablist" aria-label="时间视角">
            <button
              type="button"
              role="tab"
              aria-selected={timeMode === "current"}
              className="cd-segmented-btn"
              onClick={() => setTimeMode("current")}
            >
              当前有效
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={timeMode === "history"}
              className="cd-segmented-btn"
              onClick={() => setTimeMode("history")}
            >
              历史时间点
            </button>
          </div>

          {timeMode === "history" && (
            <>
              <input
                type="date"
                aria-label="选择历史回溯日期"
                className="cd-recessed-input cd-tabular"
                style={{ width: 152, height: 34, padding: "0 10px" }}
                value={historyDate}
                onChange={(e) => setHistoryDate(e.target.value)}
              />
              {keyDates.map((d) => (
                <button
                  key={d}
                  type="button"
                  className="cd-evidence-chip cd-tabular"
                  onClick={() => setHistoryDate(d)}
                >
                  {d}
                </button>
              ))}
            </>
          )}
        </div>

        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 12,
            flexWrap: "wrap",
          }}
        >
          <label
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              fontSize: 13,
              color: "var(--cd-text-secondary)",
              cursor: "pointer",
            }}
          >
            <input
              type="checkbox"
              checked={includeHistory}
              onChange={(e) => setIncludeHistory(e.target.checked)}
            />
            <span>显示已结束与已失效记录</span>
          </label>

          <button
            type="button"
            className="cd-btn cd-btn--sm cd-btn--has-icon"
            onClick={openNewClaimForm}
          >
            <PlusIcon size={13} />
            <span>新增关系</span>
          </button>
        </div>
      </div>

      {timeMode === "history" && (
        <div className="cd-notice cd-notice--warn" role="status">
          <span>
            正在回溯 {historyDate} 当时的有效组织关系（基于生效区间与记录时间）
          </span>
          <button
            type="button"
            className="cd-btn cd-btn--sm"
            onClick={() => setTimeMode("current")}
          >
            回到当前
          </button>
        </div>
      )}

      {/* Inline #7 Composer */}
      <div className={`cd-expand ${composerOpen ? "cd-expand--open" : ""}`}>
        <div className="cd-expand-inner">
          {composerOpen && (
            <div className="cd-expand-content">
              <div className="cd-inline-card">
                <div className="cd-island-header">
                  <strong style={{ fontSize: 14 }}>
                    {replaceTarget
                      ? replaceTarget.mode === "transition"
                        ? "变更有效期（关闭旧区间并写入新关系）"
                        : "纠错并标记原条目已替代"
                      : "新增组织关系或观察"}
                  </strong>
                  <button
                    type="button"
                    className="cd-btn cd-btn--ghost cd-btn--sm"
                    onClick={() => setComposerOpen(false)}
                  >
                    收起
                  </button>
                </div>

                <div className="cd-model-grid">
                  <div className="cd-field">
                    <label htmlFor="claim-predicate">关系类型</label>
                    <select
                      id="claim-predicate"
                      className="cd-select"
                      value={predicate}
                      disabled={Boolean(replaceTarget)}
                      onChange={(e) => setPredicate(e.target.value)}
                    >
                      <option value="reports_to">正式汇报（汇报给）</option>
                      <option value="collaborates_with">实际协作（协作于）</option>
                      <option value="responsible_for">负责事项</option>
                      <option value="knows_about">熟悉领域</option>
                      <option value="preference">协作偏好</option>
                      {replaceTarget && <>
                        <option value="works_at">任职于</option>
                        <option value="position">职位</option>
                        <option value="interview">面试</option>
                        <option value="decision">关键决策</option>
                      </>}
                    </select>
                  </div>

                  <div className="cd-field">
                    <label htmlFor="claim-layer">信息层级</label>
                    <select
                      id="claim-layer"
                      className="cd-select"
                      value={layer}
                      onChange={(e) => setLayer(e.target.value)}
                    >
                      <option value="fact">事实（fact）</option>
                      <option value="observation">观察（observation）</option>
                      <option value="inference">推断（inference）</option>
                      <option value="hypothesis">假设（hypothesis）</option>
                    </select>
                  </div>
                </div>

                {usesObject ? (
                  <div className="cd-model-grid">
                    <div className="cd-field">
                      <label htmlFor="claim-target">{predicate === "works_at" ? "任职组织" : "目标人物"}</label>
                      <select
                        id="claim-target"
                        className="cd-select"
                        value={objectId}
                        onChange={(e) => setObjectId(e.target.value)}
                      >
                        <option value="">{predicate === "works_at" ? "请选择组织…" : "请选择人物…"}</option>
                        {(predicate === "works_at" ? entities.filter(e => e.kind === "organization" || e.kind === "team") : people).map((p) => (
                          <option key={p.ref.id} value={p.ref.id}>
                            {p.name}
                          </option>
                        ))}
                      </select>
                    </div>

                    {predicate === "collaborates_with" && (
                      <div className="cd-field">
                        <label htmlFor="claim-project">关联项目（必填）</label>
                        <select
                          id="claim-project"
                          className="cd-select"
                          value={projectId}
                          onChange={(e) => setProjectId(e.target.value)}
                        >
                          <option value="">请选择项目实体…</option>
                          {projects.map((p) => (
                            <option key={p.ref.id} value={p.ref.id}>
                              {p.name}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="cd-field">
                    <label htmlFor="claim-value">描述内容</label>
                    <input
                      id="claim-value"
                      type="text"
                      className="cd-recessed-input"
                      value={valueText}
                      onChange={(e) => setValueText(e.target.value)}
                      placeholder="例如：熟悉视觉定位算法选型、偏好先看书面方案…"
                    />
                  </div>
                )}

                <div className="cd-model-grid">
                  <div className="cd-field">
                    <label htmlFor="claim-valid-from">生效日期</label>
                    <input
                      id="claim-valid-from"
                      type="date"
                      className="cd-recessed-input cd-tabular"
                      value={validFrom}
                      onChange={(e) => setValidFrom(e.target.value)}
                    />
                  </div>
                  <div className="cd-field">
                    <label htmlFor="claim-valid-to">
                      结束日期{predicate === "collaborates_with" ? "（必填）" : "（可选）"}
                    </label>
                    <input
                      id="claim-valid-to"
                      type="date"
                      className="cd-recessed-input cd-tabular"
                      value={validTo}
                      onChange={(e) => setValidTo(e.target.value)}
                    />
                  </div>
                </div>

                <div className="cd-model-grid">
                  <div className="cd-field">
                    <label htmlFor="claim-source-ex">证据来源交流</label>
                    <select
                      id="claim-source-ex"
                      className="cd-select"
                      value={sourceExchangeId}
                      onChange={(e) => setSourceExchangeId(e.target.value)}
                    >
                      <option value="">选择一条交流记录…</option>
                      {exchanges.map((ex) => (
                        <option key={ex.ref.id} value={ex.ref.id}>
                          {ex.title}（{formatShortDate(ex.occurredAt)}）
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="cd-field">
                    <label htmlFor="claim-ev-quote">原文摘录（可选，默认取首段）</label>
                    <input
                      id="claim-ev-quote"
                      type="text"
                      className="cd-recessed-input"
                      value={evidenceQuote}
                      onChange={(e) => setEvidenceQuote(e.target.value)}
                      placeholder="粘贴交流中的原句作为证据锚点…"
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
                    onClick={() => void handleSaveClaim()}
                  >
                    {saving ? "正在写入…" : "保存关系"}
                  </button>
                  <button
                    type="button"
                    className="cd-btn cd-btn--ghost cd-btn--sm"
                    onClick={() => setComposerOpen(false)}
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
          <div className="cd-skeleton" style={{ width: "36%" }} />
          <div className="cd-skeleton" style={{ width: "92%", height: 52 }} />
        </div>
      ) : (
        <>
          {/* Track 1: Formal Reporting */}
          <section className="cd-track-section" aria-label="正式汇报与组织隶属">
            <div className="cd-track-header">
              <span className="cd-track-bar cd-track-bar--formal" aria-hidden="true" />
              <h3 className="cd-track-title">正式汇报与组织隶属</h3>
              <span className="cd-count-pill">{formalClaims.length}</span>
            </div>
            {formalClaims.length === 0 ? (
              <p className="cd-hint">当前视角下暂无正式汇报记录。</p>
            ) : (
              formalClaims.map((c) => renderClaimCard(c, "formal"))
            )}
          </section>

          {/* Track 2: Actual Collaboration */}
          <section
            className="cd-track-section"
            aria-label="实际协作、职责与协作观察"
          >
            <div className="cd-track-header">
              <span className="cd-track-bar cd-track-bar--collab" aria-hidden="true" />
              <h3 className="cd-track-title">实际协作、职责与协作观察</h3>
              <span className="cd-count-pill">{collabClaims.length}</span>
            </div>
            {collabClaims.length === 0 ? (
              <p className="cd-hint">当前视角下暂无实际协作或观察记录。</p>
            ) : (
              collabClaims.map((c) => renderClaimCard(c, "collab"))
            )}
          </section>
        </>
      )}
    </div>
  );
}
