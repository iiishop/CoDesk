import {
  applyAndSyncBoard,
  createCanvasKey,
  sanitizeElementForApply,
  type Board,
  type CanvasClient,
  type CanvasElement,
  type Summary,
} from "../services/canvasClient";

export interface WriteOrigin {
  readonly canvasId: string;
  readonly baseRevision: number;
  readonly sessionEpoch: number;
}

export interface VisibleSession {
  readonly boardId: string;
  readonly sessionEpoch: number;
  readonly board: Board;
}

export interface RecoveryErrorState {
  readonly fallbackId: string;
  readonly message: string;
}

export interface BoardSessionSnapshot {
  readonly visible: VisibleSession | null;
  readonly boards: readonly Summary[];
  readonly loading: boolean;
  readonly recoveryError: RecoveryErrorState | null;
}

export type CommitOutcome =
  | { status: "applied" | "replayed" | "conflict"; board: Board }
  | { status: "cancelled" }
  | { status: "error"; message: string };

export type CreateBoardOutcome =
  | { status: "opened"; board: Board }
  | { status: "superseded"; title: string }
  | { status: "created_open_failed"; title: string; boardId: string; message: string }
  | { status: "create_failed"; message: string };

export type SwitchBoardOutcome =
  | { status: "opened"; board: Board }
  | { status: "superseded" }
  | { status: "failed"; message: string };

export type DeleteBoardOutcome =
  | { status: "deleted"; fallbackBoard: Board | null }
  | { status: "deleted_fallback_failed"; fallbackId: string; message: string }
  | { status: "cancelled" }
  | { status: "failed"; message: string };

type Listener = (snap: BoardSessionSnapshot) => void;

/**
 * Single authoritative session ownership controller for CanvasView.
 *
 * Invariants:
 * 1. `visible` is ONLY updated after a `Get` succeeds — never pre-mutated before `Get`.
 * 2. `switchToken` (in-flight navigation) is completely separate from `visible` (rendered session).
 * 3. Every write must freeze an immutable `WriteOrigin` BEFORE its first `await`/`setTimeout`.
 * 4. Before calling `Apply`, `isCurrentSession(origin)` is verified; if the user switched/created/
 *    deleted a board in the meantime, the write cancels cleanly without issuing `Apply`.
 * 5. Same-session board updates enforce strict revision monotonicity.
 */
export class BoardSessionController {
  private readonly client: CanvasClient;
  private visible: VisibleSession | null = null;
  private boards: Summary[] = [];
  private loading = true;
  private recoveryError: RecoveryErrorState | null = null;
  private nextEpoch = 0;
  private switchToken = 0;
  private deletedBoardIds = new Set<string>();
  private listeners = new Set<Listener>();

  constructor(client: CanvasClient) {
    this.client = client;
  }

  getSnapshot(): BoardSessionSnapshot {
    return {
      visible: this.visible,
      boards: this.boards,
      loading: this.loading,
      recoveryError: this.recoveryError,
    };
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    const snap = this.getSnapshot();
    for (const l of this.listeners) l(snap);
  }

  /**
   * Updates an EXISTING board summary monotonically.
   * Strictly NEVER adds a missing or deleted board back into `this.boards`.
   * Only `List` full sync, `createBoard` success, and `deleteBoard` success may change list membership.
   */
  private mergeSummaryMonotonic(summary: Summary): void {
    if (this.deletedBoardIds.has(summary.id)) return;
    let found = false;
    const next = this.boards.map((s) => {
      if (s.id !== summary.id) return s;
      found = true;
      return summary.revision >= s.revision ? summary : s;
    });
    if (found) {
      this.boards = next;
    }
  }

  /**
   * Authorized list-add path ONLY for newly created boards (e.g. when `create` succeeded but `list` failed).
   */
  private addCreatedBoardSummary(summary: Summary): void {
    if (this.deletedBoardIds.has(summary.id)) return;
    if (this.boards.some((s) => s.id === summary.id)) {
      this.mergeSummaryMonotonic(summary);
    } else {
      this.boards = [summary, ...this.boards];
    }
  }

  /**
   * Authorized full-list sync from `List` response.
   * Excludes any board already marked deleted in `deletedBoardIds` so stale `List` responses
   * cannot resurrect deleted boards.
   */
  private mergeBoardListMonotonic(list: Summary[]): void {
    const existing = new Map(this.boards.map((s) => [s.id, s]));
    this.boards = list
      .filter((s) => !this.deletedBoardIds.has(s.id))
      .map((s) => {
        const prev = existing.get(s.id);
        if (prev && prev.revision > s.revision) return prev;
        return s;
      });
  }

  /**
   * Captures the current visible session epoch synchronously BEFORE any `await` or `setTimeout`.
   * Used by board-level management operations (rename/delete) regardless of whether the target
   * board is the currently visible board or another board in the list.
   */
  captureSessionEpoch(): number | null {
    return this.visible ? this.visible.sessionEpoch : null;
  }

  isCurrentSessionEpoch(epoch: number | null): boolean {
    if (epoch === null || !this.visible) return false;
    return this.visible.sessionEpoch === epoch;
  }

  /**
   * Freezes an immutable WriteOrigin synchronously BEFORE any `await` or `setTimeout`.
   */
  captureOrigin(): WriteOrigin | null {
    if (!this.visible) return null;
    return Object.freeze({
      canvasId: this.visible.boardId,
      baseRevision: this.visible.board.canvas.revision,
      sessionEpoch: this.visible.sessionEpoch,
    });
  }

  isCurrentSession(origin: WriteOrigin | null): boolean {
    if (!origin || !this.visible) return false;
    return (
      this.visible.boardId === origin.canvasId &&
      this.visible.sessionEpoch === origin.sessionEpoch
    );
  }

  private applyBoardToCurrentSession(
    origin: WriteOrigin,
    nextBoard: Board,
  ): boolean {
    if (this.deletedBoardIds.has(nextBoard.canvas.id)) {
      return false;
    }
    this.mergeSummaryMonotonic(nextBoard.canvas);
    if (!this.isCurrentSession(origin) || !this.visible) {
      this.emit();
      return false;
    }
    if (nextBoard.canvas.revision < this.visible.board.canvas.revision) {
      this.emit();
      return false;
    }
    this.visible = {
      boardId: nextBoard.canvas.id,
      sessionEpoch: this.visible.sessionEpoch,
      board: nextBoard,
    };
    this.recoveryError = null;
    this.emit();
    return true;
  }

  /**
   * Initial mount / route param load.
   */
  async initialize(
    paramBoardId: string,
    verifyTarget?: (board: Board) => Promise<void>,
  ): Promise<Board | null> {
    const token = ++this.switchToken;
    this.loading = true;
    this.recoveryError = null;
    this.emit();
    try {
      let list = await this.client.list();
      if (token !== this.switchToken) return null;
      if (verifyTarget) this.mergeBoardListMonotonic(list);
      // A receipt must never fall back to another board or create a default.
      if (verifyTarget && !list.some(b => b.id === paramBoardId))
        throw Error("画布已变化或当前不可用，请重新核对。");
      if (list.length === 0) {
        const newId = createCanvasKey("board");
        await this.client.apply({
          opId: createCanvasKey("op"),
          canvasId: newId,
          baseRevision: 0,
          action: "create",
          title: "默认画布",
        });
        list = await this.client.list();
      }
      if (token !== this.switchToken) return null;
      if (!verifyTarget) this.mergeBoardListMonotonic(list);
      const targetId =
        paramBoardId && list.some((b) => b.id === paramBoardId)
          ? paramBoardId
          : list[0].id;
      const loaded = await this.client.get(targetId);
      if (token !== this.switchToken) return null;
      if (verifyTarget) await verifyTarget(loaded);
      if (token !== this.switchToken) return null;
      const epoch = ++this.nextEpoch;
      this.visible = {
        boardId: loaded.canvas.id,
        sessionEpoch: epoch,
        board: loaded,
      };
      this.mergeSummaryMonotonic(loaded.canvas);
      this.recoveryError = null;
      this.loading = false;
      this.emit();
      return loaded;
    } catch (err) {
      if (token === this.switchToken) {
        this.loading = false;
        if (verifyTarget && !this.visible) {
          this.recoveryError = {
            fallbackId: "",
            message: "画布版本已变化或回执不可用。请选择画布查看当前内容。",
          };
        }
        this.emit();
      }
      throw err;
    }
  }

  /**
   * Switches to an existing board. `visible` is NOT mutated until `Get` succeeds.
   * Overlapping older switches fail silently (`superseded`) without touching the newer board.
   */
  async switchBoard(targetId: string): Promise<SwitchBoardOutcome> {
    if (this.deletedBoardIds.has(targetId)) {
      return { status: "failed", message: "画布已被删除" };
    }
    const token = ++this.switchToken;
    try {
      const loaded = await this.client.get(targetId);
      if (token !== this.switchToken || this.deletedBoardIds.has(loaded.canvas.id)) {
        return { status: "superseded" };
      }
      const epoch = ++this.nextEpoch;
      this.visible = {
        boardId: loaded.canvas.id,
        sessionEpoch: epoch,
        board: loaded,
      };
      this.mergeSummaryMonotonic(loaded.canvas);
      this.recoveryError = null;
      this.emit();
      return { status: "opened", board: loaded };
    } catch (err) {
      if (token !== this.switchToken) {
        return { status: "superseded" };
      }
      const message = err instanceof Error ? err.message : String(err);
      if (!this.visible) {
        this.recoveryError = { fallbackId: targetId, message };
        this.emit();
      }
      return { status: "failed", message };
    }
  }

  /**
   * Creates a new board and opens it.
   * - If `Apply(create)` fails: keeps current `visible` untouched (`create_failed`).
   * - If `Apply(create)` + `List` succeed but `Get(C)` fails: keeps C in `boards`,
   *   keeps previous board B as `visible` & editable (`created_open_failed`).
   */
  async createBoard(): Promise<CreateBoardOutcome> {
    const newId = createCanvasKey("board");
    const title = `未命名画布 ${this.boards.length + 1}`;
    const startToken = this.switchToken;

    try {
      await this.client.apply({
        opId: createCanvasKey("op"),
        canvasId: newId,
        baseRevision: 0,
        action: "create",
        title,
      });
    } catch (err) {
      return {
        status: "create_failed",
        message: err instanceof Error ? err.message : String(err),
      };
    }

    try {
      const list = await this.client.list();
      this.mergeBoardListMonotonic(list);
      this.emit();
    } catch {
      this.addCreatedBoardSummary({ id: newId, title, revision: 1 });
      this.emit();
    }

    if (this.switchToken !== startToken) {
      return { status: "superseded", title };
    }

    const openToken = ++this.switchToken;
    try {
      const created = await this.client.get(newId);
      if (openToken !== this.switchToken) {
        return { status: "superseded", title };
      }
      const epoch = ++this.nextEpoch;
      this.visible = {
        boardId: created.canvas.id,
        sessionEpoch: epoch,
        board: created,
      };
      this.mergeSummaryMonotonic(created.canvas);
      this.recoveryError = null;
      this.emit();
      return { status: "opened", board: created };
    } catch (err) {
      if (openToken !== this.switchToken) {
        return { status: "superseded", title };
      }
      return {
        status: "created_open_failed",
        title,
        boardId: newId,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Renames a board in the list (and updates `visible` if it is currently visible).
   * Always gated by `visibleSessionEpoch` captured at confirmation time regardless of whether
   * `summary.id` is the currently visible board or a non-visible board in the list.
   */
  async renameBoard(
    summary: Summary,
    nextTitle: string,
    originEpoch?: number | null,
  ): Promise<CommitOutcome> {
    const trimmed = nextTitle.trim();
    if (!trimmed || trimmed === summary.title || this.deletedBoardIds.has(summary.id)) {
      return { status: "cancelled" };
    }
    const sessionEpoch =
      originEpoch !== undefined ? originEpoch : this.captureSessionEpoch();
    if (!this.isCurrentSessionEpoch(sessionEpoch)) {
      return { status: "cancelled" };
    }
    const visibleAtStart =
      this.visible?.boardId === summary.id ? this.captureOrigin() : null;
    try {
      const latest = await this.client.get(summary.id);
      if (
        this.deletedBoardIds.has(summary.id) ||
        !this.isCurrentSessionEpoch(sessionEpoch)
      ) {
        return { status: "cancelled" };
      }
      if (visibleAtStart && !this.isCurrentSession(visibleAtStart)) {
        return { status: "cancelled" };
      }
      const result = await applyAndSyncBoard(this.client, {
        opId: createCanvasKey("op"),
        canvasId: summary.id,
        baseRevision: latest.canvas.revision,
        action: "rename",
        title: trimmed,
      });
      if (this.deletedBoardIds.has(summary.id)) {
        return { status: "cancelled" };
      }
      const list = await this.client.list();
      this.mergeBoardListMonotonic(list);
      if (visibleAtStart) {
        this.applyBoardToCurrentSession(visibleAtStart, result.board);
      } else {
        this.emit();
      }
      return { status: result.status, board: result.board };
    } catch (err) {
      if (!this.isCurrentSessionEpoch(sessionEpoch)) {
        return { status: "cancelled" };
      }
      return {
        status: "error",
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Deletes a board. Always gated by `visibleSessionEpoch` captured at confirmation time
   * regardless of whether `target.id` is the currently visible board or another board.
   * If deleting the currently visible board:
   * - Immediately clears `visible = null` (no ghost editable state on deleted board).
   * - If fallback `Get` fails, enters explicit `recoveryError` state with retry handle.
   */
  async deleteBoard(
    target: Summary,
    originEpoch?: number | null,
  ): Promise<DeleteBoardOutcome> {
    if (this.deletedBoardIds.has(target.id)) {
      return { status: "cancelled" };
    }
    const sessionEpoch =
      originEpoch !== undefined ? originEpoch : this.captureSessionEpoch();
    if (!this.isCurrentSessionEpoch(sessionEpoch)) {
      return { status: "cancelled" };
    }
    try {
      const latest = await this.client.get(target.id);
      if (!this.isCurrentSessionEpoch(sessionEpoch)) {
        return { status: "cancelled" };
      }
      await this.client.apply({
        opId: createCanvasKey("op"),
        canvasId: target.id,
        baseRevision: latest.canvas.revision,
        action: "delete",
      });
    } catch (err) {
      if (!this.isCurrentSessionEpoch(sessionEpoch)) {
        return { status: "cancelled" };
      }
      return {
        status: "failed",
        message: err instanceof Error ? err.message : String(err),
      };
    }

    this.deletedBoardIds.add(target.id);
    this.boards = this.boards.filter((b) => b.id !== target.id);

    const deletedWasVisible = this.visible?.boardId === target.id;
    if (deletedWasVisible) {
      // Immediately exit deleted board and advance epoch so no in-flight writes land on it
      this.nextEpoch += 1;
      this.visible = null;
    }

    let list: Summary[];
    try {
      list = await this.client.list();
      if (list.length === 0) {
        const fallbackId = createCanvasKey("board");
        await this.client.apply({
          opId: createCanvasKey("op"),
          canvasId: fallbackId,
          baseRevision: 0,
          action: "create",
          title: "默认画布",
        });
        list = await this.client.list();
      }
    } catch (err) {
      this.boards = this.boards.filter((b) => b.id !== target.id);
      const message = err instanceof Error ? err.message : String(err);
      if (deletedWasVisible) {
        this.recoveryError = {
          fallbackId: this.boards[0]?.id ?? "",
          message,
        };
      }
      this.emit();
      return {
        status: "deleted_fallback_failed",
        fallbackId: this.boards[0]?.id ?? "",
        message,
      };
    }

    this.mergeBoardListMonotonic(list);
    this.emit();

    if (!deletedWasVisible) {
      return { status: "deleted", fallbackBoard: null };
    }

    const fallbackId = list[0].id;
    const sw = await this.switchBoard(fallbackId);
    if (sw.status === "opened") {
      return { status: "deleted", fallbackBoard: sw.board };
    }
    if (sw.status === "superseded") {
      return { status: "deleted", fallbackBoard: null };
    }
    this.recoveryError = { fallbackId, message: sw.message };
    this.emit();
    return {
      status: "deleted_fallback_failed",
      fallbackId,
      message: sw.message,
    };
  }

  /**
   * Commits an edit anchored strictly to an explicit `WriteOrigin`.
   * Never reads `this.visible` to pick target canvas or revision; cancels before `Apply`
   * if the active session has changed since `origin` was captured.
   */
  async commitEdit(
    origin: WriteOrigin,
    put: CanvasElement[],
    remove: string[] = [],
    action: "edit" | "refresh" | "freeze" = "edit",
  ): Promise<CommitOutcome> {
    if (!this.isCurrentSession(origin)) {
      return { status: "cancelled" };
    }
    try {
      const result = await applyAndSyncBoard(this.client, {
        opId: createCanvasKey("op"),
        canvasId: origin.canvasId,
        baseRevision: origin.baseRevision,
        action,
        put: put.map(sanitizeElementForApply),
        ...(remove.length > 0 ? { remove } : {}),
      });
      this.applyBoardToCurrentSession(origin, result.board);
      return { status: result.status, board: result.board };
    } catch (err) {
      return {
        status: "error",
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Executes undo or redo anchored strictly to an explicit `WriteOrigin`.
   */
  async undoRedo(
    origin: WriteOrigin,
    action: "undo" | "redo",
  ): Promise<CommitOutcome> {
    if (!this.isCurrentSession(origin)) {
      return { status: "cancelled" };
    }
    try {
      const result = await applyAndSyncBoard(this.client, {
        opId: createCanvasKey("op"),
        canvasId: origin.canvasId,
        baseRevision: origin.baseRevision,
        action,
      });
      this.applyBoardToCurrentSession(origin, result.board);
      return { status: result.status, board: result.board };
    } catch (err) {
      return {
        status: "error",
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Reloads the current board in-place (preserving `sessionEpoch`) after an out-of-band
   * Go commit such as `Accept` or `PlaceWidget`.
   */
  async reloadCurrentSession(origin: WriteOrigin): Promise<Board | null> {
    if (!this.isCurrentSession(origin)) return null;
    const loaded = await this.client.get(origin.canvasId);
    if (!this.isCurrentSession(origin)) return null;
    this.applyBoardToCurrentSession(origin, loaded);
    return loaded;
  }
}
