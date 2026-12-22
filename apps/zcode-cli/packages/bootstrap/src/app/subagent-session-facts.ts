import { hasStructuredSubagentFacts } from "@zcode/core";
import { createSessionId, type ToolPart } from "@zcode/contracts";

import type { SubagentCandidate, SubagentEventRelation } from "./subagent-session-contract.js";

export const SUBAGENT_TOOL_NAMES = new Set(["Agent", "Task", "subagent"]);

export const CANCELLATION_PATTERN = /abort|cancel|interrupt|stop/i;

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

export function stringField(
  source: Record<string, unknown>,
  ...keys: string[]
): string | undefined {
  for (const key of keys) {
    const value = nonEmptyString(source[key]);
    if (value) return value;
  }
  return undefined;
}

export function parseJsonObject(value: string | undefined): Record<string, unknown> | null {
  if (!value) return null;
  try {
    return asRecord(JSON.parse(value) as unknown);
  } catch {
    return null;
  }
}

export function agentIdFromLaunchAcknowledgement(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return nonEmptyString(value.match(/(?:^|\n)agentId:\s*([^\s(]+)/)?.[1]);
}

export function contentBlocksToText(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined;
  const text = value
    .map((block) => nonEmptyString(asRecord(block).text))
    .filter((item): item is string => Boolean(item))
    .join("\n\n");
  return text || undefined;
}

export function candidateFromToolPart(
  part: ToolPart,
  relation?: SubagentEventRelation,
): SubagentCandidate | null {
  if (!SUBAGENT_TOOL_NAMES.has(part.tool)) return null;
  const completedOutput =
    part.state.status === "completed" ? nonEmptyString(part.state.output) : undefined;
  const output = parseJsonObject(completedOutput);
  const input = asRecord(part.state.input);
  const stateMetadata = "metadata" in part.state ? asRecord(part.state.metadata) : {};
  const metadata = { ...asRecord(part.metadata), ...stateMetadata };
  // 修复原因（2026-11-10）：原来按启动回执前缀判断后台启动、用正则从回执文本里取 agentId 与 output_file；
  // 文本格式会变、超长会被截断，父代理没有 Read / Bash 时回执不带 output_file 行。现在结算把身份与后台
  // 启动事实写进 part.metadata（agentId / childSessionId / outputFile 一起写，后台再加 background），先读它们。
  // 修复原因（2026-11-11，!3624 评审 CR-01）：升级前写下的旧 part 没有这些字段，只读结构化字段时旧 Agent
  // 在子会话目录里不再列出；没有这些字段时按原来的逻辑读回执文本，与之前一模一样。
  const legacyReceipt = !hasStructuredSubagentFacts(part.metadata);
  const agentId = legacyReceipt
    ? (stringField(output ?? {}, "agentId") ??
      agentIdFromLaunchAcknowledgement(completedOutput) ??
      stringField(metadata, "agentId") ??
      relation?.agentId)
    : (stringField(metadata, "agentId") ??
      stringField(output ?? {}, "agentId") ??
      relation?.agentId);
  const childSessionId =
    stringField(output ?? {}, "childSessionId") ??
    stringField(metadata, "childSessionId") ??
    relation?.childSessionId ??
    (agentId ? createSessionId(`subagent_${agentId}`) : undefined);
  if (!childSessionId) return null;
  const title =
    stringField(output ?? {}, "description") ??
    stringField(input, "description") ??
    stringField(metadata, "description") ??
    relation?.description ??
    stringField(input, "prompt") ??
    "Subagent";
  const launchAcknowledged = legacyReceipt
    ? completedOutput?.startsWith(BACKGROUND_LAUNCH_ACK_PREFIX) === true
    : part.state.status === "completed" && metadata.background === true;
  const outputFile = !launchAcknowledged
    ? undefined
    : legacyReceipt
      ? // 取到行尾：Windows 的用户目录可能带空格。
        nonEmptyString(completedOutput?.match(/(?:^|\n)output_file:[ \t]*([^\r\n]+)/)?.[1]?.trim())
      : stringField(metadata, "outputFile");
  return {
    childSessionId,
    launchAcknowledged,
    legacyReceipt,
    ...(outputFile ? { outputFile } : {}),
    part,
    output,
    agentId: agentId ?? part.callID,
    subagentType:
      stringField(output ?? {}, "agentType") ??
      stringField(metadata, "agentType") ??
      relation?.subagentType ??
      stringField(input, "subagent_type", "agent", "agentType") ??
      "subagent",
    title,
    summary:
      contentBlocksToText(output?.content) ??
      stringField(output ?? {}, "result", "summary") ??
      (part.state.status === "error" ? nonEmptyString(part.state.error) : undefined) ??
      relation?.summary,
    ...(relation?.startedAt !== undefined ? { startedAt: relation.startedAt } : {}),
    ...(relation?.stoppedAt !== undefined ? { stoppedAt: relation.stoppedAt } : {}),
    ...(relation?.stoppedStatus ? { stoppedStatus: relation.stoppedStatus } : {}),
  };
}

export const BACKGROUND_LAUNCH_ACK_PREFIX = "Async agent launched successfully.";

/**
 * 上一代 runtime 进程启动、且之后再没有活动的 Agent。child 只在启动它的进程里运行，进程退出
 * （崩溃、被杀）后不可能仍在跑；新进程的 registry 是空的，持久化的 launch ACK / running part
 * 又不会被改写，旧逻辑因此把它们永久显示成 running（停止按钮也找不到目标）。
 * 在本进程里被 SendMessage 恢复过的 Agent 带本进程的 spawn 事件，startedAt 晚于进程启动；
 * child session 在本进程启动后仍有更新时（另一个进程正在跑它）同样不判为遗留。
 * 这是时间判据自己的定义：给出 hasRuntimeTask 时后台 Agent 不走它，改看登记表（见 isFromPreviousRuntime）。
 */
export function candidateLaunchedAt(candidate: SubagentCandidate): number | undefined {
  return (
    candidate.startedAt ??
    ("time" in candidate.part.state ? candidate.part.state.time.start : undefined)
  );
}
