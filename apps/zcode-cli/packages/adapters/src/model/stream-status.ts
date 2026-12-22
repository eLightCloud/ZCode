import type { Logger, ModelStatusSink, ModelStreamEvent } from "@zcode/contracts";
import { classifyModelFailure } from "./failure-classifier.js";
import type { AttemptAdmission } from "./request-admission.js";
import { createStatusContext, publishModelStatus } from "./runner-status.js";
import type { ResolvedAiSdkModelRetryOptions } from "./retry-policy.js";
import type { AiSdkModelTextRequest, ResolvedAiSdkModel } from "./runner-runtime.js";
export function statusPublishOptions(
  input: {
    logger?: Logger;
    request: AiSdkModelTextRequest;
    resolved?: Pick<ResolvedAiSdkModel, "requestObservations">;
    statusSink?: ModelStatusSink;
  },
  admission?: AttemptAdmission,
) {
  return {
    requestObservations: input.resolved?.requestObservations,
    logger: input.logger,
    requestStatusSink: input.request.statusSink,
    statusSink: input.statusSink,
    // 本次尝试的准入票据也是它的状态事件汇。
    ...(admission?.ticket === undefined ? {} : { admissionTicket: admission.ticket }),
  };
}

export async function publishRetryScheduledStatus(
  input: {
    logger?: Logger;
    request: AiSdkModelTextRequest;
    retry: ResolvedAiSdkModelRetryOptions;
    statusSink?: ModelStatusSink;
  },
  statusContext: ReturnType<typeof createStatusContext>,
  attempt: number,
  delayMs: number,
  failure: ReturnType<typeof classifyModelFailure>,
  requestHeaders: Record<string, string>,
  responseHeaders: Record<string, string>,
  admission?: AttemptAdmission,
): Promise<void> {
  await publishModelStatus(
    {
      ...statusContext,
      attempt,
      delayMs,
      message: failure.message,
      nextAttempt: attempt + 1,
      reason: failure.retryReason,
      requestHeaderCount: Object.keys(requestHeaders).length,
      requestHeaders,
      responseHeaderCount: Object.keys(responseHeaders).length,
      responseHeaders,
      statusCode: failure.statusCode,
      errorCode: failure.code,
      retryAfterMs: failure.retryAfterMs,
      timestamp: new Date().toISOString(),
      type: "model_retry_scheduled",
    },
    statusPublishOptions(input, admission),
  );
}

export function observeVisibleStreamEvent(
  event: ModelStreamEvent,
  elapsed: number,
): {
  textMs?: number;
  outputCommitted: boolean;
  outputKind?: "text" | "reasoning" | "tool";
} {
  switch (event.type) {
    case "text_delta":
      return {
        textMs: event.text ? elapsed : undefined,
        outputKind: event.text.trim() ? "text" : undefined,
        outputCommitted: true,
      };
    case "reasoning_delta":
      return {
        outputCommitted: true,
        outputKind: event.text.trim() ? "reasoning" : undefined,
      };
    case "tool_input_delta":
      return {
        outputCommitted: true,
        outputKind: event.delta.trim() ? "tool" : undefined,
      };
    case "tool_call":
      return {
        outputCommitted: true,
        outputKind: event.toolCall.name.trim() ? "tool" : undefined,
      };
    case "provider_tool_result":
      return { outputCommitted: true, outputKind: "tool" };
    case "text_start":
    case "reasoning_start":
    case "tool_input_start":
      return { outputCommitted: false };
    case "compact_stream_boundary":
      return {
        outputCommitted:
          event.boundary === "provider_content_block_stop" ||
          event.boundary === "inferred_content_block_stop",
      };
    default:
      return { outputCommitted: false };
  }
}
