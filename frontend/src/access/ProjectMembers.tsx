import { People } from "./Roster";
import type { Catalog } from "./catalog";
import { Choices } from "./Choices";

// Go time.Time's zero value means an open boundary. Do not rewrite the
// timestamps of existing entries, including scheduled and expired periods.
const openBoundary = "0001-01-01T00:00:00Z";
export function projectEdit(
  data: Catalog,
  project: string,
  selected: string[],
) {
  const all = data.draft.projects ?? [];
  const records = all.filter((m) => m.project === project);
  const original = new Set(records.map((m) => m.person));
  const added = selected.filter((id) => !original.has(id));
  const removed = [...original].filter((id) => !selected.includes(id));
  const projects = [
    ...all.filter((m) => m.project !== project || !removed.includes(m.person)),
    ...added.map((person) => ({
      project,
      person,
      from: openBoundary,
      until: openBoundary,
    })),
  ];
  return { added, removed, projects, records };
}

type Props = {
  data: Catalog;
  project: string;
  selected: string[];
  choose: (project: string) => void;
  select: (people: string[]) => void;
  reviewing: boolean;
};
export function ProjectMembers({
  data,
  project,
  selected,
  choose,
  select,
  reviewing,
}: Props) {
  const options = data.identitiesList.filter(
    (i) => i.selector.kind === "project",
  );
  const current = options.find((i) => i.selector.id === project);
  const { added, removed, records } = projectEdit(data, project, selected);
  if (!current) return <p>暂无可编辑的项目，请先在档案库创建项目。</p>;
  if (reviewing)
    return (
      <div className="access-note">
        <strong>{current.label} · 项目成员变更</strong>
        {!!added.length && (
          <div>
            新增 · <People data={data} ids={added} title="新增成员" />
            （不设期限）
          </div>
        )}
        {!!removed.length && (
          <div>
            移除 · <People data={data} ids={removed} title="移除成员" />
            （该项目内的全部时段）
          </div>
        )}
        <small>确认后重新读取生效名单。</small>
      </div>
    );
  const people = data.people.map((p) => {
    const periods = records
      .filter((m) => m.person === p.key)
      .map((m) =>
        [
          m.from === openBoundary ? "不限起始" : m.from,
          m.until === openBoundary ? "不限结束" : m.until,
        ].join(" 至 "),
      );
    return { ...p, detail: periods.join("、") || "新增成员不设期限" };
  });
  return (
    <div className="access-grid">
      <div>
        <label>
          选择项目
          <select value={project} onChange={(e) => choose(e.target.value)}>
            {options.map((i) => (
              <option key={i.key} value={i.selector.id}>
                {i.label}
              </option>
            ))}
          </select>
        </label>
        <p className="access-note">
          当前生效 ·{" "}
          {current.memberIds?.length ? (
            <People data={data} ids={current.memberIds} title="当前生效" />
          ) : (
            "暂无已核实成员"
          )}
        </p>
        <small>
          勾选名单包含尚未生效或已到期的记录。取消勾选将移除该成员在本项目的全部时段，保留成员的有效期不变。
        </small>
      </div>
      <Choices
        key={project}
        title="项目成员名单"
        options={people}
        values={selected}
        onChange={select}
      />
    </div>
  );
}
