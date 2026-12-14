import { DirectoryNavigation } from "./DirectoryNavigation";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { Status } from "../../bindings/github.com/iiishop/CoDesk/internal/desktop/models";
import type { ModelStatus } from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import { labelPlatform, type RuntimeViewModel } from "../state/formatters";
import {
  APP_ROUTES,
  type AppRoute,
  type NavigateOptions,
  type SystemSectionId,
} from "../state/router";
import {
  readSidebarCollapsed,
  usePrefersReducedMotion,
  useSidebarSpringWidth,
  writeSidebarCollapsed,
} from "../state/sidebarSpring";
import {
  BrandGlyph,
  CanvasIcon,
  DocumentIcon,
  OrganizationIcon,
  SidebarToggleIcon,
  SystemIcon,
  WorkItemsIcon,
  WorkspaceIcon,
} from "./Icons";

interface ShellLayoutProps {
  category?: string;
  route: AppRoute;
  onNavigate: (
    next: AppRoute,
    options?: NavigateOptions | SystemSectionId,
  ) => void;
  status: Status;
  viewModel: RuntimeViewModel;
  modelStatus: ModelStatus | null;
  workbenchCount?: number;
  connectorConfiguredCount?: number;
  connectorHasWarning?: boolean;
  bottomDock?: ReactNode;
  children: ReactNode;
}

function renderRouteIcon(id: AppRoute) {
  switch (id) {
    case "workspace":
      return <WorkspaceIcon />;
    case "workitems":
      return <WorkItemsIcon />;
    case "organization":
      return <OrganizationIcon />;
    case "documents":
      return <DocumentIcon />;
    case "canvas":
      return <CanvasIcon />;
    case "system":
      return <SystemIcon />;
  }
}

function pillAssistantMeta(
  modelStatus: ModelStatus | null,
  status: Status,
): {
  label: string;
  tone: "ok" | "warn" | "error" | "neutral";
  pulse?: boolean;
  sectionId: SystemSectionId;
} {
  if (status.nodeInstall.phase === "downloading") {
    return {
      label: "准备中…",
      tone: "warn",
      pulse: true,
      sectionId: "system-node",
    };
  }
  if (status.node.state !== "ready") {
    return {
      label: "需安装组件",
      tone: "warn",
      sectionId: "system-node",
    };
  }
  if (!modelStatus || !modelStatus.hasKey) {
    return {
      label: "未连接模型",
      tone: "warn",
      sectionId: "system-model",
    };
  }
  if (status.piState === "failed") {
    return {
      label: "服务异常",
      tone: "error",
      sectionId: "system-pi",
    };
  }
  if (modelStatus.state === "ready") {
    return {
      label: "已就绪",
      tone: "ok",
      sectionId: "system-model",
    };
  }
  return {
    label: "未连接模型",
    tone: "warn",
    sectionId: "system-model",
  };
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

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  if (
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT" ||
    target.isContentEditable
  ) {
    return true;
  }
  return Boolean(
    target.closest?.(
      '[contenteditable="true"], [contenteditable=""], .cm-content',
    ),
  );
}

export function ShellLayout({
  category,
  route,
  onNavigate,
  status,
  viewModel,
  modelStatus,
  workbenchCount = 0,
  connectorConfiguredCount = 0,
  connectorHasWarning = false,
  bottomDock,
  children,
}: ShellLayoutProps) {
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() =>
    readSidebarCollapsed(),
  );
  const sidebarRef = useRef<HTMLElement | null>(null);
  const prefersReducedMotion = usePrefersReducedMotion();

  useEffect(() => {
    writeSidebarCollapsed(sidebarCollapsed);
  }, [sidebarCollapsed]);

  useSidebarSpringWidth(sidebarRef, sidebarCollapsed, prefersReducedMotion);

  const toggleSidebar = useCallback(() => {
    setSidebarCollapsed((prev) => !prev);
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (document.querySelector("[data-active-layer], dialog[open]")) return;
      if (!(event.metaKey || event.ctrlKey) || event.altKey) {
        return;
      }
      const key = event.key.toLowerCase();
      if (key === "b") {
        if (isEditableTarget(event.target)) {
          return;
        }
        event.preventDefault();
        toggleSidebar();
        return;
      }
      if (event.key === "\\" || event.code === "Backslash") {
        event.preventDefault();
        toggleSidebar();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [toggleSidebar]);

  const activeIndex = Math.max(
    0,
    APP_ROUTES.findIndex((item) => item.id === route),
  );
  const directoryProps = {
    category: route === "organization" ? category : undefined,
    choose: (kind: string) =>
      onNavigate("organization", { params: { category: kind } }),
  };
  const currentMeta = APP_ROUTES[activeIndex] ?? APP_ROUTES[0];
  const updatePill = pillUpdateLabel(status.update.phase);
  const assistantPill = pillAssistantMeta(modelStatus, status);
  const isFluidRoute =
    route === "workitems" || route === "organization" || route === "documents";
  const isCanvasRoute = route === "canvas";

  const systemDotTone = !viewModel.storageHealthy
    ? "error"
    : viewModel.isDegradedWithoutNode ||
        !modelStatus?.hasKey ||
        connectorHasWarning ||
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

  const shortcutHint = status.os === "darwin" ? "⌘B" : "Ctrl+B";

  return (
    <div className={"cd-shell" + (route === "organization" ? " pf-shell" : "")}>
      <a href="#main-content" className="cd-skip-link">
        跳至主内容
      </a>

      <aside
        ref={sidebarRef}
        className={`cd-sidebar ${sidebarCollapsed ? "cd-sidebar--collapsed" : ""}`}
        data-collapsed={sidebarCollapsed ? "true" : "false"}
        data-reduced-motion={prefersReducedMotion ? "true" : "false"}
        aria-label="工作空间导航"
      >
        <div className="cd-brand">
          <div
            className="cd-brand-left"
            aria-hidden={sidebarCollapsed || undefined}
          >
            <span className="cd-brand-mark" aria-hidden="true">
              <BrandGlyph size={17} />
            </span>
            <span className="cd-brand-name" translate="no">
              CoDesk
            </span>
          </div>
          <button
            type="button"
            className="cd-icon-btn cd-sidebar-toggle"
            aria-expanded={!sidebarCollapsed}
            aria-controls="cd-sidebar-nav"
            aria-label={
              sidebarCollapsed
                ? `展开导航栏 (${shortcutHint})`
                : `收起导航栏 (${shortcutHint})`
            }
            title={
              sidebarCollapsed ? undefined : `收起导航栏 (${shortcutHint})`
            }
            onClick={toggleSidebar}
          >
            <SidebarToggleIcon size={15} />
            <span className="cd-nav-tooltip" aria-hidden="true">
              展开导航栏 · {shortcutHint}
            </span>
          </button>
        </div>

        <nav id="cd-sidebar-nav" className="cd-nav" aria-label="主导航">
          {route !== "organization" && (
            <span
              className="cd-nav-indicator"
              aria-hidden="true"
              style={{ transform: `translateY(${activeIndex * 44}px)` }}
            />
          )}
          {APP_ROUTES.map((item) =>
            item.id === "organization" ? (
              <DirectoryNavigation
                key={item.id}
                collapsed={sidebarCollapsed}
                {...directoryProps}
              />
            ) : (
              <a
                key={item.id}
                href={item.hash}
                className="cd-nav-link"
                aria-current={route === item.id ? "page" : undefined}
                onClick={(event) => handleLinkClick(event, item.id)}
              >
                <span className="cd-nav-icon" aria-hidden="true">
                  {renderRouteIcon(item.id)}
                </span>
                <span className="cd-nav-label">{item.label}</span>
                {item.id === "workspace" && workbenchCount > 0 && (
                  <span
                    className="cd-nav-badge cd-tabular"
                    aria-label={`${workbenchCount} 项待处理`}
                  >
                    {workbenchCount > 99 ? "99+" : workbenchCount}
                  </span>
                )}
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
            ),
          )}
        </nav>

        <div
          className="cd-sidebar-footer"
          translate="no"
          aria-hidden={sidebarCollapsed || undefined}
        >
          <span>v{status.version}</span>
          <span> · </span>
          <span>{labelPlatform(status.os, status.architecture)}</span>
        </div>
      </aside>

      <div className="cd-main-column">
        <header
          className={`cd-topbar ${isFluidRoute ? "cd-topbar--fluid" : ""} ${
            isCanvasRoute ? "cd-topbar--canvas" : ""
          }`}
        >
          <h1 className="cd-topbar-title">
            {route === "organization" ? (
              <DirectoryNavigation crumb {...directoryProps} />
            ) : (
              currentMeta.label
            )}
          </h1>

          <div className="cd-status-strip" aria-label="系统状态摘要">
            <a
              href="#/system#system-storage"
              className="cd-status-pill"
              onClick={(event) =>
                handleLinkClick(event, "system", "system-storage")
              }
            >
              <span
                className={`cd-dot cd-dot--${viewModel.storageTone}`}
                aria-hidden="true"
              />
              <span>
                本地数据：{viewModel.storageHealthy ? "正常" : "异常"}
              </span>
            </a>

            <a
              href={`#/system#${assistantPill.sectionId}`}
              className="cd-status-pill"
              onClick={(event) =>
                handleLinkClick(event, "system", assistantPill.sectionId)
              }
            >
              <span
                className={`cd-dot cd-dot--${assistantPill.tone}${
                  assistantPill.pulse ? " cd-dot--pulse" : ""
                }`}
                aria-hidden="true"
              />
              <span>Agent：{assistantPill.label}</span>
            </a>

            {(connectorConfiguredCount > 0 || connectorHasWarning) && (
              <a
                href="#/system#system-connectors"
                className="cd-status-pill"
                onClick={(event) =>
                  handleLinkClick(event, "system", "system-connectors")
                }
              >
                <span
                  className={`cd-dot cd-dot--${
                    connectorHasWarning ? "warn" : "ok"
                  }`}
                  aria-hidden="true"
                />
                <span className="cd-tabular">
                  外部连接：
                  {connectorHasWarning
                    ? "需检查"
                    : `${connectorConfiguredCount} 个已启用`}
                </span>
              </a>
            )}

            {updatePill && (
              <a
                href="#/system#system-update"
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

        <main
          id="main-content"
          className={`cd-scroll ${isFluidRoute ? "cd-scroll--fluid" : ""} ${
            isCanvasRoute ? "cd-scroll--canvas" : ""
          } ${bottomDock ? "cd-scroll--with-dock" : ""}`}
          tabIndex={-1}
        >
          <div
            className={
              isCanvasRoute
                ? "cd-container--canvas"
                : isFluidRoute
                  ? "cd-container--fluid"
                  : "cd-container cd-container--narrow"
            }
          >
            {children}
          </div>
        </main>

        {bottomDock}
      </div>
    </div>
  );
}
