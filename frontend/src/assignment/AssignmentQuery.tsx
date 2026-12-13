import { useEffect, useState } from "react";
import type { AssignmentDetail } from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import { Dialog, fields } from "./Followup";
import { type Props, dateLabel } from "./model";
import { labelWorkItemStatus } from "../services/workItemContract";

const filters: Record<string, string> = {
  mine: "我的事项",
  assigned: "他人交办",
  waiting: "等待回复",
  promises: "我的承诺",
  report: "待汇报",
  decision: "待决策",
  near: "临近截止",
};
export function AssignmentFilter({
  value,
  select,
}: {
  value: string;
  select: (key: string) => void;
}) {
  return (
    <select
      className="cd-select cd-wi-status-filter"
      aria-label="交办筛选"
      value={value}
      onChange={(e) => select(e.target.value)}
    >
      <option value="">全部交办条件</option>
      {Object.entries(filters).map(([k, name]) => (
        <option key={k} value={k}>
          {name}
        </option>
      ))}
    </select>
  );
}
export function useAssignments(
  workspace: Props["workspace"],
  query: string | undefined,
  tick = 0,
) {
  const day = new Date().toLocaleDateString("sv-SE");
  const [attempt, retry] = useState(0);
  const [snapshot, set] = useState<{
    workspace: Props["workspace"];
    query: string;
    day: string;
    tick: number;
    attempt: number;
    rows?: AssignmentDetail[];
  }>();
  useEffect(() => {
    if (query === undefined) return;
    let live = true;
    const key = { workspace, query, day, tick, attempt };
    workspace.queryAssignments(query, day).then(
      (rows) => {
        if (live) set({ ...key, rows });
      },
      () => {
        if (live) set(key);
      },
    );
    return () => {
      live = false;
    };
  }, [workspace, query, day, tick, attempt]);
  const current =
    snapshot?.workspace === workspace &&
    snapshot.query === query &&
    snapshot.day === day &&
    snapshot.tick === tick &&
    snapshot.attempt === attempt
      ? snapshot
      : undefined;
  return {
    rows: current?.rows,
    notice:
      query === undefined || current?.rows ? null : current ? (
        <p role="alert">
          交办查询暂不可用。
          <button onClick={() => retry((x) => x + 1)}>重试</button>
        </p>
      ) : (
        <p role="status">正在核对交办记录…</p>
      ),
  };
}
export function Status({ detail: d }: { detail: AssignmentDetail }) {
  return (
    <p>
      {[
        d.status && labelWorkItemStatus(d.status),
        ...(d.flags ?? []).map((k) => filters[k] || fields[k]),
      ]
        .filter(Boolean)
        .join(" · ")}
    </p>
  );
}
function Results({
  workspace,
  onNavigate,
  query,
  tick,
  close,
}: { query: string; tick?: number; close: () => void } & Pick<
  Props,
  "workspace" | "onNavigate"
>) {
  const { rows, notice } = useAssignments(workspace, query, tick);
  return (
    <Dialog label="交办查询" close={close}>
      <div className="as-head">
        <h3>交办查询 · 仅本人</h3>
        <button onClick={close}>关闭</button>
      </div>
      <p>{query}</p>
      {notice}
      {rows?.length === 0 && <p>没有符合条件的可见事项。</p>}
      {rows?.map((d) => (
        <section key={d.work.id} className="as-source">
          <button
            onClick={() => {
              close();
              onNavigate("workitems", { params: { item: d.work.id } });
            }}
          >
            {d.row.title}
          </button>
          <Status detail={d} />
          <p>截止 · {dateLabel(d.row.due)}</p>
          {d.row.waits
            ?.filter((w) => w.status !== "replied")
            .map((w, i) => (
              <p key={i}>
                等{w.person.name}回复 · {w.body} · {dateLabel(w.expected)}
              </p>
            ))}
          <details>
            <summary>查看来源</summary>
            {d.source.body}
            {d.history?.map((event) => (
              <p key={event.batchId + ":" + event.revision}>
                {event.reverted ? "已撤销 · " : ""}
                {fields[event.change.kind]} · {event.source.body}
              </p>
            ))}
            <button
              onClick={() => {
                close();
                onNavigate("workspace", {
                  params: { tab: "batches", batch: d.batchId },
                });
              }}
            >
              查看原话
            </button>
          </details>
        </section>
      ))}
    </Dialog>
  );
}
export function AssignmentQuery(
  props: Pick<Props, "workspace" | "onNavigate"> & {
    query: string;
    tick?: number;
  },
) {
  const [open, set] = useState(false);
  return (
    <>
      <button
        type="button"
        aria-haspopup="dialog"
        className="cd-dock-quick-chip assignment-start"
        onClick={() => set(true)}
      >
        查询交办
      </button>
      {open && <Results {...props} close={() => set(false)} />}
    </>
  );
}
