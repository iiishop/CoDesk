import type { ReactNode } from "react";
import type { Status } from "../../bindings/github.com/iiishop/CoDesk/internal/desktop/models";
import { labelPlatform, type RuntimeViewModel } from "../state/formatters";
import {
  APP_ROUTES,
  type AppRoute,
  type SystemSectionId,
} from "../state/router";
import {
  BrandGlyph,
  CanvasIcon,
  OrganizationIcon,
  SystemIcon,
  WorkspaceIcon,
} from "./Icons";

interface ShellLayoutProps {
  route: AppRoute;
  onNavigate: (next: AppRoute, sectionId?: SystemSectionId) => void;
  status: Status;
  viewModel: RuntimeViewModel;
  children: ReactNode;
}

function renderRouteIcon(id: AppRoute) {
  switch (id) {
    case "workspace":
      return <WorkspaceIcon />;
    case "canvas":
      return <CanvasIcon />;
    case "organization":
      return <OrganizationIcon />;
    case "system":
      return <SystemIcon />;
  }
}

function pillNodeLabel(status: Status): string {
  if (status.nodeInstall.phase === "downloading") return "下载中…";
  if (status.node.state === "ready") return "已就绪";
  if (status.node.state === "incompatible") return "版本不兼容";
  return "未安装";
}

function pillPiLabel(state: string): string {
  switch (state) {
    case "ready":
      return "在线";
    case "starting":
      return "启动中";
    case "failed":
      return "异常";
    default:
      return "离线";
  }
}

function pillUpdateLabel(phase: string): string | null {
  switch (phase) {
    case "available":
      return "发现新版本";
    case "downloading":
      return "下载中";
    case "verifying":
      return "校验中";
    case "ready":
      return "待重启";
    case "installing":
      return "安装中";
    default:
      return null;
  }
}

export function ShellLayout({
  route,
  onNavigate,
  status,
  viewModel,
  children,
}: ShellLayoutProps) {
  const activeIndex = Math.max(
    0,
    APP_ROUTES.findIndex((item) => item.id === route),
  );
  const currentMeta = APP_ROUTES[activeIndex] ?? APP_ROUTES[0];
  const updatePill = pillUpdateLabel(status.update.phase);

  const systemDotTone = !viewModel.storageHealthy
    ? "error"
    : viewModel.isDegradedWithoutNode ||
        status.update.phase === "available" ||
        status.update.phase === "ready"
      ? "warn"
      : null;

  const handleLinkClick = (
    event: React.MouseEvent<HTMLAnchorElement>,
    target: AppRoute,
    sectionId?: SystemSectionId,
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
    onNavigate(target, sectionId);
  };

  return (
    <div className="cd-shell">
      <a href="#main-content" className="cd-skip-link">
        跳至主内容
      </a>

      <aside className="cd-sidebar" aria-label="工作空间导航">
        <div className="cd-brand">
          <div className="cd-brand-left">
            <span className="cd-brand-mark" aria-hidden="true">
              <BrandGlyph size={17} />
            </span>
            <span className="cd-brand-name" translate="no">
              CoDesk
            </span>
          </div>
          <span className="cd-brand-version" translate="no">
            v{status.version}
          </span>
        </div>

        <nav className="cd-nav" aria-label="主导航">
          <span
            className="cd-nav-indicator"
            aria-hidden="true"
            style={{ transform: `translateY(${activeIndex * 44}px)` }}
          />
          {APP_ROUTES.map((item) => (
            <a
              key={item.id}
              href={item.hash}
              className="cd-nav-link"
              aria-current={route === item.id ? "page" : undefined}
              onClick={(event) => handleLinkClick(event, item.id)}
            >
              {renderRouteIcon(item.id)}
              <span className="cd-nav-label">{item.label}</span>
              {item.id === "system" && systemDotTone && (
                <span
                  className={`cd-nav-dot cd-nav-dot--${systemDotTone}`}
                  aria-hidden="true"
                />
              )}
              <span className="cd-nav-tooltip" aria-hidden="true">
                {item.label}
              </span>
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
              className="cd-status-pill"
              onClick={(event) =>
                handleLinkClick(event, "system", "system-storage")
              }
            >
              <span
                className={`cd-dot cd-dot--${viewModel.storageTone}`}
                aria-hidden="true"
              />
              <span>SQLite/FTS5：{viewModel.storageHealthy ? "正常" : "异常"}</span>
            </a>

            <a
              href="#/system"
              className="cd-status-pill"
              onClick={(event) =>
                handleLinkClick(event, "system", "system-node")
              }
            >
              <span
                className={`cd-dot cd-dot--${
                  status.nodeInstall.phase === "downloading"
                    ? "warn cd-dot--pulse"
                    : viewModel.nodeTone
                }`}
                aria-hidden="true"
              />
              <span>Node.js：{pillNodeLabel(status)}</span>
            </a>

            <a
              href="#/system"
              className="cd-status-pill"
              onClick={(event) => handleLinkClick(event, "system", "system-pi")}
            >
              <span
                className={`cd-dot cd-dot--${viewModel.piTone} ${
                  status.piState === "starting" ? "cd-dot--pulse" : ""
                }`}
                aria-hidden="true"
              />
              <span>Pi：{pillPiLabel(status.piState)}</span>
            </a>

            {updatePill && (
              <a
                href="#/system"
                className={`cd-status-pill ${
                  viewModel.updateTone === "warn"
                    ? "cd-status-pill--warn"
                    : "cd-status-pill--accent"
                }`}
                onClick={(event) =>
                  handleLinkClick(event, "system", "system-update")
                }
              >
                <span
                  className={`cd-dot cd-dot--${viewModel.updateTone}`}
                  aria-hidden="true"
                />
                <span>更新：{updatePill}</span>
              </a>
            )}
          </div>
        </header>

        <main id="main-content" className="cd-scroll" tabIndex={-1}>
          <div className="cd-container">
            {viewModel.isDegradedWithoutNode &&
              route !== "system" &&
              route !== "workspace" && (
              <div className="cd-notice cd-notice--warn" role="status">
                <span>
                  未检测到可用的
                  Node.js，本地存储与工作台可继续离线使用；启用 Pi Agent
                  需先配置运行时。
                </span>
                <a
                  href="#/system"
                  className="cd-btn cd-btn--sm"
                  onClick={(event) =>
                    handleLinkClick(event, "system", "system-node")
                  }
                >
                  配置 Node.js
                </a>
              </div>
            )}

            {children}
          </div>
        </main>
      </div>
    </div>
  );
}
