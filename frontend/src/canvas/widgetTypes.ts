import type { Row } from "../services/canvasClient";

export type WidgetQueryId =
  | "openWork"
  | "openCommitments"
  | "dueCommitments"
  | "people"
  | "documents";

export type WidgetPrimitiveType =
  | "Stack"
  | "Grid"
  | "Card"
  | "Text"
  | "Progress"
  | "List"
  | "Badge"
  | "EmptyState"
  | "ActionButton";

export interface WidgetNode {
  type: WidgetPrimitiveType;
  token?: string;
  text?: string;
  label?: string;
  description?: string;
  queryId?: WidgetQueryId;
  actionId?: "complete";
  direction?: "vertical" | "horizontal";
  gap?: "xs" | "sm" | "md" | "lg";
  align?: "start" | "center" | "end" | "stretch";
  justify?: "start" | "between" | "end";
  columns?: 1 | 2 | 3;
  surface?: "tint" | "solid";
  padding?: "sm" | "md";
  variant?:
    | "title"
    | "subtitle"
    | "body"
    | "caption"
    | "metric"
    | "primary"
    | "secondary"
    | "ghost"
    | "danger";
  tone?:
    | "default"
    | "secondary"
    | "muted"
    | "accent"
    | "ok"
    | "warn"
    | "error"
    | "neutral"
    | "collab"
    | "review";
  clamp?: 1 | 2 | 3 | "none";
  children?: WidgetNode[];
}

export interface WidgetTree {
  version: "widget.v1";
  theme: "v2-b";
  root: WidgetNode;
}

export interface ValidatedWidget {
  tree: WidgetTree;
  queries: WidgetQueryId[];
  canComplete: boolean;
}

export const ALLOWED_WIDGET_QUERIES = new Set<WidgetQueryId>([
  "openWork",
  "openCommitments",
  "dueCommitments",
  "people",
  "documents",
]);

export const ALLOWED_WIDGET_TOKENS = new Set<string>([
  "--cd-surface",
  "--cd-surface-tint",
  "--cd-border-soft",
  "--cd-text",
  "--cd-text-secondary",
  "--cd-text-muted",
  "--cd-accent",
  "--cd-accent-soft",
  "--cd-ok-text",
  "--cd-warn-text",
  "--cd-error-text",
]);

const PRIMITIVE_PROP_ENUMS: Record<
  WidgetPrimitiveType,
  Record<string, ReadonlySet<string>>
> = {
  Stack: {
    direction: new Set(["vertical", "horizontal"]),
    gap: new Set(["xs", "sm", "md", "lg"]),
    align: new Set(["start", "center", "end", "stretch"]),
    justify: new Set(["start", "between", "end"]),
  },
  Grid: {
    columns: new Set(["1", "2", "3"]),
    gap: new Set(["sm", "md"]),
  },
  Card: {
    surface: new Set(["tint", "solid"]),
    padding: new Set(["sm", "md"]),
  },
  Text: {
    variant: new Set(["title", "subtitle", "body", "caption", "metric"]),
    tone: new Set(["default", "secondary", "muted", "accent", "ok", "warn", "error"]),
    clamp: new Set(["1", "2", "3", "none"]),
  },
  Progress: {
    tone: new Set(["accent", "ok", "warn", "error"]),
  },
  List: {},
  Badge: {
    tone: new Set(["neutral", "accent", "ok", "warn", "error", "collab", "review"]),
  },
  EmptyState: {},
  ActionButton: {
    variant: new Set(["primary", "secondary", "ghost", "danger"]),
  },
};

const KNOWN_NODE_KEYS = new Set([
  "type",
  "token",
  "text",
  "label",
  "description",
  "queryId",
  "actionId",
  "direction",
  "gap",
  "align",
  "justify",
  "columns",
  "surface",
  "padding",
  "variant",
  "tone",
  "clamp",
  "children",
]);

const UNSAFE_TEXT_RE =
  /[<>{}`]|:\/\/|www[.]|(?:javascript|data|file|mailto):|=>|\0/i;
const TOKEN_RE = /^--cd-[a-z-]+$/;
const utf8 = new TextEncoder();

export function isPlainWidgetText(v: unknown): v is string {
  if (typeof v !== "string") return false;
  if (v.trim() === "") return false;
  if (utf8.encode(v).length > 512) return false;
  return !UNSAFE_TEXT_RE.test(v);
}

/**
 * Checks for duplicate keys in raw JSON text (matching Go's strict() decoder).
 */
function hasDuplicateJsonKeys(raw: string): boolean {
  let i = 0;
  const n = raw.length;
  const skipWs = () => {
    while (i < n && (raw[i] === " " || raw[i] === "\t" || raw[i] === "\n" || raw[i] === "\r")) {
      i += 1;
    }
  };
  const readString = (): string => {
    if (raw[i] !== '"') throw new Error("expected string");
    const start = i;
    i += 1;
    while (i < n) {
      const ch = raw[i];
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === '"') {
        i += 1;
        return JSON.parse(raw.slice(start, i)) as string;
      }
      i += 1;
    }
    throw new Error("unterminated string");
  };
  const walk = (depth: number): boolean => {
    if (depth > 24) return true;
    skipWs();
    if (i >= n) throw new Error("eof");
    const ch = raw[i];
    if (ch === "{") {
      i += 1;
      skipWs();
      const seen = new Set<string>();
      if (raw[i] === "}") {
        i += 1;
        return false;
      }
      for (;;) {
        skipWs();
        const k = readString();
        if (seen.has(k)) return true;
        seen.add(k);
        skipWs();
        if (raw[i] !== ":") throw new Error("expected :");
        i += 1;
        if (walk(depth + 1)) return true;
        skipWs();
        if (raw[i] === ",") {
          i += 1;
          continue;
        }
        if (raw[i] === "}") {
          i += 1;
          return false;
        }
        throw new Error("expected , or }");
      }
    }
    if (ch === "[") {
      i += 1;
      skipWs();
      if (raw[i] === "]") {
        i += 1;
        return false;
      }
      for (;;) {
        if (walk(depth + 1)) return true;
        skipWs();
        if (raw[i] === ",") {
          i += 1;
          continue;
        }
        if (raw[i] === "]") {
          i += 1;
          return false;
        }
        throw new Error("expected , or ]");
      }
    }
    if (ch === '"') {
      readString();
      return false;
    }
    // number, true, false, null
    while (i < n && !",}] \t\n\r".includes(raw[i])) i += 1;
    return false;
  };
  try {
    return walk(0);
  } catch {
    return true;
  }
}

/**
 * Strict client-side Tier 1 widget validator matching Go's `internal/canvas/widget.go`.
 */
export function validateWidgetTree(raw: string): ValidatedWidget | null {
  if (typeof raw !== "string" || utf8.encode(raw).length > 32000) return null;
  if (hasDuplicateJsonKeys(raw)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const topKeys = Object.keys(obj);
  if (
    topKeys.length !== 3 ||
    obj.version !== "widget.v1" ||
    obj.theme !== "v2-b" ||
    !obj.root ||
    typeof obj.root !== "object" ||
    Array.isArray(obj.root)
  ) {
    return null;
  }

  const queries = new Set<WidgetQueryId>();
  let count = 0;
  let hasOpenWorkList = false;
  let canComplete = false;

  const validateNode = (rawNode: unknown, depth: number): boolean => {
    if (!rawNode || typeof rawNode !== "object" || Array.isArray(rawNode)) {
      return false;
    }
    count += 1;
    if (depth > 8 || count > 64) return false;

    const n = rawNode as Record<string, unknown>;
    for (const k of Object.keys(n)) {
      if (!KNOWN_NODE_KEYS.has(k)) return false;
    }
    const type = n.type;
    if (typeof type !== "string" || !(type in PRIMITIVE_PROP_ENUMS)) {
      return false;
    }
    const pType = type as WidgetPrimitiveType;

    // Validate token
    if (n.token !== undefined) {
      if (
        typeof n.token !== "string" ||
        !TOKEN_RE.test(n.token) ||
        !ALLOWED_WIDGET_TOKENS.has(n.token)
      ) {
        return false;
      }
    }

    // Validate style enums strictly per primitive
    const allowedProps = PRIMITIVE_PROP_ENUMS[pType];
    const styleKeys = [
      "direction",
      "gap",
      "align",
      "justify",
      "columns",
      "surface",
      "padding",
      "variant",
      "tone",
      "clamp",
    ] as const;
    for (const sk of styleKeys) {
      const val = n[sk];
      if (val === undefined) continue;
      const enumSet = allowedProps[sk];
      if (!enumSet) return false;
      if (sk === "columns") {
        if (typeof val !== "number" || !Number.isInteger(val) || !enumSet.has(String(val))) {
          return false;
        }
      } else if (sk === "clamp") {
        if (typeof val === "number") {
          if (!Number.isInteger(val) || !enumSet.has(String(val))) return false;
        } else if (val !== "none") {
          return false;
        }
      } else if (typeof val !== "string" || !enumSet.has(val)) {
        return false;
      }
    }

    if (n.label !== undefined && (pType !== "Progress" || !isPlainWidgetText(n.label))) {
      return false;
    }
    if (
      n.description !== undefined &&
      (pType !== "EmptyState" || !isPlainWidgetText(n.description))
    ) {
      return false;
    }

    const children = n.children;
    if (children !== undefined) {
      if (!Array.isArray(children)) return false;
    }
    const childList = (children as unknown[] | undefined) ?? [];

    if (childList.length > 0 && (pType === "List" || pType === "EmptyState")) {
      if (childList.length !== 1) return false;
      const only = childList[0] as Record<string, unknown>;
      if (!only || typeof only !== "object" || only.type !== "ActionButton") {
        return false;
      }
      if (pType === "List" && n.queryId !== "openWork") return false;
      if (!validateNode(only, depth + 1)) return false;
    } else if (childList.length > 0) {
      if (pType !== "Stack" && pType !== "Card" && pType !== "Grid") return false;
      if (n.queryId !== undefined || n.text !== undefined || n.actionId !== undefined) {
        return false;
      }
      for (const c of childList) {
        if (!validateNode(c, depth + 1)) return false;
      }
      return true;
    }

    switch (pType) {
      case "Stack":
      case "Grid":
      case "Card":
        return false; // require nonempty children
      case "Text":
      case "Badge":
      case "EmptyState":
        return (
          isPlainWidgetText(n.text) &&
          n.queryId === undefined &&
          n.actionId === undefined
        );
      case "List":
      case "Progress": {
        if (
          typeof n.queryId !== "string" ||
          !ALLOWED_WIDGET_QUERIES.has(n.queryId as WidgetQueryId) ||
          n.actionId !== undefined ||
          n.text !== undefined
        ) {
          return false;
        }
        const qid = n.queryId as WidgetQueryId;
        if (pType === "List" && qid === "openWork") {
          hasOpenWorkList = true;
        }
        queries.add(qid);
        return true;
      }
      case "ActionButton":
        canComplete = true;
        return (
          n.actionId === "complete" &&
          n.queryId === "openWork" &&
          n.text === undefined
        );
    }
  };

  if (!validateNode(obj.root, 1)) return null;
  if (canComplete && !hasOpenWorkList) return null;

  return {
    tree: parsed as WidgetTree,
    queries: Array.from(queries),
    canComplete,
  };
}

export function extractWidgetTitle(tree: WidgetTree): string {
  const findText = (node: WidgetNode): string | null => {
    if (node.type === "Text" && node.text) return node.text;
    for (const child of node.children ?? []) {
      const found = findText(child);
      if (found) return found;
    }
    return null;
  };
  return findText(tree.root) ?? "实时联动控件";
}

export interface WidgetPreset {
  id: string;
  label: string;
  prompt: string;
  description: string;
  tree: WidgetTree;
}

export const BUILTIN_WIDGET_PRESETS: readonly WidgetPreset[] = [
  {
    id: "open-work-tracker",
    label: "未完成工作事项",
    prompt: "在画布上放一个当前工作区未完成工作事项的实时联动卡片，支持快捷标记完成",
    description: "实时跟踪进行中与待处理的工作事项，可发起确认完成",
    tree: {
      version: "widget.v1",
      theme: "v2-b",
      root: {
        type: "Stack",
        direction: "vertical",
        gap: "md",
        children: [
          {
            type: "Stack",
            direction: "horizontal",
            align: "center",
            justify: "between",
            gap: "sm",
            children: [
              { type: "Text", text: "未完成工作事项", variant: "title" },
              { type: "Badge", text: "实时同步", tone: "accent" },
            ],
          },
          {
            type: "Card",
            surface: "tint",
            padding: "sm",
            children: [
              {
                type: "Progress",
                queryId: "openWork",
                label: "当前待推进事项",
                tone: "accent",
              },
            ],
          },
          {
            type: "List",
            queryId: "openWork",
            children: [
              {
                type: "ActionButton",
                queryId: "openWork",
                actionId: "complete",
                variant: "primary",
              },
            ],
          },
        ],
      },
    },
  },
  {
    id: "commitments-overview",
    label: "近期与到期承诺",
    prompt: "在画布上放一个近期与到期双向承诺的实时联动总览卡片",
    description: "聚合待定、已约定与已到期的双向承诺",
    tree: {
      version: "widget.v1",
      theme: "v2-b",
      root: {
        type: "Stack",
        direction: "vertical",
        gap: "md",
        children: [
          {
            type: "Stack",
            direction: "horizontal",
            align: "center",
            justify: "between",
            gap: "sm",
            children: [
              { type: "Text", text: "近期与到期承诺", variant: "title" },
              { type: "Badge", text: "双向承诺", tone: "collab" },
            ],
          },
          {
            type: "Card",
            surface: "tint",
            padding: "sm",
            children: [
              {
                type: "Progress",
                queryId: "dueCommitments",
                label: "已到期需关注",
                tone: "warn",
              },
            ],
          },
          {
            type: "List",
            queryId: "openCommitments",
          },
        ],
      },
    },
  },
  {
    id: "people-documents-digest",
    label: "团队与文档一览",
    prompt: "在画布上放一个团队成员与近期本地文档的联动概览卡片",
    description: "快速查看组织成员与最近更新的本地文档",
    tree: {
      version: "widget.v1",
      theme: "v2-b",
      root: {
        type: "Stack",
        direction: "vertical",
        gap: "md",
        children: [
          { type: "Text", text: "团队与文档一览", variant: "title" },
          {
            type: "Grid",
            columns: 2,
            gap: "sm",
            children: [
              {
                type: "Card",
                surface: "tint",
                padding: "sm",
                children: [
                  { type: "Text", text: "协作成员", variant: "subtitle" },
                  { type: "List", queryId: "people" },
                ],
              },
              {
                type: "Card",
                surface: "tint",
                padding: "sm",
                children: [
                  { type: "Text", text: "本地文档", variant: "subtitle" },
                  { type: "List", queryId: "documents" },
                ],
              },
            ],
          },
        ],
      },
    },
  },
];

export const SAMPLE_WIDGET_ROWS: Record<WidgetQueryId, Row[]> = {
  openWork: [
    {
      ref: { kind: "work_item", id: "sample_wi_1", revision: 1 },
      title: "完成季度客户汇报材料定稿",
      status: "in_progress",
    },
    {
      ref: { kind: "work_item", id: "sample_wi_2", revision: 1 },
      title: "核对下周产品评审议程与参会名单",
      status: "todo",
    },
    {
      ref: { kind: "work_item", id: "sample_wi_3", revision: 1 },
      title: "整理设计走查反馈并归档",
      status: "in_review",
    },
  ],
  openCommitments: [
    {
      ref: { kind: "commitment", id: "sample_cm_1", revision: 1 },
      title: "周五前向林澄同步预算测算表",
      status: "agreed",
    },
    {
      ref: { kind: "commitment", id: "sample_cm_2", revision: 1 },
      title: "确认下月供应商回访窗口",
      status: "tentative",
    },
  ],
  dueCommitments: [
    {
      ref: { kind: "commitment", id: "sample_cm_due_1", revision: 1 },
      title: "今日下班前发出合同修订意见",
      status: "agreed",
    },
  ],
  people: [
    {
      ref: { kind: "entity", id: "sample_ent_1", revision: 1 },
      title: "林澄",
      status: "person",
    },
    {
      ref: { kind: "entity", id: "sample_ent_2", revision: 1 },
      title: "周予安",
      status: "person",
    },
  ],
  documents: [
    {
      ref: { kind: "document", id: "sample_doc_1", revision: 1 },
      title: "Q4 协作目标与交付清单",
      status: "",
    },
    {
      ref: { kind: "document", id: "sample_doc_2", revision: 1 },
      title: "客户访谈纪要汇总",
      status: "",
    },
  ],
};

export function labelRowStatus(status: string, kind?: string): {
  label: string;
  tone: "neutral" | "accent" | "ok" | "warn" | "error" | "collab" | "review";
} {
  switch (status) {
    case "todo":
      return { label: "待开始", tone: "neutral" };
    case "in_progress":
      return { label: "进行中", tone: "accent" };
    case "in_review":
      return { label: "待复核", tone: "review" };
    case "blocked":
      return { label: "受阻", tone: "error" };
    case "done":
      return { label: "已完成", tone: "ok" };
    case "cancelled":
      return { label: "已取消", tone: "neutral" };
    case "agreed":
      return { label: "已约定", tone: "collab" };
    case "tentative":
      return { label: "待确认", tone: "warn" };
    case "fulfilled":
      return { label: "已履约", tone: "ok" };
    case "person":
      return { label: "成员", tone: "neutral" };
    case "team":
      return { label: "团队", tone: "collab" };
    case "organization":
      return { label: "组织", tone: "neutral" };
    default:
      if (kind === "document") return { label: "文档", tone: "neutral" };
      return { label: status || "已记录", tone: "neutral" };
  }
}

export function queryLabel(queryId: WidgetQueryId): string {
  switch (queryId) {
    case "openWork":
      return "未完成工作事项";
    case "openCommitments":
      return "进行中承诺";
    case "dueCommitments":
      return "已到期承诺";
    case "people":
      return "组织与成员";
    case "documents":
      return "本地文档";
  }
}
