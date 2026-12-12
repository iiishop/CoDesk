import type { Entity } from "../../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";

export const categories = [
  "person",
  "organization",
  "project",
  "topic",
] as const;
export type Category = (typeof categories)[number];
export function categoryOf(kind?: string | null): Category {
  return kind === "team"
    ? "organization"
    : (categories.find((k) => k === kind) ?? "person");
}
export function belongsTo(
  person: Entity,
  organizationId: string,
  departmentId: string,
) {
  return (
    person.kind === "person" &&
    !!person.affiliations?.some(
      (a) =>
        a.isCurrent &&
        (!organizationId || a.organizationId === organizationId) &&
        (!departmentId || a.departmentId === departmentId),
    )
  );
}
export function membersOf(entities: Entity[], target: Entity) {
  return entities.filter((e) =>
    belongsTo(
      e,
      target.kind === "team" ? target.organizationId : target.ref.id,
      target.kind === "team" ? target.ref.id : "",
    ),
  );
}
export const noFilters = { organizationId: "", departmentId: "", tag: "" };
export function directoryRows(
  entities: Entity[],
  category: Category,
  filters: typeof noFilters,
) {
  const { organizationId, departmentId, tag } = filters;
  return entities.filter(
    (e) =>
      categoryOf(e.kind) === category &&
      (!tag || e.tags?.includes(tag)) &&
      (category !== "person" ||
        (!organizationId && !departmentId) ||
        belongsTo(e, organizationId, departmentId)),
  );
}
