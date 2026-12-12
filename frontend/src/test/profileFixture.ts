import type {
  Entity,
  EntityDraft,
  Alias,
} from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import { enums } from "./workspaceContract.json";

export function emptyProfile() {
  return {
    bio: "",
    tags: [],
    organizationId: "",
    organizationName: "",
    affiliations: [],
    contacts: [],
    attributes: [],
  };
}

function required(value: string, limit = Infinity) {
  if (
    !value?.trim() ||
    value.includes("\0") ||
    new TextEncoder().encode(value).length > limit
  )
    throw Error("invalid profile field");
  return value.trim();
}

function interval({
  validFrom,
  validTo,
}: Pick<Alias, "validFrom" | "validTo">) {
  for (const v of [validFrom, validTo]) {
    if (
      v !== "" &&
      (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/.test(v) ||
        !Number.isFinite(Date.parse(v)) ||
        new Date(v.slice(0, 10)).toISOString().slice(0, 10) !== v.slice(0, 10))
    )
      throw Error("invalid date");
  }
  if (validFrom && validTo && Date.parse(validFrom) >= Date.parse(validTo))
    throw Error("invalid interval");
}

function unique<T>(items: T[]) {
  return [
    ...new Map(items.map((item) => [JSON.stringify(item), item])).values(),
  ];
}

function former(name: string, source: string): Alias {
  return {
    text: name,
    scope: "former_name",
    source,
    validFrom: "",
    validTo: "",
  };
}

function refreshLinks(entities: Entity[], from: string, target: Entity) {
  for (const [index, e] of entities.entries()) {
    const parent = e.organizationId === from;
    if (
      !parent &&
      !e.affiliations?.some(
        (a) => a.organizationId === from || a.departmentId === from,
      )
    )
      continue;
    entities[index] = {
      ...e,
      ref: { ...e.ref, revision: e.ref.revision + 1 },
      ...(parent
        ? { organizationId: target.ref.id, organizationName: target.name }
        : {}),
      affiliations: unique(
        (e.affiliations ?? []).map((a) =>
          a.organizationId === from
            ? {
                ...a,
                organizationId: target.ref.id,
                organizationName: target.name,
              }
            : a.departmentId === from
              ? {
                  ...a,
                  departmentId: target.ref.id,
                  departmentName: target.name,
                }
              : a,
        ),
      ),
    };
  }
}

export function saveProfile(
  entities: Entity[],
  draft: EntityDraft,
  nextId: () => string,
) {
  const old = entities.find((e) => e.ref.id === draft.ref.id);
  const name = required(draft.name, 512);
  if (
    !enums.entity.includes(draft.kind) ||
    (old && old.kind !== draft.kind) ||
    draft.bio.includes("\0") ||
    (draft.kind !== "person" && draft.affiliations?.length) ||
    (draft.kind !== "team" &&
      (draft.organizationId || draft.organizationName.trim()))
  )
    throw Error("invalid entity");
  // Stage name-only creations until the entire draft has passed validation.
  const pending: Entity[] = [];
  function link(kind: string, id: string, value: string, parent = "") {
    const matches = [...entities, ...pending].filter(
      (e) =>
        e.kind === kind &&
        !e.redirectTo &&
        e.organizationId === parent &&
        (!id || e.ref.id === id) &&
        (!value.trim() || e.name.toLowerCase() === value.trim().toLowerCase()),
    );
    if (!id) required(value.trim(), 512);
    if (matches.length > 1 || (id && !matches.length))
      throw Error("ambiguous or invalid profile link");
    if (matches.length) return matches[0];
    const created: Entity = {
      ...emptyProfile(),
      kind,
      name: value.trim(),
      ref: { kind: "entity", id: nextId(), revision: 1 },
      aliases: [],
      redirectTo: "",
      organizationId: parent,
      organizationName:
        [...entities, ...pending].find((e) => e.ref.id === parent)?.name ?? "",
    };
    pending.push(created);
    return created;
  }
  const org =
    draft.organizationId || draft.organizationName.trim()
      ? link("organization", draft.organizationId, draft.organizationName)
      : null;
  if (
    old?.kind === "team" &&
    entities.some((e) =>
      e.affiliations?.some(
        (a) =>
          a.departmentId === old.ref.id && a.organizationId !== org?.ref.id,
      ),
    )
  )
    throw Error("department in use");
  // mergeProfile already materializes source aliases on the canonical entity.
  // Only system-maintained names survive an explicit replacement.
  const aliases =
    draft.aliases === null
      ? [...(old?.aliases ?? [])]
      : [
          ...(old?.aliases ?? []).filter((a) => a.scope === "former_name"),
          ...draft.aliases
            .filter((a) => a.scope !== "former_name")
            .map((a) => {
              interval(a);
              return { ...a, text: required(a.text, 512) };
            }),
        ];
  if (old && old.name !== name) aliases.push(former(old.name, "rename"));
  const saved: Entity = {
    ...draft,
    name,
    ref: {
      kind: "entity",
      id: draft.ref.id || nextId(),
      revision: draft.ref.revision + 1,
    },
    redirectTo: "",
    organizationId: org?.ref.id ?? "",
    organizationName: org?.name ?? "",
    aliases: unique(aliases),
    tags: unique((draft.tags ?? old?.tags ?? []).map((t) => required(t))),
    affiliations: unique(
      (draft.affiliations ?? old?.affiliations ?? []).map((a) => {
        interval(a);
        const company = link(
          "organization",
          a.organizationId,
          a.organizationName,
        );
        const team =
          a.departmentId || a.departmentName.trim()
            ? link("team", a.departmentId, a.departmentName, company.ref.id)
            : null;
        return {
          ...a,
          title: a.title.trim(),
          organizationId: company.ref.id,
          organizationName: company.name,
          departmentId: team?.ref.id ?? "",
          departmentName: team?.name ?? "",
        };
      }),
    ),
    contacts: unique(
      (draft.contacts ?? old?.contacts ?? []).map((c) => {
        if (!enums.contact.includes(c.kind))
          throw Error("invalid contact kind");
        return { ...c, value: required(c.value), label: c.label.trim() };
      }),
    ),
    attributes: unique(
      (draft.attributes ?? old?.attributes ?? []).map((a) => ({
        ...a,
        key: required(a.key),
        value: required(a.value),
      })),
    ),
  };
  entities.push(...pending);
  if (old) entities[entities.indexOf(old)] = saved;
  else entities.push(saved);
  if (old && old.name !== name) refreshLinks(entities, old.ref.id, saved);
  return saved;
}

export function mergeProfile(
  entities: Entity[],
  source: Entity,
  target: Entity,
): Entity {
  if (
    source.organizationId &&
    target.organizationId &&
    source.organizationId !== target.organizationId
  )
    throw Error("cannot merge teams across organizations");
  const merged = {
    ...target,
    ref: { ...target.ref, revision: target.ref.revision + 1 },
    organizationId: target.organizationId || source.organizationId,
    organizationName: target.organizationName || source.organizationName,
    bio: unique([target.bio, source.bio].filter(Boolean)).join("\n\n"),
    tags: unique([...(target.tags ?? []), ...(source.tags ?? [])]),
    aliases: unique([
      ...(target.aliases ?? []),
      ...(source.aliases ?? []),
      former(source.name, "merge"),
    ]),
    contacts: unique([...(target.contacts ?? []), ...(source.contacts ?? [])]),
    affiliations: unique([
      ...(target.affiliations ?? []),
      ...(source.affiliations ?? []),
    ]),
    attributes: unique([
      ...(target.attributes ?? []),
      ...(source.attributes ?? []),
    ]),
  };
  refreshLinks(entities, source.ref.id, merged);
  return merged;
}

export function profileMatches(e: Entity, q: string) {
  return [
    e.name,
    e.bio,
    e.organizationName,
    ...(e.tags ?? []),
    ...(e.aliases ?? []).map((a) => a.text),
    ...(e.affiliations ?? []).flatMap((a) => [
      a.organizationName,
      a.departmentName,
      a.title,
      a.note,
    ]),
    ...(e.contacts ?? []).flatMap((c) => [c.value, c.label]),
    ...(e.attributes ?? []).flatMap((a) => [a.key, a.value, a.note]),
  ].some((v) => v.toLowerCase().includes(q));
}
