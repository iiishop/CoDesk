import { useEffect, useMemo, useRef, useState } from "react";
import type {
  Attachment,
  Config as MulticaConfig,
  Execution as MulticaExecution,
} from "../../../bindings/github.com/iiishop/CoDesk/internal/multica/models";
import type { Item as WorkItem } from "../../../bindings/github.com/iiishop/CoDesk/internal/workitem/models";
import { CopyButton } from "../../components/CopyButton";
import {
  BranchPrIcon,
  CloseIcon,
  DispatchIcon,
  ExternalLinkIcon,
  RefreshIcon,
} from "../../components/Icons";
import {
  formatFullDateTime,
  formatSyncTime,
  isActiveRunStatus,
  isValidMulticaConfig,
  labelPrState,
  labelRemoteIssueStatus,
  labelRunStatus,
  labelWorkItemStatus,
  mapMulticaError,
  UUID_LOWER_RE,
  workItemStatusBadgeClass,
} from "../../services/workItemContract";
import { errorMessage, type WorkspaceClient } from "../../services/workspaceClient";
import { formatBytes } from "../../state/formatters";
import type {
  AppRoute,
  NavigateOptions,
  SystemSectionId,
} from "../../state/router";

interface MulticaExecutionIslandProps {
  item: WorkItem;
  execution: MulticaExecution | null;
  multicaConfig: MulticaConfig | null;
  workspace: WorkspaceClient;
  onExecutionChange: (next: MulticaExecution) => void;
  onQuickStatusChange: (status: "in_review" | "done") => Promise<void>;
  onDimSiblingsChange: (dimmed: boolean) => void;
  onNavigate: (
    next: AppRoute,
    options?: NavigateOptions | SystemSectionId,
  ) => void;
  onToast?: (toast: {
    title: string;
    detail?: string;
    tone: "ok" | "warn" | "error" | "neutral";
  }) => void;
}

function buildDefaultDescription(item: WorkItem): string {
  const parts: string[] = [];
  if (item.goal.trim()) {
    parts.push(`## 目标与背景\n${item.goal.trim()}`);
  }
  if (item.acceptance.trim()) {
    parts.push(`## 验收标准\n${item.acceptance.trim()}`);
  }
  return parts.join("\n\n");
}

function shortId(value: string): string {
  if (!value) return "—";
  return value.length > 12 ? `${value.slice(0, 12)}…` : value;
}

function isTerminalRunStatus(status: string): boolean {
  return (
    status === "completed" ||
    status === "succeeded" ||
    status === "failed" ||
    status === "cancelled"
  );
}

function prDisplayLabel(url: string, fallbackId: string): string {
  const match = url.match(/\/pull\/(\d+)/);
  if (match) return `PR #${match[1]}`;
  return shortId(fallbackId);
}

interface TimelineEntry {
  id: string;
  timestamp: string;
  kind: "run" | "comment" | "pr";
  title: string;
  body: string;
  tone: "collab" | "warn" | "ok" | "neutral";
}

export function MulticaExecutionIsland({
  item,
  execution,
  multicaConfig,
  workspace,
  onExecutionChange,
  onQuickStatusChange,
  onDimSiblingsChange,
  onNavigate,
  onToast,
}: MulticaExecutionIslandProps) {
  const [dispatchOpen, setDispatchOpen] = useState(false);
  const [projectDraft, setProjectDraft] = useState(multicaConfig?.project ?? "");
  const [assigneeDraft, setAssigneeDraft] = useState("");
  const [titleDraft, setTitleDraft] = useState(item.title);
  const [descDraft, setDescDraft] = useState(() => buildDefaultDescription(item));
  const [preparedExec, setPreparedExec] = useState<MulticaExecution | null>(
    execution?.phase === "pending" ? execution : null,
  );
  const [confirmedCheck, setConfirmedCheck] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [fieldError, setFieldError] = useState("");
  const [shakingField, setShakingField] = useState("");
  const [timelineExpanded, setTimelineExpanded] = useState(false);

  const triggerBtnRef = useRef<HTMLButtonElement | null>(null);
  const prepareSeqRef = useRef(0);
  const configReady = Boolean(multicaConfig && isValidMulticaConfig(multicaConfig));

  // Reset local dispatch form when switching work items
  useEffect(() => {
    prepareSeqRef.current += 1;
    setPreparing(false);
    setDispatchOpen(false);
    setProjectDraft(
      execution?.phase === "pending"
        ? execution.request.project
        : (multicaConfig?.project ?? ""),
    );
    setAssigneeDraft(
      execution?.phase === "pending" ? execution.request.assignee : "",
    );
    setTitleDraft(
      execution?.phase === "pending" ? execution.request.title : item.title,
    );
    setDescDraft(
      execution?.phase === "pending"
        ? execution.request.description
        : buildDefaultDescription(item),
    );
    setPreparedExec(execution?.phase === "pending" ? execution : null);
    setConfirmedCheck(false);
    setFieldError("");
    setTimelineExpanded(false);
  }, [item.ref.id]);

  // Invalidate any stale prepared preview if the work item's local revision changes
  useEffect(() => {
    if (
      preparedExec &&
      preparedExec.request.ref.revision !== item.ref.revision
    ) {
      prepareSeqRef.current += 1;
      setPreparedExec(null);
      setConfirmedCheck(false);
    }
  }, [item.ref.revision, preparedExec]);

  // Sync preparedExec when execution prop updates externally
  useEffect(() => {
    if (execution?.phase === "pending") {
      if (execution.request.ref.revision === item.ref.revision) {
        setPreparedExec(execution);
      }
    } else if (execution && execution.phase !== "pending") {
      prepareSeqRef.current += 1;
      setPreparedExec(null);
      setDispatchOpen(false);
    }
  }, [execution, item.ref.revision]);

  useEffect(() => {
    if (!projectDraft && multicaConfig?.project) {
      setProjectDraft(multicaConfig.project);
    }
  }, [multicaConfig?.project, projectDraft]);

  useEffect(() => {
    onDimSiblingsChange(dispatchOpen);
    return () => onDimSiblingsChange(false);
  }, [dispatchOpen, onDimSiblingsChange]);

  useEffect(() => {
    if (!dispatchOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setDispatchOpen(false);
        triggerBtnRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [dispatchOpen]);

  const triggerShake = (field: string) => {
    setShakingField("");
    window.requestAnimationFrame(() => {
      setShakingField(field);
      window.setTimeout(() => setShakingField(""), 300);
    });
  };

  const invalidatePrepared = () => {
    prepareSeqRef.current += 1;
    if (preparing) {
      setPreparing(false);
    }
    if (preparedExec) {
      setPreparedExec(null);
    }
    if (confirmedCheck) {
      setConfirmedCheck(false);
    }
  };

  const matchesPrepared = (exec: MulticaExecution | null): boolean => {
    if (!exec || exec.phase !== "pending") return false;
    return (
      exec.request.ref.id === item.ref.id &&
      exec.request.ref.revision === item.ref.revision &&
      exec.request.title === titleDraft.trim() &&
      exec.request.description === descDraft.trim() &&
      exec.request.project === projectDraft.trim() &&
      exec.request.assignee === assigneeDraft.trim() &&
      exec.target.workspace === (multicaConfig?.workspace ?? "")
    );
  };

  const isPreparedValid = matchesPrepared(preparedExec);

  const handleOpenDispatch = () => {
    if (!dispatchOpen) {
      if (!preparedExec) {
        setTitleDraft(item.title);
        setDescDraft(buildDefaultDescription(item));
        setProjectDraft(multicaConfig?.project ?? "");
      }
      setFieldError("");
      setConfirmedCheck(false);
    }
    setDispatchOpen((prev) => !prev);
  };

  const handlePrepare = async () => {
    setFieldError("");
    if (!configReady) {
      setFieldError("请先在「设置与运行时 → Multica 外部执行连接器」保存有效的 Workspace 与 Project UUID。");
      return;
    }
    if (item.status === "cancelled") {
      setFieldError("已取消的工作事项不能派发到 Multica，请先恢复本地状态。");
      return;
    }
    if (!titleDraft.trim()) {
      setFieldError("请输入外发工单标题。");
      triggerShake("title");
      return;
    }
    const projectTrimmed = projectDraft.trim();
    if (!UUID_LOWER_RE.test(projectTrimmed)) {
      setFieldError("目标 Project 须为完整小写 UUID。");
      triggerShake("project");
      return;
    }
    const assigneeTrimmed = assigneeDraft.trim();
    if (assigneeTrimmed && !UUID_LOWER_RE.test(assigneeTrimmed)) {
      setFieldError("指派对象须留空或填写完整小写 UUID。");
      triggerShake("assignee");
      return;
    }

    const seq = ++prepareSeqRef.current;
    setPreparing(true);
    try {
      const exec = await workspace.prepareMultica({
        ref: item.ref,
        title: titleDraft.trim(),
        description: descDraft.trim(),
        project: projectTrimmed,
        assignee: assigneeTrimmed,
      });
      if (seq !== prepareSeqRef.current) {
        return;
      }
      setPreparedExec(exec);
      setConfirmedCheck(false);
      onExecutionChange(exec);
    } catch (err) {
      if (seq === prepareSeqRef.current) {
        setFieldError(mapMulticaError(errorMessage(err)));
      }
    } finally {
      if (seq === prepareSeqRef.current) {
        setPreparing(false);
      }
    }
  };

  const handleConfirmDispatch = async () => {
    if (!preparedExec || !confirmedCheck || submitting || preparing) return;
    if (!matchesPrepared(preparedExec)) {
      invalidatePrepared();
      setFieldError(
        "外发内容或工作事项版本已变化，请重新生成外发预览并再次勾选确认。",
      );
      return;
    }
    setSubmitting(true);
    setFieldError("");
    try {
      const result = await workspace.confirmMultica(
        preparedExec.operationId,
        true,
      );
      onExecutionChange(result);
      setDispatchOpen(false);
      setConfirmedCheck(false);
      if (result.phase === "linked") {
        onToast?.({
          title: `已派发到 Multica（${result.identifier}）`,
          tone: "ok",
        });
      } else if (result.phase === "submission_unknown") {
        onToast?.({
          title: "派发回执未确认，已进入对账保护态",
          detail: "已暂停重新派发，请使用「对账查询远端」核验。",
          tone: "warn",
        });
      }
    } catch (err) {
      setFieldError(mapMulticaError(errorMessage(err)));
    } finally {
      setSubmitting(false);
    }
  };

  const handleSync = async () => {
    if (syncing) return;
    setSyncing(true);
    try {
      const next = await workspace.syncMultica(item.ref.id);
      onExecutionChange(next);
      if (next.syncError) {
        onToast?.({
          title: "Multica 同步未完成",
          detail: mapMulticaError(next.syncError),
          tone: "warn",
        });
      } else {
        onToast?.({
          title:
            next.phase === "linked"
              ? `已同步 ${next.identifier} 最新外部状态`
              : "对账同步已完成",
          tone: "ok",
        });
      }
    } catch (err) {
      onToast?.({
        title: "同步请求未完成",
        detail: mapMulticaError(errorMessage(err)),
        tone: "error",
      });
    } finally {
      setSyncing(false);
    }
  };

  const runs = useMemo(
    () => execution?.snapshot?.runs ?? [],
    [execution?.snapshot?.runs],
  );
  const orderedRuns = useMemo(() => {
    return [...runs].sort((a, b) => {
      const tA = a.created_at || a.completed_at || "";
      const tB = b.created_at || b.completed_at || "";
      if (tA !== tB) return tA.localeCompare(tB);
      return a.id.localeCompare(b.id);
    });
  }, [runs]);
  const comments = useMemo(
    () => execution?.snapshot?.comments ?? [],
    [execution?.snapshot?.comments],
  );
  const prs = useMemo(
    () => execution?.snapshot?.prs ?? [],
    [execution?.snapshot?.prs],
  );

  const allAttachments = useMemo<Attachment[]>(() => {
    const map = new Map<string, Attachment>();
    for (const att of execution?.snapshot?.attachments ?? []) {
      map.set(att.id, att);
    }
    for (const c of comments) {
      for (const att of c.attachments ?? []) {
        map.set(att.id, att);
      }
    }
    return Array.from(map.values());
  }, [execution?.snapshot?.attachments, comments]);

  const timelineEntries = useMemo<TimelineEntry[]>(() => {
    const list: TimelineEntry[] = [];
    orderedRuns.forEach((r, idx) => {
      const isAct = isActiveRunStatus(r.status);
      list.push({
        id: `run_${r.id}`,
        timestamp: r.completed_at || r.created_at,
        kind: "run",
        title: `Run #${idx + 1} · ${labelRunStatus(r.status)}`,
        body: `Run ID: ${shortId(r.id)}`,
        tone:
          r.status === "cancel_requested"
            ? "warn"
            : isAct
              ? "collab"
              : r.status === "completed" || r.status === "succeeded"
                ? "ok"
                : "neutral",
      });
    });
    for (const c of comments) {
      list.push({
        id: `comment_${c.id}`,
        timestamp: c.created_at,
        kind: "comment",
        title: `远端评论摘要 · v${c.revision}`,
        body: c.content,
        tone: "neutral",
      });
    }
    for (const p of prs) {
      list.push({
        id: `pr_${p.id}`,
        timestamp: p.merged_at || "",
        kind: "pr",
        title: `${prDisplayLabel(p.html_url, p.id)} · ${labelPrState(p.state, p.merged_at)}`,
        body: p.html_url,
        tone: p.merged_at || p.state === "merged" ? "ok" : "collab",
      });
    }
    return list.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  }, [runs, comments, prs]);

  const phase = execution?.phase || item.externalPhase || "";
  const isSubmittedOrLinked =
    phase === "submission_unknown" || phase === "linked";

  // Unlinked or pending dispatch state
  if (!isSubmittedOrLinked) {
    return (
      <section
        className="cd-island cd-island--quiet cd-island--exec-quiet"
        aria-labelledby="wi-multica-title"
      >
        <div className="cd-exec-quiet-row">
          <div className="cd-exec-quiet-left">
            <span className="cd-exec-bar-title">
              <span className="cd-exec-accent-bar" aria-hidden="true" />
              <h3 id="wi-multica-title" className="cd-island-title">
                外部执行 · Multica
              </h3>
            </span>
            {phase === "pending" && (
              <span className="cd-badge cd-badge--collab">待确认预览</span>
            )}
            <span className="cd-hint">
              尚未派发到外部执行平台，本地可独立推进与验收。
            </span>
          </div>

          <div className="cd-actions">
            {!configReady && (
              <button
                type="button"
                className="cd-btn cd-btn--ghost cd-btn--sm"
                onClick={() => onNavigate("system", "system-multica")}
              >
                配置 Multica CLI
              </button>
            )}
            <button
              ref={triggerBtnRef}
              type="button"
              className="cd-btn cd-btn--primary cd-btn--sm cd-btn--has-icon"
              aria-expanded={dispatchOpen}
              disabled={item.status === "cancelled"}
              onClick={handleOpenDispatch}
            >
              <DispatchIcon size={14} />
              <span>{phase === "pending" ? "继续确认派发" : "派发到 Multica"}</span>
            </button>
          </div>
        </div>

        {/* KitesMotion #7: Inline Expand Dispatch Confirmation Card */}
        <div className={`cd-expand ${dispatchOpen ? "cd-expand--open" : ""}`}>
          <div className="cd-expand-inner">
            {dispatchOpen && (
              <div className="cd-expand-content">
                <div className="cd-exec-confirm-card">
                  <div className="cd-island-header">
                    <span className="cd-badge cd-badge--collab">
                      外发确认 · Multica
                    </span>
                    <button
                      type="button"
                      className="cd-icon-btn"
                      aria-label="关闭派发确认"
                      onClick={() => {
                        setDispatchOpen(false);
                        triggerBtnRef.current?.focus();
                      }}
                    >
                      <CloseIcon size={14} />
                    </button>
                  </div>

                  <p
                    style={{
                      margin: 0,
                      fontSize: 13,
                      color: "var(--cd-text-secondary)",
                    }}
                  >
                    即将向 Multica 外部工作区创建一条真实工单。提交前会在本地登记幂等操作号，防止网络抖动重复建单。
                  </p>

                  {!configReady && (
                    <div className="cd-notice cd-notice--warn" role="status">
                      <span>
                        尚未配置有效的 Multica Workspace 与 Project UUID，配置后即可生成外发预览。
                      </span>
                      <button
                        type="button"
                        className="cd-btn cd-btn--sm"
                        onClick={() => onNavigate("system", "system-multica")}
                      >
                        前往设置
                      </button>
                    </div>
                  )}

                  <div className="cd-model-grid">
                    <div className="cd-field">
                      <label htmlFor="dispatch-workspace">
                        目标工作区（Workspace）
                      </label>
                      <input
                        id="dispatch-workspace"
                        type="text"
                        className="cd-recessed-input cd-mono"
                        translate="no"
                        value={multicaConfig?.workspace || "未配置"}
                        readOnly
                        disabled
                      />
                    </div>

                    <div className="cd-field">
                      <label htmlFor="dispatch-project">
                        目标项目（Project UUID）
                      </label>
                      <input
                        id="dispatch-project"
                        type="text"
                        className={`cd-recessed-input cd-mono ${
                          shakingField === "project" ? "is-error is-shaking" : ""
                        }`}
                        value={projectDraft}
                        onChange={(e) => {
                          setProjectDraft(e.target.value);
                          invalidatePrepared();
                          if (fieldError) setFieldError("");
                        }}
                        placeholder="输入小写 UUID…"
                        spellCheck={false}
                        autoComplete="off"
                        disabled={submitting}
                      />
                    </div>
                  </div>

                  <div className="cd-field">
                    <label htmlFor="dispatch-assignee">
                      指派对象（可选，填写完整小写 UUID）
                    </label>
                    <input
                      id="dispatch-assignee"
                      type="text"
                      className={`cd-recessed-input cd-mono ${
                        shakingField === "assignee" ? "is-error is-shaking" : ""
                      }`}
                      value={assigneeDraft}
                      onChange={(e) => {
                        setAssigneeDraft(e.target.value);
                        invalidatePrepared();
                        if (fieldError) setFieldError("");
                      }}
                      placeholder="留空则不指定，或输入 Agent / 成员 UUID…"
                      spellCheck={false}
                      autoComplete="off"
                      disabled={submitting}
                    />
                  </div>

                  <div className="cd-field">
                    <label htmlFor="dispatch-title">外发工单标题</label>
                    <input
                      id="dispatch-title"
                      type="text"
                      className={`cd-recessed-input ${
                        shakingField === "title" ? "is-error is-shaking" : ""
                      }`}
                      value={titleDraft}
                      onChange={(e) => {
                        setTitleDraft(e.target.value);
                        invalidatePrepared();
                        if (fieldError) setFieldError("");
                      }}
                      placeholder="输入要外发到 Multica 的工单标题…"
                      autoComplete="off"
                      disabled={submitting}
                    />
                  </div>

                  <div className="cd-field">
                    <label htmlFor="dispatch-desc">外发目标与验收摘要</label>
                    <textarea
                      id="dispatch-desc"
                      className="cd-textarea"
                      style={{ minHeight: 96 }}
                      value={descDraft}
                      onChange={(e) => {
                        setDescDraft(e.target.value);
                        invalidatePrepared();
                        if (fieldError) setFieldError("");
                      }}
                      placeholder="可删减本地敏感信息后再外发…"
                      disabled={submitting}
                    />
                  </div>

                  {isPreparedValid && preparedExec && (
                    <div className="cd-exec-preview-box" role="status">
                      <div className="cd-island-header">
                        <strong style={{ fontSize: 12.5 }}>
                          已锁定外发预览（操作号{" "}
                          <span className="cd-mono" translate="no">
                            {shortId(preparedExec.operationId)}
                          </span>
                          ）
                        </strong>
                        <span className="cd-hint cd-tabular">
                          事项 v{preparedExec.request.ref.revision}
                        </span>
                      </div>
                      <div className="cd-exec-preview-row">
                        <span className="cd-hint">目标工作区：</span>
                        <span className="cd-mono cd-exec-preview-val" translate="no">
                          {preparedExec.target.workspace}
                        </span>
                      </div>
                      <div className="cd-exec-preview-row">
                        <span className="cd-hint">目标 Project：</span>
                        <span className="cd-mono cd-exec-preview-val" translate="no">
                          {preparedExec.request.project}
                        </span>
                      </div>
                      <div className="cd-exec-preview-row">
                        <span className="cd-hint">指派对象：</span>
                        <span className="cd-mono cd-exec-preview-val" translate="no">
                          {preparedExec.request.assignee || "未指定"}
                        </span>
                      </div>
                      <div className="cd-exec-preview-row">
                        <span className="cd-hint">外发标题：</span>
                        <span className="cd-exec-preview-val">
                          {preparedExec.request.title}
                        </span>
                      </div>
                      <div className="cd-exec-preview-row">
                        <span className="cd-hint">外发正文：</span>
                        <div className="cd-exec-preview-desc">
                          {preparedExec.request.description || "（无正文）"}
                        </div>
                      </div>
                    </div>
                  )}

                  {fieldError && (
                    <p className="cd-field-error" role="alert">
                      {fieldError}
                    </p>
                  )}

                  {isPreparedValid && preparedExec && (
                    <label className="cd-wi-checkbox-row">
                      <input
                        type="checkbox"
                        checked={confirmedCheck}
                        disabled={submitting || preparing}
                        onChange={(e) => setConfirmedCheck(e.target.checked)}
                      />
                      <span>
                        我已核对目标项目与外发内容，确认向 Multica 创建工单
                      </span>
                    </label>
                  )}

                  <div className="cd-actions">
                    {!isPreparedValid ? (
                      <button
                        type="button"
                        className="cd-btn cd-btn--primary cd-btn--sm"
                        disabled={!configReady || preparing}
                        onClick={() => void handlePrepare()}
                      >
                        {preparing ? "正在生成预览…" : "生成外发预览"}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="cd-btn cd-btn--primary cd-btn--sm"
                        disabled={!confirmedCheck || submitting || preparing}
                        onClick={() => void handleConfirmDispatch()}
                      >
                        {submitting
                          ? "正在派发到 Multica…"
                          : "确认派发到 Multica"}
                      </button>
                    )}

                    <button
                      type="button"
                      className="cd-btn cd-btn--ghost cd-btn--sm"
                      disabled={submitting || preparing}
                      onClick={() => {
                        setDispatchOpen(false);
                        triggerBtnRef.current?.focus();
                      }}
                    >
                      暂不派发
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </section>
    );
  }

  // Linked or submission_unknown state
  const remoteStatus = execution?.snapshot?.status ?? "";
  let activeRunIdx = -1;
  for (let i = orderedRuns.length - 1; i >= 0; i -= 1) {
    if (isActiveRunStatus(orderedRuns[i].status)) {
      activeRunIdx = i;
      break;
    }
  }
  const activeRun = activeRunIdx >= 0 ? orderedRuns[activeRunIdx] : null;
  const latestRunIdx = orderedRuns.length - 1;
  const latestRun = latestRunIdx >= 0 ? orderedRuns[latestRunIdx] : null;
  const matrixRunIdx = activeRunIdx >= 0 ? activeRunIdx : latestRunIdx;
  const matrixRun = matrixRunIdx >= 0 ? orderedRuns[matrixRunIdx] : null;
  const hasActiveRun = activeRun !== null;
  const hasTerminalRun =
    !hasActiveRun &&
    latestRun !== null &&
    isTerminalRunStatus(latestRun.status);
  const remoteClosed =
    remoteStatus === "done" || remoteStatus === "cancelled";
  const showClosedButRunningRedline = remoteClosed && hasActiveRun;
  const showRunDoneNotLocalDone =
    phase === "linked" && item.status !== "done" && hasTerminalRun;

  const syncErr = execution?.syncError ?? "";
  const syncPrefix = syncErr ? "截至上次同步，" : "";
  const isAuthError = /401|403|unauthorized|forbidden/i.test(syncErr);
  const visibleTimeline = timelineExpanded
    ? timelineEntries
    : timelineEntries.slice(0, 5);

  const prSummary =
    prs.length > 0
      ? `${prs.length} 个 PR · ${labelPrState(prs[0].state, prs[0].merged_at)}`
      : allAttachments.length > 0
        ? `${allAttachments.length} 个附件`
        : "暂无交付物";

  return (
    <section className="cd-island" aria-labelledby="wi-multica-linked-title">
      <div className="cd-island-header">
        <div className="cd-island-title-group">
          <span className="cd-exec-bar-title">
            <span className="cd-exec-accent-bar" aria-hidden="true" />
            <h3 id="wi-multica-linked-title" className="cd-island-title">
              外部执行 · Multica
            </h3>
          </span>

          {phase === "submission_unknown" ? (
            <span className="cd-badge cd-badge--warn">派发待对账</span>
          ) : (
            <span className="cd-badge cd-badge--collab cd-mono" translate="no">
              {execution?.identifier || shortId(execution?.issueId ?? "")}
            </span>
          )}

          {execution?.identifier && (
            <CopyButton
              value={execution.identifier}
              label={`复制工单编号 ${execution.identifier}`}
            />
          )}

          {syncErr && execution?.lastSync && (
            <span className="cd-badge cd-badge--neutral">缓存快照</span>
          )}
        </div>

        <div className="cd-actions">
          {execution?.lastSync && (
            <span
              className="cd-hint cd-tabular"
              title={formatFullDateTime(execution.lastSync)}
            >
              上次同步 {formatSyncTime(execution.lastSync)}
            </span>
          )}
          <button
            type="button"
            className="cd-btn cd-btn--sm cd-btn--has-icon"
            disabled={syncing}
            onClick={() => void handleSync()}
          >
            <RefreshIcon
              size={14}
              className={syncing ? "cd-wi-spinning" : ""}
            />
            <span
              key={syncing ? "syncing" : "sync"}
              className="cd-btn-text-morph"
            >
              {syncing ? "同步中…" : "立即同步"}
            </span>
          </button>
        </div>
      </div>

      {/* 4-cell Independent Status Matrix */}
      <div className="cd-tint-box">
        <div className="cd-exec-matrix" aria-label="本地与远端独立状态矩阵">
          <div className="cd-exec-cell">
            <span className="cd-exec-cell-label">本地事项状态</span>
            <div className="cd-exec-cell-value">
              <span
                className={`cd-wi-badge ${workItemStatusBadgeClass(item.status)}`}
              >
                {labelWorkItemStatus(item.status)}
              </span>
            </div>
            <span className="cd-exec-cell-foot">仅由你手动验收</span>
          </div>

          <div className="cd-exec-cell">
            <span className="cd-exec-cell-label">远端 Multica 工单</span>
            <div className="cd-exec-cell-value">
              <span className="cd-badge cd-badge--collab">
                {phase === "submission_unknown"
                  ? "待对账确认"
                  : labelRemoteIssueStatus(remoteStatus)}
              </span>
            </div>
            <span className="cd-exec-cell-foot">外部工单流转</span>
          </div>

          <div className="cd-exec-cell">
            <span className="cd-exec-cell-label">远端执行 Run</span>
            <div className="cd-exec-cell-value cd-tabular">
              {matrixRun ? (
                <>
                  {isActiveRunStatus(matrixRun.status) && (
                    <span
                      className="cd-wi-micro-dot cd-wi-micro-dot--active"
                      aria-hidden="true"
                    />
                  )}
                  <span>
                    {labelRunStatus(matrixRun.status)} · Run #{matrixRunIdx + 1}
                  </span>
                </>
              ) : (
                <span className="cd-hint">暂无 Run</span>
              )}
            </div>
            <span className="cd-exec-cell-foot">独立于工单开关</span>
          </div>

          <div className="cd-exec-cell">
            <span className="cd-exec-cell-label">PR 与交付物</span>
            <div className="cd-exec-cell-value cd-tabular">
              <span>{prSummary}</span>
            </div>
            <span className="cd-exec-cell-foot">可读 ≠ 验收通过</span>
          </div>
        </div>
      </div>

      {/* Redline Banner 3: submission_unknown reconciliation guard */}
      {phase === "submission_unknown" && (
        <div className="cd-notice cd-notice--warn" role="alert">
          <span>
            上次派发回执未确认（操作号{" "}
            <strong className="cd-mono" translate="no">
              {shortId(execution?.operationId ?? "")}
            </strong>
            ），已暂停重新派发与删除以防重复建单。请先对账核验远端是否已创建工单。
          </span>
          <button
            type="button"
            className="cd-btn cd-btn--primary cd-btn--sm"
            disabled={syncing}
            onClick={() => void handleSync()}
          >
            {syncing ? "正在对账…" : "对账查询远端"}
          </button>
        </div>
      )}

      {/* Redline Banner 1: Issue closed != Run cancelled (mutually exclusive with terminal notice) */}
      {showClosedButRunningRedline && activeRun && (
        <div
          className="cd-notice cd-notice--warn cd-exec-redline-banner"
          role="alert"
        >
          <span>
            {syncPrefix}远端工单已关闭。Run #{activeRunIdx + 1}{" "}
            {labelRunStatus(activeRun.status)}。关闭工单不会自动取消 Run。
          </span>
        </div>
      )}

      {/* Redline Banner 2: Explicit terminal Run != local done (never shown when any active Run exists or when no/unknown Run) */}
      {showRunDoneNotLocalDone && latestRun && (
        <div
          className="cd-notice cd-notice--collab cd-exec-redline-banner"
          role="status"
        >
          <span>
            {latestRun.status === "failed"
              ? `${syncPrefix}远端执行（Run #${latestRunIdx + 1}）执行失败，本地工作事项仍为「${labelWorkItemStatus(item.status)}」。请核对错误详情与日志后手动决定后续处理。`
              : latestRun.status === "cancelled"
                ? `${syncPrefix}远端执行（Run #${latestRunIdx + 1}）已取消，本地工作事项仍为「${labelWorkItemStatus(item.status)}」。请核对当前状态后手动决定后续处理。`
                : `${syncPrefix}远端执行（Run #${latestRunIdx + 1}）已结束，本地工作事项仍为「${labelWorkItemStatus(item.status)}」。请核对评论、附件与 PR 后手动判定验收。`}
          </span>
          {(latestRun.status === "completed" ||
            latestRun.status === "succeeded") && (
            <div className="cd-actions">
              {item.status !== "in_review" && (
                <button
                  type="button"
                  className="cd-btn cd-btn--sm"
                  onClick={() => void onQuickStatusChange("in_review")}
                >
                  置为待验收
                </button>
              )}
              <button
                type="button"
                className="cd-btn cd-btn--primary cd-btn--sm"
                onClick={() => void onQuickStatusChange("done")}
              >
                手动标记已完成
              </button>
            </div>
          )}
        </div>
      )}

      {/* Redline Banner 4: Sync error / offline / auth expired degraded state */}
      {syncErr && (
        <div
          className={`cd-notice ${
            isAuthError || phase === "submission_unknown"
              ? "cd-notice--warn"
              : "cd-notice--error"
          }`}
          role="alert"
        >
          <span>
            {mapMulticaError(syncErr)}
            {execution?.lastSync
              ? `（截至上次同步 ${formatFullDateTime(execution.lastSync)}，缓存快照仍可读）`
              : ""}
          </span>
          <div className="cd-actions">
            <button
              type="button"
              className="cd-btn cd-btn--sm"
              disabled={syncing}
              onClick={() => void handleSync()}
            >
              重试同步
            </button>
            <button
              type="button"
              className="cd-btn cd-btn--ghost cd-btn--sm"
              onClick={() => onNavigate("system", "system-multica")}
            >
              检查 Multica 配置
            </button>
          </div>
        </div>
      )}

      {/* PRs & Attachments */}
      {(prs.length > 0 || allAttachments.length > 0) && (
        <div className="cd-exec-artifacts">
          {prs.map((pr) => (
            <div key={pr.id} className="cd-exec-artifact-row">
              <BranchPrIcon size={13} />
              <span className="cd-mono" translate="no">
                {prDisplayLabel(pr.html_url, pr.id)}
              </span>
              <span className="cd-exec-artifact-title cd-mono" translate="no">
                {pr.html_url}
              </span>
              <span
                className={`cd-badge ${
                  pr.merged_at || pr.state === "merged"
                    ? "cd-badge--ok"
                    : pr.state === "open"
                      ? "cd-badge--collab"
                      : "cd-badge--neutral"
                }`}
              >
                {labelPrState(pr.state, pr.merged_at)}
              </span>
              {pr.html_url && (
                <a
                  href={pr.html_url}
                  target="_blank"
                  rel="noreferrer"
                  className="cd-btn cd-btn--ghost cd-btn--sm cd-btn--has-icon"
                >
                  <ExternalLinkIcon size={13} />
                  <span>查看 PR</span>
                </a>
              )}
            </div>
          ))}

          {allAttachments.map((att) => (
            <div key={att.id} className="cd-exec-artifact-row">
              <span className="cd-exec-artifact-title cd-mono" translate="no">
                {att.filename}
              </span>
              <span className="cd-hint cd-tabular">
                {formatBytes(att.size_bytes)}
              </span>
            </div>
          ))}
        </div>
      )}

      {/* External Execution Timeline */}
      {timelineEntries.length > 0 && (
        <div className="cd-exec-artifacts">
          <div className="cd-exec-timeline" aria-label="外部执行时间线">
            {visibleTimeline.map((entry) => (
              <div key={entry.id} className="cd-exec-timeline-item">
                <span
                  className={`cd-exec-timeline-dot cd-exec-timeline-dot--${entry.tone}`}
                  aria-hidden="true"
                />
                <div className="cd-exec-timeline-head">
                  <strong>{entry.title}</strong>
                  {entry.timestamp && (
                    <span className="cd-tabular">
                      {formatFullDateTime(entry.timestamp)}
                    </span>
                  )}
                </div>
                <p className="cd-exec-timeline-body">{entry.body}</p>
              </div>
            ))}
          </div>

          {timelineEntries.length > 5 && (
            <div>
              <button
                type="button"
                className="cd-btn cd-btn--ghost cd-btn--sm"
                onClick={() => setTimelineExpanded((prev) => !prev)}
              >
                {timelineExpanded
                  ? "收起时间线"
                  : `展开其余 ${timelineEntries.length - 5} 条记录`}
              </button>
            </div>
          )}

          {comments.length >= 10 && (
            <p className="cd-hint" style={{ margin: 0 }}>
              仅展示最近 10 条活跃线程评论摘要，窗口外记录请前往 Multica 查看。
            </p>
          )}
        </div>
      )}
    </section>
  );
}
