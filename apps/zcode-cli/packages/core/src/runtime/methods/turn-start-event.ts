import { readFirstMessageAttribution, telemetryInputOrigin } from "./input-intent-persistence.js";
import {
  SessionEventType,
  traceContextToLogContext,
  type MessageId,
  type QueryId,
  type TraceContext,
  type TurnAttachment,
} from "../deps.js";
import { summarizeTurnAttachmentsForEvent } from "../helpers/index.js";
import type { ExecuteTurnOptions } from "../types.js";
import type { AgentRuntimeInternal } from "../internal.js";
export async function createTurnStartedEvent(
  this: AgentRuntimeInternal,
  attachments: TurnAttachment[] | undefined,
  executionStartedAt: number,
  displayInput: string,
  userMessageId: MessageId,
  options: ExecuteTurnOptions | undefined,
  queryId: QueryId,
  turnTraceContext: TraceContext,
) {
  const attachmentMetas = summarizeTurnAttachmentsForEvent(attachments);
  const inputOrigin = telemetryInputOrigin(options?.intent, options?.traceContext?.attributes);
  const isFirstMessage = await readFirstMessageAttribution(
    this.sessionStore,
    this.sessionId,
    options?.intent?.queueItemId ?? options?.inputId,
    this.turnNumber,
  ).catch((error: unknown) => {
    this.logger?.warn("First message telemetry attribution unavailable", {
      ...traceContextToLogContext(turnTraceContext),
      event: "telemetry.first_message.unavailable",
      module: "core.runtime",
      errorMessage: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  });
  const turnStartedEvent = this.createEvent(
    SessionEventType.TurnStarted,
    {
      isFirstMessage,
      ...(inputOrigin ? { inputOrigin } : {}),
      executionStartedAt,
      turnNumber: this.turnNumber,
      input: displayInput,
      messageId: userMessageId,
      inputId: options?.inputId,
      ...(options?.automationId
        ? { automationId: options.automationId }
        : options?.offPeakTaskId
          ? {
              offPeakTaskId: options.offPeakTaskId,
              ...(options.offPeakRunType ? { offPeakRunType: options.offPeakRunType } : {}),
            }
          : {}),
      foregroundExecutionId: this.activeForegroundExecution?.foregroundExecutionId,
      queryId,
      inputSource: options?.inputSource,
      inputVisibility: options?.inputVisibility,
      originMeta: options?.originMeta,
      ...(options?.epilogueStart === undefined ? {} : { epilogueStart: options.epilogueStart }),
      ...(options?.backgroundSource ? { backgroundSource: options.backgroundSource } : {}),
      targetId: options?.targetId,
      ...(options?.intent ? { intent: options.intent } : {}),
      ...(attachmentMetas ? { attachments: attachmentMetas } : {}),
    },
    turnTraceContext,
  );
  return turnStartedEvent;
}
