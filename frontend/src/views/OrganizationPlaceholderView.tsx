import type { AppRoute } from "../state/router";

interface OrganizationPlaceholderViewProps {
  onNavigate: (route: AppRoute) => void;
}

export function OrganizationPlaceholderView({
  onNavigate,
}: OrganizationPlaceholderViewProps) {
  return (
    <div className="cd-grid">
      <section
        className="cd-card cd-placeholder"
        aria-labelledby="org-placeholder-title"
      >
        <div className="cd-card-header">
          <h2 id="org-placeholder-title" className="cd-card-title">
            组织认知与双时间线（v0.1 导航占位）
          </h2>
          <span className="cd-pill">M1 规划</span>
        </div>
        <p className="cd-muted">
          预留组织关系图、人员档案、沟通记录与承诺双时间线视图。v0.1
          聚焦核心工作台与工程底座，不纳入深度研究模块。
        </p>
      </section>

      <section
        className="cd-card cd-placeholder"
        aria-labelledby="memory-placeholder-title"
      >
        <div className="cd-card-header">
          <h2 id="memory-placeholder-title" className="cd-card-title">
            记忆与上下文导航（v0.1 导航占位）
          </h2>
          <span className="cd-pill">M1 规划</span>
        </div>
        <p className="cd-muted">
          预留持续积累的个人记忆、上下文索引与工作交接摘要入口，底层依赖本地
          SQLite/FTS5 存储与 Go 契约服务。
        </p>
        <div className="cd-actions">
          <button
            type="button"
            className="cd-btn"
            onClick={() => onNavigate("workspace")}
          >
            返回核心工作台
          </button>
        </div>
      </section>
    </div>
  );
}
