import { useEffect, useState, useRef } from "react";
import type { WorkspaceClient } from "../services/workspaceClient";
import type {
  ChatAnswer,
  ChatRequest,
  ModelStatus,
} from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import { ChatConsent } from "./ChatConsent";
import { emptySources } from "./chatSources";
import type { ReferenceChoice } from "./useChatReferences";

export type ReviewState = {
  task: string;
  note?: string;
  retry?: boolean;
  canvas?: boolean;
  lookup?: boolean;
  assignment?: boolean;
  batchId?: string;
  pending?: boolean;
};

// Follow the receipt chain, never infer permission to retry from the text of a bubble.
export async function readReview(
  ws: WorkspaceClient,
  task: string,
): Promise<ReviewState> {
  const seen = new Set<string>();
  while (task && !seen.has(task)) {
    seen.add(task);
    const [state, list, review] = await Promise.all([
      ws.chatStatus(task),
      ws.batchesByTask(task),
      ws.chatReviewStatus(task),
    ]);
    if (list.length) {
      const batch = await ws.showBatch(list[0].batchId);
      if (batch.task !== task || batch.batchId !== list[0].batchId)
        throw Error();
      return { task, batchId: batch.batchId, note: "已找到原建议，请核对。" };
    }
    if (state !== "completed")
      return {
        task,
        note:
          state === "unknown"
            ? "这次请求可能已发出，请再次核对。"
            : "尚未确认整理结果，请稍后核对。",
        pending: true,
      };
    if (review.state === "continued" && review.nextTask) {
      task = review.nextTask;
      continue;
    }
    if (review.state === "retry")
      return {
        task,
        retry: true,
        note: "未生成建议。仅重试整理需要重新确认模型处理。",
      };
    if (review.state === "lookup") return { task, lookup: true };
    if (review.state === "assignment") return { task, assignment: true };
    if (review.state === "canvas") return { task, canvas: true };
    return {
      task,
      note: review.state === "done" ? "整理已完成。" : "没有可恢复的整理快照。",
    };
  }
  throw Error();
}
export function reviewFromAnswer(
  task: string,
  answer: ChatAnswer,
): ReviewState {
  return {
    task,
    note: answer.reviewNote,
    pending: answer.retryReview,
    canvas: answer.canvas === true,
    lookup: answer.lookup === true,
    assignment: answer.assignment === true,
    batchId: answer.batch?.batchId,
  };
}
type Props = {
  audience?: string[];
  workspace: WorkspaceClient;
  model: ModelStatus | null;
  sessionId: string;
  question?: string;
  state: ReviewState;
  disabled: boolean;
  update: (state: ReviewState) => void;
  onMutated: () => void;
};
export function ChatReview({
  audience,
  workspace,
  model,
  sessionId,
  question,
  state,
  disabled,
  update,
  onMutated,
}: Props) {
  const [preview, setPreview] = useState(false);
  const [checking, setChecking] = useState(false);
  const [draft, setDraft] = useState(emptySources);
  const [chosen, setChosen] = useState<ReferenceChoice[]>([]);
  const generation = useRef(0);
  const running = useRef(false);
  useEffect(() => {
    const reset = () => {
      generation.current++;
      setPreview(false);
      setChecking(false);
    };
    window.addEventListener("codesk:access-changed", reset);
    return () => {
      generation.current++;
      window.removeEventListener("codesk:access-changed", reset);
    };
  }, [sessionId, model?.baseUrl, model?.model]);
  async function check(retry: boolean) {
    if (running.current || disabled) return;
    const version = ++generation.current;
    setChecking(true);
    try {
      const result = await readReview(workspace, state.task);
      if (generation.current !== version) return;
      update(result);
      if (retry && result.retry && question && model?.hasKey) setPreview(true);
    } catch {
      if (generation.current === version)
        update({
          task: state.task,
          pending: true,
          note: "核对失败，本次未重试。",
        });
    } finally {
      if (generation.current === version) setChecking(false);
    }
  }
  async function send(q: ChatRequest) {
    if (
      running.current ||
      disabled ||
      q.reviewOf !== state.task ||
      q.sessionId !== sessionId ||
      !q.manualOnly
    )
      return;
    running.current = true;
    setPreview(false);
    update({ task: state.task, note: "正在仅整理…", pending: true });
    try {
      const answer = await workspace.chat(q);
      update(reviewFromAnswer(q.task, answer));
      if (answer.batch) onMutated();
    } catch {
      update({
        task: state.task,
        pending: true,
        note: "整理结果待核对，未重复提问。",
      });
    } finally {
      running.current = false;
    }
  }
  if (!state.note && !state.pending && !state.retry) return null;
  return (
    <div>
      {state.note && <p role="status">{state.note}</p>}
      {(state.pending || state.retry) && (
        <button
          className="cd-chat-action"
          disabled={disabled || checking || running.current}
          onClick={() => void check(!!state.retry)}
        >
          {checking ? "正在核对…" : state.retry ? "仅重试整理" : "核对整理结果"}
        </button>
      )}
      {state.retry && (!question || !model?.hasKey) && (
        <span>原话或模型不可用，无法重试。</span>
      )}
      {preview && question && model && (
        <ChatConsent
          workspace={workspace}
          model={model}
          sessionId={sessionId}
          question={question}
          audience={audience}
          reviewOf={state.task}
          chosen={chosen}
          setChosen={setChosen}
          draft={draft}
          update={setDraft}
          cancel={() => setPreview(false)}
          send={send}
        />
      )}
    </div>
  );
}
