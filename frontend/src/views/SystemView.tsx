import { useState, type FormEvent } from "react";
import type { DesktopStatusController } from "../state/useDesktopStatus";
import {
  formatBytes,
  labelNodeInstallPhase,
  labelNodeSource,
  labelNodeState,
  labelPiState,
  labelPlatform,
  labelUpdatePhase,
} from "../state/formatters";
import { ProgressBar } from "../components/ProgressBar";

interface SystemViewProps {
  controller: DesktopStatusController;
}

export function SystemView({ controller }: SystemViewProps) {
  const { status, viewModel, pendingAction } = controller;
  const [nodePathDraft, setNodePathDraft] = useState("");
  const [confirmingInstall, setConfirmingInstall] = useState(false);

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

  const handleSaveNodePath = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void controller.setNodePath(nodePathDraft.trim());
  };

  const handleRestoreAutoNode = () => {
    setNodePathDraft("");
    void controller.setNodePath("");
  };

  const handleConfirmInstallUpdate = () => {
    setConfirmingInstall(false);
    void controller.installUpdate();
  };

  return (
    <>
      <section className="cd-card" aria-labelledby="section-app-storage">
        <div className="cd-card-header">
          <h2 id="section-app-storage" className="cd-card-title">
            应用信息与本地存储（SQLite / FTS5）
          </h2>
          <span className={`cd-pill cd-pill--${storageTone}`}>
            {storageHealthy ? "存储健康" : "存储异常"}
          </span>
        </div>

        <dl className="cd-kv-list">
          <dt>版本号</dt>
          <dd className="cd-mono" translate="no">
            v{status.version}
          </dd>
          <dt>平台与架构</dt>
          <dd className="cd-mono" translate="no">
            {labelPlatform(status.os, status.architecture)}
          </dd>
          <dt>SQLite 状态</dt>
          <dd>{status.sqliteHealthy ? "正常（已连接并完成迁移）" : "异常"}</dd>
          <dt>FTS5 全文索引</dt>
          <dd>{status.fts5Healthy ? "正常（中英文冒烟通过）" : "异常"}</dd>
        </dl>

        {status.storageError && (
          <div className="cd-banner cd-banner--error" role="alert">
            <span>存储检查错误：{status.storageError}</span>
          </div>
        )}

        <div className="cd-actions">
          <button
            type="button"
            className="cd-btn"
            onClick={() => void controller.refreshStatus()}
          >
            刷新健康快照
          </button>
        </div>
      </section>

      <section className="cd-card" aria-labelledby="section-node-runtime">
        <div className="cd-card-header">
          <h2 id="section-node-runtime" className="cd-card-title">
            Node.js 运行时探测与安装
          </h2>
          <span className={`cd-pill cd-pill--${nodeTone}`}>
            {labelNodeState(node.state)}
          </span>
        </div>

        <p className="cd-muted">
          分级探测优先级：手动指定 &gt; 托管私有安装 &gt; 系统 PATH &gt;
          常见安装位置。无 Node.js 时不影响本地工作台离线启动。
        </p>

        <dl className="cd-kv-list">
          <dt>当前状态</dt>
          <dd>{labelNodeState(node.state)}</dd>
          <dt>匹配来源</dt>
          <dd>{labelNodeSource(node.source)}</dd>
          <dt>检测版本</dt>
          <dd className="cd-mono" translate="no">
            {node.version || "—"}
          </dd>
          <dt>可执行路径</dt>
          <dd className="cd-mono" translate="no">
            {node.path || "未检测到可用 Node.js 路径"}
          </dd>
        </dl>

        <div className="cd-actions">
          <button
            type="button"
            className="cd-btn"
            disabled={nodeBusy || pendingAction === "refreshNode"}
            onClick={() => void controller.refreshNode()}
          >
            {pendingAction === "refreshNode" ? "正在探测…" : "重新探测 Node.js"}
          </button>

          <button
            type="button"
            className="cd-btn cd-btn--primary"
            disabled={nodeBusy || node.state === "ready"}
            onClick={() => void controller.installNode()}
          >
            {nodeBusy ? "安装流程进行中…" : "一键下载安装 Node.js"}
          </button>

          {nodeInstall.phase === "downloading" && (
            <button
              type="button"
              className="cd-btn"
              onClick={() => void controller.cancelNodeInstall()}
            >
              取消下载
            </button>
          )}
        </div>

        {nodeInstall.phase === "downloading" && (
          <ProgressBar
            label="Node.js 下载进度"
            receivedBytes={nodeInstall.receivedBytes}
            totalBytes={nodeInstall.totalBytes}
          />
        )}

        {nodeInstall.phase !== "idle" && (
          <div
            className={`cd-banner ${
              nodeInstall.phase === "failed"
                ? "cd-banner--error"
                : nodeInstall.phase === "ready"
                  ? "cd-banner--ok"
                  : "cd-banner--warn"
            }`}
            role={nodeInstall.phase === "failed" ? "alert" : "status"}
            aria-live="polite"
          >
            <span>
              Node.js 安装状态：{labelNodeInstallPhase(nodeInstall.phase)}
              {nodeInstall.message ? ` — ${nodeInstall.message}` : ""}
            </span>
          </div>
        )}

        <form className="cd-form-row" onSubmit={handleSaveNodePath}>
          <div className="cd-field">
            <label htmlFor="node-path-input">
              手动指定 Node.js 可执行文件绝对路径
            </label>
            <input
              id="node-path-input"
              name="nodePath"
              type="text"
              className="cd-input cd-mono"
              value={nodePathDraft}
              onChange={(event) => setNodePathDraft(event.target.value)}
              placeholder="例如 /usr/local/bin/node 或 C:\Program Files\nodejs\node.exe…"
              autoComplete="off"
              spellCheck={false}
              disabled={nodeBusy}
            />
          </div>
          <button type="submit" className="cd-btn" disabled={nodeBusy}>
            保存路径
          </button>
          <button
            type="button"
            className="cd-btn"
            disabled={nodeBusy}
            onClick={handleRestoreAutoNode}
          >
            恢复自动探测
          </button>
        </form>
      </section>

      <section className="cd-card" aria-labelledby="section-pi-sidecar">
        <div className="cd-card-header">
          <h2 id="section-pi-sidecar" className="cd-card-title">
            Pi Sidecar 心跳与连接状态
          </h2>
          <span className={`cd-pill cd-pill--${piTone}`}>
            {labelPiState(status.piState)}
          </span>
        </div>

        <p className="cd-muted">
          Go 主进程通过 UTF-8 LF 分帧 JSON-RPC 2.0 与随包 Pi Sidecar
          进行握手与保活检测。触发心跳检查会重新验证 Node.js 并执行 Pi
          握手探测。
        </p>

        <dl className="cd-kv-list">
          <dt>Sidecar 状态</dt>
          <dd role="status" aria-live="polite">
            {labelPiState(status.piState)}
          </dd>
          <dt>异常详情</dt>
          <dd className="cd-mono">{status.piError || "无"}</dd>
        </dl>

        {status.piError && (
          <div className="cd-banner cd-banner--error" role="alert">
            <span>Pi Sidecar 异常：{status.piError}</span>
          </div>
        )}

        <div className="cd-actions">
          <button
            type="button"
            className="cd-btn"
            disabled={nodeBusy || pendingAction === "triggerPiHeartbeat"}
            onClick={() => void controller.triggerPiHeartbeat()}
          >
            {pendingAction === "triggerPiHeartbeat"
              ? "正在触发心跳…"
              : "触发 Pi 心跳与重连"}
          </button>
        </div>
      </section>

      <section className="cd-card" aria-labelledby="section-updates">
        <div className="cd-card-header">
          <h2 id="section-updates" className="cd-card-title">
            应用内检查更新
          </h2>
          <span className={`cd-pill cd-pill--${updateTone}`}>
            {labelUpdatePhase(update.phase)}
          </span>
        </div>

        {lastInstall.kind === "installed" && (
          <div className="cd-banner cd-banner--ok" role="status">
            <span>{lastInstall.detail}</span>
          </div>
        )}

        {lastInstall.kind === "failed" && (
          <div className="cd-banner cd-banner--error" role="alert">
            <span>
              上次更新安装失败并已触发回滚保护：{lastInstall.detail}
            </span>
          </div>
        )}

        <div className="cd-actions">
          <label className="cd-checkbox">
            <input
              type="checkbox"
              name="previewUpdates"
              checked={status.previewUpdates}
              disabled={updateBusy}
              onChange={(event) =>
                void controller.setPreviewUpdates(event.target.checked)
              }
            />
            <span>接收预发行版（Prerelease，默认关闭）</span>
          </label>

          <button
            type="button"
            className="cd-btn cd-btn--primary"
            disabled={updateBusy}
            onClick={() => {
              setConfirmingInstall(false);
              void controller.checkUpdate();
            }}
          >
            {update.phase === "checking" ? "正在检查更新…" : "检查更新"}
          </button>

          {canCancelUpdate && (
            <button
              type="button"
              className="cd-btn"
              onClick={() => void controller.cancelUpdate()}
            >
              取消更新
            </button>
          )}
        </div>

        <p className="cd-muted" role="status" aria-live="polite">
          当前更新阶段：{labelUpdatePhase(update.phase)}
          {update.message ? ` — ${update.message}` : ""}
        </p>

        {update.phase === "downloading" && (
          <ProgressBar
            label="应用更新下载进度"
            receivedBytes={update.receivedBytes}
            totalBytes={update.totalBytes}
          />
        )}

        {update.phase === "verifying" && (
          <div className="cd-banner cd-banner--warn" role="status">
            <span>
              正在比对官方 SHA256SUMS 与包体大小，校验失败将自动清理临时文件…
            </span>
          </div>
        )}

        {update.phase === "installing" && (
          <div className="cd-banner cd-banner--warn" role="status">
            <span>
              正在移交外置更新进程并重启 CoDesk。若新版本未通过启动与 SQLite/FTS5
              就绪回执，将自动回滚至原版本。
            </span>
          </div>
        )}

        {update.release && (
          <div className="cd-release-box">
            <div className="cd-card-header">
              <strong className="cd-mono" translate="no">
                {update.release.tag}
                {update.release.prerelease ? "（预发行版）" : ""}
              </strong>
              <span className="cd-muted cd-mono" translate="no">
                {update.release.asset} · {formatBytes(update.release.bytes)}
              </span>
            </div>

            <pre className="cd-release-notes">
              {update.release.notes || "该版本未附带发布说明。"}
            </pre>

            <div className="cd-actions">
              {canDownloadUpdate && (
                <button
                  type="button"
                  className="cd-btn cd-btn--primary"
                  onClick={() => void controller.downloadUpdate()}
                >
                  确认并下载更新
                </button>
              )}

              {update.phase === "ready" && !confirmingInstall && (
                <button
                  type="button"
                  className="cd-btn cd-btn--primary"
                  disabled={!canInstallUpdate}
                  onClick={() => setConfirmingInstall(true)}
                >
                  重启并安装更新
                </button>
              )}
            </div>

            {update.phase === "ready" && installBlockedReason && (
              <p className="cd-muted" role="status">
                {installBlockedReason}
              </p>
            )}

            {update.phase === "ready" && confirmingInstall && (
              <div className="cd-confirm-box" role="region" aria-label="确认安装更新">
                <span>
                  确认立即退出当前应用并安装 {update.release.tag}
                  ？安装前会自动保留 SQLite 恢复副本；若新版本启动或自检失败，将自动回滚原版本。
                </span>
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
            )}
          </div>
        )}
      </section>
    </>
  );
}
