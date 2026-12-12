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
  setDownloadLanes: (lanes: number) => Promise<string | null>;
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
  const readSeqRef = useRef(0);
  const settingsWriteEpochRef = useRef(0);
  const pendingSettingsWritesRef = useRef(0);
  const actionSeqRef = useRef(0);
  const lanesSeqRef = useRef(0);
  const lanesWriteQueueRef = useRef<Promise<void>>(Promise.resolve());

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
    const myReadSeq = ++readSeqRef.current;
    const startSettingsEpoch = settingsWriteEpochRef.current;
    const startedDuringSettingsWrite = pendingSettingsWritesRef.current > 0;
    const isFreshRead = () =>
      mountedRef.current &&
      !startedDuringSettingsWrite &&
      myReadSeq === readSeqRef.current &&
      startSettingsEpoch === settingsWriteEpochRef.current &&
      pendingSettingsWritesRef.current === 0;

    try {
      const snapshot = await client.getStatus();
      if (!isFreshRead()) return;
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
      if (!isFreshRead()) return;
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
    async (
      name: string,
      call: () => Promise<void>,
      actionOptions: { isSettingsWrite?: boolean } = {},
    ): Promise<string | null> => {
      const { isSettingsWrite = false } = actionOptions;
      const myActionSeq = ++actionSeqRef.current;
      if (isSettingsWrite) {
        pendingSettingsWritesRef.current += 1;
        settingsWriteEpochRef.current += 1;
      }
      setActionError("");
      setPendingAction(name);
      let errorMessage: string | null = null;
      try {
        await call();
      } catch (err) {
        errorMessage = toErrorMessage(err);
        if (mountedRef.current && myActionSeq === actionSeqRef.current) {
          setActionError(errorMessage);
        }
      } finally {
        if (isSettingsWrite) {
          pendingSettingsWritesRef.current = Math.max(
            0,
            pendingSettingsWritesRef.current - 1,
          );
        }
        if (pendingSettingsWritesRef.current === 0) {
          await fetchSnapshot();
        }
        if (mountedRef.current && myActionSeq === actionSeqRef.current) {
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
    (path: string) =>
      runAction("setNodePath", () => client.setNodePath(path), {
        isSettingsWrite: true,
      }),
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

  const setDownloadLanes = useCallback(
    (lanes: number): Promise<string | null> => {
      const myLaneSeq = ++lanesSeqRef.current;
      const myActionSeq = ++actionSeqRef.current;
      pendingSettingsWritesRef.current += 1;
      settingsWriteEpochRef.current += 1;
      setActionError("");
      setPendingAction("setDownloadLanes");

      const run = async (): Promise<string | null> => {
        let errorMessage: string | null = null;
        try {
          await client.setDownloadLanes(lanes);
        } catch (err) {
          errorMessage = toErrorMessage(err);
          if (mountedRef.current && myLaneSeq === lanesSeqRef.current) {
            setActionError(errorMessage);
          }
        } finally {
          pendingSettingsWritesRef.current = Math.max(
            0,
            pendingSettingsWritesRef.current - 1,
          );
          if (pendingSettingsWritesRef.current === 0) {
            await fetchSnapshot();
          }
          if (mountedRef.current && myActionSeq === actionSeqRef.current) {
            setPendingAction((current) =>
              current === "setDownloadLanes" ? null : current,
            );
          }
        }
        return errorMessage;
      };

      const next = lanesWriteQueueRef.current.then(run, run);
      lanesWriteQueueRef.current = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
    [client, fetchSnapshot],
  );

  const setPreviewUpdates = useCallback(
    (enabled: boolean) =>
      runAction(
        "setPreviewUpdates",
        () => client.setPreviewUpdates(enabled),
        { isSettingsWrite: true },
      ),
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
    setDownloadLanes,
    setPreviewUpdates,
  };
}
