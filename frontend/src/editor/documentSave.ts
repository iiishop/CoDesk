import type { WorkspaceClient } from "../services/workspaceClient";
import type {
  Document,
  DocumentDraft,
} from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";

type Fields = Pick<DocumentDraft, "title" | "markdown">;
const equal = (a: Fields, b: Fields) =>
  a.title === b.title && a.markdown === b.markdown;

// One session per open document. Await flush() before navigation or restore.
// A late receipt advances the Go revision but never replaces newer draft text.
export function documentSave(
  workspace: Pick<WorkspaceClient, "saveDocument">,
  initial: Document,
  notify: (
    state: "saving" | "dirty" | "saved",
    receipt?: Document,
    error?: unknown,
  ) => void,
) {
  let saved = initial;
  let draft: Fields = { title: initial.title, markdown: initial.markdown };
  let sequence = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: Promise<boolean> | undefined;
  let disposed = false;

  async function flush(): Promise<boolean> {
    clearTimeout(timer);
    if (pending && !(await pending)) return false;
    if (disposed) return false;
    if (pending) return flush();
    if (equal(draft, saved)) {
      notify("saved");
      return true;
    }
    const snapshot = {
      ...draft,
      ref: saved.ref,
      title: draft.title.trim() || "未命名文档",
    };
    const version = sequence;
    notify("saving");
    pending = (async () => workspace.saveDocument(snapshot))()
      .then((receipt) => {
        if (disposed || receipt.ref.id !== snapshot.ref.id)
          throw new Error("文档已切换");
        saved = receipt;
        if (version === sequence) {
          draft = { title: receipt.title, markdown: receipt.markdown };
          notify("saved", receipt);
        } else {
          notify("dirty", receipt);
        }
        return true;
      })
      .catch((error) => {
        if (!disposed) notify("dirty", undefined, error);
        return false;
      })
      .finally(() => {
        pending = undefined;
      });
    const success = await pending;
    return success && !disposed && version === sequence;
  }

  function edit(change: Partial<Fields>) {
    if (disposed) return;
    const next = { ...draft, ...change };
    if (equal(next, draft)) return;
    draft = next;
    sequence++;
    clearTimeout(timer);
    if (!pending && equal(draft, saved)) return notify("saved");
    notify("dirty");
    timer = setTimeout(() => void flush(), 1200);
  }
  return {
    get saved() {
      return saved;
    },
    get dirty() {
      return !!pending || !equal(draft, saved);
    },
    edit,
    flush,
    dispose() {
      disposed = true;
      clearTimeout(timer);
    },
  };
}
