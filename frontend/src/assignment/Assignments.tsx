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
  const [data, set] = useState<{
    details: AssignmentDetail[];
    items: Item[];
  }>();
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
      const details = await workspace.assignmentDetails();
      const items = details.length ? await workspace.listWorkItems() : [];
      if (live) {
        set({ details, items });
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
  }, [workspace, refreshTick, revision]);
  if (error)
    return (
      <p role="alert">
        {error}
        <button onClick={() => retry((x) => x + 1)}>重新核对</button>
      </p>
    );
  if (!data) return null;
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
        <Facts profiles={profiles} row={row} />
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
  if (!active.length) return null;
  const groups = [
    {
      title: "今日截止",
      entries: active
        .filter((d) => d.row.due === today)
        .map((d) => ({ d, text: d.row.deliverable })),
    },
    {
      title: "等回复",
      entries: active
        .filter((d) => d.row.waits?.some((w) => w.status === "waiting"))
        .map((d) => ({
          d,
          text: d.row
            .waits!.filter((w) => w.status === "waiting")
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
      entries: active
        .filter((d) => people(d.row, "reporter", profiles))
        .map((d) => ({ d, text: people(d.row, "reporter", profiles) })),
    },
  ];
  return (
    <section className="cd-island assignment">
      <h3>交办与跟进</h3>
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
