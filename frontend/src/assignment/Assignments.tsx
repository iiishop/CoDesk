import { AssignmentFilter, Status, useAssignments } from "./AssignmentQuery";
import { Difference, Followup } from "./Followup";
import { useEffect, useState } from "react";
import type { AssignmentDetail } from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import type { Item } from "../../bindings/github.com/iiishop/CoDesk/internal/workitem/models";
import { Facts } from "./AssignmentCard";
import { useProfiles } from "./useProfiles";
import {
  hasBoundPerson,
  dateLabel,
  people,
  personLabel,
  type Props,
} from "./model";
import { useOperation } from "../access/useOperation";

type View = Pick<Props, "workspace" | "onNavigate"> & {
  refreshTick: number;
  item?: string;
  onMutated?: () => void;
};
export function Assignments({
  workspace,
  onNavigate,
  refreshTick,
  item,
  onMutated,
}: View) {
  const [filter, select] = useState("");
  const { rows: found, notice } = useAssignments(
    workspace,
    item ? undefined : filter,
    refreshTick,
  );
  const [snapshot, set] = useState<{
    tick: number;
    workspace: View["workspace"];
    found?: AssignmentDetail[];
    details: AssignmentDetail[];
    items: Item[];
  }>();
  const data =
    snapshot?.tick === refreshTick &&
    snapshot.workspace === workspace &&
    snapshot.found === found
      ? snapshot
      : undefined;
  const profiles = useProfiles(
    workspace,
    data?.details.some((d) => hasBoundPerson(d.row)) ? data : undefined,
  );
  const [error, fail] = useState("");
  const [revision, retry] = useState(0);
  const { run, busy } = useOperation();
  useEffect(() => {
    let live = true;
    async function load() {
      const details = item ? await workspace.assignmentDetails() : found;
      if (!details) return;
      const items = details.length ? await workspace.listWorkItems() : [];
      if (live) {
        set({ details, items, tick: refreshTick, workspace, found });
        fail("");
      }
    }
    load().catch(() => {
      if (live) {
        set(undefined);
        fail("交办记录暂不可用。");
      }
    });
    return () => {
      live = false;
    };
  }, [workspace, refreshTick, revision, item, found]);
  if (error)
    return (
      <p role="alert">
        {error}
        <button onClick={() => retry((x) => x + 1)}>重新核对</button>
      </p>
    );
  const controls = (
    <div className="as-head">
      <h3>交办与跟进</h3>
      <AssignmentFilter value={filter} select={select} />
      {filter && <button onClick={() => select("")}>清除筛选</button>}
    </div>
  );
  if (!data)
    return item ? null : (
      <section className="cd-island assignment">
        {controls}
        {notice}
      </section>
    );
  const works = new Map(data.items.map((w) => [w.ref.id, w]));
  const open = (item: string) => onNavigate("workitems", { params: { item } });
  const source = (d: AssignmentDetail) => (
    <button
      onClick={() =>
        onNavigate("workspace", {
          params: { tab: "batches", batch: d.batchId },
        })
      }
    >
      查看原话
    </button>
  );
  const rows = data.details.filter(
    (d) => d.row.kind !== "check" && works.has(d.work.id),
  );
  if (item) {
    const current = rows.find((d) => d.work.id === item);
    if (!current) return null;
    const { row, batchId } = current;
    const family = data.details.filter((d) => d.batchId === batchId);
    const parent = rows.find(
      (d) => d.batchId === batchId && d.row.id === row.parent,
    );
    return (
      <section className="cd-island assignment">
        <div className="as-head">
          <h3>交办详情</h3>
          <Followup
            detail={current}
            workspace={workspace}
            onNavigate={onNavigate}
            onMutated={onMutated}
          />
          {source(current)}
        </div>
        <div className="as-source">{current.source.body}</div>
        {parent && (
          <div>
            上级事项
            <button onClick={() => open(parent.work.id)}>
              {works.get(parent.work.id)?.title}
            </button>
          </div>
        )}
        <Status detail={current} />
        <Facts profiles={profiles} row={row} />
        {!!current.history?.length && (
          <section>
            <strong>跟进记录</strong>
            {current.history.map((event) => (
              <div key={event.batchId + ":" + event.revision} className="as-source">
                <div className="as-head">
                  <small>
                    {new Date(event.at).toLocaleString("zh-CN")} · 版本{" "}
                    {event.revision}
                    {event.reverted ? " · 已撤销" : ""}
                  </small>
                  <button
                    onClick={() =>
                      onNavigate("workspace", {
                        params: { tab: "batches", batch: event.batchId },
                      })
                    }
                  >
                    查看依据
                  </button>
                </div>
                <Difference change={event.change} />
                {event.source.body}
              </div>
            ))}
          </section>
        )}
        {family
          .filter((d) => d.row.parent === row.id)
          .map((d) =>
            d.row.kind === "check" ? (
              <label key={d.row.id} className="as-inline">
                <input
                  type="checkbox"
                  disabled={!!busy}
                  checked={d.checked}
                  onChange={() => {
                    void run(
                      d.row.id,
                      () =>
                        workspace.checkAssignment(
                          works.get(item)!.ref,
                          d.row.id,
                          !d.checked,
                        ),
                      () => {
                        retry((x) => x + 1);
                        onMutated?.();
                      },
                      () => fail("清单结果未确认，请重新核对。"),
                    );
                  }}
                />
                {d.row.title}
              </label>
            ) : (
              works.has(d.work.id) && (
                <div key={d.row.id}>
                  子事项
                  <button onClick={() => open(d.work.id)}>
                    {works.get(d.work.id)?.title}
                  </button>
                </div>
              )
            ),
          )}
      </section>
    );
  }
  const today = new Date().toLocaleDateString("sv-SE");
  const active = rows.filter(
    (d) => !["done", "cancelled"].includes(works.get(d.work.id)!.status),
  );
  if (!rows.length && !filter) return null;
  if (filter)
    return (
      <section className="cd-island assignment">
        {controls}
        {!rows.length && <p>暂无符合条件的交办事项。</p>}
        {rows.map((d) => (
          <div className="as-source" key={d.work.id}>
            <div className="as-head">
              <button onClick={() => open(d.work.id)}>
                {works.get(d.work.id)!.title}
              </button>
              {source(d)}
            </div>
            <Status detail={d} />
          </div>
        ))}
      </section>
    );
  const groups = [
    {
      title: "今日截止",
      entries: active
        .filter((d) => d.row.due === today)
        .map((d) => ({ d, text: d.row.deliverable })),
    },
    {
      title: "等回复",
      entries: rows
        .filter((d) =>
          d.row.waits?.some(
            (w) => w.status === "waiting" || w.status === "partial",
          ),
        )
        .map((d) => ({
          d,
          text: d.row
            .waits!.filter(
              (w) => w.status === "waiting" || w.status === "partial",
            )
            .map((w) =>
              [
                personLabel(w.person, profiles),
                w.body,
                dateLabel(w.expected),
              ].join(" · "),
            )
            .join("、"),
        })),
    },
    {
      title: "待汇报",
      entries: rows
        .filter((d) => d.flags?.includes("report"))
        .map((d) => ({ d, text: people(d.row, "reporter", profiles) })),
    },
  ];
  return (
    <section className="cd-island assignment">
      {controls}
      {groups.map(({ title, entries }) => (
        <div key={title}>
          <strong>
            {title} · {entries.length}
          </strong>
          {entries.map(({ d, text }) => (
            <div key={d.work.id} className="as-head">
              <button onClick={() => open(d.work.id)}>
                {works.get(d.work.id)!.title}
              </button>
              {text}
              {source(d)}
            </div>
          ))}
        </div>
      ))}
    </section>
  );
}
