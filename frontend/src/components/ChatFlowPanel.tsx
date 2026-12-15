import { labelWorkItemStatus as workStatus } from "../services/workItemContract";
import { useLayoutEffect, useRef, useState } from "react";
import type {
  FlowInput,
  WorkReceipt,
  ModelStatus,
} from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import type { WorkspaceClient } from "../services/workspaceClient";
import { ChatStream, sharingPaused, type StreamView } from "./chatStream";
import { ChatSourcesUsed } from "./ChatSourcesUsed";
import type { SourceDraft } from "./chatSources";

export function useChatStream(
  workspace: WorkspaceClient,
  session: string,
  modelKey: string,
  mutated: () => void,
) {
  const [view, setView] = useState<StreamView>();
  const ref = useRef<ChatStream | undefined>(undefined);
  const notify = useRef(mutated);
  useLayoutEffect(() => {
    notify.current = mutated;
  });
  useLayoutEffect(() => {
    if (!workspace.flow || !session) return;
    const stream = new ChatStream(workspace, workspace.flow, session, setView, () => notify.current());
    ref.current = stream;
    setView(stream.view);
    void stream.read();
    function revoke() {
      stream.revoke();
    }
    window.addEventListener("codesk:access-changed", revoke);
    return () => {
      window.removeEventListener("codesk:access-changed", revoke);
      stream.close();
      ref.current = undefined;
    };
  }, [workspace, session]);
  const prior = useRef(modelKey);
  useLayoutEffect(() => {
    if (prior.current !== modelKey) {
      ref.current?.revoke();
      void ref.current?.read();
    }
    prior.current = modelKey;
  }, [modelKey]);
  return { stream: ref.current, view };
}

export function summary(view: StreamView) {
  const { snapshot, editing, checking, failed, queued, status, running } = view;
  const count = snapshot?.seq ?? 0;
  if (view.rejected) return `第 ${queued[0].seq} 句未保存，请修正`;
  if (queued.length && failed) return "未确认保存，请重试同步";
  if (snapshot?.inputs?.some((i) => i.resolution === "restricted")) return "已保存 · 受限链接待处理";

  if (editing && status) return status;
  if (editing && count) return "正在输入 · 可继续补充";
  if (
    checking ||
    snapshot?.receipts?.some((r) => r.state === "pending" && r.ticket !== view.preview?.ticket)
  )
    return "事项结果待核对";
  if (queued.length || failed) return status;
  if (view.preview) return "事项修改待确认";
  if (running) return `已接收 ${count} 句 · 正在整理`;
  if (Object.keys(view.questions ?? {}).length || snapshot?.tasks?.some((t) => t.state === "clarify"))
    return "有一处需要核对";
  if (Object.keys(view.failures ?? {}).length || view.incomplete?.length)
    return "部分整理未完成，原话已保留";
  if (
    count &&
    !editing &&
    snapshot?.tasks?.some((t) => t.state === "ready" && t.audience === "selected" && !view.results[t.id])
  )
    return `已接收 ${count} 句 · 请核对受众`;
  if (snapshot?.receipts?.length) return "事项回执";
  if (count)
    return Object.keys(view.results).length && !editing ? "草稿就绪" : `已接收 ${count} 句 · 待处理`;
  return status;
}

function Correction({
  input,
  restricted = false,
  busy,
  save,
}: {
  input: FlowInput;
  restricted?: boolean;
  busy?: boolean;
  save: (text: string) => void;
}) {
  const [value, setValue] = useState(restricted ? "" : input.text);
  const bytes = new TextEncoder().encode(value.trim()).length;
  return (
    <>
      <label>
        {restricted ? "补充纠正" : "修正"}第 {input.seq} 句
        <textarea
          className="cd-flow-correction"
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
      </label>
      {bytes > 4096 && <span role="alert">最多 4096 字节，请缩短</span>}
      <button
        className="cd-chat-action"
        disabled={busy || !bytes || bytes > 4096}
        onClick={() => save(value.trim())}
      >
        {restricted ? "保存纠正" : "按原顺序保存"}
      </button>
    </>
  );
}

function receiptText(r: WorkReceipt) {
  if (r.state === "accepted") return workStatus(r.before) + " → 已标记完成";
  if (r.state === "stopped") return "已拦截，事项未修改";
  return "回执待核对";
}

type Props = {
  explain: () => void;
  batch: (id: string) => void;
  open: (id: string) => void;
  stream: ChatStream;
  view: StreamView;
  workspace: WorkspaceClient;
  model?: ModelStatus;
  sources: SourceDraft;
  exclude: React.ComponentProps<typeof ChatSourcesUsed>["exclude"];
};

export function ChatFlowPanel({
  explain,
  batch,
  open,
  stream,
  view,
  workspace,
  model,
  sources,
  exclude,
}: Props) {
  const { snapshot, queued, running, editing, catalog, results, preview, checking } = view;
  const restricted = snapshot?.inputs?.find((i) => i.resolution === "restricted");
  const active = view.activeReceipt;
  const hasTaskIssue = !!Object.keys(view.failures ?? {}).length || !!view.incomplete?.length;
  const originalButton = useRef<HTMLButtonElement>(null);
  const reviewOriginals = (
    <button
      className="cd-chat-action"
      onClick={() => {
        setOriginals(true);
        originalButton.current?.focus();
      }}
    >
      查看保留的原话
    </button>
  );
  const history = snapshot?.receipts?.filter((r) => r.ticket !== active?.ticket);
  const ready = !restricted && !editing && !running && !queued.length && !snapshot?.paused;
  const [note, setNote] = useState("");
  const [originals, setOriginals] = useState(false);
  const currentNote = snapshot?.tasks?.find((t) => t.id + "_" + t.revision === note)?.note;
  const count = (snapshot?.inputs?.length ?? 0) + queued.length;
  const anchor = useRef<{ key: string; scroll: number } | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const card = useRef<HTMLElement>(null);
  const returnButton = useRef<HTMLButtonElement>(null);
  const follow = useRef(false);
  useLayoutEffect(() => {
    card.current?.querySelector("[data-pending]")?.scrollIntoView?.({ block: "center" });
  }, []);
  const showNote = ready && !!currentNote && !preview && !checking;
  useLayoutEffect(() => {
    if (showNote) {
      returnButton.current?.focus();
      const body = returnButton.current?.closest(".cd-dock-chat-body");
      if (body) body.scrollTop = 0;
    } else if (anchor.current) {
      const { key, scroll } = anchor.current;
      anchor.current = null;
      const body = panel.current?.closest(".cd-dock-chat-body");
      const button = Array.from(body?.querySelectorAll<HTMLButtonElement>("[data-note]") ?? []).find(
        (b) => b.dataset.note === key,
      );
      if (button && body) {
        body.scrollTop = scroll;
        button.focus({ preventScroll: true });
      }
    }
  }, [showNote]);
  useLayoutEffect(() => {
    if (!follow.current || !card.current) return;
    if (document.activeElement !== document.body && !card.current.contains(document.activeElement)) {
      follow.current = false;
      return;
    }
    const button = card.current.querySelector("button");
    (button ?? card.current).focus({ preventScroll: true });
    card.current.scrollIntoView?.({ block: "nearest" });
    if (!checking) follow.current = false;
  }, [active?.ticket, active?.state, checking, preview]);
  if (showNote)
    return (
      <section
        className="cd-dock-chat-card"
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            setNote("");
          }
        }}
      >
        <strong>本人备注 · 仅自己可见</strong>
        <div className="cd-dock-chat-text">{currentNote}</div>
        <button className="cd-chat-action" ref={returnButton} onClick={() => setNote("")}>
          返回当前稿
        </button>
      </section>
    );
  return (
    <>
      <div ref={panel} className="cd-flow-line" role="status">
        {running || queued.length ? summary(view) : view.status}
        {running && view.current && (
          <span> · {snapshot?.tasks?.find((t) => t.id === view.current)?.question}</span>
        )}
        {running && (
          <button className="cd-chat-action" onClick={() => stream.stop()}>
            {view.current ? "停止本项查询" : "停止整理"}
          </button>
        )}
        {(checking && !active) || (view.failed && !snapshot) ? (
          <button className="cd-chat-action" onClick={() => void stream.read()}>
            核对回执
          </button>
        ) : (
          view.failed &&
          (!hasTaskIssue || !!queued.length || snapshot?.paused || !catalog) &&
          !checking &&
          (!restricted || !!queued.length) &&
          !view.rejected &&
          (!editing || !!queued.length) && (
            <button className="cd-chat-action" onClick={() => void stream.drain(model, sources)}>
              {queued.length ? "重试同步" : "继续整理"}
            </button>
          )
        )}
      </div>
      {view.rejected && queued[0] && (
        <section className="cd-dock-chat-card">
          <strong>第 {queued[0].seq} 句未保存，后句已保留</strong>
          <Correction
            key={queued[0].id}
            input={queued[0]}
            save={(text) => stream.correctHead(queued[0].id, text, model, sources)}
          />
        </section>
      )}
      {restricted && !queued.length && (
        <section className="cd-dock-chat-card">
          <strong>第 {restricted.seq} 句已保存，受限链接不能交给模型</strong>
          <span>原话保留。排除链接后，同句其他内容和保密要求仍然有效。</span>
          <button
            className="cd-chat-action"
            disabled={view.resolving || editing}
            onClick={() => void stream.resolve(restricted, "exclude", "", model, sources)}
          >
            仅排除链接
          </button>
          <Correction
            restricted
            key={restricted.id}
            input={restricted}
            busy={view.resolving || editing}
            save={(text) => void stream.resolve(restricted, "correct", text, model, sources)}
          />
        </section>
      )}
      {snapshot?.tasks?.map((task) => {
        const shared = task.audience === "selected";
        const result = results[task.id];
        if (!ready) return null;
        if (task.state === "stopped") return <div key={task.id}>已停止 · {task.question}</div>;
        const question = task.state === "clarify" ? task.question : view.questions?.[task.id];
        if (question)
          return (
            <section key={task.id} className="cd-dock-chat-card">
              <strong>请核对 · 原话已保留</strong>
              {task.state !== "clarify" && <span>任务要求 · {task.question}</span>}
              <span>{question}</span>
              {reviewOriginals}
              <button className="cd-chat-action" onClick={explain}>
                补充说明
              </button>
            </section>
          );
        if (task.state !== "ready") return null;
        if (shared && sharingPaused(snapshot))
          return (
            <section key={task.id} className="cd-dock-chat-card">
              <strong>受众选择已暂停</strong>
              <span>已保留任务 · {task.question}</span>
              <span>请先补充说明，明确哪些内容可以共享。</span>
            </section>
          );
        const failure = view.failures?.[task.id];
        const interrupted = view.incomplete?.includes(task.id);
        if (!result && (failure || interrupted || !shared))
          return (
            <section key={task.id} className="cd-dock-chat-card">
              <strong>{interrupted ? "已停止查询" : failure ? "本项未完成" : "本项待处理"}</strong>
              <span>已保留任务 · {task.question}</span>
              {failure?.selection && <span>上次选择 · {failure.selection.label}</span>}
              {failure && <span>{failure.message}</span>}
              {reviewOriginals}
              {(!shared || failure?.selection) && (
                <button
                  className="cd-chat-action"
                  onClick={() =>
                    void stream.process(model, sources, { task: task.id, selection: failure?.selection })
                  }
                >
                  {shared ? "重新核验并生成" : failure ? "重试本项" : "继续本项"}
                </button>
              )}
              <button className="cd-chat-action" onClick={explain}>
                补充说明
              </button>
            </section>
          );
        const target = result?.audienceTarget;
        const label =
          target?.selector.kind === "person"
            ? "个人预览"
            : target?.selector.kind === "team"
              ? "部门预览"
              : "指定受众";
        const choices =
          shared &&
          catalog?.identitiesList.map((item) => {
            const ids = item.selector.kind === "person" ? [item.selector.id] : (item.memberIds ?? []);
            return (
              <button
                key={item.key}
                className="cd-chat-action"
                disabled={!ids.length || ids.some((id) => !catalog.names.has(id))}
                onClick={() =>
                  void stream.process(model, sources, {
                    task: task.id,
                    selection: { key: item.key, label: item.label, ids },
                  })
                }
              >
                {item.label} · {ids.length} 人
              </button>
            );
          });
        return (
          <section className="cd-flow-line" key={task.id}>
            {result ? (
              <article className="cd-dock-chat-card" aria-label={shared ? label : "本人稿"}>
                <strong>
                  {shared ? label + " · 未发送" : "仅本人"} · 第 {task.revision} 版
                </strong>
                {shared && (
                  <span>
                    {target?.label} · {result.audience.length} 人
                  </span>
                )}

                <div className="cd-dock-chat-text">{result.text}</div>
                {result.incomplete && <span>仅使用了部分资料</span>}
                {result.batch && (
                  <button className="cd-chat-action" onClick={() => batch(result.batch!)}>
                    核对建议
                  </button>
                )}
                {result.saved === false && <span>当前稿未保存，请保留副本</span>}
                <ChatSourcesUsed workspace={workspace} trace={result.trace} exclude={exclude} />

                {shared && catalog && (
                  <details>
                    <summary>更换受众</summary>
                    {choices}
                  </details>
                )}
              </article>
            ) : (
              catalog && (
                <div className="cd-dock-chat-card">
                  <strong>请核对共同可见的受众</strong>
                  <span>任务要求 · {task.question}</span>
                  {choices}
                </div>
              )
            )}
            {task.note && (
              <button
                className="cd-chat-action"
                data-note={task.id + "_" + task.revision}
                onClick={(e) => {
                  const key = task.id + "_" + task.revision;
                  anchor.current = {
                    key,
                    scroll: e.currentTarget.closest(".cd-dock-chat-body")?.scrollTop ?? 0,
                  };
                  setNote(key);
                }}
              >
                查看本人备注
              </button>
            )}
          </section>
        );
      })}
      {snapshot &&
        !!snapshot.seq &&
        !restricted &&
        !view.questions &&
        !view.failed &&
        !running &&
        !editing &&
        !queued.length &&
        (!catalog || snapshot.paused) && (
          <button className="cd-chat-action" onClick={() => void stream.process(model, sources)}>
            继续整理
          </button>
        )}
      {ready &&
        !!snapshot?.seq &&
        !checking &&
        !preview &&
        !snapshot.receipts?.some((r) => r.state === "pending") && (
          <details
            className="cd-flow-line"
            onToggle={(event) => {
              if (event.currentTarget.open) void stream.list();
            }}
          >
            <summary>核对待办事项</summary>
            {view.items?.map((item) => (
              <button
                key={item.ref.id}
                className="cd-chat-action"
                onClick={() => {
                  follow.current = true;
                  void stream.preview(item.ref);
                }}
              >
                预览完成「{item.title}」
              </button>
            ))}
            {!view.items?.length && <span>暂无可选事项</span>}
          </details>
        )}
      {active && (
        <section className="cd-dock-chat-card" aria-label="本次事项" tabIndex={-1} ref={card}>
          {preview && ready ? (
            <>
              <strong>将「{preview.title}」标记完成</strong>
              <span>{workStatus(preview.before)} → 已完成 · 仅修改这条事项</span>
              <button
                className="cd-btn cd-btn--primary"
                onClick={() => {
                  follow.current = true;
                  void stream.confirm();
                }}
              >
                确认标记完成
              </button>
              <button
                className="cd-btn"
                onClick={() => {
                  stream.edit();
                  void stream.resume();
                }}
              >
                取消修改
              </button>
            </>
          ) : (
            <>
              <strong>本次 · 「{active.title}」标记完成</strong>
              <span role="status">{receiptText(active)}</span>
              {active.at > 0 && <small>{new Date(active.at * 1000).toLocaleString()}</small>}
              {active.state === "accepted" && (
                <button className="cd-chat-action" onClick={() => open(active.target.id)}>
                  打开事项
                </button>
              )}
              {active.state === "pending" && (
                <button
                  data-pending
                  className="cd-chat-action"
                  onClick={() => {
                    follow.current = true;
                    void stream.read();
                  }}
                >
                  核对回执
                </button>
              )}
            </>
          )}
        </section>
      )}
      {!!history?.length && (
        <details className="cd-flow-line">
          <summary>历史回执 · {history.length} 条</summary>
          {history
            .slice()
            .reverse()
            .map((row) => (
              <p key={row.ticket}>
                {new Date(row.at * 1000).toLocaleString()} · {row.title} · {receiptText(row)}
                {row.state === "accepted" && (
                  <button className="cd-chat-action" onClick={() => open(row.target.id)}>
                    打开事项
                  </button>
                )}
              </p>
            ))}
        </details>
      )}
      {!!count && (
        <div className="cd-flow-line">
          <button
            ref={originalButton}
            className="cd-chat-action"
            aria-expanded={originals}
            onClick={() => setOriginals(!originals)}
          >
            我的原话 · {count} 句
          </button>
          {originals && (
            <>
              {snapshot?.inputs?.map((input) => (
                <p key={input.id}>
                  {input.seq} · 已接收　{input.text}
                  {input.resolution === "excluded" && " · 已排除链接"}
                  {input.resolution === "corrected" && " · 已纠正：" + input.correction}
                </p>
              ))}
              {queued.map((input) => (
                <p key={input.id}>
                  {input.seq} · 待保存　{input.text}
                </p>
              ))}
            </>
          )}
        </div>
      )}
    </>
  );
}
