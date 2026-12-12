import {
  createCanvasKey,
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

type Listener = (snap: WidgetLiveSnapshot) => void;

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
 * - Validates `epoch` and `subscriptionId` on every incoming event.
 * - Drops duplicate/stale `seq <= current.seq`.
 * - Auto-refetches full `Snapshot` on sequence gap (`seq > current.seq + 1`),
 *   missing row in `order`, or initial-packet race; clears screen if refetch fails.
 * - Immediately clears & destroys on `revoked: true`.
 * - Renews 2-minute leases via `Snapshot` every 90s and calls `Unsubscribe` on dispose.
 */
export class WidgetLiveManager {
  private readonly client: CanvasClient;
  private canvasId = "";
  private epoch = "";
  private generation = 0;
  private entries = new Map<string, ActiveEntry>();
  private bySubId = new Map<string, ActiveEntry>();
  private listeners = new Set<Listener>();
  private offEvent: (() => void) | null = null;
  private disposed = false;

  constructor(client: CanvasClient) {
    this.client = client;
    this.offEvent = this.client.onWidgetEvent((ev) => {
      this.handleEvent(ev);
    });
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

  /**
   * Immediately clears all existing rows and subscriptions when switching board/epoch.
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
    this.canvasId = canvasId;
    this.epoch = epoch;
    this.emit();

    for (const id of oldSubIds) {
      void this.client.unsubscribe(id).catch(() => undefined);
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
          void this.client.unsubscribe(entry.subscriptionId).catch(() => undefined);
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
        status: "loading",
        rows: [],
        changedRowIds: new Set(),
        justUpdatedAt: 0,
        refetching: false,
        flashTimer: null,
        renewTimer: null,
      };
      this.entries.set(key, entry);
      changed = true;
      void this.startSubscription(entry, currentCanvas, currentEpoch, gen);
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
        entry.status !== "revoked"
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
          void this.client.unsubscribe(snap.subscriptionId).catch(() => undefined);
        }
        return;
      }
      if (snap.epoch !== this.epoch) return;
      if (snap.revoked) {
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
    } catch {
      if (this.disposed || this.generation !== gen || this.entries.get(entry.key) !== entry) {
        return;
      }
      entry.rows = [];
      entry.status = "revoked";
      this.emit();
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
        entry.status === "revoked"
      ) {
        this.clearTimers(entry);
        return;
      }
      void this.refetchFullSnapshot(entry, gen, false);
    }, LEASE_RENEW_MS);
  }

  private handleEvent(ev: Snapshot): void {
    if (this.disposed || ev.epoch !== this.epoch) return;
    const entry = this.bySubId.get(ev.subscriptionId);
    if (!entry || entry.epoch !== this.epoch) return;

    if (ev.revoked) {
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
    if (entry.refetching || !entry.subscriptionId) return;
    entry.refetching = true;
    try {
      const snap = await this.client.snapshot(entry.subscriptionId, entry.epoch);
      if (
        this.disposed ||
        this.generation !== gen ||
        this.entries.get(entry.key) !== entry
      ) {
        return;
      }
      if (snap.epoch !== this.epoch) return;
      if (snap.revoked) {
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
    } catch {
      if (
        this.disposed ||
        this.generation !== gen ||
        this.entries.get(entry.key) !== entry
      ) {
        return;
      }
      // Refetch failure -> clear screen to prevent stale data leakage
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
