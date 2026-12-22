import { latestContextTokens } from "./turn-model-step-usage.js";
import { rollOverTotalTokensBudget } from "../helpers/total-tokens-budget.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { estimateMessageTokens } from "../deps.js";

import type { AutoCompactTokenOverride } from "../deps.js";

import type { RuntimeMessageEntry } from "../../agent/message-history.js";

import type { RunModelTextRequestOptions } from "../model-execution-types.js";

import { findLatestCommittedAssistantUsage } from "./turn-model-step-usage.js";

export function buildProviderUsageTokenOverride(
  messages: RunModelTextRequestOptions["messages"],
  sourceEntries: readonly (RuntimeMessageEntry | undefined)[],
): AutoCompactTokenOverride | undefined {
  const latestUsage = findLatestCommittedAssistantUsage(sourceEntries);
  if (!latestUsage || latestUsage.messageIndex >= messages.length) {
    return undefined;
  }

  const { baseline, messageIndex } = latestUsage;
  const incrementalStartIndex =
    baseline.contextUsageTokens === undefined ? messageIndex : messageIndex + 1;
  const incrementalTokenCount = estimateMessageTokens(messages.slice(incrementalStartIndex));
  // usage 归属于已提交 assistant，反向扫描可随 history replacement 自然移动，
  // 不再依赖可能失效的绝对 message cursor。若 output 是否存在已被历史归一化抹平，
  // 则 provider input 只覆盖 assistant 之前的请求，assistant 本身仍进入本地增量。
  const providerBaseTokenCount = baseline.contextUsageTokens ?? baseline.inputTokens;
  return {
    baseTokenCount: providerBaseTokenCount,
    cacheReadTokens: baseline.cacheReadTokens,
    cacheWriteTokens: baseline.cacheWriteTokens,
    contextUsageTokenCount: baseline.contextUsageTokens,
    incrementalTokenCount,
    outputTokens: baseline.outputTokens,
    source: "provider_usage",
    tokenCount: providerBaseTokenCount + incrementalTokenCount,
  };
}

export function estimateCurrentModelInputTokens(
  messages: RunModelTextRequestOptions["messages"],
  sourceEntries: readonly (RuntimeMessageEntry | undefined)[] = [],
): number {
  return (
    buildProviderUsageTokenOverride(messages, sourceEntries)?.tokenCount ??
    estimateMessageTokens(messages)
  );
}

/**
 * 主循环里的 auto / reactive compaction 提交后，把 compact 前的上下文加进预算计数，数值不会跳回；
 * 手动 compact 不调用，下一条真实用户消息会重新起算。
 */
export function rollOverTotalTokensBudgetAfterCompact(
  runtime: AgentRuntimeInternal,
  compactedEntries: readonly RuntimeMessageEntry[],
): void {
  runtime.totalTokensBudget = rollOverTotalTokensBudget(
    runtime.totalTokensBudget,
    latestContextTokens(compactedEntries),
  );
}
