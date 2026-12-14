import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ContextSnapshot,
  Entity,
  ModelStatus,
  Ref,
} from "../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { BrandGlyph } from "./components/Icons";
import {
  PersonalAgentDock,
  type AgentTriggerRequest,
  type CanvasDockBridge,
} from "./components/PersonalAgentDock";
import { ShellLayout } from "./components/ShellLayout";
import { ToastStack, type ToastMessage } from "./components/ToastStack";
import {
  wailsCanvasClient,
  type CanvasClient,
} from "./services/canvasClient";
import type { DesktopClient } from "./services/desktopClient";
import {
  emptyEventFilter,
  wailsEventClient,
  type EventClient,
} from "./services/eventClient";
import {
  emptyRef,
  wailsWorkspaceClient,
  type WorkspaceClient,
} from "./services/workspaceClient";
import { isValidConnectorConfig } from "./services/workItemContract";
import { useHashRoute } from "./state/router";
import { useDesktopStatus } from "./state/useDesktopStatus";
import { CanvasView } from "./views/CanvasView";
import { DocumentsView } from "./views/DocumentsView";
import { listPendingBatches } from "./services/pendingBatches";
import { OrganizationView } from "./views/OrganizationView";
import type { ExchangeAnchorHighlight } from "./views/organization/ExchangesPanel";
import { SystemView } from "./views/SystemView";
import { WorkItemsView } from "./views/WorkItemsView";
import { WorkspaceView } from "./views/WorkspaceView";

export interface AppProps {
  client?: DesktopClient;
  workspaceClient?: WorkspaceClient;
  canvasClient?: CanvasClient;
  eventClient?: EventClient;
  activePollMs?: number;
  idlePollMs?: number;
}

export function App({
  client,
  workspaceClient = wailsWorkspaceClient,
  canvasClient = wailsCanvasClient,
  eventClient = wailsEventClient,
  activePollMs,
  idlePollMs,
}: AppProps) {
  const [category, setCategory] = useState("person");
  const { route, params, navigate, guard } = useHashRoute();
  const controller = useDesktopStatus({ client, activePollMs, idlePollMs });
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const [modelStatus, setModelStatus] = useState<ModelStatus | null>(null);
  const [contextSnapshot, setContextSnapshot] =
    useState<ContextSnapshot | null>(null);
  const [allEntities, setAllEntities] = useState<Entity[]>([]);
  const [refreshTick, setRefreshTick] = useState(0);
  const [eventsTick, setEventsTick] = useState(0);
  const [workbenchCount, setWorkbenchCount] = useState(0);
  const [connectorConfiguredCount, setConnectorConfiguredCount] = useState(0);
  const [connectorHasWarning, setConnectorHasWarning] = useState(false);
  const [agentTrigger, setAgentTrigger] = useState<AgentTriggerRequest | null>(
    null,
  );
  const [canvasBridge, setCanvasBridge] = useState<CanvasDockBridge | null>(null);
  const [externalAnchor, setExternalAnchor] =
    useState<ExchangeAnchorHighlight | null>(null);

  const syncSeqRef = useRef(0);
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

  const triggerRefresh = useCallback(() => {
    setRefreshTick((n) => n + 1);
  }, []);

  useEffect(() => {
    window.addEventListener("codesk:access-changed", triggerRefresh);
    return () => window.removeEventListener("codesk:access-changed", triggerRefresh);
  }, [triggerRefresh]);

  const triggerEventsRefresh = useCallback(() => {
    setEventsTick((n) => n + 1);
  }, []);

  useEffect(() => {
    // Recheck the current local day and visibility after sleep or app switching.
    window.addEventListener("focus", triggerEventsRefresh);
    return () => window.removeEventListener("focus", triggerEventsRefresh);
  }, [triggerEventsRefresh]);

  // The workbench publishes its own count. Elsewhere load just the badge data.
  useEffect(() => {
    if (route === "workspace") return;
    let active = true;
    Promise.all([eventClient.inbox(), listPendingBatches(workspaceClient)])
      .then(([box, pending]) => {
        if (active) setWorkbenchCount((box.unread ?? 0) + pending.length);
      })
      .catch(() => undefined);
    return () => { active = false; };
  }, [route, workspaceClient, eventClient, eventsTick, refreshTick]);

  useEffect(() => {
    return eventClient.subscribe({
      onEvents: () => {
        setEventsTick((n) => n + 1);
      },
      onInbox: (deliveryId) => {
        const trimmed = deliveryId.trim();
        if (!trimmed) {
          navigate("workspace", { params: { tab: "inbox" } });
          return;
        }
        eventClient
          .timeline({
            ...emptyEventFilter(),
            targetType: "delivery",
            targetId: trimmed,
          })
          .then((events) => {
            navigate("workspace", {
              params: { tab: "timeline", event: events[0]?.id, targetType: "delivery", targetId: trimmed },
            });
          })
          .catch(() => {
            navigate("workspace", {
              params: { tab: "timeline", targetType: "delivery", targetId: trimmed },
            });
          });
      },
      onError: (err) => {
        pushToast({
          title: "实时事件订阅异常",
          detail: err instanceof Error ? err.message : String(err),
          tone: "warn",
        });
      },
    });
  }, [eventClient, navigate, pushToast]);

  // Load model config & entities list for dock/topbar
  useEffect(() => {
    if (!controller.status) return;
    let active = true;
    workspaceClient
      .getModelConfig()
      .then((ms) => {
        if (active) setModelStatus(ms);
      })
      .catch(() => undefined);
    workspaceClient
      .listEntities("")
      .then((ents) => {
        if (active) setAllEntities(ents);
      })
      .catch(() => undefined);
    workspaceClient
      .listConnectors()
      .then(async (metas) => {
        const checks = await Promise.all(
          metas.map(async (m) => {
            try {
              const cfg = await workspaceClient.getConnectorConfig(m.providerId);
              return isValidConnectorConfig(cfg, m.idFormat);
            } catch {
              return false;
            }
          }),
        );
        if (active) {
          setConnectorConfiguredCount(checks.filter(Boolean).length);
        }
      })
      .catch(() => {
        if (active) setConnectorConfiguredCount(0);
      });
    return () => {
      active = false;
    };
  }, [controller.status, workspaceClient, refreshTick]);

  // Serialized UI Context Bridge v1 synchronization (latest view wins)
  const syncPageContext = useCallback(
    (ref: Ref) => {
      const seq = ++syncSeqRef.current;
      workspaceClient
        .syncContext({ schemaVersion: 1, ref })
        .then((snap) => {
          if (seq === syncSeqRef.current) {
            setContextSnapshot(snap);
          }
        })
        .catch(() => undefined);
    },
    [workspaceClient],
  );

  // Clear page context when leaving detail business views, and dismiss stale non-persistent toasts on navigation (P0-1)
  const paramsKey = params.toString();
  useEffect(() => {
    setToasts((prev) => prev.filter((item) => item.persistent));
    if (route !== "canvas") {
      setCanvasBridge(null);
    }
    if (
      route === "workspace" ||
      route === "canvas" ||
      route === "system"
    ) {
      syncPageContext(emptyRef());
    }
  }, [route, paramsKey, syncPageContext]);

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
          pushToast({ title: "Agent 运行环境安装完成", tone: "ok" });
        } else if (current.nodePhase === "cancelled") {
          pushToast({ title: "已取消 Agent 运行环境下载", tone: "neutral" });
        } else if (current.nodePhase === "failed") {
          pushToast({
            title: "Agent 运行环境安装失败",
            detail: status.nodeInstall.message || undefined,
            tone: "error",
            persistent: true,
          });
        }
      }
      if (current.piState !== prev.piState && current.piState === "ready") {
        pushToast({ title: "Agent 本地服务已就绪", tone: "ok" });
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

  const canRunAgent =
    controller.status.node.state === "ready" &&
    Boolean(modelStatus?.hasKey) &&
    modelStatus?.state === "ready";

  const handleLocateSource = (
    sourceKind: string,
    sourceId: string,
    startByte = 0,
    endByte = 0,
    revision?: number,
  ) => {
    if (sourceKind === "exchange") {
      setExternalAnchor({
        exchangeId: sourceId,
        startByte,
        endByte,
        nonce: Date.now(),
      });
      navigate("organization", {
        params: { tab: "exchanges", exchange: sourceId },
      });
    } else if (sourceKind === "document") {
      navigate("documents", {
        params: {
          doc: sourceId,
          ...(endByte > startByte && {
            startByte: String(startByte), endByte: String(endByte),
            revision: revision ? String(revision) : undefined,
          }),
        },
      });
    }
  };

  return (
    <ErrorBoundary>
      <ShellLayout
        category={category}
        route={route}
        onNavigate={navigate}
        status={controller.status}
        viewModel={controller.viewModel}
        modelStatus={modelStatus}
        workbenchCount={workbenchCount}
        connectorConfiguredCount={connectorConfiguredCount}
        connectorHasWarning={connectorHasWarning}
        bottomDock={
          <PersonalAgentDock
            canvasClient={canvasClient}
            refreshTick={refreshTick + eventsTick}
            workspace={workspaceClient}
            status={controller.status}
            modelStatus={modelStatus}
            contextSnapshot={contextSnapshot}
            entities={allEntities}
            externalTrigger={agentTrigger}
            canvasBridge={route === "canvas" ? canvasBridge : null}
            onNavigate={navigate}
            onLocateSource={handleLocateSource}
            onMutated={triggerRefresh}
            onToast={pushToast}
          />
        }
      >
        {route === "workspace" ? (
          <WorkspaceView
            params={params}
            onCountChange={setWorkbenchCount}
            status={controller.status}
            viewModel={controller.viewModel}
            modelStatus={modelStatus}
            workspace={workspaceClient}
            eventClient={eventClient}
            refreshTick={refreshTick}
            eventsTick={eventsTick}
            onEventsMutated={triggerEventsRefresh}
            onNavigate={navigate}
            onToast={pushToast}
          />
        ) : route === "workitems" ? (
          <WorkItemsView
            workspace={workspaceClient}
            eventClient={eventClient}
            canvasClient={canvasClient}
            params={params}
            refreshTick={refreshTick}
            eventsTick={eventsTick}
            onContextChange={syncPageContext}
            onNavigate={navigate}
            onMutated={triggerRefresh}
            onToast={pushToast}
          />
        ) : route === "organization" ? (
          <OrganizationView
            guard={guard}
            onCategory={setCategory}
            workspace={workspaceClient}
            canvasClient={canvasClient}
            eventClient={eventClient}
            params={params}
            refreshTick={refreshTick}
            eventsTick={eventsTick}
            canRunAgent={canRunAgent}
            externalAnchor={externalAnchor}
            onContextChange={syncPageContext}
            onTriggerBriefing={(entity) => {
              syncPageContext(entity.ref);
              setAgentTrigger({
                kind: "meeting_brief",
                label: entity.name,
                nonce: Date.now(),
              });
            }}
            onTriggerExtract={(exchange) => {
              syncPageContext(exchange.ref);
              setAgentTrigger({
                kind: "extract",
                label: exchange.title,
                nonce: Date.now(),
              });
            }}
            onNavigate={navigate}
            onMutated={triggerRefresh}
            onEventsMutated={triggerEventsRefresh}
            onToast={pushToast}
          />
        ) : route === "documents" ? (
          <DocumentsView
            guard={guard}
            workspace={workspaceClient}
            canvasClient={canvasClient}
            params={params}
            refreshTick={refreshTick}
            canRunAgent={canRunAgent}
            onContextChange={syncPageContext}
            onTriggerExtract={(doc) => {
              syncPageContext(doc.ref);
              setAgentTrigger({
                kind: "extract",
                label: doc.title,
                nonce: Date.now(),
              });
            }}
            onNavigate={navigate}
            onMutated={triggerRefresh}
            onToast={pushToast}
          />
        ) : route === "canvas" ? (
          <CanvasView
            canvasClient={canvasClient}
            workspaceClient={workspaceClient}
            params={params}
            platformOs={controller.status.os}
            onCanvasDockBridgeChange={setCanvasBridge}
            onNavigate={navigate}
            onToast={pushToast}
          />
        ) : (
          <SystemView
            controller={controller}
            workspace={workspaceClient}
            eventClient={eventClient}
            eventsTick={eventsTick + refreshTick}
            modelStatus={modelStatus}
            onModelStatusChange={setModelStatus}
            onConnectorsSummaryChange={(summary) => {
              setConnectorConfiguredCount(summary.configuredCount);
              setConnectorHasWarning(summary.hasWarning);
            }}
            onNavigate={navigate}
            onEventsMutated={triggerEventsRefresh}
            onToast={pushToast}
          />
        )}
      </ShellLayout>
      <ToastStack toasts={toasts} onDismiss={dismissToast} />
    </ErrorBoundary>
  );
}
