import type { Status } from "../../bindings/github.com/iiishop/CoDesk/internal/desktop/models";
import {
  labelNodeState,
  labelPiState,
  labelPlatform,
  labelUpdatePhase,
  type RuntimeViewModel,
} from "../state/formatters";
import type { AppRoute, SystemSectionId } from "../state/router";

interface WorkspaceViewProps {
  status: Status;
  viewModel: RuntimeViewModel;
  onNavigate: (route: AppRoute, sectionId?: SystemSectionId) => void;
}

export function WorkspaceView({
  status,
  viewModel,
  onNavigate,
}: WorkspaceViewProps) {
  const headline = !viewModel.storageHealthy
    ? "本地存储检查未通过"
    : viewModel.isDegradedWithoutNode
      ? "本地工作空间已就绪"
      : "工作空间与运行时已就绪";

  const hasUpdateAttention =
    status.update.phase === "available" || status.update.phase === "ready";

  const primaryCta =
    !viewModel.storageHealthy || viewModel.isDegradedWithoutNode
      ? {
          label: "安装或配置 Node.js",
          section: "system-node" as SystemSectionId,
        }
      : hasUpdateAttention
        ? {
            label: "查看可用更新",
            section: "system-update" as SystemSectionId,
          }
        : {
            label: "管理运行时与更新",
            section: "system-storage" as SystemSectionId,
          };

  return (
    <>
      <section
        className="cd-island cd-island--hero"
        aria-labelledby="workspace-hero-title"
      >
        <div className="cd-island-header">
          <span
            className={`cd-badge cd-badge--${viewModel.storageTone}`}
            role="status"
          >
            {viewModel.storageHealthy ? "本地离线可用" : "存储异常"}
          </span>
          <span className="cd-hint cd-mono" translate="no">
            v{status.version} · {labelPlatform(status.os, status.architecture)}
          </span>
        </div>

        <h2 id="workspace-hero-title" className="cd-hero-title">
          {headline}
        </h2>

        <p className="cd-hero-desc">
          所有本地数据与全文索引由 SQLite/FTS5 托管，离线状态下即可直接打开与浏览。
          {viewModel.isDegradedWithoutNode
            ? "安装或指定 Node.js 后，即可连通本地 Pi Agent 运行时。"
            : ""}
        </p>

        <div className="cd-summary-grid">
          <button
            type="button"
            className="cd-summary-tile"
            onClick={() => onNavigate("system", "system-storage")}
          >
            <span className="cd-summary-label">本地存储</span>
            <span className="cd-summary-value">
              {viewModel.storageHealthy
                ? "SQLite · FTS5 正常"
                : "存储健康检查异常"}
            </span>
            {status.storageError && (
              <span className="cd-summary-sub">{status.storageError}</span>
            )}
          </button>

          <button
            type="button"
            className="cd-summary-tile"
            onClick={() => onNavigate("system", "system-node")}
          >
            <span className="cd-summary-label">Node.js 与 Pi</span>
            <span className="cd-summary-value">
              {labelNodeState(status.node.state)} · Pi{" "}
              {labelPiState(status.piState)}
            </span>
            {status.node.version && (
              <span className="cd-summary-sub cd-mono" translate="no">
                {status.node.version}
              </span>
            )}
          </button>

          <button
            type="button"
            className="cd-summary-tile"
            onClick={() => onNavigate("system", "system-update")}
          >
            <span className="cd-summary-label">应用更新</span>
            <span className="cd-summary-value">
              {labelUpdatePhase(status.update.phase)}
            </span>
            {status.update.release && (
              <span className="cd-summary-sub cd-mono" translate="no">
                v{status.update.release.version}
              </span>
            )}
          </button>
        </div>

        <div className="cd-actions">
          <button
            type="button"
            className="cd-btn cd-btn--primary"
            onClick={() => onNavigate("system", primaryCta.section)}
          >
            {primaryCta.label}
          </button>
          <button
            type="button"
            className="cd-btn cd-btn--ghost"
            onClick={() => onNavigate("canvas")}
          >
            打开共享空间
          </button>
          <button
            type="button"
            className="cd-btn cd-btn--ghost"
            onClick={() => onNavigate("organization")}
          >
            查看组织与记忆
          </button>
        </div>
      </section>

      <section
        className="cd-island cd-island--quiet"
        aria-label="后续工作空间能力说明"
      >
        <div className="cd-island-header">
          <p className="cd-muted">
            后续版本将在此直接接入个人工作事项、本地 Markdown
            文档全文检索与页面上下文感知能力。
          </p>
          <span className="cd-badge cd-badge--neutral">底座就绪</span>
        </div>
      </section>
    </>
  );
}
