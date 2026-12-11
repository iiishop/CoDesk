import { ErrorBoundary } from "./components/ErrorBoundary";
import { ShellLayout } from "./components/ShellLayout";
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

  if (!controller.status || !controller.viewModel) {
    return (
      <main className="cd-loading-screen">
        <section className="cd-card">
          <h1 className="cd-card-title" translate="no">
            CoDesk
          </h1>
          <p className="cd-muted" role="status" aria-live="polite">
            {controller.loadError
              ? `无法连接到桌面服务：${controller.loadError}`
              : "正在读取本地工作空间状态…"}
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
        actionError={controller.actionError}
        onDismissError={controller.clearActionError}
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
    </ErrorBoundary>
  );
}
