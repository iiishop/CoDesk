import {
  useEffect,
  useState,
  useRef,
  useLayoutEffect,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import type {
  AssignmentChange as Change,
  AssignmentDetail as Detail,
} from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import { labelWorkItemStatus } from "../services/workItemContract";
import { useOperation } from "../access/useOperation";
import { createOperationId } from "../services/workspaceClient";
import {
  type Profiles,
  type Props,
  type Row,
  type AssignmentWait,
  type Ref,
} from "./model";

export const fields: Record<string, string> = {
  progress: "记录进展",
  partial: "部分回复",
  reply: "结束等待",
  wait: "新增等待",
  due: "事项截止",
  owner: "负责人",
  deliverable: "交付物",
  executed: "执行结束",
  completed: "业务完成",
  delivered: "已交付",
  reported: "已汇报",
  accepted: "验收通过",
  decision: "待决策",
};
export function Dialog({
  children,
  close,
  busy = false,
  label,
}: {
  children: ReactNode;
  close: () => void;
  busy?: boolean;
  label: string;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  return createPortal(
    <dialog
      aria-label={label}
      className="assignment as-dialog"
      ref={dialog}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) close();
      }}
    >
      {children}
    </dialog>,
    document.body,
  );
}
function previousValue(change: Change) {
  if (!change.before) return "尚无记录";
  if (change.kind === "completed") return labelWorkItemStatus(change.before);
  if (change.kind !== "partial" && change.kind !== "reply")
    return change.before;
  const states: Record<string, string> = {
    waiting: "等待回复",
    partial: "部分收到",
    replied: "已回复",
  };
  return change.before.replace(
    / · (waiting|partial|replied)$/,
    (_, state: string) => " · " + states[state],
  );
}
export function Difference({ change: c }: { change: Change }) {
  return (
    <>
      <div className="as-diff">
        <strong>{fields[c.kind] ?? c.kind}</strong>
        <div>
          <small>当前值</small>
          <span>{previousValue(c)}</span>
        </div>
        <div>
          <small>建议值</small>
          <span>{c.value || "待确认"}</span>
          {c.recipient && <p>对象 · {c.recipient}</p>}
          {c.expected && <p>预计回复 · {c.expected}</p>}
        </div>
      </div>
      {c.kind === "partial" && (
        <p>
          原等待保留，仍缺内容单独跟进。具体时刻以原话为准，请求补充不产生承诺。
        </p>
      )}
      {c.kind === "due" && <p>改期不影响等待期限。</p>}
    </>
  );
}
function Inputs({
  change: c,
  update,
  waits,
  manual = false,
}: {
  change: Change;
  update: (patch: Partial<Change>) => void;
  waits: AssignmentWait[] | null;
  manual?: boolean;
}) {
  const waiting = c.kind === "partial" || c.kind === "reply";
  const label: Record<string, string> = {
    partial: "仍缺内容",
    reply: "回复内容",
    wait: "等待内容",
    owner: "新负责人",
    due: "新截止日期",
    deliverable: "交付物",
  };
  return (
    <>
      {waiting && (
        <label>
          对应等待
          <select
            required
            value={c.waitIndex}
            onChange={(e) => update({ waitIndex: Number(e.target.value) })}
          >
            {waits?.map((w, i) => (
              <option key={i} value={i} disabled={w.status === "replied"}>
                {i + 1} · {w.person.name} · {w.body}
              </option>
            ))}
            {!waits?.length && !manual && (
              <option value={c.waitIndex}>第 {c.waitIndex + 1} 条等待</option>
            )}
          </select>
        </label>
      )}
      {manual && c.kind === "wait" && (
        <label>
          等待对象
          <input
            required
            value={c.recipient ?? ""}
            onChange={(e) => update({ recipient: e.target.value })}
          />
        </label>
      )}
      <label>
        {label[c.kind] ?? "变更说明"}
        <input
          type={c.kind === "due" ? "date" : "text"}
          required
          value={c.value}
          onChange={(e) => update({ value: e.target.value })}
        />
      </label>
      {(c.kind === "partial" || c.kind === "wait") && (
        <label>
          预计回复日期（可留空）
          <input
            type="date"
            value={c.expected}
            onChange={(e) => update({ expected: e.target.value })}
          />
        </label>
      )}
    </>
  );
}
export function ChangeEditor({
  workspace,
  profiles,
  row,
  busy,
  close,
  save,
}: {
  workspace: Props["workspace"];
  profiles: Profiles;
  row: Row;
  busy: boolean;
  close: () => void;
  save: (row: Row) => void;
}) {
  const [change, set] = useState(row.change!);
  const [waits, load] = useState<AssignmentWait[] | null>();
  const target = change.target;
  const waiting = change.kind === "partial" || change.kind === "reply";
  useEffect(() => {
    if (!waiting || !target) return;
    let live = true;
    workspace.assignmentDetails().then(
      (details) => {
        const d = details.find(
          (d) =>
            d.row.kind !== "check" &&
            d.work.id === target.id &&
            d.work.revision === target.revision,
        );
        if (live) load(d?.row.waits ?? null);
      },
      () => {
        if (live) load(null);
      },
    );
    return () => {
      live = false;
    };
  }, [workspace, waiting, target]);
  const [owner, choose] = useState(
    row.roles?.find((r) => r.role === "owner" && r.name === change.value)
      ?.entity,
  );
  const candidates =
    row.roles
      ?.filter((r) => r.role === "owner" && r.name === change.value)
      .flatMap((r) => r.candidates ?? []) ?? [];
  return (
    <Dialog label="编辑变更" busy={busy} close={close}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const moved = change.waitIndex !== row.change!.waitIndex;
          const next = { ...row, change, selected: !moved && row.selected };
          if (change.kind === "owner")
            next.roles = [
              ...(row.roles ?? []).filter((r) => r.role !== "owner"),
              {
                name: change.value,
                role: "owner",
                entity: owner ?? null,
                candidates,
              },
            ];
          save(next);
        }}
      >
        <fieldset disabled={busy}>
          <h3>{fields[change.kind]}</h3>
          <p>{row.quote}</p>
          <Inputs
            change={change}
            update={(patch) => {
              set({ ...change, ...patch });
              if (patch.value !== undefined) choose(null);
            }}
            waits={waits ?? null}
          />
          {waiting &&
            !waits?.length &&
            (waits === undefined ? (
              <p role="status">正在核对等待记录…</p>
            ) : (
              <p role="alert">无法核对等待，请返回并重新核对事项。</p>
            ))}
          {change.kind === "owner" && !!candidates.length && (
            <label>
              核对同名负责人
              <select
                required
                value={owner?.id ?? ""}
                onChange={(e) =>
                  choose(candidates.find((c) => c.id === e.target.value))
                }
              >
                <option value="">选择档案</option>
                {candidates.map((c) => (
                  <option key={c.id} value={c.id}>
                    {profiles.get(c.id)?.revision === c.revision
                      ? profiles.get(c.id)?.label
                      : change.value}{" "}
                    · {c.id}
                  </option>
                ))}
              </select>
            </label>
          )}
          <div className="as-actions">
            <button type="button" onClick={close}>
              取消
            </button>
            <button
              disabled={
                waiting &&
                (!waits?.[change.waitIndex] ||
                  waits[change.waitIndex].status === "replied")
              }
              className="primary"
            >
              保存建议
            </button>
          </div>
        </fieldset>
      </form>
    </Dialog>
  );
}
function blank(target: Ref, kind: string, waitIndex: number): Change {
  return {
    target,
    kind,
    value: "",
    before: "",
    waitIndex: kind === "partial" || kind === "reply" ? waitIndex : 0,
    expected: "",
    recipient: "",
  };
}
export function Followup({
  detail,
  workspace,
  onNavigate,
  onMutated,
}: { detail: Detail } & Pick<Props, "workspace" | "onNavigate"> &
  Partial<Pick<Props, "onMutated">>) {
  const [change, set] = useState<Change>();
  const last = useRef<{ request: string; id: string } | null>(null);
  const [evidence, write] = useState("");
  const [error, warn] = useState("");
  const { busy, run } = useOperation();
  const first =
    detail.row.waits?.findIndex((w) => w.status !== "replied") ?? -1;
  function close() {
    last.current = null;
    set(undefined);
    write("");
    warn("");
  }
  return (
    <>
      <button onClick={() => set(blank(detail.work, "progress", first))}>
        记录跟进
      </button>
      {change && (
        <Dialog label="记录跟进" busy={!!busy} close={close}>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (
                !change.value.trim() ||
                !evidence.trim() ||
                (change.kind === "wait" && !change.recipient?.trim())
              )
                return warn("请补充变更内容和依据。");
              const request = JSON.stringify([change, evidence.trim()]);
              if (last.current?.request !== request)
                last.current = { request, id: createOperationId("assignment") };
              const operationId = last.current.id;
              void run(
                "proposal",
                () =>
                  workspace.proposeChange(operationId, change, evidence.trim()),
                (b) => {
                  last.current = null;
                  close();
                  onMutated?.();
                  onNavigate("workspace", {
                    params: { tab: "batches", batch: b.batchId },
                  });
                },
                () => warn("提案未确认，请先在待审批中核对并刷新事项。"),
              );
            }}
          >
            <fieldset disabled={!!busy}>
              <h3>记录跟进</h3>
              <p>
                {detail.row.title} · 版本 {detail.work.revision}
              </p>
              <label>
                变更字段
                <select
                  value={change.kind}
                  onChange={(e) =>
                    set(blank(detail.work, e.target.value, first))
                  }
                >
                  {Object.entries(fields).map(([key, name]) => (
                    <option
                      key={key}
                      value={key}
                      disabled={first < 0 && ["partial", "reply"].includes(key)}
                    >
                      {name}
                    </option>
                  ))}
                </select>
              </label>
              <Inputs
                manual
                change={change}
                update={(patch) => set({ ...change, ...patch })}
                waits={detail.row.waits}
              />
              <label>
                依据
                <input
                  required
                  value={evidence}
                  onChange={(e) => write(e.target.value)}
                />
              </label>
              <p>仅生成待审建议。交付、汇报和验收分别记录，不自动发送。</p>
              {error && <p role="alert">{error}</p>}
              <div className="as-actions">
                <button type="button" onClick={close}>
                  取消
                </button>
                <button className="primary">生成待审建议</button>
              </div>
            </fieldset>
          </form>
        </Dialog>
      )}
    </>
  );
}
