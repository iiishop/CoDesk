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
  /** Highest sequence number whose authoritative state is currently rendered. */
  appliedSeq: number;
  /** Highest non-revoked sequence number ever observed for this subscription (including while refetching). */
  highestObservedSeq: number;
  /** Irreversible termination tombstone (revoked, unsubscribed, or session reset). */
  terminated: boolean;
  dataRev: number;
  status: QueryLiveStatus;
  rows: Row[];
  changedRowIds: Set<string>;
  justUpdatedAt: number;
  refetching: boolean;
  refetchHighlight: boolean;
  flashTimer: ReturnType<typeof setTimeout> | null;
  renewTimer: ReturnType<typeof setInterval> | null;
}

const LEASE_RENEW_MS = 90_000;
const ROW_FLASH_MS = 650;

/**
 * Watermark-driven realtime subscription state machine for Tier 1 widgets.
 *
 * Invariants:
 * - Every subscription tracks monotonic `(appliedSeq, highestObservedSeq, terminated)`.
 * - Any non-revoked event/response advances `highestObservedSeq` EVEN while `Subscribe`
 *   or `Snapshot` is in flight; nested deltas (`seq3` arriving during `Snapshot seq2`)
 *   are never dropped — completion immediately chains a single-flight `Snapshot` until
 *   `appliedSeq >= highestObservedSeq` or `terminated`.
 * - Revocation tombstones are strictly scoped to `subscriptionId` so a legal widget
 *   rollback to a new revision (`v3 -> v4`) subscribes cleanly, while any late `Subscribe`
 *   or in-flight `Snapshot` for a revoked `subscriptionId` can never resurrect rows.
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
  private observedBeforeSubscribe = new Map<string, number>();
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
        seq: e.appliedSeq,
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

  private isRevokedSubscription(subscriptionId: string): boolean {
    return Boolean(subscriptionId && this.revokedSubIds.has(subscriptionId));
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
      entry.terminated = true;
      this.clearTimers(entry);
      if (entry.subscriptionId) oldSubIds.push(entry.subscriptionId);
    }
    this.entries.clear();
    this.bySubId.clear();
    this.revokedSubIds.clear();
    this.observedBeforeSubscribe.clear();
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
        entry.terminated = true;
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
      const entry: ActiveEntry = {
        key,
        widgetId: d.widgetId,
        widgetRev: d.widgetRev,
        queryId: d.queryId,
        requestId: createCanvasKey("sub"),
        subscriptionId: "",
        epoch: currentEpoch,
        appliedSeq: 0,
        highestObservedSeq: 0,
        terminated: false,
        dataRev: 0,
        status: "loading",
        rows: [],
        changedRowIds: new Set(),
        justUpdatedAt: 0,
        refetching: false,
        refetchHighlight: false,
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
        !entry.terminated &&
        !this.isRevokedSubscription(entry.subscriptionId)
      ) {
        tasks.push(this.runSnapshotRefetchLoop(entry, gen, false));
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
      if (
        this.disposed ||
        this.generation !== gen ||
        this.entries.get(entry.key) !== entry ||
        entry.terminated
      ) {
        if (snap.subscriptionId) {
          this.safeUnsubscribe(snap.subscriptionId, "unsubscribe_stale_subscribe");
        }
        return;
      }
      if (snap.epoch !== this.epoch) return;
      if (snap.canvasId && snap.canvasId !== this.canvasId) return;
      if (snap.elementId && snap.elementId !== entry.widgetId) return;

      // Guard against early revocation tombstone that arrived before Subscribe resolved
      if (snap.revoked || this.isRevokedSubscription(snap.subscriptionId)) {
        if (snap.subscriptionId) {
          this.revokedSubIds.add(snap.subscriptionId);
          this.observedBeforeSubscribe.delete(snap.subscriptionId);
          this.safeUnsubscribe(snap.subscriptionId, "unsubscribe_after_early_revoke");
        }
        this.markRevoked(entry);
        return;
      }

      const preObserved = this.observedBeforeSubscribe.get(snap.subscriptionId) ?? 0;
      this.observedBeforeSubscribe.delete(snap.subscriptionId);

      entry.subscriptionId = snap.subscriptionId;
      entry.appliedSeq = snap.seq;
      entry.highestObservedSeq = Math.max(entry.highestObservedSeq, snap.seq, preObserved);
      entry.dataRev = snap.dataRev;
      entry.rows = snap.rows ?? [];
      entry.status = "live";
      this.bySubId.set(snap.subscriptionId, entry);
      this.startLeaseRenewal(entry, gen);
      this.emit();

      // Watermark invariant: if any higher seq arrived while Subscribe was in flight, catch up now
      if (!entry.terminated && entry.highestObservedSeq > entry.appliedSeq) {
        void this.runSnapshotRefetchLoop(entry, gen, true);
      }
    } catch (err) {
      if (
        this.disposed ||
        this.generation !== gen ||
        this.entries.get(entry.key) !== entry ||
        entry.terminated
      ) {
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
        entry.terminated ||
        this.isRevokedSubscription(entry.subscriptionId)
      ) {
        this.clearTimers(entry);
        return;
      }
      void this.runSnapshotRefetchLoop(entry, gen, false);
    }, LEASE_RENEW_MS);
  }

  private handleEvent(ev: Snapshot): void {
    if (this.disposed || ev.epoch !== this.epoch) return;
    if (ev.canvasId && ev.canvasId !== this.canvasId) return;

    if (ev.revoked) {
      if (ev.subscriptionId) {
        this.revokedSubIds.add(ev.subscriptionId);
        this.observedBeforeSubscribe.delete(ev.subscriptionId);
      }
      const direct = this.bySubId.get(ev.subscriptionId);
      if (direct) {
        this.markRevoked(direct);
      }
      return;
    }

    if (this.isRevokedSubscription(ev.subscriptionId)) {
      return;
    }

    const entry = this.bySubId.get(ev.subscriptionId);
    if (!entry) {
      // Advance pre-subscribe watermark so initial-packet race never loses deltas
      if (ev.subscriptionId && ev.seq > 0) {
        const prev = this.observedBeforeSubscribe.get(ev.subscriptionId) ?? 0;
        if (ev.seq > prev) {
          this.observedBeforeSubscribe.set(ev.subscriptionId, ev.seq);
        }
      }
      return;
    }
    if (entry.epoch !== this.epoch || entry.terminated) return;
    if (ev.elementId && ev.elementId !== entry.widgetId) return;

    // Always advance highestObservedSeq BEFORE any refetching/gap check so nested deltas are never lost
    if (ev.seq > entry.highestObservedSeq) {
      entry.highestObservedSeq = ev.seq;
    }

    // Duplicate or stale packet already applied -> drop
    if (ev.seq <= entry.appliedSeq) {
      return;
    }

    // If a Snapshot refetch is already in flight, watermark is already advanced; loop will catch up automatically
    if (entry.refetching) {
      entry.refetchHighlight = true;
      return;
    }

    // Sequence gap or initial-packet race -> watermark-driven authoritative Snapshot refetch
    if (entry.appliedSeq === 0 || ev.seq > entry.appliedSeq + 1) {
      void this.runSnapshotRefetchLoop(entry, this.generation, true);
      return;
    }

    // Apply incremental delta: merge changed rows by ref.id, rebuild strictly from order
    const order = ev.order ?? [];
    if (order.length === 0) {
      entry.rows = [];
      entry.appliedSeq = ev.seq;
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
        // Missing row in delta -> authoritative Snapshot refetch
        void this.runSnapshotRefetchLoop(entry, this.generation, true);
        return;
      }
      rebuilt.push(found);
    }

    entry.rows = rebuilt;
    entry.appliedSeq = ev.seq;
    entry.dataRev = ev.dataRev;
    entry.status = "live";
    this.triggerFlash(entry, changedIds);
    this.emit();
  }

  /**
   * Single-flight watermark catch-up loop: keeps issuing serial `Snapshot` calls
   * until `appliedSeq >= highestObservedSeq` or `entry.terminated`.
   */
  private async runSnapshotRefetchLoop(
    entry: ActiveEntry,
    gen: number,
    highlightChanges: boolean,
  ): Promise<void> {
    if (
      !entry.subscriptionId ||
      entry.terminated ||
      this.isRevokedSubscription(entry.subscriptionId)
    ) {
      return;
    }
    if (highlightChanges) {
      entry.refetchHighlight = true;
    }
    if (entry.refetching) {
      return;
    }

    const subId = entry.subscriptionId;
    entry.refetching = true;
    try {
      for (;;) {
        const shouldHighlight = entry.refetchHighlight;
        entry.refetchHighlight = false;
        const observedBeforeCall = entry.highestObservedSeq;
        const appliedBeforeCall = entry.appliedSeq;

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

        // Irreversible termination check: never allow an in-flight Snapshot to resurrect rows
        if (snap.revoked || entry.terminated || this.isRevokedSubscription(subId)) {
          this.revokedSubIds.add(subId);
          this.markRevoked(entry);
          return;
        }

        if (snap.seq > entry.highestObservedSeq) {
          entry.highestObservedSeq = snap.seq;
        }
        if (snap.seq >= entry.appliedSeq) {
          const prevMap = new Map(entry.rows.map((r) => [r.ref.id, r]));
          const nextRows = snap.rows ?? [];
          const changedIds = new Set<string>();
          if (shouldHighlight) {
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
          entry.appliedSeq = snap.seq;
          entry.dataRev = snap.dataRev;
          entry.status = "live";
          if (changedIds.size > 0) {
            this.triggerFlash(entry, changedIds);
          }
          this.emit();
        }

        // Continue serially if a newer seq arrived while this Snapshot was in flight
        // (or if Snapshot made forward progress but still trails highestObservedSeq).
        const newEventArrivedInFlight = entry.highestObservedSeq > observedBeforeCall;
        const madeProgress = entry.appliedSeq > appliedBeforeCall;
        if (
          entry.terminated ||
          entry.appliedSeq >= entry.highestObservedSeq ||
          (!newEventArrivedInFlight && !madeProgress)
        ) {
          break;
        }
      }
    } catch (err) {
      if (
        this.disposed ||
        this.generation !== gen ||
        this.entries.get(entry.key) !== entry ||
        entry.terminated
      ) {
        return;
      }
      this.reportDiagnostic("snapshot_refetch_failed", err);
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
    entry.terminated = true;
    this.clearTimers(entry);
    if (entry.subscriptionId) {
      this.revokedSubIds.add(entry.subscriptionId);
      this.observedBeforeSubscribe.delete(entry.subscriptionId);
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
