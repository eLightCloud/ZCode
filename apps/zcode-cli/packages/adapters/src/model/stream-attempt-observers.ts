import { getResponseHeaders, unwrapRetryError } from "./failure-inspection.js";
import { sanitizeModelNetworkHeaders } from "./runner-network-headers.js";
import { publishModelTelemetryMilestone, logLocalModelMilestone } from "./runner-status.js";
import { AccountRequestRetry } from "./account-request-retry.js";
import {
  repairReasoningHistoryAfterRejection,
  thinkingSignatureRejectionEvidence,
} from "./reasoning-history-normalization.js";
import type {
  RunStreamTextInput,
  StreamMetricState,
  StreamReplayState,
  StreamRequestState,
  StreamStatusState,
} from "./stream-attempt-contract.js";
export function createStreamAttemptObservers(
  replayState: StreamReplayState,
  requestState: StreamRequestState,
  input: RunStreamTextInput,
  attempt: number,
  authRetry: AccountRequestRetry,
  statusState: StreamStatusState,
  metricState: StreamMetricState,
  startedAt: number,
) {
  const localAttemptStartedAt = performance.now();
  let localFirstContent = false;
  let localFirstText = false;
  const repairThinkingSignatureRejection = (error: unknown): boolean => {
    if (replayState.signatureRepairAttempted) return false;
    const repairedMessages = repairReasoningHistoryAfterRejection(
      replayState.requestMessages,
      error,
      requestState.resolved.providerKind,
    );
    if (!repairedMessages) return false;

    // 签名和加密推理只对生成它的上游有效。流尚未提交输出时，只替换
    // 本次请求副本，并给一次不占普通 retry 预算且拥有新 requestId 的物理请求机会；
    // 不能把清理结果写回 canonical history。
    replayState.signatureRepairAttempted = true;
    replayState.requestMessages = repairedMessages;
    input.logger?.warn("Retrying model stream after reasoning rejection", {
      attempt,
      event: "model.reasoning_signature_repair.retry",
      maxAttempts: input.retry.maxAttempts + 1 + authRetry.extraAttempts,
      nextAttempt: attempt + 1,
      // 同一事件也用于 Responses 加密推理被拒，记下类型以区分。
      providerKind: requestState.resolved.providerKind,
      requestId: statusState.statusContext.requestId,
      status: "waiting",
      // 记下 provider 原文和 prefix 不一致响应头：写明哪一块、因为什么被拒，排查前缀变化时用。
      ...thinkingSignatureRejectionEvidence(
        error,
        sanitizeModelNetworkHeaders(getResponseHeaders(unwrapRetryError(error))),
      ),
    });
    return true;
  };
  const publishVisibleMilestones = async (observation: {
    textMs?: number;
    outputKind?: "text" | "reasoning" | "tool";
  }): Promise<void> => {
    if (
      observation.outputKind &&
      (statusState.statusContext.querySource === "main_turn" ||
        statusState.statusContext.querySource === "compact")
    ) {
      if (!localFirstContent) {
        localFirstContent = true;
        logLocalModelMilestone(input.logger, statusState.statusContext, "first_content", {
          attempt,
          outputKind: observation.outputKind,
          durationMs: performance.now() - localAttemptStartedAt,
        });
      }
      if (observation.outputKind === "text" && !localFirstText) {
        localFirstText = true;
        logLocalModelMilestone(input.logger, statusState.statusContext, "first_text", {
          attempt,
          durationMs: performance.now() - localAttemptStartedAt,
        });
      }
    }
    // 接口接收时间独立于业务事件释放；缺少线协议观测时不能回退到缓冲后的时间。
    const firstContentAt = requestState.resolved.streamTiming?.firstContentAt;
    if (metricState.timeToFirstContentMs === undefined && firstContentAt !== undefined) {
      metricState.timeToFirstContentMs = firstContentAt - startedAt;
      await publishModelTelemetryMilestone(
        {
          ...statusState.statusContext,
          attempt,
          elapsedMs: metricState.timeToFirstContentMs,
          timestamp: new Date(firstContentAt).toISOString(),
          type: "model_first_content",
        },
        { logger: input.logger, statusSink: input.statusSink },
      );
    }
    if (metricState.timeToFirstTextMs === undefined && observation.textMs !== undefined) {
      metricState.timeToFirstTextMs = observation.textMs;
      await publishModelTelemetryMilestone(
        {
          ...statusState.statusContext,
          attempt,
          elapsedMs: observation.textMs,
          timestamp: new Date(startedAt + observation.textMs).toISOString(),
          type: "model_first_text",
        },
        { logger: input.logger, statusSink: input.statusSink },
      );
    }
  };

  return { repairThinkingSignatureRejection, publishVisibleMilestones };
}
