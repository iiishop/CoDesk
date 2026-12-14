import { InsightSettings } from "../reminders/InsightSettings";
import { ReminderSettings } from "../reminders/ReminderSettings";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import type { Status } from "../../bindings/github.com/iiishop/CoDesk/internal/desktop/models";
import { CopyButton } from "../components/CopyButton";
import { PulseIcon, RefreshIcon } from "../components/Icons";
import { MorphToggle } from "../components/MorphToggle";
import { ProgressActionButton } from "../components/ProgressActionButton";
import { ProgressBar } from "../components/ProgressBar";
import {
  VerificationFlow,
  type VerificationStep,
} from "../components/VerificationFlow";
import {
  formatBytes,
  labelNodeInstallPhase,
  labelNodeSource,
  labelNodeState,
  labelPiState,
  labelPlatform,
  labelUpdatePhase,
} from "../state/formatters";
import type { ModelStatus } from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import {
  DEFAULT_DOWNLOAD_LANES,
  DOWNLOAD_LANE_OPTIONS,
  isValidDownloadLanes,
  type DownloadLanes,
} from "../services/desktopClient";
import type { EventClient } from "../services/eventClient";
import type { WorkspaceClient } from "../services/workspaceClient";
import type {
  AppRoute,
  NavigateOptions,
  SystemSectionId,
} from "../state/router";
import type { DesktopStatusController } from "../state/useDesktopStatus";
import {
  ConnectorsSettingsIsland,
  type ConnectorsSummary,
} from "./ConnectorsSettingsIsland";
import { EventsTraySettingsIsland } from "./EventsTraySettingsIsland";
import { ModelSettingsIsland } from "./ModelSettingsIsland";

interface SystemViewProps {
  controller: DesktopStatusController;
  workspace: WorkspaceClient;
  eventClient: EventClient;
  eventsTick: number;
  modelStatus: ModelStatus | null;
  onModelStatusChange: (next: ModelStatus) => void;
  onConnectorsSummaryChange?: (summary: ConnectorsSummary) => void;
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

const NODE_STEP_DEFS = [
  { id: "dl", phase: "downloading", label: "下载官方 Node.js LTS 便携归档" },
  { id: "sha", phase: "verifying", label: "核对官方 SHASUMS256.txt 并校验完整度" },
  { id: "extract", phase: "extracting", label: "解压至 CoDesk 私有目录（不改系统环境）" },
  { id: "pi", phase: "connecting", label: "重检运行时并握手 Pi Sidecar" },
] as const;

export function buildNodeSteps(status: Status): VerificationStep[] {
  const { phase, failedPhase } = status.nodeInstall;
  const piFailed = status.piState === "failed";

  if (phase === "downloading" || phase === "verifying" || phase === "extracting" || phase === "connecting") {
    const activeIdx = NODE_STEP_DEFS.findIndex((step) => step.phase === phase);
    return NODE_STEP_DEFS.map((step, idx) => ({
      id: step.id,
      label: step.label,
      status: idx < activeIdx ? "done" : idx === activeIdx ? "active" : "pending",
    }));
  }

  if (phase === "ready") {
    return NODE_STEP_DEFS.map((step, idx) => ({
      id: step.id,
      label: step.label,
      status: idx === NODE_STEP_DEFS.length - 1 ? (piFailed ? "error" : "done") : "done",
      ...(idx === NODE_STEP_DEFS.length - 1 ? { ringOnDone: true } : {}),
    }));
  }

  const mappedIdx = failedPhase
    ? NODE_STEP_DEFS.findIndex((step) => step.phase === failedPhase)
    : -1;
  const targetIdx =
    mappedIdx >= 0
      ? mappedIdx
      : phase === "failed" && (piFailed || status.node.state === "ready")
        ? NODE_STEP_DEFS.length - 1
        : 0;
  const targetStatus = phase === "cancelled" ? "cancelled" : "error";

  return NODE_STEP_DEFS.map((step, idx) => ({
    id: step.id,
    label: step.label,
    status: idx < targetIdx ? "done" : idx === targetIdx ? targetStatus : "pending",
  }));
}

function buildUpdateSteps(status: Status): VerificationStep[] {
  const { phase, message } = status.update;
  const checksumFailed =
    phase === "failed" && /sha256|checksum|verify/i.test(message);

  if (phase === "downloading") {
    return [
      { id: "dl", label: "下载目标平台便携更新包", status: "active" },
      { id: "sha", label: "比对官方 SHA256SUMS 摘要与包体大小", status: "pending" },
      { id: "ready", label: "就绪：外置事务替换与 SQLite 回滚保护", status: "pending" },
    ];
  }

  if (phase === "verifying") {
    return [
      { id: "dl", label: "下载目标平台便携更新包", status: "done" },
      { id: "sha", label: "比对官方 SHA256SUMS 摘要与包体大小", status: "active" },
      { id: "ready", label: "就绪：外置事务替换与 SQLite 回滚保护", status: "pending" },
    ];
  }

  if (phase === "ready" || phase === "installing") {
    return [
      { id: "dl", label: "下载目标平台便携更新包", status: "done" },
      { id: "sha", label: "比对官方 SHA256SUMS 摘要与包体大小", status: "done" },
      {
        id: "ready",
        label: "就绪：外置事务替换与 SQLite 回滚保护",
        status: "done",
        ringOnDone: true,
      },
    ];
  }

  if (phase === "cancelled") {
    return [
      { id: "dl", label: "下载目标平台便携更新包", status: "cancelled" },
      { id: "sha", label: "比对官方 SHA256SUMS 摘要与包体大小", status: "pending" },
      { id: "ready", label: "就绪：外置事务替换与 SQLite 回滚保护", status: "pending" },
    ];
  }

  return [
    {
      id: "dl",
      label: "下载目标平台便携更新包",
      status: checksumFailed ? "done" : "error",
    },
    {
      id: "sha",
      label: "比对官方 SHA256SUMS 摘要与包体大小",
      status: checksumFailed ? "error" : "pending",
    },
    { id: "ready", label: "就绪：外置事务替换与 SQLite 回滚保护", status: "pending" },
  ];
}

export function SystemView({
  controller,
  workspace,
  eventClient,
  eventsTick,
  modelStatus,
  onModelStatusChange,
  onConnectorsSummaryChange,
  onNavigate,
  onEventsMutated,
  onToast,
}: SystemViewProps) {
  const { status, viewModel, pendingAction } = controller;

  const [nodePathDraft, setNodePathDraft] = useState("");
  const [manualOverride, setManualOverride] = useState<boolean | null>(null);
  const [pathError, setPathError] = useState("");
  const [isShaking, setIsShaking] = useState(false);
  const [confirmingInstall, setConfirmingInstall] = useState(false);
  const [pendingLanes, setPendingLanes] = useState<DownloadLanes | null>(null);
  const [lanesError, setLanesError] = useState("");
  const lanesClickSeqRef = useRef(0);
  const shakeTimerRef = useRef<number | undefined>(undefined);
  const confirmCardRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    return () => {
      if (shakeTimerRef.current !== undefined) {
        window.clearTimeout(shakeTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!confirmingInstall) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setConfirmingInstall(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    const scrollTimer = window.setTimeout(() => {
      confirmCardRef.current?.scrollIntoView({
        behavior: "smooth",
        block: "nearest",
      });
    }, 60);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.clearTimeout(scrollTimer);
    };
  }, [confirmingInstall]);

  const nodeSteps = useMemo(
    () => (status ? buildNodeSteps(status) : []),
    [status],
  );
  const updateSteps = useMemo(
    () => (status ? buildUpdateSteps(status) : []),
    [status],
  );

  if (!status || !viewModel) return null;

  const { node, nodeInstall, update } = status;
  const {
    storageHealthy,
    storageTone,
    nodeBusy,
    nodeTone,
    piTone,
    updateBusy,
    updateTone,
    canDownloadUpdate,
    canCancelUpdate,
    canInstallUpdate,
    installBlockedReason,
    lastInstall,
  } = viewModel;

  const manualOpen =
    manualOverride !== null ? manualOverride : node.source === "manual";
  const isConfirmActive = update.phase === "ready" && confirmingInstall;
  const dimSiblings = isConfirmActive ? "cd-island--dimmed" : "";

  const hideStaleNodeError =
    node.state === "ready" &&
    status.piState === "ready" &&
    (nodeInstall.phase === "failed" || nodeInstall.phase === "cancelled");
  const showNodeInstallFlow = nodeInstall.phase !== "idle" && !hideStaleNodeError;

  const showUpdateFlow =
    update.phase === "downloading" ||
    update.phase === "verifying" ||
    update.phase === "ready" ||
    update.phase === "installing" ||
    update.phase === "failed" ||
    update.phase === "cancelled";

  const pathPlaceholder =
    status.os === "windows"
      ? "例如 C:\\Program Files\\nodejs\\node.exe…"
      : "例如 /usr/local/bin/node…";

  const triggerShake = () => {
    setIsShaking(false);
    if (shakeTimerRef.current !== undefined) {
      window.clearTimeout(shakeTimerRef.current);
    }
    window.requestAnimationFrame(() => {
      setIsShaking(true);
      shakeTimerRef.current = window.setTimeout(() => {
        setIsShaking(false);
      }, 300);
    });
  };

  const handleSaveNodePath = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const err = await controller.setNodePath(nodePathDraft.trim());
    if (err) {
      setPathError(err);
      triggerShake();
    } else {
      setPathError("");
    }
  };

  const handleRestoreAutoNode = async () => {
    setNodePathDraft("");
    setPathError("");
    await controller.setNodePath("");
  };

  const handleConfirmInstallUpdate = () => {
    setConfirmingInstall(false);
    void controller.installUpdate();
  };

  const activeDownloadLanes: DownloadLanes =
    pendingLanes ??
    (isValidDownloadLanes(status.downloadLanes)
      ? status.downloadLanes
      : DEFAULT_DOWNLOAD_LANES);

  const handleSelectDownloadLanes = async (lanes: DownloadLanes) => {
    if (update.phase === "installing") return;
    if (lanes === activeDownloadLanes && !lanesError) return;
    const seq = ++lanesClickSeqRef.current;
    setPendingLanes(lanes);
    setLanesError("");
    const err = await controller.setDownloadLanes(lanes);
    if (seq !== lanesClickSeqRef.current) return;
    setPendingLanes(null);
    if (err) {
      setLanesError(err);
    }
  };

  return (
    <>
      <ReminderSettings workspace={workspace} eventClient={eventClient} tick={eventsTick} onSaved={onEventsMutated} />
      <InsightSettings workspace={workspace} tick={eventsTick} onSaved={onEventsMutated} />
      {/* 1. 提醒与桌面驻留 */}
      <EventsTraySettingsIsland
        eventClient={eventClient}
        eventsTick={eventsTick}
        dimmedClass={dimSiblings}
        onNavigate={onNavigate}
        onEventsMutated={onEventsMutated}
        onToast={onToast}
      />

      {/* 2. 外部连接 */}
      <ConnectorsSettingsIsland
        status={status}
        workspace={workspace}
        dimmedClass={dimSiblings}
        onSummaryChange={onConnectorsSummaryChange}
        onToast={onToast}
      />

      {/* 3. 智能模型设置 */}
      <ModelSettingsIsland
        status={status}
        modelStatus={modelStatus}
        workspace={workspace}
        dimmedClass={dimSiblings}
        onModelStatusChange={(next) => { onModelStatusChange(next); onEventsMutated(); }}
        onToast={onToast}
      />

      {/* 4. 本地数据与版本 */}
      <section
        id="system-storage"
        tabIndex={-1}
        className={`cd-island ${dimSiblings}`}
        aria-labelledby="section-app-storage"
      >
        <div className="cd-island-header">
          <div className="cd-island-title-group">
            <h2 id="section-app-storage" className="cd-island-title">
              本地数据与版本
            </h2>
            <span className={`cd-badge cd-badge--${storageTone}`}>
              {storageHealthy ? "存储健康" : "存储异常"}
            </span>
          </div>

          <button
            type="button"
            className="cd-btn cd-btn--sm cd-btn--has-icon"
            onClick={() => void controller.refreshStatus()}
          >
            <RefreshIcon size={14} />
            <span>刷新状态</span>
          </button>
        </div>

        <div className="cd-tint-box">
          <dl className="cd-kv-grid">
            <div className="cd-kv-item">
              <dt>当前版本</dt>
              <dd className="cd-mono" translate="no">
                v{status.version}
              </dd>
            </div>
            <div className="cd-kv-item">
              <dt>运行平台</dt>
              <dd className="cd-mono" translate="no">
                {labelPlatform(status.os, status.architecture)}
              </dd>
            </div>
            <div className="cd-kv-item">
              <dt>本地数据库</dt>
              <dd>{status.sqliteHealthy ? "已连接并完成迁移" : "异常"}</dd>
            </div>
            <div className="cd-kv-item">
              <dt>全文搜索索引</dt>
              <dd>{status.fts5Healthy ? "中英文搜索正常" : "异常"}</dd>
            </div>
          </dl>
        </div>

        {status.storageError && (
          <div className="cd-notice cd-notice--error" role="alert">
            <span>存储检查错误：{status.storageError}</span>
          </div>
        )}
      </section>

      {/* 5. 智能助理运行环境 */}
      <section
        id="system-node"
        tabIndex={-1}
        className={`cd-island ${dimSiblings}`}
        aria-labelledby="section-node-runtime"
      >
        <div className="cd-island-header">
          <div className="cd-island-title-group">
            <h2 id="section-node-runtime" className="cd-island-title">
              智能助理运行环境
            </h2>
            <span className={`cd-badge cd-badge--${nodeTone}`}>
              {labelNodeState(node.state)}
            </span>
          </div>
        </div>

        <div className="cd-tint-box">
          <dl className="cd-kv-grid">
            <div className="cd-kv-item">
              <dt>检测版本</dt>
              <dd className="cd-mono" translate="no">
                {node.version || "—"}
              </dd>
            </div>
            <div className="cd-kv-item">
              <dt>匹配来源</dt>
              <dd>{labelNodeSource(node.source)}</dd>
            </div>
          </dl>

          <div className="cd-kv-item">
            <span className="cd-kv-label">可执行路径</span>
            <div className="cd-path-row">
              <span className="cd-mono cd-path-value" translate="no">
                {node.path || "未检测到可用路径"}
              </span>
              {node.path && (
                <CopyButton value={node.path} label="复制 Node.js 路径" />
              )}
            </div>
          </div>

          <p className="cd-hint">
            探测顺序：手动路径 → 私有托管目录 → 系统 PATH → 常见安装位置
          </p>
        </div>

        <div className="cd-actions">
          <ProgressActionButton
            idleLabel="一键安装 Node.js"
            activeLabel="正在下载"
            doneLabel="Node.js 已就绪"
            cancelLabel="取消下载"
            state={
              nodeInstall.phase === "downloading"
                ? "active"
                : node.state === "ready"
                  ? "done"
                  : "idle"
            }
            disabled={nodeBusy || node.state === "ready"}
            receivedBytes={nodeInstall.receivedBytes}
            totalBytes={nodeInstall.totalBytes}
            onStart={() => void controller.installNode()}
            onCancel={
              nodeInstall.phase === "downloading"
                ? () => void controller.cancelNodeInstall()
                : undefined
            }
          />

          <button
            type="button"
            className="cd-btn cd-btn--has-icon"
            disabled={nodeBusy || pendingAction === "refreshNode"}
            onClick={() => void controller.refreshNode()}
          >
            <RefreshIcon size={14} />
            <span
              key={pendingAction === "refreshNode" ? "probing" : "probe"}
              className="cd-btn-text-morph"
            >
              {pendingAction === "refreshNode" ? "正在探测…" : "重新探测"}
            </span>
          </button>

          <button
            type="button"
            className="cd-btn cd-btn--ghost"
            aria-expanded={manualOpen}
            onClick={() => setManualOverride(!manualOpen)}
          >
            手动指定路径
          </button>
        </div>

        {/* KitesMotion #2: Inline Node Verification Flow */}
        <div
          className={`cd-expand ${
            showNodeInstallFlow ? "cd-expand--open" : ""
          }`}
        >
          <div className="cd-expand-inner">
            {showNodeInstallFlow && (
              <div className="cd-expand-content">
                <VerificationFlow
                  steps={nodeSteps}
                  progress={
                    nodeInstall.phase === "downloading" ? (
                      <ProgressBar
                        label="Node.js 下载进度"
                        receivedBytes={nodeInstall.receivedBytes}
                        totalBytes={nodeInstall.totalBytes}
                      />
                    ) : undefined
                  }
                  footer={
                    <div
                      className={`cd-notice ${
                        nodeInstall.phase === "failed"
                          ? "cd-notice--error"
                          : nodeInstall.phase === "ready"
                            ? "cd-notice--ok"
                            : "cd-notice--warn"
                      }`}
                      role={nodeInstall.phase === "failed" ? "alert" : "status"}
                      aria-live="polite"
                    >
                      <span>
                        {labelNodeInstallPhase(nodeInstall.phase)}
                        {nodeInstall.message ? ` — ${nodeInstall.message}` : ""}
                      </span>
                    </div>
                  }
                />
              </div>
            )}
          </div>
        </div>

        {/* KitesMotion #7: Inline Expandable Manual Path Card */}
        <div className={`cd-expand ${manualOpen ? "cd-expand--open" : ""}`}>
          <div className="cd-expand-inner">
            <div className="cd-expand-content">
              <form className="cd-inline-card" onSubmit={handleSaveNodePath}>
                <div className="cd-field">
                  <label htmlFor="node-path-input">
                    手动指定 Node.js 可执行文件绝对路径
                  </label>
                  <input
                    id="node-path-input"
                    name="nodePath"
                    type="text"
                    className={`cd-recessed-input cd-mono ${
                      pathError ? "is-error" : ""
                    } ${isShaking ? "is-shaking" : ""}`}
                    value={nodePathDraft}
                    onChange={(event) => {
                      setNodePathDraft(event.target.value);
                      if (pathError) setPathError("");
                    }}
                    placeholder={pathPlaceholder}
                    autoComplete="off"
                    spellCheck={false}
                    disabled={nodeBusy}
                    aria-invalid={Boolean(pathError)}
                  />
                  {pathError && (
                    <p className="cd-field-error" role="alert">
                      {pathError}
                    </p>
                  )}
                </div>

                <div className="cd-actions">
                  <button
                    type="submit"
                    className="cd-btn cd-btn--sm"
                    disabled={nodeBusy}
                  >
                    保存路径
                  </button>
                  <button
                    type="button"
                    className="cd-btn cd-btn--sm cd-btn--ghost"
                    disabled={nodeBusy}
                    onClick={() => void handleRestoreAutoNode()}
                  >
                    恢复自动探测
                  </button>
                </div>
              </form>
            </div>
          </div>
        </div>
      </section>

      {/* 5b. 智能助理本地服务 */}
      <section
        id="system-pi"
        tabIndex={-1}
        className={`cd-island ${dimSiblings}`}
        aria-labelledby="section-pi-sidecar"
      >
        <div className="cd-island-header">
          <div className="cd-island-title-group">
            <h2 id="section-pi-sidecar" className="cd-island-title">
              智能助理本地服务
            </h2>
            <span
              className={`cd-badge cd-badge--${piTone}`}
              role="status"
              aria-live="polite"
            >
              <span
                className={`cd-dot cd-dot--${piTone} ${
                  status.piState === "starting" ? "cd-dot--pulse" : ""
                }`}
                aria-hidden="true"
              />
              <span>{labelPiState(status.piState)}</span>
            </span>
          </div>
        </div>

        <div className="cd-tint-box">
          <dl className="cd-kv-grid">
            <div className="cd-kv-item">
              <dt>当前连接态</dt>
              <dd>{labelPiState(status.piState)}</dd>
            </div>
            <div className="cd-kv-item">
              <dt>异常详情</dt>
              <dd className="cd-mono">{status.piError || "无"}</dd>
            </div>
          </dl>
        </div>

        {status.piError && (
          <div className="cd-notice cd-notice--error" role="alert">
            <span>智能助理本地服务异常：{status.piError}</span>
          </div>
        )}

        <div className="cd-actions">
          <button
            type="button"
            className="cd-btn cd-btn--has-icon"
            disabled={nodeBusy || pendingAction === "triggerPiHeartbeat"}
            onClick={() => void controller.triggerPiHeartbeat()}
          >
            <PulseIcon size={14} />
            <span
              key={
                pendingAction === "triggerPiHeartbeat" ? "checking" : "check"
              }
              className="cd-btn-text-morph"
            >
              {pendingAction === "triggerPiHeartbeat"
                ? "正在检测心跳…"
                : "检测心跳并重连"}
            </span>
          </button>
        </div>
      </section>

      {/* 6. 应用更新 */}
      <section
        id="system-update"
        tabIndex={-1}
        className="cd-island"
        aria-labelledby="section-updates"
      >
        <div className="cd-island-header">
          <div className="cd-island-title-group">
            <h2 id="section-updates" className="cd-island-title">
              应用更新
            </h2>
            <span className={`cd-badge cd-badge--${updateTone}`}>
              {labelUpdatePhase(update.phase)}
            </span>
          </div>

          <MorphToggle
            id="preview-updates-toggle"
            name="previewUpdates"
            checked={status.previewUpdates}
            disabled={updateBusy}
            label="接收预发行版本"
            onChange={(checked) => void controller.setPreviewUpdates(checked)}
          />
        </div>

        {lastInstall.kind === "installed" && (
          <div className="cd-notice cd-notice--ok" role="status">
            <span>{lastInstall.detail}</span>
          </div>
        )}

        {lastInstall.kind === "installing" && (
          <div className="cd-notice cd-notice--warn" role="status">
            <span>{lastInstall.detail}</span>
          </div>
        )}

        {lastInstall.kind === "failed" && (
          <div className="cd-notice cd-notice--error" role="alert">
            <span style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
              上次更新失败：{lastInstall.detail}
            </span>
          </div>
        )}

        {lastInstall.kind === "rolled_back" && (
          <div className="cd-notice cd-notice--warn" role="alert">
            <span style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
              上次更新未完成，原应用与本地数据已恢复：{lastInstall.detail}
            </span>
          </div>
        )}

        {lastInstall.kind === "recovery_required" && (
          <div className="cd-notice cd-notice--error" role="alert">
            <span style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
              上次更新中断，需要人工检查恢复副本或残留文件：{lastInstall.detail}
            </span>
          </div>
        )}

        <div className="cd-tint-box cd-update-lanes-box">
          <div className="cd-update-lanes-row">
            <span id="download-lanes-label" className="cd-update-lanes-label">
              下载并发线程
            </span>
            <div
              className="cd-segmented cd-update-lanes-segmented"
              role="group"
              aria-labelledby="download-lanes-label"
            >
              {DOWNLOAD_LANE_OPTIONS.map((lanes) => {
                const selected = activeDownloadLanes === lanes;
                const isDefault = lanes === DEFAULT_DOWNLOAD_LANES;
                const label = isDefault ? `${lanes}（默认）` : `${lanes}`;
                return (
                  <button
                    key={lanes}
                    type="button"
                    aria-pressed={selected}
                    disabled={update.phase === "installing"}
                    className={`cd-segmented-btn cd-segmented-btn--lanes${
                      isDefault ? " cd-segmented-btn--lanes-default" : ""
                    }`}
                    onClick={() => void handleSelectDownloadLanes(lanes)}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          </div>
          <p className="cd-hint">
            用于应用更新与托管 Node.js 便携包分片下载；修改后对下次下载生效，源站不支持分片时自动回退单线程。
          </p>
          {lanesError && (
            <p className="cd-field-error" role="alert">
              下载并发线程保存失败：{lanesError}
            </p>
          )}
        </div>

        <div className="cd-actions">
          <button
            type="button"
            className={`cd-btn cd-btn--has-icon ${
              !update.release ? "cd-btn--primary" : ""
            }`}
            disabled={updateBusy}
            onClick={() => {
              setConfirmingInstall(false);
              void controller.checkUpdate();
            }}
          >
            <RefreshIcon size={14} />
            <span
              key={update.phase === "checking" ? "checking" : "check"}
              className="cd-btn-text-morph"
            >
              {update.phase === "checking" ? "正在检查…" : "检查更新"}
            </span>
          </button>

          {canCancelUpdate && update.phase !== "downloading" && (
            <button
              type="button"
              className="cd-btn"
              onClick={() => void controller.cancelUpdate()}
            >
              取消更新
            </button>
          )}
        </div>

        {update.message && (
          <p className="cd-muted" role="status" aria-live="polite">
            当前阶段：{labelUpdatePhase(update.phase)} — {update.message}
          </p>
        )}

        {update.release && (
          <div className="cd-release-box">
            <div className="cd-island-header">
              <div className="cd-island-title-group">
                <strong className="cd-mono" translate="no">
                  {update.release.tag}
                </strong>
                {update.release.prerelease && (
                  <span className="cd-badge cd-badge--warn">预发行版</span>
                )}
                <CopyButton
                  value={update.release.tag}
                  label="复制更新版本号"
                />
              </div>
              <span className="cd-hint cd-mono" translate="no">
                {update.release.asset} · {formatBytes(update.release.bytes)}
              </span>
            </div>

            <pre className="cd-release-notes">
              {update.release.notes || "该版本未附带发布说明。"}
            </pre>

            {showUpdateFlow && (
              <VerificationFlow
                steps={updateSteps}
                progress={
                  update.phase === "downloading" ? (
                    <ProgressBar
                      label="应用更新下载进度"
                      receivedBytes={update.receivedBytes}
                      totalBytes={update.totalBytes}
                    />
                  ) : undefined
                }
                footer={
                  update.phase === "installing" ? (
                    <div className="cd-notice cd-notice--warn" role="status">
                      <span>
                        正在移交外置更新进程并重启 CoDesk。若新版本未通过启动或
                        SQLite/FTS5 健康检查，将自动回滚至原版本。
                      </span>
                    </div>
                  ) : undefined
                }
              />
            )}

            <div className="cd-actions">
              {(canDownloadUpdate || update.phase === "downloading") && (
                <ProgressActionButton
                  idleLabel={
                    update.phase === "failed" || update.phase === "cancelled"
                      ? "重新下载更新"
                      : "下载更新"
                  }
                  activeLabel="正在下载"
                  cancelLabel="取消更新"
                  state={update.phase === "downloading" ? "active" : "idle"}
                  receivedBytes={update.receivedBytes}
                  totalBytes={update.totalBytes}
                  onStart={() => void controller.downloadUpdate()}
                  onCancel={
                    update.phase === "downloading"
                      ? () => void controller.cancelUpdate()
                      : undefined
                  }
                />
              )}

              {update.phase === "ready" && !confirmingInstall && (
                <button
                  type="button"
                  className="cd-btn cd-btn--primary"
                  disabled={!canInstallUpdate}
                  onClick={() => setConfirmingInstall(true)}
                >
                  重启并安装
                </button>
              )}
            </div>

            {update.phase === "ready" && installBlockedReason && (
              <p className="cd-hint" role="status">
                {installBlockedReason}
              </p>
            )}

            {/* KitesMotion #7: Inline Expandable Restart Confirmation Card */}
            <div
              className={`cd-expand ${isConfirmActive ? "cd-expand--open" : ""}`}
            >
              <div className="cd-expand-inner">
                {isConfirmActive && (
                  <div className="cd-expand-content">
                    <div
                      ref={confirmCardRef}
                      className="cd-confirm-card"
                      role="region"
                      aria-label="安全重启确认"
                    >
                      <div className="cd-island-title-group">
                        <span className="cd-badge cd-badge--warn">
                          安全重启确认
                        </span>
                      </div>
                      <p className="cd-muted">
                        将退出当前 CoDesk 并安装 {update.release.tag}
                        。替换前会自动备份本地 SQLite
                        数据库；若新版本启动或健康检查失败，将自动回滚至原版本。
                      </p>
                      <div className="cd-actions">
                        <button
                          type="button"
                          className="cd-btn cd-btn--primary"
                          disabled={!canInstallUpdate}
                          onClick={handleConfirmInstallUpdate}
                        >
                          确认重启并安装
                        </button>
                        <button
                          type="button"
                          className="cd-btn"
                          onClick={() => setConfirmingInstall(false)}
                        >
                          暂不安装
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </section>
    </>
  );
}
