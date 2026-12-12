export type AgentRequestKind = "selection" | "widget";

export interface AgentRequestHandle {
  readonly id: number;
  readonly kind: AgentRequestKind;
  readonly canvasId: string;
  readonly epoch: string;
  isActive(): boolean;
}

/**
 * Unified async request lifecycle gate for M2b Agent flows:
 * - Selection (`Prepare` -> optional `CropConfirmModal` -> `Ask`)
 * - Widget generation (`Prepare` -> `Ask`)
 *
 * Invariants:
 * 1. `begin(kind, canvasId, epoch)` MUST be called synchronously BEFORE the first `await`.
 * 2. Subsequent steps (`Ask`) MUST reuse the same `AgentRequestHandle` — never minting a
 *    new handle that could clobber an in-flight `cancel()`.
 * 3. `cancel(kind | "all")` synchronously invalidates the active handle so every pending
 *    `await` immediately sees `op.isActive() === false`, halts before issuing any next-hop
 *    `Ask`, discards late tickets, and never mutates UI state.
 */
export class AgentRequestController {
  private nextId = 0;
  private activeCanvasId = "";
  private activeEpoch = "";
  private activeByKind: Record<AgentRequestKind, number | null> = {
    selection: null,
    widget: null,
  };

  setSession(canvasId: string, epoch: string): void {
    if (this.activeCanvasId !== canvasId || this.activeEpoch !== epoch) {
      this.activeByKind.selection = null;
      this.activeByKind.widget = null;
      this.activeCanvasId = canvasId;
      this.activeEpoch = epoch;
    }
  }

  begin(
    kind: AgentRequestKind,
    canvasId: string,
    epoch: string,
  ): AgentRequestHandle {
    const id = ++this.nextId;
    this.activeByKind[kind] = id;
    return {
      id,
      kind,
      canvasId,
      epoch,
      isActive: () =>
        this.activeByKind[kind] === id &&
        this.activeCanvasId === canvasId &&
        this.activeEpoch === epoch &&
        epoch !== "",
    };
  }

  cancel(target: AgentRequestKind | "all" = "all"): void {
    if (target === "all") {
      this.activeByKind.selection = null;
      this.activeByKind.widget = null;
      return;
    }
    this.activeByKind[target] = null;
  }
}
