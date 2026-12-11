import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Status } from "../../bindings/github.com/iiishop/CoDesk/internal/desktop/models";
import { wailsDesktopClient, type DesktopClient } from "../services/desktopClient";
import { deriveRuntimeViewModel, type RuntimeViewModel } from "./formatters";

export interface UseDesktopStatusOptions {
  client?: DesktopClient;
  activePollMs?: number;
  idlePollMs?: number;
}

export interface DesktopStatusController {
  status: Status | null;
  viewModel: RuntimeViewModel | null;
  loading: boolean;
  loadError: string;
  actionError: string;
  pendingAction: string | null;
  clearActionError: () => void;
  refreshStatus: () => Promise<void>;
  refreshNode: () => Promise<string | null>;
  setNodePath: (path: string) => Promise<string | null>;
  installNode: () => Promise<string | null>;
  cancelNodeInstall: () => Promise<string | null>;
  triggerPiHeartbeat: () => Promise<string | null>;
  checkUpdate: () => Promise<string | null>;
  downloadUpdate: () => Promise<string | null>;
  cancelUpdate: () => Promise<string | null>;
  installUpdate: () => Promise<string | null>;
  setPreviewUpdates: (enabled: boolean) => Promise<string | null>;
}

function toErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return String(err);
}

export function useDesktopStatus(
  options: UseDesktopStatusOptions = {},
): DesktopStatusController {
  const {
    client = wailsDesktopClient,
    activePollMs = 500,
    idlePollMs = 2000,
  } = options;

  const [status, setStatus] = useState<Status | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [actionError, setActionError] = useState("");
  const [pendingAction, setPendingAction] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const readySentRef = useRef(false);
  const timerRef = useRef<number | undefined>(undefined);
  const isBusyRef = useRef(false);

  const viewModel = useMemo(
    () => (status ? deriveRuntimeViewModel(status) : null),
    [status],
  );

  useEffect(() => {
    isBusyRef.current = Boolean(
      viewModel &&
        (viewModel.nodeBusy ||
          viewModel.updateBusy ||
          status?.piState === "starting"),
    );
  }, [viewModel, status?.piState]);

  const fetchSnapshot = useCallback(async () => {
    try {
      const snapshot = await client.getStatus();
      if (!mountedRef.current) return;
      setStatus(snapshot);
      setLoadError("");
      setLoading(false);
      if (!readySentRef.current) {
        readySentRef.current = true;
        try {
          await client.markReady();
        } catch (err) {
          if (mountedRef.current) {
            setActionError(toErrorMessage(err));
          }
        }
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setLoadError(toErrorMessage(err));
      setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    mountedRef.current = true;
    readySentRef.current = false;

    const scheduleNext = () => {
      if (!mountedRef.current) return;
      const delay = isBusyRef.current ? activePollMs : idlePollMs;
      timerRef.current = window.setTimeout(async () => {
        await fetchSnapshot();
        scheduleNext();
      }, delay);
    };

    void fetchSnapshot().then(scheduleNext);

    return () => {
      mountedRef.current = false;
      if (timerRef.current !== undefined) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, [fetchSnapshot, activePollMs, idlePollMs]);

  const runAction = useCallback(
    async (name: string, call: () => Promise<void>): Promise<string | null> => {
      setActionError("");
      setPendingAction(name);
      let errorMessage: string | null = null;
      try {
        await call();
      } catch (err) {
        errorMessage = toErrorMessage(err);
        if (mountedRef.current) {
          setActionError(errorMessage);
        }
      } finally {
        await fetchSnapshot();
        if (mountedRef.current) {
          setPendingAction((current) => (current === name ? null : current));
        }
      }
      return errorMessage;
    },
    [fetchSnapshot],
  );

  const clearActionError = useCallback(() => setActionError(""), []);

  const refreshStatus = useCallback(async () => {
    setActionError("");
    await fetchSnapshot();
  }, [fetchSnapshot]);

  const refreshNode = useCallback(
    () => runAction("refreshNode", () => client.refreshNode()),
    [client, runAction],
  );

  const setNodePath = useCallback(
    (path: string) => runAction("setNodePath", () => client.setNodePath(path)),
    [client, runAction],
  );

  const installNode = useCallback(
    () => runAction("installNode", () => client.installNode()),
    [client, runAction],
  );

  const cancelNodeInstall = useCallback(
    () => runAction("cancelNodeInstall", () => client.cancelNodeInstall()),
    [client, runAction],
  );

  const triggerPiHeartbeat = useCallback(
    () => runAction("triggerPiHeartbeat", () => client.refreshNode()),
    [client, runAction],
  );

  const checkUpdate = useCallback(
    () => runAction("checkUpdate", () => client.checkUpdate()),
    [client, runAction],
  );

  const downloadUpdate = useCallback(
    () => runAction("downloadUpdate", () => client.downloadUpdate()),
    [client, runAction],
  );

  const cancelUpdate = useCallback(
    () => runAction("cancelUpdate", () => client.cancelUpdate()),
    [client, runAction],
  );

  const installUpdate = useCallback(
    () => runAction("installUpdate", () => client.installUpdate()),
    [client, runAction],
  );

  const setPreviewUpdates = useCallback(
    (enabled: boolean) =>
      runAction("setPreviewUpdates", () => client.setPreviewUpdates(enabled)),
    [client, runAction],
  );

  return {
    status,
    viewModel,
    loading,
    loadError,
    actionError,
    pendingAction,
    clearActionError,
    refreshStatus,
    refreshNode,
    setNodePath,
    installNode,
    cancelNodeInstall,
    triggerPiHeartbeat,
    checkUpdate,
    downloadUpdate,
    cancelUpdate,
    installUpdate,
    setPreviewUpdates,
  };
}
