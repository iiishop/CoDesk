import { useCallback, useEffect, useRef, useState } from "react";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { BrandGlyph } from "./components/Icons";
import { ShellLayout } from "./components/ShellLayout";
import { ToastStack, type ToastMessage } from "./components/ToastStack";
import type { DesktopClient } from "./services/desktopClient";
import { useHashRoute } from "./state/router";
import { useDesktopStatus } from "./state/useDesktopStatus";
import { CanvasPlaceholderView } from "./views/CanvasPlaceholderView";
import { OrganizationPlaceholderView } from "./views/OrganizationPlaceholderView";
import { SystemView } from "./views/SystemView";
import { WorkspaceView } from "./views/WorkspaceView";

export interface AppProps {
  client?: DesktopClient;
  activePollMs?: number;
  idlePollMs?: number;
}

export function App({ client, activePollMs, idlePollMs }: AppProps) {
  const { route, navigate } = useHashRoute();
  const controller = useDesktopStatus({ client, activePollMs, idlePollMs });
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const prevStateRef = useRef<{
    nodePhase: string;
    piState: string;
    updatePhase: string;
    actionError: string;
  } | null>(null);

  const pushToast = useCallback((toast: Omit<ToastMessage, "id">) => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setToasts((prev) => [{ ...toast, id }, ...prev].slice(0, 6));
  }, []);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  useEffect(() => {
    const { status, actionError } = controller;
    if (!status) return;

    const prev = prevStateRef.current;
    const current = {
      nodePhase: status.nodeInstall.phase,
      piState: status.piState,
      updatePhase: status.update.phase,
      actionError,
    };

    if (prev) {
      if (actionError && actionError !== prev.actionError) {
        pushToast({
          title: "操作未完成",
          detail: actionError,
          tone: "error",
          persistent: true,
        });
      }
      if (current.nodePhase !== prev.nodePhase) {
        if (current.nodePhase === "ready") {
          pushToast({ title: "Node.js 私有安装已完成", tone: "ok" });
        } else if (current.nodePhase === "cancelled") {
          pushToast({ title: "已取消 Node.js 下载", tone: "neutral" });
        } else if (current.nodePhase === "failed") {
          pushToast({
            title: "Node.js 安装失败",
            detail: status.nodeInstall.message || undefined,
            tone: "error",
            persistent: true,
          });
        }
      }
      if (current.piState !== prev.piState && current.piState === "ready") {
        pushToast({ title: "Pi Sidecar 已连通", tone: "ok" });
      }
      if (current.updatePhase !== prev.updatePhase) {
        if (current.updatePhase === "current") {
          pushToast({ title: "当前已是最新版本", tone: "ok" });
        } else if (
          current.updatePhase === "available" &&
          status.update.release
        ) {
          pushToast({
            title: `发现新版本 ${status.update.release.tag}`,
            tone: "warn",
          });
        } else if (current.updatePhase === "ready") {
          pushToast({ title: "更新校验通过，等待重启安装", tone: "ok" });
        } else if (current.updatePhase === "failed") {
          pushToast({
            title: "更新失败",
            detail: status.update.message || undefined,
            tone: "error",
            persistent: true,
          });
        }
      }
    }

    prevStateRef.current = current;
  }, [controller.status, controller.actionError, pushToast]);

  if (!controller.status || !controller.viewModel) {
    return (
      <main className="cd-loading-screen">
        <section className="cd-loading-card">
          <div className="cd-brand-left">
            <span
              className="cd-brand-mark cd-brand-mark--lg"
              aria-hidden="true"
            >
              <BrandGlyph size={20} />
            </span>
            <h1 className="cd-topbar-title" translate="no">
              CoDesk
            </h1>
          </div>
          <p className="cd-hero-desc" role="status" aria-live="polite">
            {controller.loadError
              ? `无法连接桌面服务：${controller.loadError}`
              : "正在检查本地工作空间…"}
          </p>
          {controller.loadError && (
            <div className="cd-actions">
              <button
                type="button"
                className="cd-btn cd-btn--primary"
                onClick={() => void controller.refreshStatus()}
              >
                重试连接
              </button>
            </div>
          )}
        </section>
      </main>
    );
  }

  return (
    <ErrorBoundary>
      <ShellLayout
        route={route}
        onNavigate={navigate}
        status={controller.status}
        viewModel={controller.viewModel}
      >
        {route === "workspace" ? (
          <WorkspaceView
            status={controller.status}
            viewModel={controller.viewModel}
            onNavigate={navigate}
          />
        ) : route === "canvas" ? (
          <CanvasPlaceholderView onNavigate={navigate} />
        ) : route === "organization" ? (
          <OrganizationPlaceholderView onNavigate={navigate} />
        ) : (
          <SystemView controller={controller} />
        )}
      </ShellLayout>
      <ToastStack toasts={toasts} onDismiss={dismissToast} />
    </ErrorBoundary>
  );
}
