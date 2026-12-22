import { getAutoCompactOutputReserveTokens, type Model } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { resolveAutoCompactPolicyConfig } from "./model-token-limits.js";
export function capCompactSummaryMaxOutputTokens(
  runtime: AgentRuntimeInternal,
  model: Model,
): number {
  // 修复原因：摘要曾固定封顶 20K，推理和 <analysis> 也挤在里面，大窗口会话常被 length 截断。
  // 现在直接取 Auto Compact reserve：触发时这部分窗口正好留给摘要，大窗口按窗口比例加大。
  // 不按 usage 估算剩余窗口：截断旧轮或剥离媒体后重试时，留下的旧 usage 已过期，会算错上限。
  return getAutoCompactOutputReserveTokens(resolveAutoCompactPolicyConfig(runtime, model));
}
