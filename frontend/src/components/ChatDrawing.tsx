import { TemporaryDiagram } from "./TemporaryDiagram";
import { chatFocus } from "../canvas/chatFocus";
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ChatApproval,
  ChatPreview,
  ChatReceipt,
  ChatRecovery,
  Element as DrawingElement,
} from "../../bindings/github.com/iiishop/CoDesk/internal/canvas/models";
import type { CanvasClient } from "../services/canvasClient";
import {
  createOperationId,
  errorMessage,
  type WorkspaceClient,
} from "../services/workspaceClient";
import { catalog, refKey } from "../access/catalog";
import { openLayer, dismissOnEscape } from "./overlay";

export type DrawingState = {
  receipt?: ChatReceipt;
  unknown?: boolean;
  changed?: boolean;
  undone?: boolean;
};
type Props = {
  temporary?: boolean;
  restored?: boolean;
  client: CanvasClient;
  workspace: WorkspaceClient;
  task: string;
  proposalNote?: string;
  state?: DrawingState;
  update: (s: DrawingState) => void;
  open: (id: string, focus: string, revision: number) => void;
};
type Plan = {
  data: ChatPreview;
  labels: string[];
  endpoints: Map<string, string>;
};
function elementLabel(e: DrawingElement) {
  return [e.label || e.kind, e.role].filter(Boolean).join(" · ");
}

function describe(e: DrawingElement, names: Map<string, string>) {
  if (e.edge)
    return (
      "连线 " +
      [e.edge.from, e.edge.to]
        .map((end) => names.get(end.nodeId ?? "") || end.nodeId || "端点")
        .join(" → ")
    );
  return elementLabel(e) + " (" + e.bounds.x + ", " + e.bounds.y + ")";
}
export function ChatDrawing({
  temporary,
  restored,
  client,
  workspace,
  task,
  proposalNote,
  state,
  update,
  open,
}: Props) {
  const [expanded, setExpanded] = useState(!temporary);
  const [plan, setPlan] = useState<Plan>();
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(!!restored && !state);
  const seq = useRef(0);
  const lock = useRef(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const locateButton = useRef<HTMLButtonElement>(null);
  const focusAfterWrite = useRef(false);
  useEffect(() => {
    if (!busy && state?.receipt && focusAfterWrite.current) {
      focusAfterWrite.current = false;
      locateButton.current?.focus();
    }
  }, [busy, state?.receipt]);
  const previewLayer = useCallback((panel: HTMLDivElement | null) => {
    if (panel) return openLayer(panel, undefined, trigger.current);
  }, []);
  const ticket = useRef("");
  const target = useRef("");
  const receipt = state?.receipt;
  function discard() {
    seq.current++;
    if (ticket.current)
      void client.discardChatCanvas(ticket.current).catch(() => {});
    ticket.current = "";
  }
  function close() {
    if (lock.current) return;
    discard();
    setPlan(undefined);
    setBusy(false);
    if (temporary) setExpanded(false);
  }
  useEffect(() => {
    const revoke = () => {
      discard();
      setPlan(undefined);
      setBusy(false);
      setNote("许可已变更，请重新核对。");
    };
    window.addEventListener("codesk:access-changed", revoke);
    return () => {
      window.removeEventListener("codesk:access-changed", revoke);
      discard();
    };
  }, [client, task]);
  useEffect(() => {
    if (!plan?.data.approval.token) return;
    const timer = setTimeout(() => {
      close();
      setNote("改动预览已过期，请重新核对。");
    }, 300000);
    return () => clearTimeout(timer);
  }, [plan]);
  function restore(result: ChatRecovery) {
    if (
      !result.canvasId ||
      result.committedRevision < 1 ||
      result.revision < result.committedRevision ||
      !["committed", "undone", "changed"].includes(result.state)
    )
      throw Error();
    focusAfterWrite.current = result.state !== "changed";
    update({
      receipt: {
        canvasId: result.canvasId,
        revision: result.revision,
        focus: result.focusIds?.[0] ?? "",
      },
      undone: result.state === "undone",
      changed: result.state === "changed",
    });
  }

  async function recover() {
    const n = ++seq.current;
    setBusy(true);
    setNote("");
    try {
      const result = await client.chatCanvasReceipt(task);
      if (seq.current !== n) return;
      if (result) restore(result);
      else if (state?.unknown) setNote("尚未查到写入回执，请稍后再核对。");
    } catch {
      if (seq.current !== n) return;
      update({ unknown: true });
      setNote("无法核对写入结果，请检查权限后再核对。");
    } finally {
      if (seq.current === n) setBusy(false);
    }
  }

  useEffect(() => {
    if (restored && !state) void recover();
  }, [client, task, restored]);

  async function preview(id = "") {
    if (lock.current || busy || state?.unknown) return;
    discard();
    const n = seq.current;
    setPlan(undefined);
    setBusy(true);
    setNote("");
    try {
      const data = await client.previewChatCanvas(task, id);
      if (seq.current !== n) {
        if (data.approval.token)
          await client.discardChatCanvas(data.approval.token);
        return;
      }
      if (data.receipt) {
        restore(data.receipt);
        return;
      }
      ticket.current = data.approval.token;
      const { approval, command } = data;
      if (
        temporary &&
        (command.action !== "create" ||
          data.choices?.length ||
          command.remove?.length)
      )
        throw Error("restricted");
      if (
        !data.choices?.length &&
        (!approval.token ||
          approval.task !== task ||
          !command.canvasId ||
          approval.canvasId !== command.canvasId ||
          approval.baseRevision !== command.baseRevision ||
          (id && command.canvasId !== id))
      )
        throw Error("clarification_required");
      const endpoints = new Map<string, string>();
      if (
        !data.choices?.length &&
        command.action !== "create" &&
        [...(data.before ?? []), ...(command.put ?? [])].some(
          (e) => e.edge || e.parentId,
        )
      ) {
        // The diff can omit unchanged nodes at either end of a line.
        const board = await client.get(command.canvasId);
        if (
          board.canvas.id !== command.canvasId ||
          board.canvas.revision !== command.baseRevision
        )
          throw Error("stale_revision");
        for (const e of board.elements ?? []) {
          if (e.label) endpoints.set(e.id, e.label);
        }
      }
      const labels: string[] = [];
      if (data.sources?.length) {
        const choices = catalog(await workspace.disclosure.AccessCatalog());
        for (const r of data.sources)
          labels.push(choices.labels.get(refKey(r)) ?? "已核验片段");
      }
      if (seq.current === n) {
        target.current = id;
        setPlan({ data, labels, endpoints });
      }
    } catch (e) {
      if (n === seq.current) {
        setNote(
          errorMessage(e).includes("clarification_required")
            ? "请说明目标画布和图内标题，不会自动修改板名。"
            : "无法核对画布、来源或版本。请检查许可和目标后重试。",
        );
        discard();
        setBusy(false);
      }
    } finally {
      if (seq.current === n) setBusy(false);
    }
  }
  useEffect(() => {
    if (temporary && !state?.receipt && !state?.unknown) void preview();
  }, [temporary, task]);
  async function confirm(a: ChatApproval) {
    if (!a.token || a.task !== task || lock.current) return;
    lock.current = true;
    setBusy(true);
    setNote("");
    ticket.current = "";
    const n = seq.current;
    update({ unknown: true });
    try {
      const result = await client.confirmChatCanvas(a);
      if (n !== seq.current) return;
      if (
        result.canvasId !== a.canvasId ||
        result.revision !== a.baseRevision + 1
      )
        throw Error();
      focusAfterWrite.current = true;
      update({ receipt: result });
    } catch (e) {
      if (n !== seq.current) return;
      if (
        /revision_conflict|stale_revision|restricted|invalid_canvas_input/.test(
          errorMessage(e),
        )
      ) {
        update({});
        setNote("权限、目标或版本已变更。请重新预览并确认。");
      } else setNote("写入结果未知。请核对原任务，不要重新创建。");
    } finally {
      lock.current = false;
      setBusy(false);
      setPlan(undefined);
    }
  }
  async function locate(action?: "undo" | "redo") {
    if (!receipt || lock.current) return;
    lock.current = true;
    setBusy(true);
    setNote("");
    const n = seq.current;
    try {
      const board = await client.get(receipt.canvasId);
      if (seq.current !== n) return;
      const { ids } = await chatFocus(client, { ...receipt, task }, board);
      if (seq.current !== n) return;
      if (!action) {
        const focus = ids.includes(receipt.focus) ? receipt.focus : "";
        open(receipt.canvasId, focus, receipt.revision);
        return;
      }
      if (!(action === "undo" ? board.canUndo : board.canRedo)) throw Error();
      const revision = await client.apply({
        opId: createOperationId("op"),
        canvasId: receipt.canvasId,
        action,
        baseRevision: receipt.revision,
      });
      if (revision !== receipt.revision + 1) throw Error();
      update({
        receipt: { ...receipt, revision },
        undone: action === "undo",
      });
    } catch {
      setNote("画布已变化或当前不可用，请在画布中核对最新版本。");
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  const data = plan?.data;
  const cmd = data?.command;
  const before = new Map(data?.before?.map((e) => [e.id, e]));
  const names = new Map(plan?.endpoints);
  for (const e of [...before.values(), ...(cmd?.put ?? [])])
    names.set(e.id, e.label || e.id);
  return (
    <div>
      {note && <div role="status">{note}</div>}
      {!receipt && !note && (
        <p role="status">
          {state?.unknown
            ? busy
              ? "正在核对写入结果…"
              : "请核对写入结果。"
            : temporary
              ? "临时预览不会修改正式画布。"
              : proposalNote || "历史画布建议，写入状态待核对。"}
        </p>
      )}
      {receipt && state?.changed ? (
        <div role="status">
          画布已有后续改动 · v{receipt.revision}，请在画布中查看最新内容。
        </div>
      ) : receipt ? (
        <>
          <div role="status">
            {state?.undone ? "已撤销元素改动" : "画布已更新"} · v
            {receipt.revision}
          </div>
          <button
            disabled={busy}
            className="cd-chat-action"
            ref={locateButton}
            onClick={() => void locate()}
          >
            打开并定位
          </button>
          <button
            disabled={busy}
            className="cd-chat-action"
            onClick={() => void locate(state?.undone ? "redo" : "undo")}
          >
            {state?.undone ? "重做" : "撤销元素"}
          </button>
        </>
      ) : state?.unknown ? (
        <button
          className="cd-chat-action"
          disabled={busy}
          onClick={() => void recover()}
        >
          核对写入结果
        </button>
      ) : (
        <button
          className="cd-chat-action"
          disabled={busy}
          ref={trigger}
          onClick={() => {
            setExpanded(true);
            if (!plan) void preview(target.current);
          }}
        >
          {busy ? "正在核对…" : temporary ? "查看临时画布" : "预览画布改动"}
        </button>
      )}
      {temporary && plan && cmd && !expanded && (
        <TemporaryDiagram elements={cmd.put ?? []} />
      )}
      {expanded && plan && data && cmd && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="画布改动"
          ref={previewLayer}
          className="cd-dock-sheet cd-chat-consent cd-plan"
          onKeyDown={dismissOnEscape(close)}
        >
          <div className="cd-dock-sheet-head">
            <strong tabIndex={-1}>
              {temporary ? "保存到正式画布" : "确认画布改动"}
            </strong>
          </div>
          <div className="cd-dock-sheet-body">
            {data.choices?.length ? (
              <>
                <div>有同名画布，请选择目标。</div>
                {data.choices.map((c) => (
                  <button key={c.id} onClick={() => void preview(c.id)}>
                    {c.title} · {c.id} · v{c.revision}
                  </button>
                ))}
              </>
            ) : (
              <>
                <div>
                  {cmd.action === "create" ? "新建" : "编辑"}《
                  {cmd.title || data.previousTitle}》 · {cmd.canvasId} · v
                  {cmd.baseRevision}
                </div>
                {temporary && <TemporaryDiagram elements={cmd.put ?? []} />}
                {[...new Set(cmd.put?.map((e) => e.parentId))].map((id) => {
                  if (!id || !names.has(id)) return null;
                  const members = cmd.put
                    ?.filter((e) => e.parentId === id && e.kind === "shape")
                    .map(elementLabel);
                  return members?.length ? (
                    <p key={id}>
                      {names.get(id)}：{members.join("、")}
                    </p>
                  ) : null;
                })}
                <div>依据：{plan.labels.join("、") || "本次原话"}</div>
                {!!cmd.remove?.length && (
                  <div>将删除 {cmd.remove.length} 个元素</div>
                )}
                {cmd.put?.map((e) => {
                  const old = before.get(e.id);
                  return (
                    <div key={e.id} className="cd-plan-question">
                      {old ? "修改 " + describe(old, names) + " → " : "新增 "}
                      {describe(e, names)}
                    </div>
                  );
                })}
                {cmd.remove?.map((id) => (
                  <div key={id} className="cd-plan-problem">
                    删除{" "}
                    {before.has(id) ? describe(before.get(id)!, names) : id}
                  </div>
                ))}
              </>
            )}
          </div>
          <div className="cd-dock-sheet-foot">
            <button className="cd-btn" disabled={busy} onClick={close}>
              取消
            </button>
            <button
              disabled={busy || !!data.choices?.length || !data.approval.token}
              className="cd-btn cd-btn--primary"
              onClick={() => void confirm(data.approval)}
            >
              {cmd.remove?.length &&
              !cmd.put?.length &&
              cmd.remove.every((id) => before.get(id)?.kind === "edge")
                ? "确认删线"
                : "确认写入画布"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
