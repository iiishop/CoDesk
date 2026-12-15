import type * as Agent from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/agent";

export type ChatFlowClient = {
  [
    K in
      | "ChatFlow"
      | "PauseChat"
      | "ResumeChat"
      | "SubmitChatInput"
      | "ResolveChatInput"
      | "DecideChatInput"
      | "PreviewChatWork"
      | "ConfirmChatWork"
  ]: (...args: Parameters<(typeof Agent)[K]>) => Promise<Awaited<ReturnType<(typeof Agent)[K]>>>;
};
