import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  Config as ConnectorConfig,
  Metadata as ConnectorMetadata,
} from "../../bindings/github.com/iiishop/CoDesk/internal/connector/models";
import type { Status } from "../../bindings/github.com/iiishop/CoDesk/internal/desktop/models";
import { CopyButton } from "../components/CopyButton";
import { ChevronDownIcon, LinkIcon, RefreshIcon } from "../components/Icons";
import { ProgressActionButton } from "../components/ProgressActionButton";
import {
  VerificationFlow,
  type VerificationStep,
} from "../components/VerificationFlow";
import {
  formatFullDateTime,
  isAbsoluteCliPath,
  isEmptyConnectorConfig,
  isValidConnectorConfig,
  isValidConnectorId,
  labelConnectorCapability,
  mapConnectorError,
} from "../services/workItemContract";
import { errorMessage, type WorkspaceClient } from "../services/workspaceClient";

export interface ConnectorsSummary {
  configuredCount: number;
  hasWarning: boolean;
}

interface ConnectorsSettingsIslandProps {
  status: Status;
  workspace: WorkspaceClient;
  dimmedClass?: string;
  onSummaryChange?: (summary: ConnectorsSummary) => void;
  onToast?: (toast: {
    title: string;
    detail?: string;
    tone: "ok" | "warn" | "error" | "neutral";
  }) => void;
}

interface CardRuntimeState {
  testPhase: "idle" | "tool" | "session" | "project" | "ok" | "error";
  testBtnDone: boolean;
  testLatencyMs: number | null;
  lastCheckedAt: string;
  testErrorMsg: string;
  rawError: string;
  failedStep: "tool" | "session" | "project";
}

function emptyConfig(): ConnectorConfig {
  return { path: "", workspace: "", project: "" };
}

function defaultCardRuntime(): CardRuntimeState {
  return {
    testPhase: "idle",
    testBtnDone: false,
    testLatencyMs: null,
    lastCheckedAt: "",
    testErrorMsg: "",
    rawError: "",
    failedStep: "tool",
  };
}

function describeConnector(meta: ConnectorMetadata): string {
  const caps = meta.capabilities ?? [];
  const parts: string[] = [];
  if (caps.includes("sync_items")) parts.push("只读同步进展");
  if (caps.includes("dispatch_work")) parts.push("人工确认外发");
  if (caps.includes("emit_events")) parts.push("接入事件脉络");
  if (parts.length === 0) {
    return "按需连接外部协作工具，不影响本地数据独立运行。";
  }
  return `支持${parts.join("、")}，仅在你主动操作或授权后连接外部工作区。`;
}

function isAuthErrorText(raw: string): boolean {
  return /401|403|unauthorized|forbidden|workspace_mismatch|登录|权限|授权/i.test(
    raw,
  );
}

interface ConnectorCardProps {
  meta: ConnectorMetadata;
  status: Status;
  savedConfig: ConnectorConfig;
  runtime: CardRuntimeState;
  expanded: boolean;
  onToggleExpand: () => void;
  onSaveConfig: (providerId: string, next: ConnectorConfig) => Promise<void>;
  onCheckConnector: (
    meta: ConnectorMetadata,
    draft: ConnectorConfig,
  ) => Promise<void>;
}

function ConnectorCard({
  meta,
  status,
  savedConfig,
  runtime,
  expanded,
  onToggleExpand,
  onSaveConfig,
  onCheckConnector,
}: ConnectorCardProps) {
  const [workspaceDraft, setWorkspaceDraft] = useState(savedConfig.workspace);
  const [projectDraft, setProjectDraft] = useState(savedConfig.project);
  const [pathDraft, setPathDraft] = useState(savedConfig.path);
  const [advancedOpen, setAdvancedOpen] = useState(Boolean(savedConfig.path));
  const [techOpen, setTechOpen] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [saving, setSaving] = useState(false);
  const [workspaceError, setWorkspaceError] = useState("");
  const [projectError, setProjectError] = useState("");
  const [pathError, setPathError] = useState("");
  const [shakingField, setShakingField] = useState("");

  const workspaceInputRef = useRef<HTMLInputElement | null>(null);
  const projectInputRef = useRef<HTMLInputElement | null>(null);
  const pathInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setWorkspaceDraft(savedConfig.workspace);
    setProjectDraft(savedConfig.project);
    setPathDraft(savedConfig.path);
    if (savedConfig.path) {
      setAdvancedOpen(true);
    }
  }, [savedConfig.workspace, savedConfig.project, savedConfig.path]);

  const currentDraft = useMemo<ConnectorConfig>(
    () => ({
      path: pathDraft.trim(),
      workspace: workspaceDraft.trim(),
      project: projectDraft.trim(),
    }),
    [pathDraft, workspaceDraft, projectDraft],
  );

  const isSavedConfigured = isValidConnectorConfig(savedConfig, meta.idFormat);
  const isDirty =
    currentDraft.path !== savedConfig.path ||
    currentDraft.workspace !== savedConfig.workspace ||
    currentDraft.project !== savedConfig.project;

  const testing =
    runtime.testPhase === "tool" ||
    runtime.testPhase === "session" ||
    runtime.testPhase === "project";

  const triggerShake = (field: string) => {
    setShakingField("");
    window.requestAnimationFrame(() => {
      setShakingField(field);
      window.setTimeout(() => setShakingField(""), 300);
    });
  };

  const validateDraft = (allowEmptyClear: boolean): boolean => {
    if (allowEmptyClear && isEmptyConnectorConfig(currentDraft)) {
      setWorkspaceError("");
      setProjectError("");
      setPathError("");
      return true;
    }
    let ok = true;
    let firstErrorRef: React.RefObject<HTMLInputElement | null> | null = null;

    if (!isValidConnectorId(currentDraft.workspace, meta.idFormat)) {
      setWorkspaceError(
        meta.idFormat === "uuid"
          ? "请输入完整的小写工作区标识（UUID 格式）。"
          : "请输入有效的工作区标识。",
      );
      triggerShake("workspace");
      firstErrorRef = workspaceInputRef;
      ok = false;
    } else {
      setWorkspaceError("");
    }

    if (!isValidConnectorId(currentDraft.project, meta.idFormat)) {
      setProjectError(
        meta.idFormat === "uuid"
          ? "请输入完整的小写默认项目标识（UUID 格式）。"
          : "请输入有效的默认项目标识。",
      );
      if (ok) {
        triggerShake("project");
        firstErrorRef = projectInputRef;
      }
      ok = false;
    } else {
      setProjectError("");
    }

    if (currentDraft.path && !isAbsoluteCliPath(currentDraft.path)) {
      setPathError("本地程序路径须留空（自动查找）或填写完整绝对路径。");
      setAdvancedOpen(true);
      if (ok) {
        triggerShake("path");
        firstErrorRef = pathInputRef;
      }
      ok = false;
    } else {
      setPathError("");
    }

    if (!ok && firstErrorRef?.current) {
      firstErrorRef.current.focus();
    }
    return ok;
  };

  const handleSave = async () => {
    if (!validateDraft(true) || saving || testing) return;
    setSaving(true);
    try {
      await onSaveConfig(meta.providerId, currentDraft);
      setConfirmRemove(false);
    } finally {
      setSaving(false);
    }
  };

  const handleRemove = async () => {
    if (saving || testing) return;
    setSaving(true);
    try {
      await onSaveConfig(meta.providerId, emptyConfig());
      setConfirmRemove(false);
      setWorkspaceError("");
      setProjectError("");
      setPathError("");
    } finally {
      setSaving(false);
    }
  };

  const handleCheck = async (useSaved = false) => {
    const targetDraft = useSaved ? savedConfig : currentDraft;
    if (!useSaved && !validateDraft(false)) return;
    if (useSaved && !isValidConnectorConfig(savedConfig, meta.idFormat)) {
      onToggleExpand();
      return;
    }
    await onCheckConnector(meta, targetDraft);
  };

  const statusBadge = useMemo(() => {
    if (testing) {
      return { tone: "warn", text: "检测中…" };
    }
    if (runtime.testPhase === "error") {
      return isAuthErrorText(runtime.rawError || runtime.testErrorMsg)
        ? { tone: "warn", text: "需重新授权" }
        : { tone: "error", text: "连接异常" };
    }
    if (runtime.testPhase === "ok") {
      return { tone: "ok", text: "已连通" };
    }
    if (isSavedConfigured) {
      return { tone: "neutral", text: "已配置 · 待检测" };
    }
    return { tone: "neutral", text: "未启用" };
  }, [testing, runtime.testPhase, runtime.rawError, runtime.testErrorMsg, isSavedConfigured]);

  const verificationSteps = useMemo<VerificationStep[]>(() => {
    if (runtime.testPhase === "idle") return [];
    return [
      {
        id: "tool",
        label: "检查本地连接工具与版本",
        status:
          runtime.testPhase === "tool"
            ? "active"
            : runtime.testPhase === "error" && runtime.failedStep === "tool"
              ? "error"
              : "done",
      },
      {
        id: "session",
        label: "核验登录会话与目标工作区权限",
        status:
          runtime.testPhase === "tool"
            ? "pending"
            : runtime.testPhase === "session"
              ? "active"
              : runtime.testPhase === "error" && runtime.failedStep === "tool"
                ? "pending"
                : runtime.testPhase === "error" &&
                    runtime.failedStep === "session"
                  ? "error"
                  : "done",
      },
      {
        id: "project",
        label:
          runtime.testPhase === "ok" && runtime.testLatencyMs !== null
            ? `确认默认项目可访问（只读核验，不写入数据 · ${runtime.testLatencyMs} ms）`
            : "确认默认项目可访问（只读核验，不写入数据）",
        status:
          runtime.testPhase === "project"
            ? "active"
            : runtime.testPhase === "ok"
              ? "done"
              : runtime.testPhase === "error" &&
                  runtime.failedStep === "project"
                ? "error"
                : "pending",
        ringOnDone: runtime.testPhase === "ok",
      },
    ];
  }, [runtime.testPhase, runtime.failedStep, runtime.testLatencyMs]);

  const caps = meta.capabilities ?? [];
  const pathPlaceholder =
    status.os === "windows"
      ? `例如 C:\\Users\\name\\bin\\${meta.providerId}.exe…`
      : `例如 /usr/local/bin/${meta.providerId}…`;
  const drawerId = `conn-drawer-${meta.providerId}`;
  const techId = `conn-tech-${meta.providerId}`;
  const avatarText = meta.displayName.trim().slice(0, 1).toUpperCase();

  return (
    <article
      className={`cd-conn-card ${expanded ? "cd-conn-card--expanded" : ""}`}
      data-provider-id={meta.providerId}
    >
      <div className="cd-conn-card-head">
        <div className="cd-conn-identity">
          <span className="cd-conn-avatar" aria-hidden="true">
            {avatarText || <LinkIcon size={16} />}
          </span>
          <div className="cd-conn-identity-text">
            <div className="cd-conn-title-row">
              <h3 className="cd-conn-title" translate="no">
                {meta.displayName}
              </h3>
              <span className={`cd-badge cd-badge--${statusBadge.tone}`}>
                {statusBadge.text}
              </span>
            </div>
          </div>
        </div>

        <div className="cd-conn-actions">
          {isSavedConfigured ? (
            <>
              <button
                type="button"
                className="cd-btn cd-btn--ghost cd-btn--sm"
                disabled={testing || saving}
                onClick={() => void handleCheck(true)}
              >
                {testing ? "检测中…" : "检测连通"}
              </button>
              <button
                type="button"
                className="cd-btn cd-btn--sm"
                aria-expanded={expanded}
                aria-controls={drawerId}
                onClick={onToggleExpand}
              >
                {expanded ? "收起" : "配置"}
              </button>
            </>
          ) : (
            <button
              type="button"
              className="cd-btn cd-btn--sm"
              aria-expanded={expanded}
              aria-controls={drawerId}
              onClick={onToggleExpand}
            >
              {expanded ? "收起" : "配置连接"}
            </button>
          )}
        </div>
      </div>

      <p className="cd-conn-desc">{describeConnector(meta)}</p>

      {caps.length > 0 && (
        <div className="cd-conn-caps" aria-label="支持能力">
          {caps.map((cap) => (
            <span
              key={cap}
              className="cd-badge cd-badge--neutral cd-conn-cap-badge"
            >
              {labelConnectorCapability(cap)}
            </span>
          ))}
        </div>
      )}

      {/* Card-level status summary */}
      {runtime.testPhase === "ok" && runtime.lastCheckedAt && (
        <p className="cd-conn-summary cd-tabular">
          上次检测：{formatFullDateTime(runtime.lastCheckedAt)}
          {runtime.testLatencyMs !== null ? ` · ${runtime.testLatencyMs} ms` : ""}
        </p>
      )}
      {runtime.testPhase === "idle" && isSavedConfigured && (
        <p className="cd-conn-summary">
          已配置默认工作区与项目，可随时点击「检测连通」核验本机会话。
        </p>
      )}
      {runtime.testPhase === "error" && runtime.testErrorMsg && !expanded && (
        <div
          className={`cd-notice ${
            isAuthErrorText(runtime.rawError || runtime.testErrorMsg)
              ? "cd-notice--warn"
              : "cd-notice--error"
          }`}
          style={{ marginTop: 10 }}
          role="alert"
        >
          <span>{runtime.testErrorMsg}</span>
          <button
            type="button"
            className="cd-btn cd-btn--sm"
            disabled={testing}
            onClick={() => void handleCheck(true)}
          >
            重试检测
          </button>
        </div>
      )}

      {/* Inline Expandable Config & Verification Drawer */}
      <div
        id={drawerId}
        className={`cd-expand ${expanded ? "cd-expand--open" : ""}`}
      >
        <div className="cd-expand-inner">
          {expanded && (
            <div className="cd-expand-content">
              <div className="cd-tint-box cd-conn-drawer">
                <div className="cd-model-grid">
                  <div className="cd-field">
                    <label htmlFor={`conn-ws-${meta.providerId}`}>
                      工作区标识
                    </label>
                    <input
                      ref={workspaceInputRef}
                      id={`conn-ws-${meta.providerId}`}
                      name={`connectorWorkspace_${meta.providerId}`}
                      type="text"
                      className={`cd-recessed-input cd-mono ${
                        workspaceError ? "is-error" : ""
                      } ${shakingField === "workspace" ? "is-shaking" : ""}`}
                      value={workspaceDraft}
                      onChange={(e) => {
                        setWorkspaceDraft(e.target.value);
                        if (workspaceError) setWorkspaceError("");
                      }}
                      placeholder={
                        meta.idFormat === "uuid"
                          ? "例如 2a8a7e5b-31c5-…"
                          : "例如 workspace-main…"
                      }
                      autoComplete="off"
                      spellCheck={false}
                      disabled={saving || testing}
                      aria-invalid={Boolean(workspaceError)}
                    />
                    {workspaceError && (
                      <p className="cd-field-error" role="alert">
                        {workspaceError}
                      </p>
                    )}
                  </div>

                  <div className="cd-field">
                    <label htmlFor={`conn-proj-${meta.providerId}`}>
                      默认项目标识
                    </label>
                    <input
                      ref={projectInputRef}
                      id={`conn-proj-${meta.providerId}`}
                      name={`connectorProject_${meta.providerId}`}
                      type="text"
                      className={`cd-recessed-input cd-mono ${
                        projectError ? "is-error" : ""
                      } ${shakingField === "project" ? "is-shaking" : ""}`}
                      value={projectDraft}
                      onChange={(e) => {
                        setProjectDraft(e.target.value);
                        if (projectError) setProjectError("");
                      }}
                      placeholder={
                        meta.idFormat === "uuid"
                          ? "例如 d47a6fe6-cf4f-…"
                          : "例如 project-default…"
                      }
                      autoComplete="off"
                      spellCheck={false}
                      disabled={saving || testing}
                      aria-invalid={Boolean(projectError)}
                    />
                    {projectError && (
                      <p className="cd-field-error" role="alert">
                        {projectError}
                      </p>
                    )}
                  </div>
                </div>

                {/* Collapsible Advanced Options */}
                <div>
                  <button
                    type="button"
                    className="cd-tech-toggle"
                    aria-expanded={advancedOpen}
                    onClick={() => setAdvancedOpen((prev) => !prev)}
                  >
                    {advancedOpen ? "收起高级选项" : "高级选项"}
                  </button>
                  <div
                    className={`cd-expand ${advancedOpen ? "cd-expand--open" : ""}`}
                  >
                    <div className="cd-expand-inner">
                      {advancedOpen && (
                        <div
                          className="cd-expand-content"
                          style={{ paddingTop: 10 }}
                        >
                          <div className="cd-field">
                            <label htmlFor={`conn-path-${meta.providerId}`}>
                              本地程序路径（可选，留空自动查找）
                            </label>
                            <div className="cd-path-row">
                              <input
                                ref={pathInputRef}
                                id={`conn-path-${meta.providerId}`}
                                name={`connectorPath_${meta.providerId}`}
                                type="text"
                                className={`cd-recessed-input cd-mono ${
                                  pathError ? "is-error" : ""
                                } ${shakingField === "path" ? "is-shaking" : ""}`}
                                style={{ flex: 1, minWidth: 0 }}
                                value={pathDraft}
                                onChange={(e) => {
                                  setPathDraft(e.target.value);
                                  if (pathError) setPathError("");
                                }}
                                placeholder={pathPlaceholder}
                                autoComplete="off"
                                spellCheck={false}
                                disabled={saving || testing}
                                aria-invalid={Boolean(pathError)}
                              />
                              {pathDraft.trim() !== "" && (
                                <button
                                  type="button"
                                  className="cd-btn cd-btn--ghost cd-btn--sm"
                                  disabled={saving || testing}
                                  onClick={() => {
                                    setPathDraft("");
                                    setPathError("");
                                  }}
                                >
                                  恢复自动查找
                                </button>
                              )}
                            </div>
                            {pathError && (
                              <p className="cd-field-error" role="alert">
                                {pathError}
                              </p>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                </div>

                <p className="cd-hint" style={{ margin: 0 }}>
                  复用本机已登录会话，CoDesk 不保存也不记录外部账号密码或令牌。
                </p>

                <div className="cd-actions">
                  <ProgressActionButton
                    idleLabel={
                      runtime.testPhase === "ok" ? "重新检测连通" : "检测连通"
                    }
                    activeLabel="正在检测…"
                    doneLabel="连通性已通过"
                    cancelLabel="取消检测"
                    state={
                      testing
                        ? "active"
                        : runtime.testBtnDone
                          ? "done"
                          : "idle"
                    }
                    disabled={testing || saving}
                    receivedBytes={0}
                    totalBytes={0}
                    onStart={() => void handleCheck(false)}
                  />

                  <button
                    type="button"
                    className={`cd-btn ${isDirty ? "cd-btn--primary" : ""}`}
                    disabled={saving || testing}
                    onClick={() => void handleSave()}
                  >
                    {saving ? "正在保存…" : "保存配置"}
                  </button>

                  {isSavedConfigured && (
                    <button
                      type="button"
                      className="cd-btn cd-btn--danger-ghost"
                      disabled={saving || testing}
                      onClick={() => setConfirmRemove((prev) => !prev)}
                    >
                      移除配置
                    </button>
                  )}
                </div>

                {/* Inline Remove Confirmation */}
                <div
                  className={`cd-expand ${confirmRemove ? "cd-expand--open" : ""}`}
                >
                  <div className="cd-expand-inner">
                    {confirmRemove && (
                      <div className="cd-expand-content">
                        <div className="cd-confirm-card">
                          <p style={{ margin: 0, fontSize: 13.5 }}>
                            移除此外部连接配置？不会删除本地工作事项或外部已有记录。
                          </p>
                          <div className="cd-actions" style={{ marginTop: 10 }}>
                            <button
                              type="button"
                              className="cd-btn cd-btn--danger cd-btn--sm"
                              disabled={saving}
                              onClick={() => void handleRemove()}
                            >
                              确认移除
                            </button>
                            <button
                              type="button"
                              className="cd-btn cd-btn--ghost cd-btn--sm"
                              onClick={() => setConfirmRemove(false)}
                            >
                              取消
                            </button>
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                </div>

                {/* 3-Step Verification Flow */}
                <div
                  className={`cd-expand ${
                    runtime.testPhase !== "idle" ? "cd-expand--open" : ""
                  }`}
                >
                  <div className="cd-expand-inner">
                    {runtime.testPhase !== "idle" && (
                      <div className="cd-expand-content">
                        <VerificationFlow
                          steps={verificationSteps}
                          footer={
                            runtime.testPhase === "error" &&
                            runtime.testErrorMsg ? (
                              <div
                                className={`cd-notice ${
                                  isAuthErrorText(
                                    runtime.rawError || runtime.testErrorMsg,
                                  )
                                    ? "cd-notice--warn"
                                    : "cd-notice--error"
                                }`}
                                role="alert"
                              >
                                <span>{runtime.testErrorMsg}</span>
                                <button
                                  type="button"
                                  className="cd-btn cd-btn--sm"
                                  disabled={testing}
                                  onClick={() => void handleCheck(false)}
                                >
                                  重试检测
                                </button>
                              </div>
                            ) : runtime.testPhase === "ok" ? (
                              <div
                                className="cd-notice cd-notice--ok"
                                role="status"
                              >
                                <span>
                                  只读核验通过（耗时{" "}
                                  <strong className="cd-tabular">
                                    {runtime.testLatencyMs ?? 1} ms
                                  </strong>
                                  ），未向外部工作区写入测试数据。
                                </span>
                              </div>
                            ) : undefined
                          }
                        />
                      </div>
                    )}
                  </div>
                </div>

                {/* Unified Technical Details Drawer */}
                <div className="cd-tech-drawer-wrap">
                  <button
                    type="button"
                    className="cd-tech-toggle"
                    aria-expanded={techOpen}
                    aria-controls={techId}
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
                    id={techId}
                    className={`cd-expand ${techOpen ? "cd-expand--open" : ""}`}
                  >
                    <div className="cd-expand-inner">
                      {techOpen && (
                        <div className="cd-expand-content">
                          <div className="cd-tech-box">
                            <div className="cd-tech-row">
                              <span className="cd-tech-key">provider_id</span>
                              <span className="cd-tech-val" translate="no">
                                {meta.providerId}
                              </span>
                              <CopyButton
                                value={meta.providerId}
                                label="复制连接器标识"
                              />
                            </div>
                            <div className="cd-tech-row">
                              <span className="cd-tech-key">resolved_path</span>
                              <span className="cd-tech-val" translate="no">
                                {savedConfig.path || "自动查找（系统 PATH）"}
                              </span>
                              {savedConfig.path && (
                                <CopyButton
                                  value={savedConfig.path}
                                  label="复制本地程序路径"
                                />
                              )}
                            </div>
                            {runtime.rawError && (
                              <div className="cd-tech-row">
                                <span className="cd-tech-key">error_code</span>
                                <span className="cd-tech-val" translate="no">
                                  {runtime.rawError}
                                </span>
                                <CopyButton
                                  value={runtime.rawError}
                                  label="复制原始错误码"
                                />
                              </div>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </article>
  );
}

export function ConnectorsSettingsIsland({
  status,
  workspace,
  dimmedClass = "",
  onSummaryChange,
  onToast,
}: ConnectorsSettingsIslandProps) {
  const [loading, setLoading] = useState(true);
  const [connectors, setConnectors] = useState<ConnectorMetadata[]>([]);
  const [configs, setConfigs] = useState<Record<string, ConnectorConfig>>({});
  const [runtimes, setRuntimes] = useState<Record<string, CardRuntimeState>>(
    {},
  );
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [loadError, setLoadError] = useState("");

  // Concurrency guard: writeEpoch (bumped on write enqueue AND settle) + pendingWrites + refreshSeq
  const writeEpochRef = useRef(0);
  const pendingWritesRef = useRef(0);
  const refreshSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const doneTimersRef = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    mountedRef.current = true;
    const timers = doneTimersRef.current;
    return () => {
      mountedRef.current = false;
      for (const timer of timers.values()) {
        window.clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  const refreshConnectors = useCallback(async () => {
    const startEpoch = writeEpochRef.current;
    const seq = ++refreshSeqRef.current;
    setLoading(true);
    setLoadError("");
    const isFreshRead = () =>
      mountedRef.current &&
      refreshSeqRef.current === seq &&
      pendingWritesRef.current === 0 &&
      writeEpochRef.current === startEpoch;
    try {
      const list = await workspace.listConnectors();
      const entries = await Promise.all(
        list.map(async (meta) => {
          try {
            const cfg = await workspace.getConnectorConfig(meta.providerId);
            return { ok: true as const, providerId: meta.providerId, cfg };
          } catch (err) {
            return {
              ok: false as const,
              providerId: meta.providerId,
              displayName: meta.displayName,
              error: errorMessage(err),
            };
          }
        }),
      );
      if (!isFreshRead()) {
        return;
      }
      setConnectors(list);
      const readFailures = entries
        .filter((entry) => !entry.ok)
        .map((entry) => `${entry.displayName}（${entry.error}）`);
      setConfigs((prev) => {
        const nextConfigs: Record<string, ConnectorConfig> = {};
        for (const entry of entries) {
          if (entry.ok) {
            nextConfigs[entry.providerId] = entry.cfg;
          } else if (prev[entry.providerId]) {
            // Preserve previously known config on transient read failure instead of showing "未启用"
            nextConfigs[entry.providerId] = prev[entry.providerId];
          }
        }
        return nextConfigs;
      });
      if (readFailures.length > 0) {
        setLoadError(`部分连接器配置读取失败：${readFailures.join("；")}`);
      }
    } catch (err) {
      if (isFreshRead()) {
        setLoadError(errorMessage(err));
      }
    } finally {
      if (mountedRef.current && refreshSeqRef.current === seq) {
        setLoading(false);
      }
    }
  }, [workspace]);

  useEffect(() => {
    void refreshConnectors();
  }, [refreshConnectors]);

  const configuredCount = useMemo(
    () =>
      connectors.filter((m) =>
        isValidConnectorConfig(configs[m.providerId] ?? emptyConfig(), m.idFormat),
      ).length,
    [connectors, configs],
  );

  const hasWarning = useMemo(
    () =>
      connectors.some(
        (m) => runtimes[m.providerId]?.testPhase === "error",
      ),
    [connectors, runtimes],
  );

  useEffect(() => {
    onSummaryChange?.({ configuredCount, hasWarning });
  }, [configuredCount, hasWarning, onSummaryChange]);

  const handleSaveConfig = useCallback(
    async (providerId: string, next: ConnectorConfig) => {
      const meta = connectors.find((c) => c.providerId === providerId);
      const displayName = meta?.displayName ?? providerId;
      pendingWritesRef.current += 1;
      writeEpochRef.current += 1;
      try {
        await workspace.saveConnectorConfig(providerId, next);
        if (!mountedRef.current) return;
        setConfigs((prev) => ({ ...prev, [providerId]: { ...next } }));
        setRuntimes((prev) => ({
          ...prev,
          [providerId]: defaultCardRuntime(),
        }));
        onToast?.({
          title: isEmptyConnectorConfig(next)
            ? `已移除「${displayName}」连接配置`
            : `「${displayName}」配置已保存`,
          tone: "ok",
        });
      } catch (err) {
        const raw = errorMessage(err);
        const msg = mapConnectorError(raw, displayName);
        if (mountedRef.current) {
          setRuntimes((prev) => ({
            ...prev,
            [providerId]: {
              ...(prev[providerId] ?? defaultCardRuntime()),
              testPhase: "error",
              testErrorMsg: msg,
              rawError: raw,
            },
          }));
        }
        onToast?.({
          title: `保存「${displayName}」配置失败`,
          detail: msg,
          tone: "error",
        });
      } finally {
        // Advance writeEpoch again on settle so any refresh started while the write was in flight is discarded
        writeEpochRef.current += 1;
        pendingWritesRef.current = Math.max(0, pendingWritesRef.current - 1);
      }
    },
    [connectors, workspace, onToast],
  );

  const handleCheckConnector = useCallback(
    async (meta: ConnectorMetadata, draft: ConnectorConfig) => {
      const pid = meta.providerId;
      setExpandedIds((prev) => ({ ...prev, [pid]: true }));
      setRuntimes((prev) => ({
        ...prev,
        [pid]: {
          ...(prev[pid] ?? defaultCardRuntime()),
          testPhase: "tool",
          testBtnDone: false,
          testLatencyMs: null,
          testErrorMsg: "",
          rawError: "",
        },
      }));
      const startedAt = performance.now();
      try {
        await new Promise((r) => window.setTimeout(r, 30));
        if (!mountedRef.current) return;
        setRuntimes((prev) => ({
          ...prev,
          [pid]: { ...(prev[pid] ?? defaultCardRuntime()), testPhase: "session" },
        }));
        await new Promise((r) => window.setTimeout(r, 30));
        if (!mountedRef.current) return;
        setRuntimes((prev) => ({
          ...prev,
          [pid]: { ...(prev[pid] ?? defaultCardRuntime()), testPhase: "project" },
        }));
        await workspace.checkConnector(pid, draft);
        if (!mountedRef.current) return;
        const elapsed = Math.max(1, Math.round(performance.now() - startedAt));
        setRuntimes((prev) => ({
          ...prev,
          [pid]: {
            ...(prev[pid] ?? defaultCardRuntime()),
            testPhase: "ok",
            testBtnDone: true,
            testLatencyMs: elapsed,
            lastCheckedAt: new Date().toISOString(),
            testErrorMsg: "",
            rawError: "",
          },
        }));
        const existingTimer = doneTimersRef.current.get(pid);
        if (existingTimer !== undefined) {
          window.clearTimeout(existingTimer);
        }
        doneTimersRef.current.set(
          pid,
          window.setTimeout(() => {
            if (!mountedRef.current) return;
            setRuntimes((prev) => ({
              ...prev,
              [pid]: {
                ...(prev[pid] ?? defaultCardRuntime()),
                testBtnDone: false,
              },
            }));
          }, 1500),
        );
        onToast?.({
          title: `「${meta.displayName}」只读连通性核验通过（${elapsed} ms）`,
          tone: "ok",
        });
      } catch (err) {
        if (!mountedRef.current) return;
        const raw = errorMessage(err);
        const lower = raw.toLowerCase();
        const failedStep: "tool" | "session" | "project" = lower.includes(
          "project_mismatch",
        )
          ? "project"
          : lower.includes("workspace_mismatch") ||
              lower.includes("401") ||
              lower.includes("403") ||
              lower.includes("unauthorized") ||
              lower.includes("forbidden")
            ? "session"
            : "tool";
        setRuntimes((prev) => ({
          ...prev,
          [pid]: {
            ...(prev[pid] ?? defaultCardRuntime()),
            testPhase: "error",
            testBtnDone: false,
            lastCheckedAt: new Date().toISOString(),
            failedStep,
            testErrorMsg: mapConnectorError(raw, meta.displayName),
            rawError: raw,
          },
        }));
      }
    },
    [workspace, onToast],
  );

  return (
    <section
      id="system-connectors"
      tabIndex={-1}
      className={`cd-island ${dimmedClass}`}
      aria-labelledby="section-external-connectors"
    >
      <div className="cd-island-header">
        <div className="cd-island-title-group">
          <h2 id="section-external-connectors" className="cd-island-title">
            外部连接
          </h2>
          <span
            className={`cd-badge ${
              configuredCount > 0 ? "cd-badge--ok" : "cd-badge--neutral"
            } cd-tabular`}
          >
            {configuredCount > 0
              ? `已启用 ${configuredCount} / ${connectors.length}`
              : "可选扩展"}
          </span>
        </div>

        <button
          type="button"
          className="cd-btn cd-btn--ghost cd-btn--sm cd-btn--has-icon"
          disabled={loading}
          onClick={() => void refreshConnectors()}
        >
          <RefreshIcon size={14} />
          <span>刷新</span>
        </button>
      </div>

      <p className="cd-muted" style={{ margin: 0 }}>
        按需接入外部协作工具以同步进展或委派事项；不接入任何外部工具时，所有本地功能均可独立使用。
      </p>

      {loadError && (
        <div className="cd-notice cd-notice--error" role="alert">
          <span>加载外部连接列表失败：{loadError}</span>
        </div>
      )}

      {loading ? (
        <div className="cd-tint-box">
          <div className="cd-skeleton" style={{ width: "36%" }} />
          <div className="cd-skeleton" style={{ width: "80%", height: 42 }} />
        </div>
      ) : connectors.length === 0 ? (
        <div className="cd-tint-box cd-conn-empty">
          <span className="cd-conn-empty-icon" aria-hidden="true">
            <LinkIcon size={20} />
          </span>
          <h3 className="cd-conn-empty-title">当前没有可用的外部连接器</h3>
          <p className="cd-conn-empty-desc">
            所有工作事项、组织档案、承诺与文档都在本地完整运行，无需依赖外部工具。
          </p>
        </div>
      ) : (
        <div className="cd-conn-grid-wrap">
          <div
            className={`cd-conn-grid ${
              connectors.length === 1
                ? "cd-conn-grid--single"
                : "cd-conn-grid--multi"
            }`}
          >
            {connectors.map((meta) => (
              <ConnectorCard
                key={meta.providerId}
                meta={meta}
                status={status}
                savedConfig={configs[meta.providerId] ?? emptyConfig()}
                runtime={runtimes[meta.providerId] ?? defaultCardRuntime()}
                expanded={Boolean(expandedIds[meta.providerId])}
                onToggleExpand={() =>
                  setExpandedIds((prev) => ({
                    ...prev,
                    [meta.providerId]: !prev[meta.providerId],
                  }))
                }
                onSaveConfig={handleSaveConfig}
                onCheckConnector={handleCheckConnector}
              />
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
