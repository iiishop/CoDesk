import type { Status } from "../../bindings/github.com/iiishop/CoDesk/internal/desktop/models";
import {
  labelNodeState,
  labelPiState,
  labelPlatform,
  labelUpdatePhase,
  type RuntimeViewModel,
} from "../state/formatters";
import type { AppRoute } from "../state/router";

interface WorkspaceViewProps {
  status: Status;
  viewModel: RuntimeViewModel;
  onNavigate: (route: AppRoute) => void;
}

export function WorkspaceView({
  status,
  viewModel,
  onNavigate,
}: WorkspaceViewProps) {
  return (
    <>
      <section className="cd-card" aria-labelledby="workspace-overview-title">
        <div className="cd-card-header">
          <h2 id="workspace-overview-title" className="cd-card-title">
            Workspace First 主工作台
          </h2>
          <span
            className={`cd-pill cd-pill--${viewModel.storageTone}`}
            role="status"
          >
            本地工作区：{viewModel.storageHealthy ? "可离线使用" : "存储异常"}
          </span>
        </div>
        <p className="cd-muted">
          CoDesk 以个人工作空间为主体，数据与索引由本地 Go + SQLite/FTS5
          托管。即使在离线或未安装 Node.js
          环境下，工作台核心能力仍可正常启动与浏览。
        </p>
        <dl className="cd-kv-list">
          <dt>应用版本</dt>
          <dd className="cd-mono" translate="no">
            v{status.version} · {labelPlatform(status.os, status.architecture)}
          </dd>
          <dt>本地存储</dt>
          <dd>
            SQLite {status.sqliteHealthy ? "正常" : "异常"} · FTS5{" "}
            {status.fts5Healthy ? "正常" : "异常"}
            {status.storageError ? `（${status.storageError}）` : ""}
          </dd>
          <dt>运行时状态</dt>
          <dd>
            Node.js {labelNodeState(status.node.state)} · Pi{" "}
            {labelPiState(status.piState)} · 更新{" "}
            {labelUpdatePhase(status.update.phase)}
          </dd>
        </dl>
        <div className="cd-actions">
          <button
            type="button"
            className="cd-btn cd-btn--primary"
            onClick={() => onNavigate("system")}
          >
            打开运行时与更新设置
          </button>
          <button
            type="button"
            className="cd-btn"
            onClick={() => onNavigate("canvas")}
          >
            进入共享空间占位
          </button>
          <button
            type="button"
            className="cd-btn"
            onClick={() => onNavigate("organization")}
          >
            进入组织与记忆占位
          </button>
        </div>
      </section>

      <div className="cd-grid">
        <section
          className="cd-card cd-placeholder"
          aria-labelledby="workspace-items-title"
        >
          <h2 id="workspace-items-title" className="cd-card-title">
            工作事项与承诺（M1 接入位）
          </h2>
          <p className="cd-muted">
            后续在业务闭环阶段接入本地工作事项、承诺追踪与跨模块关联视图。当前版本仅保留壳层结构与状态解耦边界。
          </p>
        </section>

        <section
          className="cd-card cd-placeholder"
          aria-labelledby="workspace-docs-title"
        >
          <h2 id="workspace-docs-title" className="cd-card-title">
            本地 Markdown 与检索（M1 接入位）
          </h2>
          <p className="cd-muted">
            将复用已通过健康检查的 SQLite FTS5
            本地索引，提供离线文档浏览、全文检索与 Personal Agent 页面感知入口。
          </p>
        </section>
      </div>
    </>
  );
}
