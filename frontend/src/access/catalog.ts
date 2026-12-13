import type {
  Ref,
  Selector,
} from "../../bindings/github.com/iiishop/CoDesk/internal/access/models";
import type {
  DisclosureCatalog,
  AccessBinding,
  AccessDraft,
  AccessPreview,
} from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import type { WorkspaceClient } from "../services/workspaceClient";

export type API = WorkspaceClient["disclosure"];
export const refKey = (r: Ref) =>
  JSON.stringify([r.kind, r.id, r.revision, r.part ?? ""]);
export const selectorKey = (s: Selector) =>
  JSON.stringify([s.kind, s.id, s.title ?? ""]);
const kinds: Record<string, string> = {
  entity: "档案",
  field: "档案字段",
  work_field: "事项字段",
  conversation_message: "交流原话",
  knowledge_record: "知识记录",
  knowledge_field: "知识字段",
  canvas_element: "画布元素",
  relation: "关系",
  claim: "事实与推断",
  document: "文档",
  paragraph: "文档段落",
  image: "图片",
  attachment: "附件",
  canvas: "画布",
  element: "画布元素",
  exchange: "交流",
  work_item: "工作项",
  commitment: "承诺",
  summary: "摘要",
  report: "报告",
  fact: "事实",
  knowledge: "知识",
  conversation: "对话",
};
const identities: Record<string, string> = {
  person: "固定人员，换任后保留",
  role: "动态岗位，随任职变化",
  team: "动态部门",
  project: "动态项目成员",
  organization: "动态组织",
};
// Index the entire owner catalog before filtering. Mark the whole family
// even when only one paragraph title collides or the documents differ in length.
function ownerLabels(items: NonNullable<DisclosureCatalog["items"]>) {
  const titles = new Map<string, string[]>();
  const prefixes = new Map<string, Set<string>>();
  const titleKey = (label: string) => label.trim().replace(/\s+/g, " ");
  for (const { label, ref } of items) {
    const title = titleKey(label);
    const ids = titles.get(title) ?? [];
    ids.push(ref.id);
    titles.set(title, ids);
    const prefix = ref.id.slice(0, 6);
    const matches = prefixes.get(prefix) ?? new Set<string>();
    matches.add(ref.id);
    prefixes.set(prefix, matches);
  }

  const families = new Set<string>();
  const detailed = new Set<string>();
  for (const ids of titles.values()) {
    if (ids.length < 2) continue;
    const seen = new Set<string>();
    for (const id of ids) {
      families.add(id);
      if (seen.has(id)) detailed.add(id);
      seen.add(id);
    }
  }

  return (label: string, ref: Ref) => {
    if (!families.has(ref.id)) return label;
    const prefix = ref.id.slice(0, 6);
    const id = prefixes.get(prefix)?.size === 1 ? prefix : ref.id;
    const name = label + " · #" + id;
    if (!detailed.has(ref.id)) return name;
    return [name, ref.kind, "v" + ref.revision, ref.part]
      .filter(Boolean)
      .join(" · ");
  };
}

export function catalog(data: DisclosureCatalog) {
  if (!data.draft.version) throw Error();
  const label = ownerLabels(data.items ?? []);
  const items = (data.items ?? []).map((i) => ({
    ...i,
    label: label(i.label, i.ref),
    key: refKey(i.ref),
    detail: kinds[i.ref.kind] ?? "工作空间资料",
  }));
  const people = (data.identities ?? [])
    .filter((i) => i.selector.kind === "person")
    .map((i) => ({
      label: i.label,
      key: i.selector.id,
      detail: identities.person,
    }));
  const names = new Map(people.map((i) => [i.key, i.label]));
  const identitiesList = (data.identities ?? []).map((i) => ({
    ...i,
    key: selectorKey(i.selector),
    detail:
      i.selector.kind === "person"
        ? identities.person
        : [
            identities[i.selector.kind],
            i.memberIds?.map((id) => names.get(id)).join("、") ||
              "当前成员待核对",
          ].join(" · "),
  }));
  const bindings = new Map(
    (data.draft.bindings ?? []).map((b) => [refKey(b.ref), b]),
  );
  const details = new Map(items.map((i) => [i.key, i.detail]));
  const labels = new Map(items.map((i) => [i.key, i.label]));
  const retired = [...bindings.keys()].filter((k) => !labels.has(k));
  return {
    ...data,
    items,
    people,
    names,
    identitiesList,
    bindings,
    labels,
    details,
    retired,
  };
}
export type Catalog = ReturnType<typeof catalog>;
export type EditorProps = {
  api: API;
  data: Catalog;
  fail: (message?: string) => void;
  close: () => void;
  reload: (project?: string) => void;
  savedProject?: string;
  applying: () => void;
  onEdit: () => void;
  focusId?: string;
};
export function aiText(data: Catalog, b?: AccessBinding) {
  if (!b) return "沿用默认或继承";
  if (b.ai === "deny") return "禁止 AI";
  if (b.ai === "local") return "仅本地";
  return b.models?.length === 1 && b.models[0] === data.channel
    ? "仅指定模型 · " + data.model
    : "沿用原指定模型";
}
export function checkedPreview(
  data: Catalog,
  draft: AccessDraft,
  result: AccessPreview,
) {
  const after = new Map((draft.bindings ?? []).map((b) => [refKey(b.ref), b]));
  if ([...after.keys()].some((key) => !data.labels.has(key))) throw Error();
  const expected = new Set([...data.bindings.keys(), ...after.keys()]);
  // The host emits all old/new bindings, plus only the children whose
  // effective audience changed. A child must match a live catalog fragment.
  const roots = new Set(
    [...data.bindings.values(), ...after.values()]
      .filter((b) => !b.ref.part)
      .map((b) => JSON.stringify([b.ref.id, b.ref.revision])),
  );
  const seen = new Set<string>();
  if (!result.token || draft.version !== data.draft.version) throw Error();
  const rows = (result.changes ?? []).map((change) => {
    const key = refKey(change.ref);
    if (
      seen.has(key) ||
      change.before === undefined ||
      change.after === undefined
    )
      throw Error();
    seen.add(key);
    const inherited = !expected.delete(key);
    const changed =
      JSON.stringify([...(change.before ?? [])].sort()) !==
      JSON.stringify([...(change.after ?? [])].sort());
    if (
      inherited &&
      (!changed ||
        !data.labels.has(key) ||
        !change.ref.part ||
        !roots.has(JSON.stringify([change.ref.id, change.ref.revision])))
    )
      throw Error();
    function members(ids: string[] | null) {
      if (ids !== null && !Array.isArray(ids)) throw Error();
      if (!ids?.length) return "仅本人";
      if (ids.some((id) => !data.names.get(id))) throw Error();
      return "我、" + ids.map((id) => data.names.get(id)).join("、");
    }
    return {
      key,
      inherited,
      changed,
      label: data.labels.get(key) ?? "移除旧修订绑定",
      before: members(change.before),
      after: members(change.after),
      previousAI: aiText(data, data.bindings.get(key)),
      nextAI: aiText(data, after.get(key)),
    };
  });
  if (expected.size) throw Error();
  return { token: result.token, rows };
}
