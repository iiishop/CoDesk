import { useEffect, useMemo, useRef, useState } from "react";
import type {
  Attachment,
  Config as ConnectorConfig,
  Execution as ConnectorExecution,
  Metadata as ConnectorMetadata,
} from "../../../bindings/github.com/iiishop/CoDesk/internal/connector/models";
import type { Item as WorkItem } from "../../../bindings/github.com/iiishop/CoDesk/internal/workitem/models";
import { CopyButton } from "../../components/CopyButton";
import {
  BranchPrIcon,
  ChevronDownIcon,
  CloseIcon,
  DispatchIcon,
  ExternalLinkIcon,
  LinkIcon,
  RefreshIcon,
} from "../../components/Icons";
import {
  formatFullDateTime,
  formatSyncTime,
  hasConnectorCapability,
  isActiveRunStatus,
  isValidConnectorConfig,
  isValidConnectorId,
  labelPrState,
  labelRemoteIssueStatus,
  labelRunStatus,
  labelWorkItemStatus,
  mapConnectorError,
  sortConnectorRuns,
  workItemStatusBadgeClass,
} from "../../services/workItemContract";
import { errorMessage, type WorkspaceClient } from "../../services/workspaceClient";
import { formatBytes } from "../../state/formatters";
import type {
  AppRoute,
  NavigateOptions,
  SystemSectionId,
} from "../../state/router";

interface ExternalExecutionSlotProps {
  item: WorkItem;
  execution: ConnectorExecution | null;
  connectors: ConnectorMetadata[];
  connectorConfigs: Record<string, ConnectorConfig>;
  workspace: WorkspaceClient;
  onExecutionChange: (next: ConnectorExecution) => void;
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

function emptyConfig(): ConnectorConfig {
  return { path: "", workspace: "", project: "" };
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

function isSafeHttpUrl(url: string): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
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
  kind: "run" | "comment";
  title: string;
  body: string;
  tone: "collab" | "warn" | "ok" | "neutral";
}

export function ExternalExecutionSlot({
  item,
  execution,
  connectors,
  connectorConfigs,
  workspace,
  onExecutionChange,
  onQuickStatusChange,
  onDimSiblingsChange,
  onNavigate,
  onToast,
}: ExternalExecutionSlotProps) {
  const configuredConnectors = useMemo(
    () =>
      connectors.filter((m) =>
        isValidConnectorConfig(
          connectorConfigs[m.providerId] ?? emptyConfig(),
          m.idFormat,
        ),
      ),
    [connectors, connectorConfigs],
  );

  const dispatchableConnectors = useMemo(
    () =>
      configuredConnectors.filter((m) =>
        hasConnectorCapability(m, "dispatch_work"),
      ),
    [configuredConnectors],
  );

  const connectorById = useMemo(() => {
    const map = new Map<string, ConnectorMetadata>();
    for (const m of connectors) {
      map.set(m.providerId, m);
    }
    return map;
  }, [connectors]);

  const initialProviderId =
    execution?.providerId ||
    item.providerId ||
    dispatchableConnectors[0]?.providerId ||
    configuredConnectors[0]?.providerId ||
    "";

  const [selectedProviderId, setSelectedProviderId] =
    useState<string>(initialProviderId);
  const [dispatchOpen, setDispatchOpen] = useState(false);
  const [projectDraft, setProjectDraft] = useState(
    execution?.phase === "pending"
      ? execution.request.project
      : (connectorConfigs[initialProviderId]?.project ?? ""),
  );
  const [assigneeDraft, setAssigneeDraft] = useState(
    execution?.phase === "pending" ? execution.request.assignee : "",
  );
  const [titleDraft, setTitleDraft] = useState(
    execution?.phase === "pending" ? execution.request.title : item.title,
  );
  const [descDraft, setDescDraft] = useState(() =>
    execution?.phase === "pending"
      ? execution.request.description
      : buildDefaultDescription(item),
  );
  const [preparedExec, setPreparedExec] = useState<ConnectorExecution | null>(
    execution?.phase === "pending" ? execution : null,
  );
  const [confirmedCheck, setConfirmedCheck] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [fieldError, setFieldError] = useState("");
  const [shakingField, setShakingField] = useState("");
  const [timelineExpanded, setTimelineExpanded] = useState(false);
  const [devMetaExpanded, setDevMetaExpanded] = useState(false);
  const [techOpen, setTechOpen] = useState(false);

  const triggerBtnRef = useRef<HTMLButtonElement | null>(null);
  const prepareSeqRef = useRef(0);

  // Keep selectedProviderId valid when dispatchable connectors arrive or change
  useEffect(() => {
    if (
      selectedProviderId &&
      dispatchableConnectors.some((c) => c.providerId === selectedProviderId)
    ) {
      return;
    }
    const nextPid =
      (execution?.phase === "pending" ? execution.providerId : "") ||
      dispatchableConnectors[0]?.providerId ||
      configuredConnectors[0]?.providerId ||
      "";
    if (nextPid !== selectedProviderId) {
      setSelectedProviderId(nextPid);
    }
  }, [
    selectedProviderId,
    dispatchableConnectors,
    configuredConnectors,
    execution?.phase,
    execution?.providerId,
  ]);

  const activeMeta =
    connectorById.get(selectedProviderId) ?? dispatchableConnectors[0] ?? null;
  const activeConfig = selectedProviderId
    ? (connectorConfigs[selectedProviderId] ?? emptyConfig())
    : emptyConfig();
  const activeConfigReady = Boolean(
    activeMeta && isValidConnectorConfig(activeConfig, activeMeta.idFormat),
  );

  // Reset local dispatch form when switching work items
  useEffect(() => {
    prepareSeqRef.current += 1;
    setPreparing(false);
    setDispatchOpen(false);
    const nextPid =
      execution?.providerId ||
      item.providerId ||
      dispatchableConnectors[0]?.providerId ||
      "";
    setSelectedProviderId(nextPid);
    setProjectDraft(
      execution?.phase === "pending"
        ? execution.request.project
        : (connectorConfigs[nextPid]?.project ?? ""),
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
    setDevMetaExpanded(false);
    setTechOpen(false);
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
    if (!projectDraft && activeConfig.project) {
      setProjectDraft(activeConfig.project);
    }
  }, [activeConfig.project, projectDraft]);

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

  const matchesPrepared = (exec: ConnectorExecution | null): boolean => {
    if (!exec || exec.phase !== "pending") return false;
    return (
      exec.providerId === selectedProviderId &&
      exec.request.ref.id === item.ref.id &&
      exec.request.ref.revision === item.ref.revision &&
      exec.request.title === titleDraft.trim() &&
      exec.request.description === descDraft.trim() &&
      exec.request.project === projectDraft.trim() &&
      exec.request.assignee === assigneeDraft.trim() &&
      exec.target.workspace === activeConfig.workspace
    );
  };

  const isPreparedValid = matchesPrepared(preparedExec);

  const handleSelectProvider = (nextProviderId: string) => {
    setSelectedProviderId(nextProviderId);
    setProjectDraft(connectorConfigs[nextProviderId]?.project ?? "");
    setAssigneeDraft("");
    invalidatePrepared();
    setFieldError("");
  };

  const handleOpenDispatch = () => {
    if (!dispatchOpen) {
      if (!preparedExec) {
        setTitleDraft(item.title);
        setDescDraft(buildDefaultDescription(item));
        setProjectDraft(activeConfig.project || "");
      }
      setFieldError("");
      setConfirmedCheck(false);
    }
    setDispatchOpen((prev) => !prev);
  };

  const handlePrepare = async () => {
    setFieldError("");
    if (!activeMeta || !activeConfigReady) {
      setFieldError(
        "请先在「设置 → 外部连接」保存有效的外部连接配置后再生成外发预览。",
      );
      return;
    }
    if (item.status === "cancelled") {
      setFieldError("已取消的事项无法外发，请先恢复本地状态。");
      return;
    }
    if (!titleDraft.trim()) {
      setFieldError("请输入外发标题。");
      triggerShake("title");
      return;
    }
    const projectTrimmed = projectDraft.trim();
    if (!isValidConnectorId(projectTrimmed, activeMeta.idFormat)) {
      setFieldError(
        activeMeta.idFormat === "uuid"
          ? "目标项目标识须为完整小写 UUID。"
          : "请输入有效的目标项目标识。",
      );
      triggerShake("project");
      return;
    }
    const assigneeTrimmed = assigneeDraft.trim();
    if (
      assigneeTrimmed &&
      !isValidConnectorId(assigneeTrimmed, activeMeta.idFormat)
    ) {
      setFieldError(
        activeMeta.idFormat === "uuid"
          ? "指派对象须留空或填写完整小写 UUID。"
          : "指派对象格式有误，请核对后重试。",
      );
      triggerShake("assignee");
      return;
    }

    const seq = ++prepareSeqRef.current;
    setPreparing(true);
    try {
      const exec = await workspace.prepareExternalDispatch(
        activeMeta.providerId,
        {
          ref: item.ref,
          title: titleDraft.trim(),
          description: descDraft.trim(),
          project: projectTrimmed,
          assignee: assigneeTrimmed,
        },
      );
      if (seq !== prepareSeqRef.current) {
        return;
      }
      setPreparedExec(exec);
      setConfirmedCheck(false);
      onExecutionChange(exec);
    } catch (err) {
      if (seq === prepareSeqRef.current) {
        setFieldError(mapConnectorError(errorMessage(err), activeMeta.displayName));
      }
    } finally {
      if (seq === prepareSeqRef.current) {
        setPreparing(false);
      }
    }
  };

  const handleConfirmDispatch = async () => {
    if (!preparedExec || !confirmedCheck || submitting || preparing) return;
    const targetName =
      connectorById.get(preparedExec.providerId)?.displayName ??
      activeMeta?.displayName ??
      "外部工具";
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
      const result = await workspace.confirmExternalDispatch(
        preparedExec.providerId,
        preparedExec.operationId,
        true,
      );
      onExecutionChange(result);
      setDispatchOpen(false);
      setConfirmedCheck(false);
      if (result.phase === "linked") {
        onToast?.({
          title: `已提交至「${targetName}」（${result.identifier}）`,
          tone: "ok",
        });
      } else if (result.phase === "submission_unknown") {
        onToast?.({
          title: "提交回执未确认，已进入对账保护态",
          detail: "已暂停重复外发，请使用「对账查询」核验外部记录。",
          tone: "warn",
        });
      }
    } catch (err) {
      setFieldError(mapConnectorError(errorMessage(err), targetName));
    } finally {
      setSubmitting(false);
    }
  };

  const execProviderId = execution?.providerId || item.providerId || "";
  const execMeta = connectorById.get(execProviderId) ?? null;
  const execDisplayName = execMeta?.displayName || execProviderId || "外部工具";
  const isDevConnector = Boolean(execMeta?.development);

  const handleSync = async () => {
    if (syncing || !execProviderId) return;
    setSyncing(true);
    try {
      const next = await workspace.syncExternalExecution(
        execProviderId,
        item.ref.id,
      );
      onExecutionChange(next);
      if (next.syncError) {
        onToast?.({
          title: `「${execDisplayName}」同步未完成`,
          detail: mapConnectorError(next.syncError, execDisplayName),
          tone: "warn",
        });
      } else {
        onToast?.({
          title:
            next.phase === "linked"
              ? `已同步 ${next.identifier} 最新外部进展`
              : "对账查询已完成",
          tone: "ok",
        });
      }
    } catch (err) {
      onToast?.({
        title: "同步请求未完成",
        detail: mapConnectorError(errorMessage(err), execDisplayName),
        tone: "error",
      });
    } finally {
      setSyncing(false);
    }
  };

  const orderedRuns = useMemo(
    () => sortConnectorRuns(execution?.snapshot?.runs),
    [execution?.snapshot?.runs],
  );
  const comments = useMemo(
    () => execution?.snapshot?.comments ?? [],
    [execution?.snapshot?.comments],
  );
  const prs = useMemo(
    () => (isDevConnector ? (execution?.snapshot?.prs ?? []) : []),
    [isDevConnector, execution?.snapshot?.prs],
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
        title: `第 ${idx + 1} 次执行 · ${labelRunStatus(r.status)}`,
        body: r.completed_at
          ? `完成于 ${formatFullDateTime(r.completed_at)}`
          : r.created_at
            ? `开始于 ${formatFullDateTime(r.created_at)}`
            : "外部后台执行记录",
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
        title: "外部讨论摘要",
        body: c.content,
        tone: "neutral",
      });
    }
    return list.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  }, [orderedRuns, comments]);

  const phase = execution?.phase || item.externalPhase || "";
  const isSubmittedOrLinked =
    phase === "submission_unknown" || phase === "linked";

  // State A: Zero configured connectors & item has no external association -> clean quiet strip
  if (
    !isSubmittedOrLinked &&
    phase !== "pending" &&
    configuredConnectors.length === 0
  ) {
    return (
      <section
        className="cd-island cd-island--quiet cd-island--exec-quiet cd-exec-zero-strip"
        aria-label="外部协作扩展槽"
      >
        <div className="cd-exec-quiet-row">
          <div className="cd-exec-quiet-left">
            <span className="cd-exec-zero-title">
              <LinkIcon size={14} />
              <span>外部协作</span>
            </span>
            <span className="cd-hint">
              本地独立模式，按需关联外部工具以同步进展。
            </span>
          </div>
          <button
            type="button"
            className="cd-btn cd-btn--ghost cd-btn--sm"
            onClick={() => onNavigate("system", "system-connectors")}
          >
            + 关联外部工具
          </button>
        </div>
      </section>
    );
  }

  // State B: Available connector(s), current item not yet linked (or pending confirmation)
  if (!isSubmittedOrLinked) {
    const activeDisplayName = activeMeta?.displayName ?? "外部工具";
    const canDispatch = dispatchableConnectors.length > 0;
    const isCancelled = item.status === "cancelled";

    return (
      <section
        className="cd-island cd-island--quiet cd-island--exec-quiet"
        aria-labelledby="wi-external-slot-title"
      >
        <div className="cd-exec-quiet-row">
          <div className="cd-exec-quiet-left">
            <span className="cd-exec-bar-title">
              <span className="cd-exec-accent-bar" aria-hidden="true" />
              <h3 id="wi-external-slot-title" className="cd-island-title">
                外部委派与同步
              </h3>
            </span>
            {phase === "pending" && (
              <span className="cd-badge cd-badge--collab">待确认外发</span>
            )}
            <span className="cd-hint">
              {isCancelled
                ? "已取消的事项无法外发，请先恢复状态。"
                : "尚未关联外部工具，可在本地独立推进。"}
            </span>
          </div>

          <div className="cd-actions">
            <button
              ref={triggerBtnRef}
              type="button"
              className="cd-btn cd-btn--primary cd-btn--sm cd-btn--has-icon"
              aria-expanded={dispatchOpen}
              disabled={isCancelled || !canDispatch}
              onClick={handleOpenDispatch}
            >
              <DispatchIcon size={14} />
              <span>
                {phase === "pending" ? "继续确认外发" : "委派到外部工具"}
              </span>
            </button>
          </div>
        </div>

        {/* Inline Two-Step Dispatch Confirmation Card */}
        <div className={`cd-expand ${dispatchOpen ? "cd-expand--open" : ""}`}>
          <div className="cd-expand-inner">
            {dispatchOpen && (
              <div className="cd-expand-content">
                <div className="cd-exec-confirm-card">
                  <div className="cd-island-header">
                    <span className="cd-badge cd-badge--collab">
                      外发确认 · {activeDisplayName}
                    </span>
                    <button
                      type="button"
                      className="cd-icon-btn"
                      aria-label="关闭外发确认"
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
                    确认后将向「{activeDisplayName}」创建外部协作记录。提交前会在本地登记防重记录，避免网络波动重复创建。
                  </p>

                  {dispatchableConnectors.length >= 2 && (
                    <div className="cd-field">
                      <label htmlFor="dispatch-provider">目标外部工具</label>
                      <select
                        id="dispatch-provider"
                        className="cd-select"
                        value={selectedProviderId}
                        disabled={submitting}
                        onChange={(e) => handleSelectProvider(e.target.value)}
                      >
                        {dispatchableConnectors.map((c) => (
                          <option key={c.providerId} value={c.providerId}>
                            {c.displayName}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}

                  <div className="cd-model-grid">
                    <div className="cd-field">
                      <label htmlFor="dispatch-workspace">目标工作区</label>
                      <input
                        id="dispatch-workspace"
                        type="text"
                        className="cd-recessed-input cd-mono"
                        translate="no"
                        value={activeConfig.workspace || "未配置"}
                        readOnly
                        disabled
                      />
                    </div>

                    <div className="cd-field">
                      <label htmlFor="dispatch-project">目标项目</label>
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
                        placeholder={
                          activeMeta?.idFormat === "uuid"
                            ? "输入小写 UUID…"
                            : "输入目标项目标识…"
                        }
                        spellCheck={false}
                        autoComplete="off"
                        disabled={submitting}
                      />
                    </div>
                  </div>

                  <div className="cd-field">
                    <label htmlFor="dispatch-assignee">指派对象（可选）</label>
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
                      placeholder="留空则不指定，或输入协作对象标识…"
                      spellCheck={false}
                      autoComplete="off"
                      disabled={submitting}
                    />
                  </div>

                  <div className="cd-field">
                    <label htmlFor="dispatch-title">外发标题</label>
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
                      placeholder="输入要外发的事项标题…"
                      autoComplete="off"
                      disabled={submitting}
                    />
                  </div>

                  <div className="cd-field">
                    <label htmlFor="dispatch-desc">外发说明</label>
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
                    <div
                      className="cd-exec-preview-box"
                      role="status"
                      data-testid="external-dispatch-preview"
                    >
                      <div className="cd-island-header">
                        <strong style={{ fontSize: 12.5 }}>
                          已锁定外发预览
                        </strong>
                        <span className="cd-hint cd-tabular">
                          本地事项 v{preparedExec.request.ref.revision}
                        </span>
                      </div>
                      <div className="cd-exec-preview-row">
                        <span className="cd-hint">目标工具</span>
                        <span className="cd-exec-preview-val" translate="no">
                          {activeDisplayName}
                        </span>
                      </div>
                      <div className="cd-exec-preview-row">
                        <span className="cd-hint">目标工作区</span>
                        <span
                          className="cd-mono cd-exec-preview-val"
                          translate="no"
                        >
                          {preparedExec.target.workspace}
                        </span>
                      </div>
                      <div className="cd-exec-preview-row">
                        <span className="cd-hint">目标项目</span>
                        <span
                          className="cd-mono cd-exec-preview-val"
                          translate="no"
                        >
                          {preparedExec.request.project}
                        </span>
                      </div>
                      <div className="cd-exec-preview-row">
                        <span className="cd-hint">指派对象</span>
                        <span
                          className="cd-mono cd-exec-preview-val"
                          translate="no"
                        >
                          {preparedExec.request.assignee || "未指定"}
                        </span>
                      </div>
                      <div className="cd-exec-preview-row">
                        <span className="cd-hint">外发标题</span>
                        <span className="cd-exec-preview-val">
                          {preparedExec.request.title}
                        </span>
                      </div>
                      <div className="cd-exec-preview-row">
                        <span className="cd-hint">外发说明</span>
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
                        我已核对全部外发内容，确认向「{activeDisplayName}」提交创建
                      </span>
                    </label>
                  )}

                  <div className="cd-actions">
                    {!isPreparedValid ? (
                      <button
                        type="button"
                        className="cd-btn cd-btn--primary cd-btn--sm"
                        disabled={!activeConfigReady || preparing}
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
                          ? `正在提交至 ${activeDisplayName}…`
                          : `确认并提交至 ${activeDisplayName}`}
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
                      暂不外发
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

  // State C: Linked or submission_unknown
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

  const showRunsCell = orderedRuns.length > 0 || isDevConnector;
  const showDeliverablesCell =
    allAttachments.length > 0 || (isDevConnector && prs.length > 0);

  const deliverableSummary = (() => {
    const parts: string[] = [];
    if (isDevConnector && prs.length > 0) {
      parts.push(`${prs.length} 项代码变更`);
    }
    if (allAttachments.length > 0) {
      parts.push(`${allAttachments.length} 个附件`);
    }
    return parts.join(" · ") || "暂无附件";
  })();

  const techDrawerId = `wi-exec-tech-${item.ref.id}`;
  const devMetaDrawerId = `wi-dev-meta-${item.ref.id}`;

  return (
    <section
      className="cd-island"
      aria-labelledby="wi-external-linked-title"
    >
      <div className="cd-island-header">
        <div className="cd-island-title-group">
          <span className="cd-exec-bar-title">
            <span className="cd-exec-accent-bar" aria-hidden="true" />
            <h3 id="wi-external-linked-title" className="cd-island-title">
              外部同步 · {execDisplayName}
            </h3>
          </span>

          {phase === "submission_unknown" ? (
            <span className="cd-badge cd-badge--warn">待对账确认</span>
          ) : (
            <span className="cd-badge cd-badge--collab cd-mono" translate="no">
              {execution?.identifier || shortId(execution?.issueId ?? "")}
            </span>
          )}

          {execution?.identifier && (
            <CopyButton
              value={execution.identifier}
              label={`复制外部编号 ${execution.identifier}`}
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
            disabled={syncing || !execProviderId}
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

      {/* Independent Status Matrix */}
      <div className="cd-tint-box">
        <div className="cd-exec-matrix" aria-label="本地与外部独立状态矩阵">
          <div className="cd-exec-cell">
            <span className="cd-exec-cell-label">本地状态</span>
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
            <span className="cd-exec-cell-label">外部进展</span>
            <div className="cd-exec-cell-value">
              <span className="cd-badge cd-badge--collab">
                {phase === "submission_unknown"
                  ? "待对账确认"
                  : labelRemoteIssueStatus(remoteStatus)}
              </span>
            </div>
            <span className="cd-exec-cell-foot">外部只读同步</span>
          </div>

          {showRunsCell && (
            <div className="cd-exec-cell">
              <span className="cd-exec-cell-label">后台执行</span>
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
                      第 {matrixRunIdx + 1} 次执行 ·{" "}
                      {labelRunStatus(matrixRun.status)}
                    </span>
                  </>
                ) : (
                  <span className="cd-hint">暂无执行记录</span>
                )}
              </div>
              <span className="cd-exec-cell-foot">独立于外部单据关闭</span>
            </div>
          )}

          {showDeliverablesCell && (
            <div className="cd-exec-cell">
              <span className="cd-exec-cell-label">成果与附件</span>
              <div className="cd-exec-cell-value cd-tabular">
                <span>{deliverableSummary}</span>
              </div>
              <span className="cd-exec-cell-foot">可读不代表已验收</span>
            </div>
          )}
        </div>
      </div>

      {/* Guardrail Banner 1: submission_unknown reconciliation guard */}
      {phase === "submission_unknown" && (
        <div className="cd-notice cd-notice--warn" role="alert">
          <span>
            上次提交未收到外部回执，已暂停重复外发与删除。请先对账核验外部是否已创建记录。
          </span>
          <button
            type="button"
            className="cd-btn cd-btn--primary cd-btn--sm"
            disabled={syncing}
            onClick={() => void handleSync()}
          >
            {syncing ? "正在对账…" : "对账查询"}
          </button>
        </div>
      )}

      {/* Guardrail Banner 2: Remote closed != active run cancelled */}
      {showClosedButRunningRedline && activeRun && (
        <div
          className="cd-notice cd-notice--warn cd-exec-redline-banner"
          role="alert"
        >
          <span>
            {syncPrefix}外部任务已关闭，但第 {activeRunIdx + 1} 次后台执行仍处于「
            {labelRunStatus(activeRun.status)}」。关闭外部单据不会自动中止后台执行。
          </span>
        </div>
      )}

      {/* Guardrail Banner 3: Terminal run != local done */}
      {showRunDoneNotLocalDone && latestRun && (
        <div
          className="cd-notice cd-notice--collab cd-exec-redline-banner"
          role="status"
        >
          <span>
            {latestRun.status === "failed"
              ? `${syncPrefix}第 ${latestRunIdx + 1} 次后台执行失败，本地状态仍为「${labelWorkItemStatus(item.status)}」。请核对详情后手动决定后续处理。`
              : latestRun.status === "cancelled"
                ? `${syncPrefix}第 ${latestRunIdx + 1} 次后台执行已取消，本地状态仍为「${labelWorkItemStatus(item.status)}」。请核对后手动决定后续处理。`
                : `${syncPrefix}第 ${latestRunIdx + 1} 次后台执行已结束，本地状态仍为「${labelWorkItemStatus(item.status)}」。请人工核对成果后决定是否验收。`}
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
                标记已完成
              </button>
            </div>
          )}
        </div>
      )}

      {/* Guardrail Banner 4: Sync error / offline / auth expired */}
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
            {mapConnectorError(syncErr, execDisplayName)}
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
              onClick={() => onNavigate("system", "system-connectors")}
            >
              检查外部连接
            </button>
          </div>
        </div>
      )}

      {/* Common Attachments */}
      {allAttachments.length > 0 && (
        <div className="cd-exec-artifacts" aria-label="外部附件">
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

      {/* Conditional Secondary Development Metadata Strip (ONLY when development=true && prs exist) */}
      {isDevConnector && prs.length > 0 && (
        <div className="cd-dev-meta-wrap" data-testid="dev-metadata-strip">
          <div className="cd-dev-meta-strip">
            <div className="cd-dev-meta-left">
              <BranchPrIcon size={13} />
              <span className="cd-dev-meta-label">代码变更关联</span>
              <div className="cd-dev-meta-chips">
                {prs.map((pr) => (
                  <span
                    key={pr.id}
                    className={`cd-badge ${
                      pr.merged_at || pr.state === "merged"
                        ? "cd-badge--ok"
                        : pr.state === "open"
                          ? "cd-badge--collab"
                          : "cd-badge--neutral"
                    }`}
                  >
                    <span className="cd-mono" translate="no">
                      {prDisplayLabel(pr.html_url, pr.id)}
                    </span>
                    <span> · {labelPrState(pr.state, pr.merged_at)}</span>
                  </span>
                ))}
              </div>
            </div>
            <button
              type="button"
              className="cd-btn cd-btn--ghost cd-btn--sm"
              aria-expanded={devMetaExpanded}
              aria-controls={devMetaDrawerId}
              onClick={() => setDevMetaExpanded((prev) => !prev)}
            >
              {devMetaExpanded ? "收起详情" : "展开详情"}
            </button>
          </div>

          <div
            id={devMetaDrawerId}
            className={`cd-expand ${devMetaExpanded ? "cd-expand--open" : ""}`}
          >
            <div className="cd-expand-inner">
              {devMetaExpanded && (
                <div className="cd-expand-content" style={{ paddingTop: 8 }}>
                  <div className="cd-exec-artifacts">
                    {prs.map((pr) => (
                      <div key={pr.id} className="cd-exec-artifact-row">
                        <BranchPrIcon size={13} />
                        <span className="cd-mono" translate="no">
                          {prDisplayLabel(pr.html_url, pr.id)}
                        </span>
                        <span
                          className="cd-exec-artifact-title cd-mono"
                          translate="no"
                        >
                          {pr.html_url || pr.id}
                        </span>
                        {isSafeHttpUrl(pr.html_url) && (
                          <a
                            href={pr.html_url}
                            target="_blank"
                            rel="noreferrer"
                            className="cd-btn cd-btn--ghost cd-btn--sm cd-btn--has-icon"
                          >
                            <ExternalLinkIcon size={13} />
                            <span>查看外部链接</span>
                          </a>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* External Sync Activity Timeline */}
      {timelineEntries.length > 0 && (
        <div className="cd-exec-artifacts">
          <div className="cd-exec-timeline" aria-label="外部同步动态">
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
                  ? "收起动态"
                  : `展开其余 ${timelineEntries.length - 5} 条动态`}
              </button>
            </div>
          )}

          {comments.length >= 10 && (
            <p className="cd-hint" style={{ margin: 0 }}>
              仅展示最近 10 条外部讨论摘要，更早记录请前往「{execDisplayName}」查看。
            </p>
          )}
        </div>
      )}

      {/* Unified Technical Details Drawer (collapsed by default) */}
      <div className="cd-tech-drawer-wrap">
        <button
          type="button"
          className="cd-tech-toggle"
          aria-expanded={techOpen}
          aria-controls={techDrawerId}
          onClick={() => setTechOpen((prev) => !prev)}
        >
          <span>{techOpen ? "收起技术明细" : "查看技术明细"}</span>
          <ChevronDownIcon
            size={12}
            style={{
              transform: techOpen ? "rotate(180deg)" : undefined,
            }}
          />
        </button>
        <div
          id={techDrawerId}
          className={`cd-expand ${techOpen ? "cd-expand--open" : ""}`}
        >
          <div className="cd-expand-inner">
            {techOpen && (
              <div className="cd-expand-content">
                <div className="cd-tech-box">
                  <div className="cd-tech-row">
                    <span className="cd-tech-key">provider_id</span>
                    <span className="cd-tech-val" translate="no">
                      {execProviderId || "—"}
                    </span>
                    {execProviderId && (
                      <CopyButton value={execProviderId} label="复制连接器标识" />
                    )}
                  </div>
                  <div className="cd-tech-row">
                    <span className="cd-tech-key">external_id</span>
                    <span className="cd-tech-val" translate="no">
                      {execution?.issueId || "—"}
                    </span>
                    {execution?.issueId && (
                      <CopyButton
                        value={execution.issueId}
                        label="复制外部记录 ID"
                      />
                    )}
                  </div>
                  <div className="cd-tech-row">
                    <span className="cd-tech-key">operation_id</span>
                    <span className="cd-tech-val" translate="no">
                      {execution?.operationId || "—"}
                    </span>
                    {execution?.operationId && (
                      <CopyButton
                        value={execution.operationId}
                        label="复制操作号"
                      />
                    )}
                  </div>
                  <div className="cd-tech-row">
                    <span className="cd-tech-key">remote_status</span>
                    <span className="cd-tech-val" translate="no">
                      {remoteStatus || "—"} (rev {execution?.snapshot?.revision ?? 0})
                    </span>
                  </div>
                  {orderedRuns.map((r, idx) => (
                    <div key={r.id} className="cd-tech-row">
                      <span className="cd-tech-key">run_{idx + 1}</span>
                      <span className="cd-tech-val" translate="no">
                        {r.id} · {r.status} · {r.created_at || "—"}
                      </span>
                      <CopyButton value={r.id} label={`复制第 ${idx + 1} 次执行 ID`} />
                    </div>
                  ))}
                  {syncErr && (
                    <div className="cd-tech-row">
                      <span className="cd-tech-key">sync_error</span>
                      <span className="cd-tech-val" translate="no">
                        {syncErr}
                      </span>
                      <CopyButton value={syncErr} label="复制同步错误码" />
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
