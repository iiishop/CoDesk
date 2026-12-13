import { readBatch } from "../components/captureSession";
import { useState, useEffect } from "react";
import { AccessEntry } from "../access/AccessEntry";
import { catalog, aiText, refKey } from "../access/catalog";
import { useOperation } from "../access/useOperation";
import { AssignmentCard } from "./AssignmentCard";
import type { Props, Ref, Batch } from "./model";

type Permission = {
  ref: Ref;
  label: string;
  model: string;
  channel: string;
  version: string;
  allowed: boolean;
};
export function ChatAssignment({
  session,
  task,
  messageId,
  body,
  stamp,
  refreshTick,
  ...props
}: Props & {
  session: string;
  task: string;
  messageId: string;
  body: string;
  stamp: string;
  refreshTick?: number;
}) {
  const { workspace } = props;
  const [batch, setBatch] = useState<Batch>();
  const [sourceId, setSourceId] = useState("");
  const [permission, setPermission] = useState<Permission>();
  const [error, setError] = useState("");
  const [revision, reload] = useState(0);
  const { run, busy } = useOperation();
  async function existing() {
    const list = await workspace.batchesByTask(task);
    if (!list.length) return;
    for (const summary of list) {
      const found = await readBatch(workspace, summary.batchId);
      if (
        found.assignmentSource?.messageId === messageId &&
        found.assignmentSource.task === task &&
        found.assignmentSource.body === body
      )
        return found;
    }
    throw Error();
  }
  useEffect(() => {
    let live = true;
    async function read() {
      const found = await existing();
      if (!live) return;
      setBatch(found);
      setError("");
      setPermission(undefined);
      if (found) return;
      const [at, zone] = stamp.split(" ");
      if (!at || !zone || !session) throw Error();
      const ref = await workspace.recordAssignment(
        session,
        messageId,
        at,
        zone,
      );
      const data = catalog(await workspace.disclosure.AccessCatalog());
      const key = refKey(ref),
        binding = data.bindings.get(key);
      if (ref.kind !== "conversation_message" || !data.labels.has(key))
        throw Error();
      if (live) setSourceId(ref.id);
      if (live)
        setPermission({
          ref,
          label: aiText(data, binding),
          model: data.model,
          channel: data.channel,
          version: data.draft.version,
          allowed:
            !!data.channel &&
            (binding?.ai === "local" ||
              !!(
                binding?.ai === "models" &&
                binding.models?.includes(data.channel)
              )),
        });
    }
    read().catch(() => {
      if (live) {
        setBatch(undefined);
        setPermission(undefined);
        setError("无法核对来源或权限，已停止处理。");
      }
    });
    return () => {
      live = false;
    };
  }, [workspace, session, task, messageId, body, stamp, refreshTick, revision]);
  function suggest(p: Permission) {
    void run(
      "正在整理…",
      async (signal) => {
        const prior = await existing();
        if (prior) return prior;
        const current = catalog(await workspace.disclosure.AccessCatalog());
        if (
          signal.aborted ||
          current.draft.version !== p.version ||
          current.channel !== p.channel ||
          !current.labels.has(refKey(p.ref))
        )
          throw Error();
        const result = await workspace.suggestAssignment({
          version: p.version,
          channel: p.channel,
          confirmed: true,
          audience: [],
          refs: [p.ref],
        });
        const fresh = await readBatch(workspace, result.batchId);
        if (
          fresh.assignmentSource?.messageId !== messageId ||
          fresh.assignmentSource.task !== task ||
          fresh.assignmentSource.body !== body
        )
          throw Error();
        return fresh;
      },
      (value) => {
        setBatch(value);
        props.onMutated();
      },
      () => {
        setPermission(undefined);
        setError("未能确认结果。请重新核对批次和处理许可。");
      },
    );
  }
  if (batch)
    return <AssignmentCard {...props} batch={batch} onRead={setBatch} dock />;
  return (
    <article className="assignment cd-dock-chat-card">
      <strong>交办原话 · 已保存在本地</strong>
      <p>{body}</p>
      {error && <p role="alert">{error}</p>}
      {permission && (
        <>
          <div>
            AI 处理 · {permission.label}　当前模型 ·{" "}
            {permission.model || "未配置"}
          </div>
          <p>
            只处理这条原话，不带入其他对话或档案。请先在知悉范围中核对处理许可。
          </p>
        </>
      )}
      {sourceId && <AccessEntry
        api={workspace.disclosure}
        focusId={sourceId}
        onClose={() => reload(n => n + 1)}
      />}
      <div className="as-actions">
        <button disabled={!!busy} onClick={() => reload((n) => n + 1)}>
          重新核对
        </button>
        {permission?.allowed && (
          <button
            disabled={!!busy}
            className="primary"
            onClick={() => suggest(permission)}
          >
            {busy || "确认仅处理这条原话"}
          </button>
        )}
      </div>
    </article>
  );
}
