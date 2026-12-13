import type {
  AssignmentRow as Row,
  AssignmentRole,
  AssignmentWait,
  Batch,
  Ref,
} from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import type { WorkspaceClient } from "../services/workspaceClient";
import type { AppRoute, NavigateOptions } from "../state/router";
export type { Row, AssignmentRole, AssignmentWait, Batch, Ref };
export type Props = {
  workspace: WorkspaceClient;
  onNavigate: (route: AppRoute, options: NavigateOptions) => void;
  onMutated: () => void;
};
export const kinds: Record<string, string> = {
  work: "独立事项",
  child: "子事项",
  check: "清单",
};
export const roles: Record<string, string> = {
  assignor: "交办人",
  owner: "负责人",
  collaborator: "协作人",
  waiting: "等待对象",
  reporter: "汇报对象",
  acceptor: "验收人",
};
export const intents: Record<string, string> = {
  assignment: "交办",
  question: "提问",
  suggestion: "建议",
  hypothesis: "假设",
  discussion: "讨论",
  promise: "明确承诺",
};
export const dateLabel = (day: string) =>
  day
    ? new Date(day + "T00:00:00Z").toLocaleDateString("zh-CN", {
        timeZone: "UTC",
        year: "numeric",
        month: "long",
        day: "numeric",
        weekday: "short",
      })
    : "时间待确认";
export type Entity = Awaited<ReturnType<Props["workspace"]["resolveEntity"]>>;
export type Profiles = ReadonlyMap<string, { revision: number; label: string }>;
export function hasBoundPerson(row: Row) {
  return (
    row.roles?.some(
      (r) => r.entity || (row.change?.kind === "owner" && r.candidates?.length),
    ) || row.waits?.some((w) => w.person.entity)
  );
}

export function identity(e: Entity) {
  const current = (e.affiliations ?? []).filter((a) => a.isCurrent);
  const departments = current.map((a) => a.departmentName).filter(Boolean);
  const units = departments.length
    ? departments
    : [e.organizationName, ...current.map((a) => a.organizationName)].filter(
        Boolean,
      );
  return [e.name, ...new Set(units)].join(" · ");
}

export function personLabel(person: AssignmentRole, profiles: Profiles) {
  const ref = person.entity;
  if (!ref)
    return person.name + (person.candidates?.length ? " · 身份待确认" : "");
  const entity = profiles.get(ref.id);
  if (!entity || ref.kind !== "entity" || ref.revision !== entity.revision)
    return person.name + " · 身份待确认";
  if (entity.label === person.name && (person.candidates?.length ?? 0) > 1)
    return person.name + " · 身份待确认";
  return entity.label;
}

export function people(row: Row, role: string, profiles: Profiles) {
  const labels = new Map<string, string>();
  for (const person of [
    ...(row.roles ?? []),
    ...(row.waits ?? []).map((w) => w.person),
  ]) {
    if (person.role !== role) continue;
    labels.set(
      person.entity ? "entity:" + person.entity.id : "name:" + person.name,
      personLabel(person, profiles),
    );
  }
  return [...labels.values()].join("、");
}
export function validate(rows: Row[], final = false) {
  const all = new Map(rows.map((r) => [r.id, r]));
  const done = new Set<string>(),
    active = new Set<string>();
  function visit(row: Row): string {
    if (active.has(row.id)) return "归属或前置关系形成循环，请重新调整。";
    if (done.has(row.id)) return "";
    active.add(row.id);
    if (!row.title.trim()) return "请填写名称。";
    if (row.kind !== "work" && !row.parent) return "请选择上级事项。";
    if (row.selected && final && row.change && !row.distinct) {
      const { target, value } = row.change;
      if (
        !target ||
        (row.matches?.length &&
          !row.matches.some(
            (m) =>
              m.ref.id === target.id &&
              m.ref.revision === target.revision &&
              m.ref.kind === target.kind,
          ))
      )
        return "请选择需要更新的事项，或另行创建。";
      if (!value.trim()) return "请填写建议值。";
    } else if (row.selected && final && row.matches?.length && !row.distinct)
      return "请先核对相似事项，或取消勾选「" + row.title + "」。";
    for (const id of [row.parent, ...(row.blockedBy ?? [])].filter(Boolean)) {
      const target = all.get(id);
      if (!target || target.kind === "check")
        return "上级或前置必须是事项，请先移出子级或解除依赖。";
      if (row.selected && !target.selected)
        return "请先移动、解绑或取消勾选「" + row.title + "」。";
      const error = visit(target);
      if (error) return error;
    }
    active.delete(row.id);
    done.add(row.id);
    return "";
  }
  for (const row of rows) {
    const error = visit(row);
    if (error) return error;
  }
  return "";
}
export function arrange(rows: Row[], draft: Row, position: string) {
  const row = { ...draft, title: draft.title.trim() };
  if (row.kind === "work") row.parent = "";
  if (row.kind === "check")
    Object.assign(row, {
      due: "",
      deliverable: "",
      roles: [],
      waits: [],
      blockedBy: [],
    });
  const next = rows.map((r) => (r.id === row.id ? row : r));
  const siblings = next.filter((r) => r.parent === row.parent);
  const from = siblings.indexOf(row);
  const to =
    (
      {
        first: 0,
        last: siblings.length - 1,
        up: Math.max(0, from - 1),
        down: Math.min(siblings.length - 1, from + 1),
      } as Record<string, number>
    )[position] ?? from;
  siblings.splice(from, 1);
  siblings.splice(to, 0, row);
  let i = 0;
  return next.map((r) => (r.parent === row.parent ? siblings[i++] : r));
}
export function tree(
  rows: Row[],
  parent = "",
  depth = 0,
): { row: Row; depth: number }[] {
  return rows
    .filter((r) => r.parent === parent)
    .flatMap((row) => [{ row, depth }, ...tree(rows, row.id, depth + 1)]);
}
