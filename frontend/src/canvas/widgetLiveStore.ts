import {
  createCanvasKey,
  sanitizeDiagnosticError,
  type CanvasClient,
  type Row,
  type Snapshot,
} from "../services/canvasClient";
import type { WidgetQueryId } from "./widgetTypes";

export type QueryLiveStatus = "loading" | "live" | "revoked" | "error";

export interface QuerySubscriptionState {
  readonly subscriptionId: string;
  readonly queryId: WidgetQueryId;
  readonly epoch: string;
  readonly seq: number;
  readonly dataRev: number;
  readonly status: QueryLiveStatus;
  readonly rows: readonly Row[];
  readonly changedRowIds: ReadonlySet<string>;
  readonly justUpdatedAt: number;
}

export interface WidgetLiveSnapshot {
  readonly canvasId: string;
  readonly epoch: string;
  readonly byKey: ReadonlyMap<string, QuerySubscriptionState>;
}

export interface WidgetLiveDiagnostic {
  readonly op: string;
  readonly detail: string;
}

type Listener = (snap: WidgetLiveSnapshot) => void;
type DiagnosticHandler = (diag: WidgetLiveDiagnostic) => void;

export function widgetQueryKey(
  widgetId: string,
  widgetRev: number,
  queryId: WidgetQueryId,
): string {
  return `${widgetId}@${widgetRev}:${queryId}`;
}

interface ActiveEntry {
  key: string;
  widgetId: string;
  widgetRev: number;
  queryId: WidgetQueryId;
  requestId: string;
  subscriptionId: string;
  epoch: string;
  seq: number;
  dataRev: number;
  status: QueryLiveStatus;
  rows: Row[];
  changedRowIds: Set<string>;
  justUpdatedAt: number;
  refetching: boolean;
  flashTimer: ReturnType<typeof setTimeout> | null;
  renewTimer: ReturnType<typeof setInterval> | null;
}

const LEASE_RENEW_MS = 90_000;
const ROW_FLASH_MS = 650;

/**
 * Authoritative frontend realtime subscription state machine for Tier 1 widgets.
 *
 * Guarantees:
 * - Subscribes to `codesk:widget` before issuing `Subscribe` RPCs.
 * - Immediately clears all old rows/subscriptions on board/epoch change.
 * - Validates `epoch`, `canvasId`, `elementId`, and `subscriptionId` on every event.
 * - Records revocation tombstones even when `revoked: true` arrives BEFORE `Subscribe`
 *   resolves; late `Subscribe` or in-flight `Snapshot` replies can NEVER resurrect a
 *   revoked subscription or its rows.
 * - Drops duplicate/stale `seq <= current.seq`.
 * - Auto-refetches full `Snapshot` on sequence gap (`seq > current.seq + 1`),
 *   missing row in `order`, or initial-packet race; clears screen if refetch fails.
 * - Renews 2-minute leases via `Snapshot` every 90s and reports cleanup failures
 *   through structured diagnostics without blocking local screen clearing.
 */
export class WidgetLiveManager {
  private readonly client: CanvasClient;
  private readonly onDiagnostic?: DiagnosticHandler;
  private canvasId = "";
  private epoch = "";
  private generation = 0;
  private entries = new Map<string, ActiveEntry>();
  private bySubId = new Map<string, ActiveEntry>();
  private revokedSubIds = new Set<string>();
  private revokedElements = new Set<string>();
  private listeners = new Set<Listener>();
  private offEvent: (() => void) | null = null;
  private disposed = false;

  constructor(client: CanvasClient, onDiagnostic?: DiagnosticHandler) {
    this.client = client;
    this.onDiagnostic = onDiagnostic;
    this.offEvent = this.client.onWidgetEvent(
      (ev) => {
        this.handleEvent(ev);
      },
      (err) => {
        this.reportDiagnostic("widget_event_stream", err);
      },
    );
  }

  private reportDiagnostic(op: string, err: unknown): void {
    const detail = sanitizeDiagnosticError(err);
    if (this.onDiagnostic) {
      this.onDiagnostic({ op, detail });
    } else {
      console.warn(`[CoDesk][widgetLive] ${op}: ${detail}`);
    }
  }

  subscribeListener(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getSnapshot(): WidgetLiveSnapshot {
    const byKey = new Map<string, QuerySubscriptionState>();
    for (const [k, e] of this.entries) {
      byKey.set(k, {
        subscriptionId: e.subscriptionId,
        queryId: e.queryId,
        epoch: e.epoch,
        seq: e.seq,
        dataRev: e.dataRev,
        status: e.status,
        rows: e.rows,
        changedRowIds: new Set(e.changedRowIds),
        justUpdatedAt: e.justUpdatedAt,
      });
    }
    return {
      canvasId: this.canvasId,
      epoch: this.epoch,
      byKey,
    };
  }

  private emit(): void {
    const snap = this.getSnapshot();
    for (const l of this.listeners) l(snap);
  }

  private elementTombstoneKey(canvasId: string, elementId: string): string {
    return `${canvasId}:${elementId}`;
  }

  private isRevokedTombstone(
    canvasId: string,
    elementId: string,
    subscriptionId: string,
  ): boolean {
    if (subscriptionId && this.revokedSubIds.has(subscriptionId)) return true;
    if (canvasId && elementId && this.revokedElements.has(this.elementTombstoneKey(canvasId, elementId))) {
      return true;
    }
    return false;
  }

  private safeUnsubscribe(subId: string, op: string): void {
    if (!subId) return;
    void this.client.unsubscribe(subId).catch((err) => {
      this.reportDiagnostic(op, err);
    });
  }

  /**
   * Immediately clears all existing rows, tombstones, and subscriptions when switching board/epoch.
   */
  resetSession(canvasId: string, epoch: string): void {
    this.generation += 1;
    const oldSubIds: string[] = [];
    for (const entry of this.entries.values()) {
      this.clearTimers(entry);
      if (entry.subscriptionId) oldSubIds.push(entry.subscriptionId);
    }
    this.entries.clear();
    this.bySubId.clear();
    this.revokedSubIds.clear();
    this.revokedElements.clear();
    this.canvasId = canvasId;
    this.epoch = epoch;
    this.emit();

    for (const id of oldSubIds) {
      this.safeUnsubscribe(id, "unsubscribe_on_reset");
    }
  }

  /**
   * Reconciles active subscriptions against the currently mounted placed widgets.
   */
  syncSubscriptions(
    desired: ReadonlyArray<{
      widgetId: string;
      widgetRev: number;
      queryId: WidgetQueryId;
    }>,
  ): void {
    if (this.disposed || !this.canvasId || !this.epoch) return;
    const wantedKeys = new Set<string>();
    for (const d of desired) {
      wantedKeys.add(widgetQueryKey(d.widgetId, d.widgetRev, d.queryId));
    }

    // Drop removed or superseded widget revisions immediately
    let changed = false;
    for (const [k, entry] of Array.from(this.entries.entries())) {
      if (!wantedKeys.has(k)) {
        this.clearTimers(entry);
        this.entries.delete(k);
        if (entry.subscriptionId) {
          this.bySubId.delete(entry.subscriptionId);
          this.safeUnsubscribe(entry.subscriptionId, "unsubscribe_on_sync");
        }
        changed = true;
      }
    }

    // Start new subscriptions
    const gen = this.generation;
    const currentCanvas = this.canvasId;
    const currentEpoch = this.epoch;
    for (const d of desired) {
      const key = widgetQueryKey(d.widgetId, d.widgetRev, d.queryId);
      if (this.entries.has(key)) continue;
      const alreadyRevoked = this.isRevokedTombstone(currentCanvas, d.widgetId, "");
      const entry: ActiveEntry = {
        key,
        widgetId: d.widgetId,
        widgetRev: d.widgetRev,
        queryId: d.queryId,
        requestId: createCanvasKey("sub"),
        subscriptionId: "",
        epoch: currentEpoch,
        seq: 0,
        dataRev: 0,
        status: alreadyRevoked ? "revoked" : "loading",
        rows: [],
        changedRowIds: new Set(),
        justUpdatedAt: 0,
        refetching: false,
        flashTimer: null,
        renewTimer: null,
      };
      this.entries.set(key, entry);
      changed = true;
      if (!alreadyRevoked) {
        void this.startSubscription(entry, currentCanvas, currentEpoch, gen);
      }
    }

    if (changed) this.emit();
  }

  /**
   * Manually refreshes all queries belonging to a widget via Snapshot.
   */
  async refreshWidget(widgetId: string, widgetRev: number): Promise<void> {
    const gen = this.generation;
    const tasks: Promise<void>[] = [];
    for (const entry of this.entries.values()) {
      if (
        entry.widgetId === widgetId &&
        entry.widgetRev === widgetRev &&
        entry.subscriptionId &&
        entry.status !== "revoked" &&
        !this.isRevokedTombstone(this.canvasId, entry.widgetId, entry.subscriptionId)
      ) {
        tasks.push(this.refetchFullSnapshot(entry, gen, false));
      }
    }
    await Promise.all(tasks);
  }

  private async startSubscription(
    entry: ActiveEntry,
    canvasId: string,
    epoch: string,
    gen: number,
  ): Promise<void> {
    try {
      const snap = await this.client.subscribe({
        workspace: "local",
        canvasId,
        epoch,
        widgetId: entry.widgetId,
        widgetRev: entry.widgetRev,
        queryId: entry.queryId,
        requestId: entry.requestId,
      });
      if (this.disposed || this.generation !== gen || this.entries.get(entry.key) !== entry) {
        if (snap.subscriptionId) {
          this.safeUnsubscribe(snap.subscriptionId, "unsubscribe_stale_subscribe");
        }
        return;
      }
      if (snap.epoch !== this.epoch) return;
      if (snap.canvasId && snap.canvasId !== this.canvasId) return;
      if (snap.elementId && snap.elementId !== entry.widgetId) return;

      // Guard against early revocation tombstone that arrived before Subscribe resolved
      if (
        snap.revoked ||
        entry.status === "revoked" ||
        this.isRevokedTombstone(canvasId, entry.widgetId, snap.subscriptionId)
      ) {
        if (snap.subscriptionId) {
          this.revokedSubIds.add(snap.subscriptionId);
          this.safeUnsubscribe(snap.subscriptionId, "unsubscribe_after_early_revoke");
        }
        this.markRevoked(entry);
        return;
      }

      entry.subscriptionId = snap.subscriptionId;
      entry.seq = snap.seq;
      entry.dataRev = snap.dataRev;
      entry.rows = snap.rows ?? [];
      entry.status = "live";
      this.bySubId.set(snap.subscriptionId, entry);
      this.startLeaseRenewal(entry, gen);
      this.emit();
    } catch (err) {
      if (this.disposed || this.generation !== gen || this.entries.get(entry.key) !== entry) {
        return;
      }
      this.reportDiagnostic("subscribe_failed", err);
      this.markRevoked(entry);
    }
  }

  private startLeaseRenewal(entry: ActiveEntry, gen: number): void {
    if (entry.renewTimer) clearInterval(entry.renewTimer);
    entry.renewTimer = setInterval(() => {
      if (
        this.disposed ||
        this.generation !== gen ||
        this.entries.get(entry.key) !== entry ||
        !entry.subscriptionId ||
        entry.status === "revoked" ||
        this.isRevokedTombstone(this.canvasId, entry.widgetId, entry.subscriptionId)
      ) {
        this.clearTimers(entry);
        return;
      }
      void this.refetchFullSnapshot(entry, gen, false);
    }, LEASE_RENEW_MS);
  }

  private handleEvent(ev: Snapshot): void {
    if (this.disposed || ev.epoch !== this.epoch) return;
    if (ev.canvasId && ev.canvasId !== this.canvasId) return;

    if (ev.revoked) {
      if (ev.subscriptionId) this.revokedSubIds.add(ev.subscriptionId);
      if (ev.canvasId && ev.elementId) {
        this.revokedElements.add(this.elementTombstoneKey(ev.canvasId, ev.elementId));
      }
      const direct = this.bySubId.get(ev.subscriptionId);
      if (direct) {
        this.markRevoked(direct);
      }
      // Also terminate any pending/in-flight entries matching the revoked element
      if (ev.elementId) {
        for (const entry of this.entries.values()) {
          if (entry.widgetId === ev.elementId && entry.status !== "revoked") {
            this.markRevoked(entry);
          }
        }
      }
      return;
    }

    const entry = this.bySubId.get(ev.subscriptionId);
    if (!entry || entry.epoch !== this.epoch || entry.status === "revoked") return;
    if (ev.elementId && ev.elementId !== entry.widgetId) return;
    if (this.isRevokedTombstone(this.canvasId, entry.widgetId, ev.subscriptionId)) {
      this.markRevoked(entry);
      return;
    }

    // Duplicate or out-of-order stale packet -> drop
    if (ev.seq <= entry.seq) {
      return;
    }

    // Sequence gap or initial-packet race -> auto-refetch authoritative Snapshot
    if (entry.seq === 0 || ev.seq > entry.seq + 1) {
      void this.refetchFullSnapshot(entry, this.generation, true);
      return;
    }

    // Apply incremental delta: merge changed rows by ref.id, rebuild strictly from order
    const order = ev.order ?? [];
    if (order.length === 0) {
      entry.rows = [];
      entry.seq = ev.seq;
      entry.dataRev = ev.dataRev;
      entry.status = "live";
      entry.justUpdatedAt = Date.now();
      this.emit();
      return;
    }

    const rowById = new Map<string, Row>();
    for (const r of entry.rows) rowById.set(r.ref.id, r);
    const changedIds = new Set<string>();
    for (const r of ev.rows ?? []) {
      rowById.set(r.ref.id, r);
      changedIds.add(r.ref.id);
    }

    const rebuilt: Row[] = [];
    for (const id of order) {
      const found = rowById.get(id);
      if (!found) {
        // Missing row in delta -> auto-refetch authoritative Snapshot
        void this.refetchFullSnapshot(entry, this.generation, true);
        return;
      }
      rebuilt.push(found);
    }

    entry.rows = rebuilt;
    entry.seq = ev.seq;
    entry.dataRev = ev.dataRev;
    entry.status = "live";
    this.triggerFlash(entry, changedIds);
    this.emit();
  }

  private async refetchFullSnapshot(
    entry: ActiveEntry,
    gen: number,
    highlightChanges: boolean,
  ): Promise<void> {
    if (
      entry.refetching ||
      !entry.subscriptionId ||
      entry.status === "revoked" ||
      this.isRevokedTombstone(this.canvasId, entry.widgetId, entry.subscriptionId)
    ) {
      return;
    }
    const subId = entry.subscriptionId;
    entry.refetching = true;
    try {
      const snap = await this.client.snapshot(subId, entry.epoch);
      if (
        this.disposed ||
        this.generation !== gen ||
        this.entries.get(entry.key) !== entry
      ) {
        return;
      }
      if (snap.epoch !== this.epoch) return;
      if (snap.canvasId && snap.canvasId !== this.canvasId) return;
      if (snap.elementId && snap.elementId !== entry.widgetId) return;

      // Never allow an in-flight Snapshot response to resurrect a revoked subscription
      if (
        snap.revoked ||
        (entry.status as QueryLiveStatus) === "revoked" ||
        this.isRevokedTombstone(this.canvasId, entry.widgetId, subId)
      ) {
        this.revokedSubIds.add(subId);
        this.markRevoked(entry);
        return;
      }
      if (snap.seq < entry.seq) {
        return;
      }
      const prevMap = new Map(entry.rows.map((r) => [r.ref.id, r]));
      const nextRows = snap.rows ?? [];
      const changedIds = new Set<string>();
      if (highlightChanges) {
        for (const r of nextRows) {
          const prev = prevMap.get(r.ref.id);
          if (
            !prev ||
            prev.title !== r.title ||
            prev.status !== r.status ||
            prev.ref.revision !== r.ref.revision
          ) {
            changedIds.add(r.ref.id);
          }
        }
      }
      entry.rows = nextRows;
      entry.seq = snap.seq;
      entry.dataRev = snap.dataRev;
      entry.status = "live";
      if (changedIds.size > 0) {
        this.triggerFlash(entry, changedIds);
      }
      this.emit();
    } catch (err) {
      if (
        this.disposed ||
        this.generation !== gen ||
        this.entries.get(entry.key) !== entry
      ) {
        return;
      }
      this.reportDiagnostic("snapshot_refetch_failed", err);
      // Refetch failure -> clear screen to prevent stale data leakage
      this.revokedSubIds.add(subId);
      this.markRevoked(entry);
    } finally {
      entry.refetching = false;
    }
  }

  private triggerFlash(entry: ActiveEntry, changedIds: Set<string>): void {
    entry.changedRowIds = changedIds;
    entry.justUpdatedAt = Date.now();
    if (entry.flashTimer) clearTimeout(entry.flashTimer);
    entry.flashTimer = setTimeout(() => {
      entry.changedRowIds.clear();
      entry.flashTimer = null;
      this.emit();
    }, ROW_FLASH_MS);
  }

  private markRevoked(entry: ActiveEntry): void {
    this.clearTimers(entry);
    if (entry.subscriptionId) {
      this.revokedSubIds.add(entry.subscriptionId);
      this.bySubId.delete(entry.subscriptionId);
    }
    entry.rows = [];
    entry.changedRowIds.clear();
    entry.status = "revoked";
    this.emit();
  }

  private clearTimers(entry: ActiveEntry): void {
    if (entry.flashTimer) {
      clearTimeout(entry.flashTimer);
      entry.flashTimer = null;
    }
    if (entry.renewTimer) {
      clearInterval(entry.renewTimer);
      entry.renewTimer = null;
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.offEvent) {
      this.offEvent();
      this.offEvent = null;
    }
    this.resetSession("", "");
    this.listeners.clear();
  }
}
