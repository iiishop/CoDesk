import { labelWorkItemStatus as workStatus } from "../services/workItemContract";
import { useLayoutEffect, useRef, useState } from "react";
import type { ModelStatus } from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import type { WorkspaceClient } from "../services/workspaceClient";
import { ChatStream, type StreamView } from "./chatStream";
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
  if (queued.length && failed) return "未确认保存，请重试同步";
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
  if (snapshot?.tasks?.some((t) => t.state === "clarify")) return "有一处需要核对";
  if (snapshot?.receipts?.length) return "事项回执";
  if (
    count &&
    !editing &&
    snapshot?.tasks?.some((t) => t.state === "ready" && t.audience === "selected" && !view.results[t.id])
  )
    return `已接收 ${count} 句 · 请核对受众`;
  if (count)
    return Object.keys(view.results).length && !editing ? "草稿就绪" : `已接收 ${count} 句 · 待处理`;
  return status;
}

type Props = {
  batch: (id: string) => void;
  open: (id: string) => void;
  stream: ChatStream;
  view: StreamView;
  workspace: WorkspaceClient;
  model?: ModelStatus;
  sources: SourceDraft;
  exclude: React.ComponentProps<typeof ChatSourcesUsed>["exclude"];
};

export function ChatFlowPanel({ batch, open, stream, view, workspace, model, sources, exclude }: Props) {
  const { snapshot, queued, running, editing, catalog, results, preview, checking } = view;
  const ready = !editing && !running && !queued.length && !snapshot?.paused;
  const [note, setNote] = useState("");
  const [originals, setOriginals] = useState(false);
  const currentNote = snapshot?.tasks?.find((t) => t.id + "_" + t.revision === note)?.note;
  const count = (snapshot?.inputs?.length ?? 0) + queued.length;
  if (ready && currentNote && !preview && !checking)
    return (
      <section className="cd-dock-chat-card">
        <strong>本人备注 · 仅自己可见</strong>
        <div className="cd-dock-chat-text">{currentNote}</div>
        <button className="cd-chat-action" onClick={() => setNote("")}>
          返回当前稿
        </button>
      </section>
    );
  return (
    <>
      <div className="cd-flow-line" role="status">
        {running || queued.length ? summary(view) : view.status}
        {running && view.current && (
          <span> · {snapshot?.tasks?.find((t) => t.id === view.current)?.question}</span>
        )}
        {running && (
          <button className="cd-chat-action" onClick={() => stream.stop()}>
            {view.current ? "停止本项查询" : "停止整理"}
          </button>
        )}
        {checking || (view.failed && !snapshot) ? (
          <button className="cd-chat-action" onClick={() => void stream.read()}>
            核对回执
          </button>
        ) : (
          view.failed &&
          (!editing || !!queued.length) && (
            <button className="cd-chat-action" onClick={() => void stream.drain(model, sources)}>
              {queued.length ? "重试同步" : "继续整理"}
            </button>
          )
        )}
      </div>
      {snapshot?.receipts?.map((receipt) =>
        receipt.ticket === preview?.ticket ? null : (
          <div key={receipt.ticket} className="cd-flow-line">
            {receipt.title} ·{" "}
            {receipt.state === "accepted"
              ? workStatus(receipt.before) + " → 已标记完成"
              : receipt.state === "stopped"
                ? "已拦截，事项未修改"
                : "回执待核对"}
            {receipt.at > 0 && <small> · {new Date(receipt.at * 1000).toLocaleString()}</small>}
            {receipt.state === "accepted" && (
              <button className="cd-chat-action" onClick={() => open(receipt.target.id)}>
                打开事项
              </button>
            )}
            {receipt.state === "pending" && !checking && (
              <button className="cd-chat-action" onClick={() => void stream.read()}>
                核对回执
              </button>
            )}
          </div>
        ),
      )}
      {snapshot?.tasks?.map((task) => {
        const shared = task.audience === "selected";
        const result = results[task.id];
        if (!ready) return null;
        if (view.incomplete?.includes(task.id))
          return <div key={task.id}>已停止查询，结果不完整 · {task.question}</div>;
        if (task.state === "stopped") return <div key={task.id}>已停止 · {task.question}</div>;
        if (task.state === "clarify") return <div key={task.id}>请核对 · {task.question}</div>;
        if (task.state !== "ready") return null;
        return (
          <section className="cd-flow-line" key={task.id}>
            <article className="cd-dock-chat-card" aria-label={shared ? "部门预览" : "本人稿"}>
              <strong>
                {shared ? "部门预览 · 未发送" : "仅本人"} · 第 {task.revision} 版
              </strong>
              {shared && result && (
                <span>{result.audience.map((id) => catalog?.names.get(id)).join("、")}</span>
              )}
              {result ? (
                <>
                  <div className="cd-dock-chat-text">{result.text}</div>
                  {result.incomplete && <span>仅使用了部分资料</span>}
                  {result.batch && (
                    <button className="cd-chat-action" onClick={() => batch(result.batch!)}>
                      核对建议
                    </button>
                  )}
                  {result.saved === false && <span>当前稿未保存，请保留副本</span>}
                  <ChatSourcesUsed workspace={workspace} trace={result.trace} exclude={exclude} />
                </>
              ) : (
                <div>{shared ? "核对受众后生成共同可见的内容" : task.question}</div>
              )}
              {shared && !result && catalog && (
                <div>
                  <div>请核对共同可见的受众</div>
                  {catalog.identitiesList.map((item) => {
                    const ids =
                      item.selector.kind === "person" ? [item.selector.id] : (item.memberIds ?? []);
                    return (
                      <button
                        key={item.key}
                        className="cd-chat-action"
                        disabled={!ids.length || ids.some((id) => !catalog.names.has(id))}
                        onClick={() =>
                          void stream.process(model, sources, { task: task.id, key: item.key, ids })
                        }
                      >
                        {item.label} · {ids.length} 人
                      </button>
                    );
                  })}
                </div>
              )}
            </article>
            {task.note && (
              <button className="cd-chat-action" onClick={() => setNote(task.id + "_" + task.revision)}>
                查看本人备注
              </button>
            )}
          </section>
        );
      })}
      {snapshot &&
        !!snapshot.seq &&
        !view.failed &&
        !running &&
        !editing &&
        !queued.length &&
        (!catalog ||
          snapshot.paused ||
          snapshot.tasks?.some(
            (t) => t.state === "ready" && t.audience === "private" && !results[t.id],
          )) && (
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
                onClick={() => void stream.preview(item.ref)}
              >
                预览完成「{item.title}」
              </button>
            ))}
            {!view.items?.length && <span>暂无可选事项</span>}
          </details>
        )}
      {preview && ready && (
        <div className="cd-dock-chat-card">
          <strong>将「{preview.title}」标记完成</strong>
          <span>{workStatus(preview.before)} → 已完成 · 仅修改这条事项</span>
          <button className="cd-btn cd-btn--primary" onClick={() => void stream.confirm()}>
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
        </div>
      )}
      {!!count && (
        <div className="cd-flow-line">
          <button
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
