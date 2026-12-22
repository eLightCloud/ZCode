import { createMessageId, type MessageWithParts, type TurnId } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type {
  SelectionSideChatCreateOptions,
  WorkspaceForkResult,
} from "../workspace-recovery-types.js";
import {
  buildAtomicConversationForkBundle,
  stableForkError,
} from "../session-fork-commit/index.js";
import { forkSourceMessagesForSession } from "./fork-history.js";
/**
 * 副屏创建使用父 active transcript 的稳定落盘边界。正在生成时只保留已提交的本轮
 * real-user input，排除其后的 assistant/tool 增量；goal、queue 与阻塞运行态不复制。
 */
export async function createSelectionSideConversation(
  this: AgentRuntimeInternal,
  options: SelectionSideChatCreateOptions,
): Promise<WorkspaceForkResult> {
  if (!options.sourceCommandId.trim()) {
    throw stableForkError("Selection side chat sourceCommandId must not be empty");
  }
  if (!this.sessionStore?.commitForkFromSource) {
    throw stableForkError("Selection side chat requires commitForkFromSource");
  }
  let copiedMessageCount = 0;
  let targetMessageId = createMessageId();
  const child = await this.sessionStore.commitForkFromSource({
    sessionID: this.sessionId,
    build: ({ session: parentSession, messages }) => {
      const activeMessages = forkSourceMessagesForSession(messages, parentSession);
      const history = selectionSideChatHistoryMessages(activeMessages, this.activeTurn?.turnId);
      copiedMessageCount = history.length;
      targetMessageId = history.at(-1)?.info.id ?? targetMessageId;
      return buildAtomicConversationForkBundle(this, {
        modelSelection: options.modelSelection,
        goalBoundary: { kind: "none" },
        kind: "selection_side_chat",
        messages: history,
        parentSession,
        revisionAtDecision: options.revisionAtDecision,
        sourceCommandId: options.sourceCommandId,
        targetMessageId,
        traceContext: options.traceContext ?? this.rootTraceContext,
      });
    },
  });
  return {
    copiedMessageCount,
    forkedSessionId: child.id,
    parentSessionId: this.sessionId,
    targetMessageId,
    restoredFiles: [],
    response: `Created selection side chat ${child.id}.`,
  };
}

export function selectionSideChatHistoryMessages(
  activeMessages: readonly MessageWithParts[],
  activeTurnId?: TurnId,
): MessageWithParts[] {
  if (!activeTurnId) return [...activeMessages];
  const activeUserIndex = activeMessages.findIndex(
    (message) =>
      message.info.role === "user" &&
      message.info.anchor?.turnId === activeTurnId &&
      message.info.anchor.origin === "realUser",
  );
  if (activeUserIndex >= 0) return activeMessages.slice(0, activeUserIndex + 1);
  const activeTurnStart = activeMessages.findIndex(
    (message) => message.info.anchor?.turnId === activeTurnId,
  );
  return activeTurnStart >= 0 ? activeMessages.slice(0, activeTurnStart) : [...activeMessages];
}
