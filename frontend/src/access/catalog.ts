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
export function catalog(data: DisclosureCatalog) {
  if (!data.draft.version) throw Error();
  const items = (data.items ?? []).map((i) => ({
    ...i,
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
  reload: () => void;
  applying: () => void;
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
  const expected = new Set([...data.bindings.keys(), ...after.keys()]);
  if (!result.token) throw Error();
  const rows = (result.changes ?? []).map((change) => {
    const key = refKey(change.ref);
    if (
      !expected.delete(key) ||
      change.before === undefined ||
      change.after === undefined
    )
      throw Error();
    function members(ids: string[] | null) {
      if (!ids?.length) return "仅本人";
      if (ids.some((id) => !data.names.get(id))) throw Error();
      return "我、" + ids.map((id) => data.names.get(id)).join("、");
    }
    return {
      key,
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
