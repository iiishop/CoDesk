import { markdown } from "@codemirror/lang-markdown";
import {
  Compartment,
  EditorState,
  RangeSetBuilder,
} from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  keymap,
  placeholder as cmPlaceholder,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from "@codemirror/view";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Entity } from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";

const ENTITY_LINK_RE = /\[([^\]]+)\]\(codesk:\/\/entity\/([A-Za-z0-9_-]+)\)/g;

export interface MarkdownCodeMirrorProps {
  value: string;
  readOnly?: boolean;
  entities: Entity[];
  resolvedNames: Record<string, { name: string; canonicalId: string } | null>;
  insertTrigger?: number;
  highlight?: { from: number; to: number };
  onChange: (next: string) => void;
  onSaveShortcut?: () => void;
  onClickEntityRef: (entityId: string) => void;
  onInsertEntityRef?: (entity: Entity) => void;
}

class EntityRefWidget extends WidgetType {
  constructor(
    readonly entityId: string,
    readonly fallbackLabel: string,
    readonly resolved: { name: string; canonicalId: string } | null | undefined,
    readonly onClick: (id: string) => void,
  ) {
    super();
  }

  eq(other: EntityRefWidget): boolean {
    return (
      other.entityId === this.entityId &&
      other.fallbackLabel === this.fallbackLabel &&
      other.resolved?.name === this.resolved?.name &&
      other.resolved?.canonicalId === this.resolved?.canonicalId
    );
  }

  toDOM(): HTMLElement {
    const btn = document.createElement("button");
    btn.type = "button";
    const missing = this.resolved === null;
    btn.className = missing
      ? "cd-cm-entity-chip cd-cm-entity-chip--missing"
      : "cd-cm-entity-chip";
    btn.textContent = missing
      ? "已删除实体"
      : `@${this.resolved?.name ?? this.fallbackLabel}`;
    btn.title = missing
      ? `原实体 ${this.entityId} 已被删除`
      : `跳转到实体档案 (${this.resolved?.canonicalId ?? this.entityId})`;
    btn.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.onClick(this.resolved?.canonicalId ?? this.entityId);
    });
    return btn;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

const codeskEditorTheme = EditorView.theme({
  "&": {
    fontSize: "15px",
    lineHeight: "1.72",
    color: "var(--cd-text)",
    fontFamily: "var(--cd-font-sans)",
    backgroundColor: "transparent",
  },
  ".cm-scroller": {
    fontFamily: "var(--cd-font-sans)",
    lineHeight: "1.72",
    overflow: "visible",
  },
  ".cm-content": {
    padding: "0",
    minHeight: "360px",
    caretColor: "var(--cd-accent)",
  },
  ".cm-line": {
    padding: "1px 0",
  },
  "&.cm-focused": {
    outline: "none",
  },
  ".cm-selectionBackground, ::selection": {
    backgroundColor: "rgba(58, 99, 230, 0.16) !important",
  },
  ".cm-activeLine": {
    backgroundColor: "rgba(58, 99, 230, 0.028)",
    borderRadius: "6px",
  },
  ".cm-placeholder": {
    color: "var(--cd-text-muted)",
  },
});

export function MarkdownCodeMirror({
  value,
  readOnly = false,
  entities,
  resolvedNames,
  insertTrigger = 0,
  highlight,
  onChange,
  onSaveShortcut,
  onClickEntityRef,
  onInsertEntityRef,
}: MarkdownCodeMirrorProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const readOnlyCompartment = useRef(new Compartment());
  const anchorCompartment = useRef(new Compartment());
  const decoCompartment = useRef(new Compartment());

  const onChangeRef = useRef(onChange);
  const onSaveRef = useRef(onSaveShortcut);
  const onClickEntityRefRef = useRef(onClickEntityRef);
  onChangeRef.current = onChange;
  onSaveRef.current = onSaveShortcut;
  onClickEntityRefRef.current = onClickEntityRef;

  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionFrom, setMentionFrom] = useState<number>(0);
  const [mentionIndex, setMentionIndex] = useState<number>(0);

  const entityLookup = useMemo(() => {
    const map: Record<string, { name: string; canonicalId: string } | null> = {
      ...resolvedNames,
    };
    for (const e of entities) {
      map[e.ref.id] = { name: e.name, canonicalId: e.ref.id };
    }
    return map;
  }, [entities, resolvedNames]);

  const mentionCandidates = useMemo(() => {
    if (mentionQuery === null) return [];
    const q = mentionQuery.trim().toLowerCase();
    return entities
      .filter(
        (e) =>
          !q ||
          e.name.toLowerCase().includes(q) ||
          e.aliases?.some((a) => a.text.toLowerCase().includes(q)),
      )
      .slice(0, 6);
  }, [entities, mentionQuery]);

  const makeDecoPlugin = useMemo(() => {
    return ViewPlugin.fromClass(
      class {
        decorations: DecorationSet;
        constructor(view: EditorView) {
          this.decorations = this.build(view);
        }
        update(update: ViewUpdate) {
          if (update.docChanged || update.viewportChanged || update.selectionSet) {
            this.decorations = this.build(update.view);
          }
        }
        build(view: EditorView): DecorationSet {
          const builder = new RangeSetBuilder<Decoration>();
          const sel = view.state.selection.main;
          const doc = view.state.doc;

          for (let lineNo = 1; lineNo <= doc.lines; lineNo++) {
            const line = doc.line(lineNo);
            const lineText = line.text;

            // P1-5: Lightweight Markdown line typography decorations
            let lineClass = "";
            if (/^#\s+/.test(lineText)) {
              lineClass = "cd-cm-h1";
            } else if (/^##\s+/.test(lineText)) {
              lineClass = "cd-cm-h2";
            } else if (/^###\s+/.test(lineText)) {
              lineClass = "cd-cm-h3";
            } else if (/^>\s*/.test(lineText)) {
              lineClass = "cd-cm-quote";
            } else if (/^[-*]\s+/.test(lineText)) {
              lineClass = "cd-cm-list-item";
            }
            if (lineClass) {
              builder.add(
                line.from,
                line.from,
                Decoration.line({ class: lineClass }),
              );
            }

            // Inline stable entity reference chips
            ENTITY_LINK_RE.lastIndex = 0;
            let match: RegExpExecArray | null;
            while ((match = ENTITY_LINK_RE.exec(lineText)) !== null) {
              const from = line.from + match.index;
              const to = from + match[0].length;
              if (!readOnly && sel.from > from && sel.to < to) {
                continue;
              }
              const label = match[1];
              const id = match[2];
              const resolved =
                id in entityLookup ? entityLookup[id] : undefined;
              builder.add(
                from,
                to,
                Decoration.replace({
                  widget: new EntityRefWidget(id, label, resolved, (targetId) =>
                    onClickEntityRefRef.current(targetId),
                  ),
                }),
              );
            }
          }
          return builder.finish();
        }
      },
      { decorations: (v) => v.decorations },
    );
  }, [entityLookup, readOnly]);

  // Mount CodeMirror 6 once
  useEffect(() => {
    if (!hostRef.current) return;

    const editorKeys = keymap.of([
      // Native Ctrl+End only sees the rendered portion of a virtualized document.
      {
        key: "Mod-End",
        run(view) {
          view.dispatch({
            selection: { anchor: view.state.doc.length },
            scrollIntoView: true,
          });
          return true;
        },
      },
      {
        key: "Mod-s",
        run: () => {
          onSaveRef.current?.();
          return true;
        },
      },
    ]);

    const state = EditorState.create({
      doc: value,
      extensions: [
        markdown(),
        EditorView.contentAttributes.of({ tabindex: "0" }),
        EditorView.lineWrapping,
        codeskEditorTheme,
        cmPlaceholder("开始撰写本地文档，输入 @ 可插入稳定人物或组织引用…"),
        editorKeys,
        readOnlyCompartment.current.of([EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)]),
        anchorCompartment.current.of([]),
        decoCompartment.current.of(makeDecoPlugin),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            const nextDoc = update.state.doc.toString();
            onChangeRef.current(nextDoc);
          }
          if (update.docChanged || update.selectionSet) {
            const head = update.state.selection.main.head;
            const line = update.state.doc.lineAt(head);
            const before = line.text.slice(0, head - line.from);
            const m = before.match(/(?:^|\s)@([^\s@]{0,24})$/);
            if (m && !update.state.readOnly) {
              setMentionQuery(m[1]);
              setMentionFrom(head - m[1].length - 1);
              setMentionIndex(0);
            } else {
              setMentionQuery(null);
            }
          }
        }),
      ],
    });

    const view = new EditorView({
      state,
      parent: hostRef.current,
    });
    viewRef.current = view;

    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, []);

  // Sync external document value changes (switching doc / previewing revision)
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (current !== value) {
      view.dispatch({
        changes: { from: 0, to: current.length, insert: value },
      });
    }
  }, [value]);

  // Sync readOnly & decoration plugin updates
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: [
        readOnlyCompartment.current.reconfigure(
          [EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)],
        ),
        decoCompartment.current.reconfigure(makeDecoPlugin),
      ],
    });
  }, [readOnly, makeDecoPlugin]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    if (!highlight || highlight.to > view.state.doc.length) {
      view.dispatch({ effects: anchorCompartment.current.reconfigure([]) });
      return;
    }
    const { from, to } = highlight;
    view.dispatch({
      selection: { anchor: from, head: to },
      effects: [
        anchorCompartment.current.reconfigure(EditorView.decorations.of(
          Decoration.set([Decoration.mark({ class: "cd-source-highlight" }).range(from, to)]),
        )),
        EditorView.scrollIntoView(from, { y: "center" }),
      ],
    });
    view.focus();
  }, [highlight]);

  // External trigger to open @ mention popover
  useEffect(() => {
    if (insertTrigger <= 0 || readOnly) return;
    const view = viewRef.current;
    if (!view) return;
    const head = view.state.selection.main.head;
    view.dispatch({
      changes: { from: head, to: head, insert: "@" },
      selection: { anchor: head + 1 },
    });
    view.focus();
  }, [insertTrigger, readOnly]);

  const handleSelectMention = (entity: Entity) => {
    const view = viewRef.current;
    if (!view) return;
    const head = view.state.selection.main.head;
    const token = `[${entity.name}](codesk://entity/${entity.ref.id}) `;
    view.dispatch({
      changes: { from: mentionFrom, to: head, insert: token },
      selection: { anchor: mentionFrom + token.length },
    });
    setMentionQuery(null);
    view.focus();
    onInsertEntityRef?.(entity);
  };

  return (
    <div style={{ position: "relative" }}>
      <div
        ref={hostRef}
        data-testid="codemirror-editor"
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || mentionQuery === null || mentionCandidates.length === 0) return;
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setMentionIndex((i) => (i + 1) % mentionCandidates.length);
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setMentionIndex(
              (i) =>
                (i - 1 + mentionCandidates.length) % mentionCandidates.length,
            );
          } else if (e.key === "Enter") {
            e.preventDefault();
            handleSelectMention(mentionCandidates[mentionIndex] ?? mentionCandidates[0]);
          } else if (e.key === "Escape") {
            e.preventDefault();
            setMentionQuery(null);
          }
        }}
      />

      {mentionQuery !== null && !readOnly && (
        <div
          className="cd-popover-menu"
          role="listbox"
          aria-label="插入稳定实体引用"
          style={{
            position: "sticky",
            bottom: 12,
            left: 0,
            right: "auto",
            width: 264,
            maxHeight: 220,
            overflowY: "auto",
            marginTop: 8,
          }}
        >
          <div className="cd-search-group-title">插入稳定实体引用 (@)</div>
          {mentionCandidates.length === 0 ? (
            <div style={{ padding: "8px 10px", fontSize: 12.5, color: "var(--cd-text-muted)" }}>
              未匹配到实体
            </div>
          ) : (
            mentionCandidates.map((ent, idx) => (
              <button
                key={ent.ref.id}
                type="button"
                role="option"
                aria-selected={idx === mentionIndex}
                className={`cd-menu-item ${idx === mentionIndex ? "is-active" : ""}`}
                style={
                  idx === mentionIndex
                    ? { background: "var(--cd-surface-tint)", color: "var(--cd-accent)" }
                    : undefined
                }
                onMouseDown={(e) => {
                  e.preventDefault();
                  handleSelectMention(ent);
                }}
              >
                <span style={{ fontWeight: 580 }}>{ent.name}</span>
                <span className="cd-hint cd-mono" style={{ marginLeft: "auto" }}>
                  {ent.kind}
                </span>
              </button>
            ))
          )}
        </div>
      )}
    </div>
  );
}
