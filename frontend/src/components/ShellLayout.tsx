import type { ReactNode } from "react";
import type { Status } from "../../bindings/github.com/iiishop/CoDesk/internal/desktop/models";
import {
  labelNodeState,
  labelPiState,
  labelPlatform,
  labelUpdatePhase,
  type RuntimeViewModel,
} from "../state/formatters";
import { APP_ROUTES, type AppRoute } from "../state/router";

interface ShellLayoutProps {
  route: AppRoute;
  onNavigate: (next: AppRoute) => void;
  status: Status;
  viewModel: RuntimeViewModel;
  actionError: string;
  onDismissError: () => void;
  children: ReactNode;
}

export function ShellLayout({
  route,
  onNavigate,
  status,
  viewModel,
  actionError,
  onDismissError,
  children,
}: ShellLayoutProps) {
  const currentMeta =
    APP_ROUTES.find((item) => item.id === route) ?? APP_ROUTES[0];

  const handleNavClick = (
    event: React.MouseEvent<HTMLAnchorElement>,
    target: AppRoute,
  ) => {
    if (
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey ||
      event.button !== 0
    ) {
      return;
    }
    event.preventDefault();
    onNavigate(target);
  };

  return (
    <div className="cd-shell">
      <a href="#main-content" className="cd-skip-link">
        跳至主内容
      </a>

      <aside className="cd-sidebar" aria-label="工作空间侧栏">
        <div className="cd-brand">
          <span className="cd-brand-name" translate="no">
            CoDesk
          </span>
          <span className="cd-brand-version" translate="no">
            v{status.version}
          </span>
        </div>

        <nav className="cd-nav" aria-label="主导航">
          {APP_ROUTES.map((item) => (
            <a
              key={item.id}
              href={item.hash}
              className="cd-nav-link"
              aria-current={route === item.id ? "page" : undefined}
              onClick={(event) => handleNavClick(event, item.id)}
            >
              <span>{item.label}</span>
              <span className="cd-nav-meta">{item.shortLabel}</span>
            </a>
          ))}
        </nav>

        <div className="cd-sidebar-footer" translate="no">
          {labelPlatform(status.os, status.architecture)}
        </div>
      </aside>

      <div className="cd-main-column">
        <header className="cd-topbar">
          <h1 className="cd-topbar-title">{currentMeta.label}</h1>

          <div className="cd-status-strip" aria-label="系统状态摘要">
            <a
              href="#/system"
              className={`cd-pill cd-pill--${viewModel.storageTone}`}
              onClick={(event) => handleNavClick(event, "system")}
            >
              SQLite/FTS5：{viewModel.storageHealthy ? "正常" : "异常"}
            </a>
            <a
              href="#/system"
              className={`cd-pill cd-pill--${viewModel.nodeTone}`}
              onClick={(event) => handleNavClick(event, "system")}
            >
              Node.js：{labelNodeState(status.node.state)}
            </a>
            <a
              href="#/system"
              className={`cd-pill cd-pill--${viewModel.piTone}`}
              onClick={(event) => handleNavClick(event, "system")}
            >
              Pi：{labelPiState(status.piState)}
            </a>
            {(status.update.phase === "available" ||
              status.update.phase === "ready") && (
              <a
                href="#/system"
                className={`cd-pill cd-pill--${viewModel.updateTone}`}
                onClick={(event) => handleNavClick(event, "system")}
              >
                更新：{labelUpdatePhase(status.update.phase)}
              </a>
            )}
          </div>
        </header>

        <main id="main-content" className="cd-content" tabIndex={-1}>
          {viewModel.isDegradedWithoutNode && route !== "system" && (
            <div className="cd-banner cd-banner--warn" role="status">
              <span>
                当前未就绪 Node.js 运行时，本地工作空间与 SQLite
                存储仍可离线使用；如需启用 Pi Agent 能力，请前往运行时设置。
              </span>
              <a
                href="#/system"
                className="cd-btn"
                onClick={(event) => handleNavClick(event, "system")}
              >
                配置 Node.js
              </a>
            </div>
          )}

          {actionError && (
            <div className="cd-banner cd-banner--error" role="alert">
              <span>操作失败：{actionError}</span>
              <button
                type="button"
                className="cd-btn"
                onClick={onDismissError}
              >
                关闭提示
              </button>
            </div>
          )}

          {children}
        </main>
      </div>
    </div>
  );
}
