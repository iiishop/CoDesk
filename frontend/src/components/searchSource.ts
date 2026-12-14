import type { ChatHit } from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import type { CanvasClient } from "../services/canvasClient";
import type { WorkspaceClient } from "../services/workspaceClient";
import type { AppRoute } from "../state/router";

export const sourceKinds = {
  档案与字段: ["entity", "field"],
  交流与承诺: ["exchange", "commitment"],
  工作事项: [
    "work_item",
    "work_field",
    "work_due",
    "work_deliverable",
    "work_evidence",
    "work_check",
    "work_role",
    "work_wait",
    "work_parent",
    "work_dependency",
  ],
  档案关系与证据: ["relation", "claim", "evidence", "conversation_message"],
  项目关联: ["project_link"],
  进度与提醒: ["work_progress", "reminder", "dependency"],
  段落与附件: ["paragraph", "attachment"],
  工作台: ["workbench"],
  事件与收件箱: ["event", "inbox"],
  临时报告: ["report"],
  文档: ["document"],
  知识记录: ["knowledge_record", "knowledge_field"],
  画布: ["canvas", "canvas_element"],
  对话记录: ["chat"],
} as const;
export type SourceKind = keyof typeof sourceKinds;
export type Destination =
  { route: AppRoute; params: Record<string, string> } | { message: string };
export function sourceGroup(kind: string) {
  return (Object.keys(sourceKinds) as SourceKind[]).find((k) =>
    sourceKinds[k].some((v) => v === kind),
  );
}
export function canOpen(hit: ChatHit, session: string) {
  const { kind, id, revision } = hit.ref;
  return (
    !!hit.locator &&
    [
      "档案与字段",
      "交流与承诺",
      "工作事项",
      "项目关联",
      "文档",
      "知识记录",
      "画布",
      "对话记录",
    ].includes(sourceGroup(kind) ?? "") &&
    !!id &&
    revision > 0 &&
    (kind !== "chat" || (hit.state === "user" && !!session && session === hit.sessionId))
  );
}

// Search snippets can be truncated and do not carry offsets. Highlight only an
// unambiguous literal occurrence in the exact revision returned by the service.
function documentParams(
  id: string,
  revision: number,
  body: string,
  query: string,
) {
  const params: Record<string, string> = {
    doc: id,
    revision: String(revision),
  };
  const start = body.indexOf(query);
  if (query && start >= 0 && start === body.lastIndexOf(query)) {
    const encoder = new TextEncoder();
    const offset = encoder.encode(body.slice(0, start)).length;
    params.startByte = String(offset);
    params.endByte = String(offset + encoder.encode(query).length);
  }
  return params;
}

export async function readSource(
  ws: WorkspaceClient,
  canvas: CanvasClient | undefined,
  hit: ChatHit,
  session: string,
  query: string,
  active: () => boolean = () => true,
): Promise<Destination> {
  const { kind, id, revision, part } = hit.ref;
  function check(ok: unknown): asserts ok {
    if (!ok) throw Error("source_changed");
  }
  function verify(
    ref: { kind: string; id: string; revision: number },
    expected = kind,
  ) {
    check(ref.id === id && ref.revision === revision && ref.kind === expected);
  }
  check(canOpen(hit, session));
  if (kind === "document") {
    const doc = await ws.getDocument(id, 0);
    verify(doc.ref);
    return {
      route: "documents",
      params: documentParams(id, revision, doc.markdown, query),
    };
  }
  if (kind === "entity" || kind === "field") {
    const entity = await ws.resolveEntity(id);
    verify(entity.ref, "entity");
    check(!entity.redirectTo);
    const params: Record<string, string> = {
      entity: id,
      revision: String(revision),
    };
    if (kind === "field" && part) params.field = part.split("/")[0];
    return { route: "organization", params };
  }
  if (kind === "commitment") {
    const commitment = await ws.getCommitment(id);
    verify(commitment.ref);
    check(commitment.promisorId);
    return {
      route: "organization",
      params: {
        entity: commitment.promisorId,
        tab: "commitments",
        commitment: id,
      },
    };
  }
  if (kind === "exchange") {
    const exchange = await ws.getExchange(id);
    verify(exchange.ref);
    return {
      route: "organization",
      params: {
        entity: exchange.participants?.[0] ?? "",
        tab: "exchanges",
        exchange: id,
      },
    };
  }
  if (sourceGroup(kind) === "工作事项" || kind === "project_link") {
    if (kind === "project_link")
      check(hit.anchor?.kind === "entity" && hit.anchor.id === part);
    verify((await ws.getWorkItem(id)).ref, "work_item");
    const params: Record<string, string> = { item: id, status: "all" };
    if (
      kind === "work_field" &&
      part &&
      ["title", "goal", "acceptance"].includes(part)
    ) {
      params.field = part;
      params.revision = String(revision);
    }
    return { route: "workitems", params };
  }
  if (kind === "canvas" || kind === "canvas_element") {
    check(canvas);
    const board = await canvas.get(id);
    check(board.canvas.id === id && board.canvas.revision === revision);
    if (kind === "canvas_element")
      check(
        part &&
          board.elements?.some(
            (e) => e.id === part && !e.hidden && !e.stale && !e.missing,
          ),
      );
    return { route: "canvas", params: { id, focus: part ?? "" } };
  }
  if (kind === "chat") {
    const history = await ws.getChatHistory();
    check(
      revision === 1 &&
        history.sessionId === session &&
        history.messages?.some((m) => m.id === id && m.sender === "user"),
    );
    return { message: id };
  }
  check(kind === "knowledge_record" || kind === "knowledge_field");
  // ListRecords has a fixed page size. Carry only the verified page and key to the view.
  const seen = new Set<string>();
  for (let offset = 0; active(); offset += 50) {
    const records = await ws.listRecords({
      type: "",
      query: "",
      key: "",
      value: "",
      offset,
    });
    check(active());
    const record = records.find((r) => r.id === id);
    if (record) {
      check(record.kind === "knowledge_record" && record.baseRev === revision);
      if (kind === "knowledge_field")
        check(part && Object.hasOwn(record.values ?? {}, part));
      return {
        route: "documents",
        params: {
          tab: "knowledge",
          record: id,
          revision: String(revision),
          offset: String(offset),
          field: part ?? "",
        },
      };
    }
    check(records.length === 50 && !seen.has(records[0].id));
    seen.add(records[0].id);
  }
  throw Error("source_changed");
}
