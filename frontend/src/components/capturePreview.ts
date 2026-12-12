import type {
  Batch,
  BatchItem,
} from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import { labelEntityKind, labelPredicate } from "../views/organization/orgLabels";
import { computeBatchSelection } from "./batchSelection";
import type { useCapture } from "./captureSession";

export function reuseOnly(i: BatchItem) {
  const p = i.profile;
  return (
    i.kind === "entity" &&
    !!i.target &&
    !p?.bio &&
    !p?.aliases?.length &&
    !p?.tags?.length &&
    !p?.contacts?.length &&
    !p?.attributes?.length &&
    !p?.affiliations?.length
  );
}
export function snapshotText(record?: BatchItem["before"]) {
  return [
    record?.title,
    record?.body,
    ...Object.entries(record?.values ?? {}).map(([key, v]) => key + " · " + (v?.text || v?.ref?.id)),
  ]
    .filter(Boolean)
    .join(" · ");
}

export function capturePreview(
  batch: Batch,
  original: BatchItem,
  session: ReturnType<typeof useCapture>,
) {
  const { skips, choices } = session;
  const items = batch.items ?? [];
  const selection = computeBatchSelection(items, skips, choices);
  const locked = (i: BatchItem) => selection.cascadedBy.has(i.id);
  const checked = (i: BatchItem) => !selection.skipIds.has(i.id) && !locked(i);
  const included = (i: BatchItem) => checked(i) && selection.resolutions[i.id] !== "keep_existing";
  const byRef = (ref?: string) =>
    ref ? items.find((i) => "@" + i.id === ref || i.target === ref) : undefined;
  const name = (ref?: string) => byRef(ref)?.title ?? ref;
  const participants = (original.participants ?? [])
    .filter((r) => {
      const i = byRef(r);
      return !i || (included(i) && (original.kind === "document" || i.profile?.kind === "person"));
    })
    .map(name);
  const writable = items.filter((i) => {
    if (!i.target || !i.profile) return true;
    const affiliations = i.profile.affiliations?.filter(
      (a) => !skippedJob(i, a.title, a.organizationId),
    );
    return !reuseOnly({ ...i, profile: { ...i.profile, affiliations: affiliations ?? null } });
  });
  function skippedJob(i: BatchItem, role: string, org: string) {
    return items.some(
      (c) =>
        c.subjectId === "@" + i.id &&
        ((c.predicate === "position" && c.value === role) ||
          (c.predicate === "works_at" && c.objectId === org)) &&
        !included(c),
    );
  }
  const count = writable.filter(included).length;
  const missing = items.some(
    (i) => checked(i) && i.depends?.some((dep) => !items.some((row) => row.id === dep)),
  );
  const reason = session.edit
    ? "请先保存或取消编辑。"
    : missing || !included(original)
      ? "缺少必要依赖，请核对原件。"
      : !count
        ? "至少勾选一项可写入的变更。"
        : selection.unresolvedConflicts.length
          ? "请先处理冲突。"
          : "";
  const active = items.filter((i) => !batch.skipped?.includes(i.id));
  const written = active.filter(
    (i) =>
      !i.target || i.kind !== "entity" || (batch.applied?.[i.id]?.revision ?? i.baseRev) !== i.baseRev,
  ).length;
  function title(i: BatchItem) {
    if (i.kind !== "claim") return i.title;
    const who = name(i.subjectId),
      value = i.value || name(i.objectId);
    if (i.predicate === "position") {
      const a = byRef(i.subjectId)?.profile?.affiliations?.find((a) => a.title === i.value);
      return who + (a ? "在" + (name(a.organizationId) || a.organizationName) : "") + "担任 " + value;
    }
    if (i.predicate === "interview")
      return [i.title, value, who && "相关人物：" + who].filter(Boolean).join(" · ");
    return [who, labelPredicate(i.predicate ?? i.title), value].filter(Boolean).join(" · ");
  }
  function meta(i: BatchItem) {
    if (i.source)
      return [
        i.occurredAt,
        i.context,
        participants.length
          ? (i.kind === "document" ? "双链" : "参与者") + " · " + participants.join("、")
          : "",
      ];
    if (i.kind === "entity") {
      const p = i.profile;
      return [
        labelEntityKind(p?.kind ?? ""),
        i.target ? "复用已有" : "新建",
        p?.bio,
        ...(p?.tags ?? []),
        ...(p?.aliases?.map((a) => a.text) ?? []),
        ...(p?.contacts?.map((c) => c.value) ?? []),
        ...(p?.attributes?.map((a) => a.key + " · " + a.value) ?? []),
        ...(p?.affiliations
          ?.filter((a) => !skippedJob(i, a.title, a.organizationId))
          .map((a) =>
            [name(a.organizationId), name(a.departmentId), a.title].filter(Boolean).join(" "),
          ) ?? []),
      ];
    }
    if (i.kind === "claim")
      return [i.layer === "inference" ? "推断" : "事实", i.title, i.validFrom, i.validTo];
    return [
      i.kind === "commitment" ? "承诺" : "开放知识",
      i.body,
      i.dueAt,
      ...Object.entries(i.values ?? {}).map(([k, v]) =>
        [k, v?.text || name(v?.ref?.id), v?.layer === "inference" ? "推断" : "事实"].join(" · "),
      ),
    ];
  }
  function summary(rows: BatchItem[]) {
    if (!rows.length) return "本组已跳过";
    if (rows.every((i) => i.kind === "entity") && rows.every((i) => !!i.target === !!rows[0].target))
      return rows.map((i) => i.title).join("、") + (rows[0].target ? " · 复用已有" : " · 新建");
    if (rows.every((i) => i.kind === "claim" && i.layer === rows[0].layer)) {
      const facts = rows.map((i) =>
        i.predicate === "interview" && i.value ? i.title + " " + i.value : title(i),
      );
      return (rows[0].layer === "inference" ? "推断" : "事实") + " · " + facts.join(" · ");
    }
    return rows
      .map((i) =>
        i.kind === "entity"
          ? i.title + (i.target ? " · 复用已有" : " · 新建")
          : i.layer
            ? (i.layer === "fact" ? "事实" : "推断") + " · " + title(i)
            : i.title,
      )
      .join("、");
  }
  return {
    selection,
    locked,
    checked,
    included,
    byRef,
    writable,
    count,
    reason,
    active,
    written,
    title,
    meta,
    summary,
  };
}
