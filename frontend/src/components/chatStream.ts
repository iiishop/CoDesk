import type {
  FlowState as Flow,
  FlowTask,
  FlowInput,
  WorkReceipt,
  ChatRequest,
  ModelStatus,
  Ref,
} from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import { catalog, type Catalog } from "../access/catalog";
import type { ChatFlowClient } from "../services/chatFlow";
import { createOperationId, type WorkspaceClient } from "../services/workspaceClient";
import { currentPermission, nextLookup, sameAudience, verifyPlan } from "./chatLookup";
import { usedSources, type Trace } from "./ChatSourcesUsed";
import type { SourceDraft } from "./chatSources";

// Display history is already filtered by Go for the active model and sources.
// Keep only run metadata here. Never persist source excerpts, tickets or notes.
function resultKey(task: FlowTask) {
  return `flow_${task.id}_${task.revision}_`;
}
type Result = {
  batch?: string;
  incomplete?: boolean;
  saved?: boolean;
  text: string;
  trace: Trace[];
  audience: string[];
  revision: number;
};
export type StreamView = {
  snapshot?: Flow;
  queued: FlowInput[];
  results: Record<string, Result>;
  status: string;
  failed?: boolean;
  editing?: boolean;
  catalog?: Catalog;
  preview?: WorkReceipt;
  checking?: string;
  items?: Awaited<ReturnType<WorkspaceClient["listWorkItems"]>>;
  running?: boolean;
  current?: string;
  incomplete?: string[];
};

// Only local acknowledgements are serialized. A model call or an uncertain
// write must never stand between a new edit and PauseChat.
export class ChatStream {
  view: StreamView = { queued: [], results: {}, status: "" };
  private version = 0;
  private edits = 0;
  private sequence = 0;
  private draining = false;
  private queuedSources?: SourceDraft;
  private closed = false;
  private pause?: Promise<boolean>;
  private run = "";
  private release?: () => void;
  private operation = 0;
  private access = 0;
  private reading = false;
  private pendingPause = "";

  constructor(
    private workspace: WorkspaceClient,
    private api: ChatFlowClient,
    readonly session: string,
    private publish: (view: StreamView) => void,
    private mutated: () => void,
  ) {}

  private update(patch: Partial<StreamView>) {
    if (this.closed) return;
    this.view = { ...this.view, ...patch };
    this.publish(this.view);
  }

  private invalidate() {
    this.release?.();
    this.version++;
    this.operation++;
    if (this.run) void this.workspace.cancelChat(this.run).catch(() => {});
    this.run = "";
  }

  revoke() {
    this.access++;
    this.invalidate();
    this.update({
      snapshot: undefined,
      results: {},
      catalog: undefined,
      preview: undefined,
      items: undefined,
      running: false,
      failed: true,
      status: "权限或模型已变化，请重新核对",
    });
  }

  close() {
    this.closed = true;
    this.invalidate();
  }

  private accept(state: Flow) {
    if (state.sessionId !== this.session) throw Error();
    const prior = this.view.snapshot;
    if (prior && (state.epoch < prior.epoch || state.seq < prior.seq)) return;
    this.sequence = Math.max(this.sequence, state.seq);
    const results = { ...this.view.results };
    for (const id of Object.keys(results)) {
      if (
        !state.tasks?.some(
          (t) => t.id === id && t.state === "ready" && results[id].revision === t.revision,
        )
      )
        delete results[id];
    }
    this.update({ snapshot: state, results });
  }

  private async restore(state: Flow, version: number) {
    if (!state.seq || state.paused || !state.tasks?.length) return;
    const history = await this.workspace.getChatHistory();
    if (history.sessionId !== this.session || this.closed || version !== this.version) return;
    const access = catalog(await this.workspace.disclosure.AccessCatalog());
    if (this.closed || version !== this.version) return;
    const results: Record<string, Result> = {};
    const rows = history.messages?.slice().reverse();
    for (const task of state.tasks) {
      if (task.state !== "ready") continue;
      const row = rows?.find((m) => m.sender === "assistant" && m.id.startsWith(resultKey(task)));
      if (!row?.scopeLabel || !row.text) continue;
      try {
        const [channel, policy, audience] = JSON.parse(row.scopeLabel);
        if (
          access.channel !== channel ||
          access.draft.version !== policy ||
          !Array.isArray(audience) ||
          audience.some((id) => !access.names.has(id)) ||
          task.audience !== (audience.length ? "selected" : "private")
        )
          continue;
        results[task.id] = { text: row.text, audience, revision: task.revision, trace: [], saved: true };
      } catch {
        continue;
      }
    }
    this.update({ results, catalog: access });
  }

  async read() {
    if (this.reading || this.closed) return;
    this.reading = true;
    const version = this.version;
    const op = ++this.operation;
    try {
      const state = await this.api.ChatFlow(this.session);
      if (op !== this.operation || version !== this.version) return;
      const startup = !this.view.snapshot;
      this.accept(state);
      const ticket = this.view.checking;
      const found = state.receipts?.find((r) => r.ticket === ticket);
      if (ticket && found?.state !== "accepted" && found?.state !== "stopped") throw Error();
      if (found?.state === "accepted") this.mutated();
      this.update({
        checking: undefined,
        failed: this.view.queued.length > 0,
        status: this.view.queued.length ? "未确认保存，请重试同步" : "",
      });
      if (startup)
        await this.restore(state, version).catch(() => {
          if (version === this.version) this.update({ failed: true, status: "请核对来源后继续整理" });
        });
    } catch {
      if (op === this.operation) this.update({ status: "回执待核对，未重新提交", failed: true });
    } finally {
      this.reading = false;
    }
  }

  edit() {
    this.edits++;
    if (this.closed || this.view.editing) return;
    this.invalidate();
    this.update({
      editing: true,
      current: undefined,
      checking: this.view.checking ?? this.view.preview?.ticket,
      preview: undefined,
      items: undefined,
      running: false,
      status: this.view.checking
        ? "正在请求暂停，结果待核对"
        : this.view.preview
          ? "正在输入 · 旧确认已失效"
          : "",
    });
    const version = this.version;
    const id = (this.pendingPause = createOperationId("pause"));
    this.pause = this.api
      .PauseChat(this.session, id)
      .then((state) => {
        if (this.pendingPause === id) this.pendingPause = "";
        if (version === this.version) {
          this.accept(state);
          const found = state.receipts?.find((r) => r.ticket === this.view.checking);
          if (found?.state === "accepted") this.mutated();
          if (found?.state === "accepted" || found?.state === "stopped")
            this.update({ checking: undefined, status: "" });
        }
        return true;
      })
      .catch(() => {
        if (version === this.version)
          this.update({ failed: true, status: "暂停未确认，之前的操作可能已生效" });
        return false;
      });
  }

  async resume() {
    if (!this.view.editing || this.closed) return;
    const version = this.version;
    const edits = this.edits;
    await this.pause;
    if (edits !== this.edits) return;
    const state = this.view.snapshot;
    if (!state || this.closed || version !== this.version) return;
    if (this.pendingPause) {
      this.update({ editing: false, failed: true, status: "暂停未确认，请重新核对" });
      return;
    }
    this.invalidate();
    const current = this.version;
    this.update({ editing: false, status: "正在重新核对" });
    try {
      const next = await this.api.ResumeChat(this.session, state.epoch);
      if (this.closed || current !== this.version) return;
      this.accept(next);
      this.update({ status: "", failed: false });
    } catch {
      if (current === this.version) this.update({ status: "暂停状态待核对", failed: true });
    }
  }

  submit(text: string, model: ModelStatus | undefined, sources: SourceDraft) {
    this.invalidate();
    const input = { id: createOperationId("flow_input"), seq: ++this.sequence, text };
    this.update({
      current: undefined,
      queued: [...this.view.queued, input],
      editing: false,
      preview: undefined,
      items: undefined,
      running: false,
      status: "正在保存原话",
    });
    void this.drain(model, sources);
  }

  async drain(model: ModelStatus | undefined, sources: SourceDraft) {
    if (this.closed) return;
    // The last submission owns the restrictions for this batch, including
    // submissions accepted while we were awaiting a local acknowledgement.
    this.queuedSources = sources;
    if (this.draining) return;
    this.draining = true;
    const access = this.access;
    try {
      while (this.view.queued.length && !this.closed) {
        const input = this.view.queued[0];
        await this.pause;
        if (this.closed || access !== this.access) return;
        if (this.pendingPause) {
          const id = this.pendingPause;
          const paused = await this.api.PauseChat(this.session, id);
          if (this.closed || access !== this.access) return;
          if (this.pendingPause === id) this.pendingPause = "";
          this.accept(paused);
        }
        const state = await this.api.SubmitChatInput(this.session, input.id, input.seq, input.text);
        if (this.closed || access !== this.access) return;
        if (
          state.seq < input.seq ||
          !state.inputs?.some((i) => i.seq === input.seq && i.id === input.id && i.text === input.text)
        )
          throw Error();
        this.accept(state);
        this.update({
          queued: this.view.queued.slice(1),
          failed: false,
          status: this.view.editing ? "已接收，待处理" : "正在保存原话",
        });
      }
    } catch {
      this.update({ failed: true, status: "未确认保存，请重试同步" });
      return;
    } finally {
      this.draining = false;
    }
    if (this.view.editing || this.closed) return;
    const latest = this.queuedSources;
    this.queuedSources = undefined;
    const version = this.version;
    if (this.view.checking) await this.read();
    if (version === this.version) void this.process(model, latest);
  }

  stop() {
    if (this.view.current) {
      this.release?.();
      if (this.run) void this.workspace.cancelChat(this.run).catch(() => {});
      this.update({
        current: undefined,
        incomplete: [...(this.view.incomplete ?? []), this.view.current],
      });
      return;
    }
    this.invalidate();
    this.update({ running: false, failed: true, status: "已停止等待，原话已保留" });
  }

  async process(
    model: ModelStatus | undefined,
    sources: SourceDraft,
    selected?: { task: string; key: string; ids: string[] },
  ) {
    const initial = this.view.snapshot;
    if (
      !initial ||
      !initial.seq ||
      this.closed ||
      this.view.running ||
      this.view.editing ||
      this.view.queued.length
    )
      return;
    if (!model || !model.hasKey || model.state !== "ready") {
      this.update({ status: "原话已保存在本机，模型可用后继续", failed: true });
      return;
    }
    const version = ++this.version;
    const live = () => version === this.version && !this.closed;
    this.update({
      running: true,
      current: undefined,
      incomplete: [],
      failed: false,
      status: "已接收，正在整理",
    });
    try {
      const access = catalog(await this.workspace.disclosure.AccessCatalog());
      if (!live()) return;
      if (!access.channel) throw Error();
      if (selected) {
        const entry = access.identitiesList.find((i) => i.key === selected.key);
        const current = entry?.selector.kind === "person" ? [entry.selector.id] : entry?.memberIds;
        if (!selected.ids.length || !sameAudience(current, selected.ids)) throw Error();
      }
      let state = selected
        ? initial
        : await this.api.DecideChatInput(
            this.session,
            initial.seq,
            initial.epoch,
            access.channel,
            access.draft.version,
          );
      if (!live()) return;
      if (state.sessionId !== this.session || state.seq !== initial.seq || state.epoch !== initial.epoch)
        throw Error();
      // With no undecided input, DecideChatInput leaves a previous edit fence in place.
      if (!selected && state.paused && initial.paused) {
        state = await this.api.ResumeChat(this.session, state.epoch);
        if (!live()) return;
      }
      if (state.paused || state.seq !== initial.seq) throw Error();
      this.accept(state);
      const results = this.view.results;
      this.update({ catalog: access });
      let interrupted = false;
      for (const task of state.tasks ?? []) {
        if (task.state !== "ready" || (selected && task.id !== selected.task)) continue;
        if (!selected && (results[task.id] || task.audience !== "private")) continue;
        const audience = selected?.ids ?? [];
        if (
          task.audience !== (audience.length ? "selected" : "private") ||
          audience.some((id) => !access.names.has(id))
        )
          throw Error();
        this.update({ current: task.id });
        const active = () => live() && this.view.current === task.id;
        try {
          const stopped = new Promise<undefined>((resolve) => {
            this.release = () => resolve(undefined);
          });
          const result = await Promise.race([
            stopped,
            this.generate(task, state, access, model, sources, audience, active),
          ]);
          if (!live()) return;
          if (active() && result) this.update({ results: { ...this.view.results, [task.id]: result } });
        } catch {
          if (!live()) return;
          interrupted = true;
        } finally {
          if (live()) this.release = undefined;
        }
      }
      if (interrupted || this.view.incomplete?.length)
        this.update({ status: "部分整理未完成，原话已保留", failed: true });
      else this.update({ status: "" });
    } catch {
      if (live())
        this.update({
          status: navigator.onLine ? "原话已保留，请核对模型、来源和权限后继续" : "离线 · 仅本机待同步",
          failed: true,
        });
    } finally {
      if (live()) {
        this.run = "";
        this.update({ running: false, current: undefined });
      }
    }
  }

  private async generate(
    task: FlowTask,
    state: Flow,
    access: Catalog,
    model: ModelStatus,
    sources: SourceDraft,
    audience: string[],
    live: () => boolean,
  ): Promise<Result | undefined> {
    let request: ChatRequest = {
      task: createOperationId("chat"),
      sessionId: this.session,
      scope: "private",
      confirmed: false,
      model: model.model,
      baseUrl: model.baseUrl,
      channel: access.channel,
      version: access.draft.version,
      flowEpoch: state.epoch,
      flowTask: task.id,
      flowRevision: task.revision,
      question: task.question,
      excluded: sources.excluded,
      sources: sources.checked,
      manualOnly: sources.manualOnly,
      ...(audience.length ? { audience } : sources.manualOnly ? {} : { includeHistory: true }),
    };
    const trace: Trace[] = [];
    while (live()) {
      this.run = request.task;
      await currentPermission(this.workspace, request);
      if (!live()) return;
      const plan = await this.workspace.planChat(request);
      if (!live()) return;
      verifyPlan(request, plan);
      if (plan.parts?.some((part) => !part.trim())) throw Error();
      await currentPermission(this.workspace, request);
      if (!live()) return;
      trace.push(usedSources(plan));
      const answer = await this.workspace.chat({ ...plan.request, confirmed: true });
      if (!live()) return;
      if (answer.lookup) {
        if (request.manualOnly || answer.batch || answer.assignment || answer.canvas || answer.temporary) throw Error();
        request = nextLookup(plan.request, sources.checked);
        continue;
      }
      await currentPermission(this.workspace, request);
      if (!live()) return;
      const result = {
        text: answer.text,
        trace,
        audience,
        revision: task.revision,
        batch: answer.batch?.batchId,
        incomplete: answer.truncated,
      };

      if (answer.batch) this.mutated();
      if (answer.temporary || !answer.text) return result;
      const scopeLabel = JSON.stringify([access.channel, access.draft.version, audience]);
      try {
        await this.workspace.appendChatMessage(this.session, {
          id: resultKey(task) + request.task,
          task: request.task,
          sender: "assistant",
          text: answer.text,
          scopeLabel,
        });
        return { ...result, saved: true };
      } catch {
        return { ...result, saved: false };
      }
    }
  }

  async list() {
    const op = ++this.operation;
    try {
      const items = await this.workspace.listWorkItems();
      if (op === this.operation)
        this.update({ items: items.filter((w) => !["done", "cancelled"].includes(w.status)) });
    } catch {
      if (op === this.operation) this.update({ status: "无法读取事项" });
    }
  }

  async preview(target: Ref) {
    const state = this.view.snapshot;
    if (
      !state ||
      this.view.editing ||
      this.view.checking ||
      state.paused ||
      state.receipts?.some((row) => row.state === "pending")
    )
      return;
    const op = ++this.operation;
    this.update({ preview: undefined, items: undefined });
    try {
      const preview = await this.api.PreviewChatWork(this.session, state.epoch, target);
      if (op !== this.operation) return;
      if (
        preview.state !== "pending" ||
        !preview.ticket ||
        preview.target.id !== target.id ||
        preview.target.revision !== target.revision
      )
        throw Error();
      this.update({ preview });
    } catch {
      if (op === this.operation) this.update({ status: "事项已变化，请重新核对" });
    }
  }

  async confirm() {
    const preview = this.view.preview;
    if (!preview || this.view.editing || this.view.checking || this.closed) return;
    const op = ++this.operation;
    this.update({ checking: preview.ticket, preview: undefined, status: "正在核对回执" });
    try {
      const receipt = await this.api.ConfirmChatWork(this.session, preview.ticket, true);
      if (op !== this.operation) return;
      if (receipt.ticket !== preview.ticket || receipt.state === "pending") throw Error();
    } catch {
      if (op !== this.operation) return;
    }
    await this.read();
  }
}
