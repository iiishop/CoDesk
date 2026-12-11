import { OrganizationIcon } from "../components/Icons";
import type { AppRoute } from "../state/router";

interface OrganizationPlaceholderViewProps {
  onNavigate: (route: AppRoute) => void;
}

export function OrganizationPlaceholderView({
  onNavigate,
}: OrganizationPlaceholderViewProps) {
  return (
    <section
      className="cd-island cd-island--centered"
      aria-labelledby="org-title"
    >
      <div className="cd-island-header">
        <div className="cd-island-title-group">
          <span className="cd-icon-seal" aria-hidden="true">
            <OrganizationIcon size={20} />
          </span>
          <h2 id="org-title" className="cd-hero-title">
            组织与记忆
          </h2>
        </div>
        <span className="cd-badge cd-badge--neutral">后续版本开放</span>
      </div>

      <p className="cd-hero-desc">
        组织关系、沟通记录、承诺双时间线与本地记忆导航将在后续版本开放，底层复用当前
        SQLite 与 FTS5 索引。
      </p>

      <div className="cd-actions">
        <button
          type="button"
          className="cd-btn"
          onClick={() => onNavigate("workspace")}
        >
          返回工作台
        </button>
      </div>
    </section>
  );
}
