import { useSyncExternalStore } from "react";
import type { Batch } from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import type { WorkspaceClient } from "../services/workspaceClient";
import type { ConflictChoice } from "./batchSelection";

interface CaptureState {
  batch?: Batch;
  groups: Record<"dock" | "inbox", Record<string, boolean>>;
  skips: Set<string>;
  choices: Record<string, ConflictChoice>;
  edit?: { dock: boolean; id: string; title: string; body: string; text: Record<string, string> };
  busy?: boolean;
  loading?: boolean;
  failed?: boolean;
  warning?: string;
  assignmentNeedsReview?: boolean;
}

function createSession(workspace: WorkspaceClient, id: string) {
  let state: CaptureState = { skips: new Set(), choices: {}, groups: { dock: {}, inbox: {} } };
  const listeners = new Set<() => void>();
  let reading: Promise<Batch> | undefined;
  function update(patch: Partial<CaptureState>) {
    state = { ...state, ...patch };
    listeners.forEach((listener) => listener());
  }
  function read(): Promise<Batch> {
    if (reading) return reading;
    update({ loading: true });
    reading = workspace
      .showBatch(id)
      .then((batch) => {
        if (
          batch.batchId !== id ||
          (batch.state !== "draft" && (!batch.items?.length || !batch.digest)) ||
          batch.rev < (state.batch?.rev ?? 0)
        )
          throw Error("批次明细不完整");
        const changed =
          state.batch?.rev !== batch.rev ||
          state.batch.digest !== batch.digest ||
          state.batch.state !== batch.state;
        update({
          batch,
          failed: false,
          warning: changed || state.failed ? "" : state.warning,
          ...(changed ? { assignmentNeedsReview: false, choices: {}, edit: undefined, skips: new Set<string>() } : {}),
        });
        return batch;
      })
      .catch((error) => {
        update({ failed: true });
        throw error;
      })
      .finally(() => {
        reading = undefined;
        update({ loading: false });
      });
    return reading;
  }
  let writing: Promise<Batch> | undefined;
  function write(expected: Batch, send: () => Promise<Batch>): Promise<Batch> | undefined {
    if (writing || reading || state.failed || expected !== state.batch) return;
    const skips = state.skips;
    update({ busy: true, warning: "" });
    // A lost receipt must be reconciled before either surface may submit again.
    writing = (async () => {
      let receipt: Batch | undefined;
      let recovery = "未确认变更，已刷新批次，请核对后重试。";
      try {
        receipt = await send();
      } catch (err) {
        const code = err instanceof Error ? err.message : String(err);
        if (/restricted/i.test(code))
          recovery = "授权已失效，未确认变更。请核对知悉范围、来源和当前模型后重新整理。";
        else if (/revision_conflict|stale_revision/i.test(code))
          recovery = "记录已发生变更，未确认变更。请核对最新批次与来源后重试。";
        update({ warning: "正在核查批次。" });
      }
      const fresh = await read();
      if (!receipt && fresh.state === expected.state && fresh.rev === expected.rev)
        update({ warning: recovery });
      if (
        receipt &&
        fresh.state === "pending" &&
        fresh.rev === receipt.rev &&
        fresh.digest === receipt.digest
      )
        update({ skips });
      return fresh;
    })().finally(() => {
      writing = undefined;
      update({ busy: false });
    });
    return writing;
  }
  return {
    snapshot: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    read: () => writing ?? read(),
    write,
    update,
  };
}

// Workspace lifetime only. History restores task locators, never approval state.
const workspaces = new WeakMap<WorkspaceClient, Map<string, ReturnType<typeof createSession>>>();
function sessionFor(workspace: WorkspaceClient, id: string) {
  let sessions = workspaces.get(workspace);
  if (!sessions) workspaces.set(workspace, (sessions = new Map()));
  let session = sessions.get(id);
  if (!session) sessions.set(id, (session = createSession(workspace, id)));
  return session;
}
export function readBatch(workspace: WorkspaceClient, id: string) {
  return sessionFor(workspace, id).read();
}
export function useCapture(workspace: WorkspaceClient, id: string) {
  const session = sessionFor(workspace, id);
  return { ...session, ...useSyncExternalStore(session.subscribe, session.snapshot) };
}
