import {
  CoreErrorType,
  traceContextToLogContext,
  type AgentTelemetryErrorCategory,
  type ToolExecutionSpanWriter,
  type TraceContext,
  type TurnId,
  HookEventName,
} from "@zcode/contracts";
import { createErrorResult, annotateUnsettledCall } from "./errors.js";
import { emitToolCallError } from "./events.js";
import { runPostToolUseFailureHooks, formatToolHookAdditionalContexts } from "./hook-flow.js";
import { withAutomationCreateLimitTurnStop } from "./turn-control.js";
import type { CallHandlerState, ToolExecuteOptions, ToolExecutorDeps } from "./types.js";
import type { ExecutableToolCall, ToolEntry } from "../types.js";
import { BranchEffectCheckError } from "../branch-effects.js";
import { withHookAdditionalContexts } from "./call-input-errors.js";
export async function completeFailedToolCall(
  startTime: number,
  deps: ToolExecutorDeps,
  canonicalToolCall: ExecutableToolCall,
  executionInput: unknown,
  error: unknown,
  traceContext: TraceContext,
  options: ToolExecuteOptions | undefined,
  entry: ToolEntry | undefined,
  formatPreToolHookContexts: () => Promise<string[]>,
  turnId: TurnId | undefined,
  handlerState: CallHandlerState,
  telemetry: ToolExecutionSpanWriter | undefined,
  pluginId: string | undefined,
) {
  const {
    pendingFileIO,
    formattedSafePreContexts,
    subagent,
    skillTelemetryMetadata,
    failureStage,
    fileMutations,
  } = handlerState;
  // Stop 可能先于不可取消的系统写入返回；先结算在途 IO，错误结果才包含完整副作用。
  await Promise.allSettled(pendingFileIO);
  const durationMs = Date.now() - startTime;
  const failureHookResult = await runPostToolUseFailureHooks(
    deps,
    canonicalToolCall,
    executionInput,
    error,
    traceContext,
    options?.signal,
  );
  // 修复原因：Hook 文本原来以 UI 摘要为底拼进失败结果，有 Hook 与没有 Hook 时模型看到的
  // 错误不同。现在 tool result 只放 createErrorResult 的原文，Hook 文本另成附件。
  // 规格 0.15：超时与执行中取消会在「请求可能已被受理」之后打断 handler，回执送不回来；
  // 让工具把对账身份追加进同一条错误，否则模型只能另起新请求、重复执行。
  const failure = annotateUnsettledCall(
    error instanceof Error ? error : new Error(String(error)),
    entry ?? {},
    executionInput,
    canonicalToolCall.id,
  );
  // 修复原因：同步子代理失败时父模型只收到 provider 原文，拿不到续接用的 agentId。
  // 工具补充的文本只接在模型可见原文之后；UI 摘要、错误事件和日志都不变。
  const errorResult = createErrorResult(canonicalToolCall, failure, durationMs, {
    modelNote: entry?.formatErrorModelContent?.(error),
  });
  let result = withHookAdditionalContexts(errorResult, [
    // 修复原因：成功路径格式化之后再抛错（例如官方 CUA 帧校验失败、写结果事件失败）时，
    // 重新格式化会用未过滤的上下文，把被过滤的凭据送进附件，超长上下文还会再落盘一次。
    ...(formattedSafePreContexts ?? (await formatPreToolHookContexts())),
    ...(await formatToolHookAdditionalContexts(
      deps,
      HookEventName.PostToolUseFailure,
      canonicalToolCall,
      failureHookResult.additionalContexts,
      traceContext,
    )),
  ]);
  result = withAutomationCreateLimitTurnStop(result, {
    error,
    toolName: canonicalToolCall.name,
  });
  // 修复原因：同步子代理在 child session 就绪之后失败时，父 transcript 里原来没有结构化身份，
  // 冷加载只能从模型可见文本里找 agentId 行；失败结果也带上身份，结算写进 tool part。
  if (error instanceof BranchEffectCheckError) result.effectExecution = "not_started";
  if (subagent) result = { ...result, subagent };

  // Skill 已解析成功后，serialize/post_hook 仍可能失败；错误事件也要保留
  // resolved metadata，否则失败的 Skill agent_step 无法归因到具体 skill。
  await emitToolCallError(
    deps,
    canonicalToolCall.id,
    traceContext,
    turnId,
    result.error,
    skillTelemetryMetadata,
    pluginId,
  );

  deps.logger?.error(
    "Tool call failed",
    error instanceof Error ? error : new Error(String(error)),
    {
      ...traceContextToLogContext(traceContext),
      durationMs,
      event: "tool.call.failed",
      module: "core.tool.executor",
      status: "failed",
      toolCallId: canonicalToolCall.id,
      toolName: canonicalToolCall.name,
    },
  );

  if (options?.signal?.aborted || result.error?.type === CoreErrorType.ToolCancelled) {
    telemetry?.finishCancelled("abort_signal");
  } else {
    telemetry?.finishFailed(
      failureStage,
      errorCategoryForToolError(result.error?.type),
      // 原始异常只交给 Telemetry 做受控脱敏；result.error 是面向业务协议重新包装后的错误，
      // 不能覆盖 Trace 中用于定位根因的 source message/type/code。
      error,
    );
  }
  return fileMutations.length ? { ...result, fileMutations } : result;
}
export function errorCategoryForToolError(type: string | undefined): AgentTelemetryErrorCategory {
  switch (type) {
    case CoreErrorType.ConfigurationError:
    case CoreErrorType.ToolNotFound:
      return "configuration";
    case CoreErrorType.PermissionDenied:
    case CoreErrorType.PermissionEscalation:
    case CoreErrorType.PermissionTimeout:
      return "permission";
    case CoreErrorType.InvalidInput:
      return "parse";
    case CoreErrorType.ToolCancelled:
      return "cancelled";
    case CoreErrorType.ToolTimeout:
      return "timeout";
    default:
      return "internal";
  }
}
