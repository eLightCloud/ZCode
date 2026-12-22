import { type ToolSearchDelivery, createModelId, createModelProviderId } from "@zcode/contracts";
import {
  createPartId,
  traceContextToLogContext,
  type CompactBoundaryPayload,
  type MessageId,
  type MessageWithParts,
  type Model,
  type TraceContext,
} from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { RuntimeMessageEntry, RuntimeMessageMetadata } from "../../agent/message-history.js";
import {
  buildRuntimeReminderMessage,
  removeRuntimePersistenceMessagesBestEffort,
  resolvePersistedReminderModel,
} from "./runtime-reminder-persistence.js";
export async function persistCompactSummary(
  this: AgentRuntimeInternal,
  messageID: MessageId,
  content: string,
  summary: string,
  compactBoundary: CompactBoundaryPayload,
  traceContext: TraceContext,
  options?: {
    /** 与 live 条目相同的时间；冷恢复按它还原条目时间。 */
    created?: number;
    model?: Model;
    operationId?: string;
    leadingReminderEntries?: readonly RuntimeMessageEntry[];
    postCompactReminderEntries?: readonly RuntimeMessageEntry[];
    toolSearchDelivery?: ToolSearchDelivery;
  },
): Promise<void> {
  if (!this.sessionStore) return;

  const created = options?.created ?? Date.now();
  const recordOptions = { created, model: options?.model };
  const leading = buildReminderRecords(this, options?.leadingReminderEntries, recordOptions);
  const attachments = buildReminderRecords(
    this,
    options?.postCompactReminderEntries,
    recordOptions,
  );
  const summaryRecord: MessageWithParts = {
    info: {
      id: messageID,
      sessionID: this.sessionId,
      role: "user",
      time: {
        created,
      },
      summary: {
        title: "Compact summary",
        body: summary,
        diffs: [],
      },
      agent: this.config.agentName ?? "zcode-agent",
      modelSelection: resolvePersistedReminderModel(this, options?.model),
      semantics: {
        origin: "agent_runtime",
        kind: "compact_summary",
        uiVisibility: "hidden",
        providerVisibility: "visible",
        transcriptVisibility: "hidden",
      },
      system: this.config.systemPrompt,
      ...(options?.toolSearchDelivery
        ? { metadata: { toolSearchDelivery: options.toolSearchDelivery } }
        : {}),
    },
    parts: [
      {
        id: createPartId(),
        sessionID: this.sessionId,
        messageID,
        type: "text",
        text: content,
        synthetic: true,
        time: {
          start: created,
          end: created,
        },
      },
      {
        id: createPartId(),
        sessionID: this.sessionId,
        messageID,
        type: "compaction",
        auto: compactBoundary.trigger === "auto",
        trigger: compactBoundary.trigger,
        phase: compactBoundary.phase,
        compactReason: compactBoundary.compactReason,
        tail_start_id: compactBoundary.lastSummarizedMessageId,
        compactBoundary,
        operationId: options?.operationId,
        ...(leading.length > 0
          ? { metadata: { compactLeadingMessageIds: leading.map((record) => record.info.id) } }
          : {}),
      },
    ],
  };
  // 存储顺序与 live 一致：请求前公告 → summary → compaction 附件，只在 summary 产出后整组写入。
  const records = [...leading, summaryRecord, ...attachments];
  if (this.sessionStore.commitMessageBundle) {
    await this.sessionStore.commitMessageBundle({ sessionID: this.sessionId, messages: records });
    this.logger?.debug("Compact bundle persisted", {
      ...traceContextToLogContext(traceContext),
      event: "session.compact_bundle.persisted",
      messageCount: records.length,
      module: "core.runtime",
      status: "completed",
    });
    return;
  }
  // 没有事务入口的 store 逐条写入；任一步失败都尽力删除已写入的记录。
  const persistedMessageIds: MessageId[] = [];
  try {
    for (const record of records) {
      persistedMessageIds.push(record.info.id);
      await this.persistMessage(record.info, traceContext);
      for (const part of record.parts) await this.persistPart(part, traceContext);
    }
  } catch (error) {
    await removeRuntimePersistenceMessagesBestEffort.call(this, persistedMessageIds, traceContext);
    throw error;
  }
}

export function resolvePersistedModel(runtime: AgentRuntimeInternal, model?: Model) {
  if (model) return { providerId: model.providerId, modelId: model.modelId };
  const selection = runtime.getSessionModelSelection();
  return selection
    ? {
        providerId: createModelProviderId(selection.providerId),
        modelId: createModelId(selection.modelId),
      }
    : undefined;
}

export async function removeCompactPersistenceMessagesBestEffort(
  this: AgentRuntimeInternal,
  messageIds: readonly MessageId[],
  traceContext: TraceContext,
): Promise<void> {
  if (!this.sessionStore) return;

  for (const rollbackMessageId of new Set(messageIds)) {
    try {
      await this.sessionStore.removeMessage({
        sessionID: this.sessionId,
        messageID: rollbackMessageId,
      });
    } catch (cleanupError) {
      this.logger?.warn("Compact persistence cleanup failed", {
        ...traceContextToLogContext(traceContext),
        errorMessage: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
        event: "compact.persistence.cleanup_failed",
        messageId: rollbackMessageId,
        module: "core.runtime",
      });
    }
  }
}

export function compactReminderPartMetadata(
  runtimeMessage: RuntimeMessageMetadata,
): Record<string, unknown> {
  return {
    runtimeMessage,
    source: runtimeMessage.source,
    visibility: "model-only",
  };
}

function buildReminderRecords(
  runtime: AgentRuntimeInternal,
  entries: readonly RuntimeMessageEntry[] | undefined,
  options: { created: number; model?: Model },
): MessageWithParts[] {
  return (entries ?? []).flatMap(
    (entry) => buildRuntimeReminderMessage(runtime, entry, options) ?? [],
  );
}
