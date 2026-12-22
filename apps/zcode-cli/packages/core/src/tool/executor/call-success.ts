import {
  CoreErrorType,
  createCoreError,
  traceContextToLogContext,
  type ToolExecutionSpanWriter,
  type TraceContext,
  type TurnId,
  HookEventName,
  modelMessageContentToText,
} from "@zcode/contracts";
import {
  OFFICIAL_CUA_FRAME_MODEL_CONTENT_PROTECTION,
  attestOfficialCuaFrameContent,
  containsOfficialCuaImageRefCredentialText,
} from "@zcode/zcode-cua/frame-contract";
import { hasOfficialCuaFrameAuthority } from "../../mcp/image-normalization.js";
import type { ToolExecutionResult, ToolEntry, ExecutableToolCall } from "../types.js";
import type { BackgroundTaskTracker } from "./background-tasks.js";
import { emitToolCallResult } from "./events.js";
import {
  runPostToolUseHooks,
  formatToolHookAdditionalContexts,
  runPostToolUseFailureHooks,
} from "./hook-flow.js";
import { createToolResultDisplay } from "./result-display.js";
import { serializeOutput } from "./result-serialization.js";
import { withTerminalToolTurnStop } from "./turn-control.js";
import { mergeToolExecutionTelemetry, readToolExecutionTelemetry } from "../handlers/tool-perf.js";
import type { CallHandlerState, ToolExecuteOptions, ToolExecutorDeps } from "./types.js";
import { HookRunResult } from "../../hooks/types.js";
import { isToolOutputError } from "./errors.js";
export async function completeSuccessfulToolCall(
  entry: ToolEntry,
  output: unknown,
  handlerState: CallHandlerState,
  deps: ToolExecutorDeps,
  traceContext: TraceContext,
  canonicalToolCall: ExecutableToolCall,
  executionAbortController: AbortController,
  executionInput: unknown,
  options: ToolExecuteOptions | undefined,
  preToolHookResult: HookRunResult,
  permissionWaitMs: number | undefined,
  totalStartedAt: number,
  durationMs: number,
  startTime: number,
  turnId: TurnId | undefined,
  backgroundTasks: BackgroundTaskTracker,
  telemetry: ToolExecutionSpanWriter | undefined,
  pluginId: string | undefined,
) {
  const { readFileStateMetadata, subagent, skillTelemetryMetadata, fileMutations } = handlerState;
  // node_repl 同时承载 Browser Use 与 CUA，不能在注册时把整个 server 标成 official。
  // CUA SDK 结果带 producer integrity metadata 时，才为本次序列化临时打开原子帧保护；
  // 否则通用 resultBudget 会截断/重排 image_ref，或非 authority 路径会把引用剥掉。
  const modelOutputEntry = resolveModelOutputEntry(entry, output);
  handlerState.failureStage = "serialize";
  let serialization = await serializeOutput(
    deps,
    output,
    modelOutputEntry,
    traceContext,
    canonicalToolCall.id,
    executionAbortController.signal,
  );
  handlerState.failureStage = "post_hook";
  // 修复原因：Hook 原来按“是否抛错”选事件；Bash 非零退出、MCP isError 不抛错，模型收到
  // is_error: true，Hook 却跑 PostToolUse。现在和 is_error 用同一判定（hooks.md「失败的定义」）：
  // 错误结果只跑 PostToolUseFailure，error 是模型看到的 tool_result 正文。
  // Hook 用 turn 传入的 signal：立即发送后它已中止，hook 立即记为取消
  // （HookRunFailed，outcome cancelled），工具结果不变；立即发送不等 hook 跑完。
  const outputIsError = isToolOutputError(canonicalToolCall.name, output);
  const postToolHookEventName = outputIsError
    ? HookEventName.PostToolUseFailure
    : HookEventName.PostToolUse;
  const postToolHookResult = outputIsError
    ? await runPostToolUseFailureHooks(
        deps,
        canonicalToolCall,
        executionInput,
        createCoreError(
          CoreErrorType.ToolExecutionFailed,
          modelMessageContentToText(serialization.modelContent ?? serialization.content),
        ),
        traceContext,
        options?.signal,
      )
    : await runPostToolUseHooks(
        deps,
        canonicalToolCall,
        executionInput,
        output,
        serialization.artifactPath,
        traceContext,
        options?.signal,
      );
  // 修复原因：Hook 文本原来拼进 tool result、占用它的预算；现在 tool result 只放工具原文，
  // Hook 文本由结算写成这批结果之后的附件。
  // 官方 CUA 帧的 image_ref 凭据不能经 Hook 文本进入模型上下文：去掉这类 context 并按截断记账。
  const isCredentialSafe = (context: string) =>
    modelOutputEntry.modelContentProtection !== OFFICIAL_CUA_FRAME_MODEL_CONTENT_PROTECTION ||
    !containsOfficialCuaImageRefCredentialText(context);
  const safePreContexts = preToolHookResult.additionalContexts.filter(isCredentialSafe);
  const safePostContexts = postToolHookResult.additionalContexts.filter(isCredentialSafe);
  if (
    safePreContexts.length < preToolHookResult.additionalContexts.length ||
    safePostContexts.length < postToolHookResult.additionalContexts.length
  ) {
    serialization = { ...serialization, truncated: true };
  }
  handlerState.formattedSafePreContexts = await formatToolHookAdditionalContexts(
    deps,
    HookEventName.PreToolUse,
    canonicalToolCall,
    safePreContexts,
    traceContext,
  );
  const hookAdditionalContexts = [
    ...handlerState.formattedSafePreContexts,
    ...(await formatToolHookAdditionalContexts(
      deps,
      postToolHookEventName,
      canonicalToolCall,
      safePostContexts,
      traceContext,
    )),
  ];
  const display = createToolResultDisplay(canonicalToolCall.name, output, {
    mcp: entry.metadata.mcpPresentation,
    officialCua: entry.modelContentProtection === OFFICIAL_CUA_FRAME_MODEL_CONTENT_PROTECTION,
  });
  const perf = mergeToolExecutionTelemetry(readToolExecutionTelemetry(output), {
    permissionWaitMs,
    // totalMs 是用户感知的工具生命周期：registry lookup、校验、Hook、权限等待、
    // handler、序列化与 PostToolUse。durationMs 继续只表示 handler 主执行段。
    totalMs: Date.now() - totalStartedAt,
  });

  const finalModelContent = serialization.modelContent ?? serialization.content;
  const modelContentProtection = modelOutputEntry.modelContentProtection
    ? attestOfficialCuaFrameContent(finalModelContent, modelOutputEntry.modelContentProtection)
    : undefined;
  if (
    modelOutputEntry.modelContentProtection &&
    Array.isArray(finalModelContent) &&
    finalModelContent.some((block) => block.type === "image") &&
    !modelContentProtection
  ) {
    throw createCoreError(
      CoreErrorType.ToolExecutionFailed,
      "Official CUA frame failed final model-content attestation",
      { recoverable: true },
    );
  }

  const result: ToolExecutionResult = withTerminalToolTurnStop(
    {
      toolCallId: canonicalToolCall.id,
      toolName: canonicalToolCall.name,
      success: true,
      output,
      display,
      modelContent: finalModelContent,
      ...(hookAdditionalContexts.length > 0 ? { hookAdditionalContexts } : {}),
      ...(readFileStateMetadata ? { readFileStateMetadata } : {}),
      ...(subagent ? { subagent } : {}),
      performance: perf,
      serialization,
      durationMs,
      startedAt: new Date(startTime),
      completedAt: new Date(),
    },
    { entry },
  );

  await emitToolCallResult(
    deps,
    canonicalToolCall,
    traceContext,
    turnId,
    serialization,
    durationMs,
    display,
    perf,
    skillTelemetryMetadata,
    pluginId,
  );

  await backgroundTasks.trackBackgroundTask(canonicalToolCall, output, traceContext, turnId);

  deps.logger?.info("Tool call completed", {
    ...traceContextToLogContext(traceContext),
    durationMs,
    event: "tool.call.completed",
    module: "core.tool.executor",
    status: "completed",
    toolCallId: canonicalToolCall.id,
    toolName: canonicalToolCall.name,
  });

  telemetry?.setOutputBytes(serialization.returnedBytes);
  telemetry?.setOutputTruncated(serialization.truncated);
  telemetry?.finishCompleted();
  return fileMutations.length ? { ...result, fileMutations } : result;
}
export function resolveModelOutputEntry(entry: ToolEntry, output: unknown): ToolEntry {
  const isSharedNodeRepl =
    entry.metadata.name === "mcp__node_repl__js" ||
    entry.metadata.mcpPresentation?.serverName === "node_repl";
  if (
    entry.modelContentProtection === OFFICIAL_CUA_FRAME_MODEL_CONTENT_PROTECTION ||
    !isSharedNodeRepl ||
    !hasOfficialCuaFrameAuthority(output)
  ) {
    return entry;
  }
  return {
    ...entry,
    modelContentProtection: OFFICIAL_CUA_FRAME_MODEL_CONTENT_PROTECTION,
    resultBudget: {
      ...entry.resultBudget,
      maxInlineBytes: Math.max(entry.resultBudget.maxInlineBytes, 256 * 1024),
      maxModelBytes: Math.max(entry.resultBudget.maxModelBytes, 256 * 1024),
      strategy: "truncate",
      preview: { direction: "head" },
    },
  };
}
