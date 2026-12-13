import { CrepeBuilder } from "@milkdown/crepe/builder";
import { trailingConfig } from "@milkdown/kit/plugin/trailing";
import {
  parserCtx,
  editorViewCtx,
  editorViewOptionsCtx,
  remarkStringifyOptionsCtx,
} from "@milkdown/kit/core";
import { uploadConfig } from "@milkdown/kit/plugin/upload";
import { linkAttr } from "@milkdown/kit/preset/commonmark";
import { insertTableCommand } from "@milkdown/kit/preset/gfm";
import {
  addColumnAfter,
  addRowAfter,
  deleteColumn,
  deleteRow,
  isInTable,
  selectedRect,
} from "@milkdown/kit/prose/tables";
import type { EditorView, NodeViewConstructor } from "@milkdown/kit/prose/view";
import { gfmTableToMarkdown } from "mdast-util-gfm-table";
import { visit } from "unist-util-visit";
import { $remark, callCommand } from "@milkdown/kit/utils";
import "@milkdown/kit/prose/view/style/prosemirror.css";
import { codeView } from "./diagram";
import { imageView, type DocumentImages } from "./images";

// GFM consumes a backslash to escape a table pipe. Separate the literal
// backslashes and the pipe into adjacent code spans with an empty comment
// so their backtick fences cannot merge. No HTML is rendered.
const separator = "<!---->";
const writeCode = gfmTableToMarkdown().handlers!.inlineCode!;
const tableCode = $remark("tableCode", () => () => (tree) => {
  visit(tree, "tableCell", (cell) => {
    visit(cell, "html", (gap, i, parent) => {
      if (gap.value !== separator || i === undefined || !parent) return;
      const left = parent.children[i - 1];
      const right = parent.children[i + 1];
      if (
        left?.type === "inlineCode" &&
        left.value.endsWith("\\") &&
        right?.type === "inlineCode" &&
        right.value.startsWith("|")
      ) {
        parent.children.splice(i, 1);
        return i;
      }
    });
  });
});

// A complete replacement can lose the non-inclusive code mark at both ends.
function selectedCode(view: EditorView, from: number, to: number) {
  if (from === to) return;
  const node = view.state.doc.resolve(from).nodeAfter;
  if (node?.isText && to - from <= node.nodeSize)
    return node.marks.find((mark) => mark.type.name === "inlineCode");
}

const listView: NodeViewConstructor = (node, view, getPos) => {
  const dom = document.createElement("li");
  if (node.attrs.checked == null) return { dom, contentDOM: dom };
  const check = document.createElement("input");
  check.type = "checkbox";
  check.checked = node.attrs.checked;
  check.contentEditable = "false";
  check.setAttribute("aria-label", "完成任务");
  check.onchange = () => {
    const pos = getPos();
    if (pos !== undefined)
      view.dispatch(
        view.state.tr
          .setNodeMarkup(pos, undefined, {
            ...node.attrs,
            checked: check.checked,
          })
          .setMeta("taskToggle", pos),
      );
  };
  const contentDOM = document.createElement("div");
  dom.className = "cd-check";
  dom.append(check, contentDOM);
  return { dom, contentDOM, stopEvent: (e) => e.target === check };
};

export const tableActions = {
  加行: addRowAfter,
  加列: addColumnAfter,
  删行: deleteRow,
  删列: deleteColumn,
};

export function richEditor(
  root: HTMLElement,
  value: string,
  read: DocumentImages["read"],
  change: (value: string) => void,
  table: (inside: boolean) => void,
) {
  const crepe = new CrepeBuilder({
    root,
    defaultValue: value,
    preserveSource: true,
  });
  crepe.editor.use(tableCode);
  let ready = false;
  let source = value;
  const view = () => crepe.editor.action((ctx) => ctx.get(editorViewCtx));
  crepe.editor.config((ctx) => {
    // Milkdown neutralizes non-web protocols in href. Keep only the validated
    // entity id for local navigation without relaxing URL sanitization.
    ctx.set(linkAttr.key, (mark) => {
      const id = /^codesk:\/\/entity\/([\w-]+)$/.exec(mark.attrs.href)?.[1];
      return id ? { "data-entity-id": id } : {};
    });
    // The default trailing paragraph can rewrite a final table on selection alone.
    ctx.update(trailingConfig.key, (options) => ({
      ...options,
      shouldAppend: () => false,
    }));
    ctx.update(remarkStringifyOptionsCtx, (options) => ({
      ...options,
      handlers: {
        ...options.handlers,
        text(node, parent, state, info) {
          const value = options.handlers!.text!(node, parent, state, info);
          // GFM trims cell padding. Encode only the outer spaces after
          // Markdown escaping so they survive as literal text on reload.
          if (parent?.type !== "tableCell") return value;
          const leading = parent.children[0] === node && value.startsWith(" ");
          const trailing =
            parent.children.at(-1) === node && value.endsWith(" ");
          let escaped = leading ? value.replace(/^ /, "&#32;") : value;
          if (trailing) escaped = escaped.replace(/ $/, "&#32;");
          return escaped;
        },
        inlineCode(
          node: { type: "inlineCode"; value: string },
          parent,
          state,
          info,
        ) {
          if (!state.stack.includes("tableCell") || !node.value.includes("\\|"))
            return writeCode(node, parent, state, info);
          return node.value
            .split(/(?<=\\)(?=\|)/)
            .map((value) => writeCode({ ...node, value }, parent, state, info))
            .join(separator);
        },
      },
      bullet: "-" as const,
    }));
    // File events are handled before either editor. Never fall back to blob URLs.
    ctx.update(uploadConfig.key, (options) => ({
      ...options,
      uploader: async () => [],
    }));
    ctx.update(editorViewOptionsCtx, (options) => ({
      ...options,
      nodeViews: {
        image: imageView(read),
        code_block: codeView,
        list_item: listView,
      },
      // Milkdown parses plain clipboard text as Markdown. A single line
      // in one cell is literal input, including spaces and code delimiters.
      handlePaste(view, event) {
        const { state } = view;
        const { $from, $to } = state.selection;
        const data = event.clipboardData;
        if (
          !isInTable(state) ||
          !$from.sameParent($to) ||
          !$from.parent.inlineContent ||
          !data ||
          data.files.length ||
          data.getData("text/html")
        )
          return false;
        const text = data.getData("text/plain");
        if (!text || /[\r\n]/.test(text)) return false;
        const code = selectedCode(view, $from.pos, $to.pos);
        const tr = state.tr.insertText(text);
        if (code) tr.addMark($from.pos, $from.pos + text.length, code);
        view.dispatch(
          tr
            .setMeta("paste", true)
            .setMeta("uiEvent", "paste")
            .scrollIntoView(),
        );
        return true;
      },
      // Input rules assume only the last character is new. Applying them
      // to a batch can delete text at offsets in the previous cell value.
      handleTextInput(view, from, to, text, defaultTransaction) {
        if (!isInTable(view.state)) return false;
        const code = selectedCode(view, from, to);
        if (!code && text.length <= 1) return false;
        const tr = defaultTransaction();
        if (code) tr.addMark(from, from + text.length, code);
        view.dispatch(tr);
        return true;
      },
      dispatchTransaction(this: EditorView, tr) {
        const before = this.state;
        const after = before.apply(tr);
        this.updateState(after);
        if (!ready) return;
        table(isInTable(after));
        if (before.doc.eq(after.doc)) return;
        // Keep even the original list marker and surrounding blank lines.
        // A marker inside a fence must never be mistaken for the clicked task.
        const pos = tr.getMeta("taskToggle");
        if (pos !== undefined) {
          let index = 0;
          before.doc.nodesBetween(0, pos, (node, offset) => {
            if (
              offset < pos &&
              node.type.name === "list_item" &&
              node.attrs.checked != null
            )
              index++;
          });
          const candidate = source.replace(
            /^(\s*(?:[-+*]|\d+[.)])\s+\[)([ xX])\]/gm,
            (match, prefix, mark) =>
              index-- === 0 ? prefix + (mark === " " ? "x" : " ") + "]" : match,
          );
          const task = after.doc.nodeAt(pos);
          if (
            candidate !== source &&
            task &&
            ctx.get(parserCtx)(candidate).nodeAt(pos)?.eq(task)
          ) {
            source = candidate;
            change(source);
            return;
          }
        }
        source = crepe.getMarkdown();
        change(source);
      },
    }));
  });
  return {
    async create() {
      await crepe.create();
      view().state.doc.descendants((node) => {
        if (node.type.name === "html") throw new Error("请在源码中编辑 HTML");
      });
      ready = true;
      table(isInTable(view().state));
      return crepe.getMarkdown();
    },
    async destroy() {
      ready = false;
      await crepe.destroy();
    },
    insert(path: string, alt: string) {
      const editor = view();
      const image = editor.state.schema.nodes.image.create({ src: path, alt });
      editor.dispatch(editor.state.tr.replaceSelectionWith(image));
      editor.focus();
    },
    command(action: keyof typeof tableActions | "插入表格") {
      const editor = view();
      const { state, dispatch } = editor;
      if (action === "插入表格") {
        if (!isInTable(state))
          crepe.editor.action(
            callCommand(insertTableCommand.key, { row: 2, col: 2 }),
          );
      } else if (isInTable(state)) {
        const rect = selectedRect(state);
        if (
          action === "删行" &&
          (!rect.top || rect.bottom - rect.top >= rect.map.height - 1)
        )
          return;
        if (action === "删列" && rect.right - rect.left >= rect.map.width)
          return;
        tableActions[action](state, dispatch);
      }
      editor.focus();
    },
  };
}
