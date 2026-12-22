import {
  SessionEventType,
  createChildTraceContext,
  createPartId,
  getModelUsageTotalTokens,
  traceContextToLogContext,
  TurnMachineImpl,
  type MessageId,
  type ModelNetworkStatusEvent,
} from "../deps.js";
import {
  createContentFilteredModelResultError,
  createModelContextExceededFinishError,
  isContentFilteredEmptyModelResult,
  objectKeys,
  finalizeSuspiciousEmptyModelResult,
  isContextExceededFinishReason,
  isSuspiciousEmptyModelResult,
  readRawFinishReason,
  throwIfTurnAborted,
  buildTurnFileChangeSummary,
} from "../helpers/index.js";
import type {
  RuntimeModelStreamSnapshot,
  RuntimeModelTextResult,
} from "../model-execution-types.js";
import type { AgentRuntimeInternal } from "../internal.js";
import {
  completeRepetitionGuardStep,
  createModelStepRepetitionGuard,
  takePendingAnomalyGuardMarkers,
} from "./turn-repetition-guard.js";
import { captureAssistantPersistenceAnchor } from "./turn-stop.js";
import { createStreamingToolCoordinator } from "./streaming-tool-coordinator.js";
import { persistTextBlockParts } from "./message-persistence.js";
import type { RegularTurnLoopState } from "./turn-loop-state.js";
import {
  querySourceForTask,
  recordMainTurnCacheHitUsage,
  recordMainTurnModelUsage,
} from "./turn-model-step-usage.js";
import { estimateCurrentModelInputTokens } from "./compact.js";
import {
  resolveModelStepMaxOutputTokens,
  resolveNormalRequestMaxOutputTokens,
} from "./model-token-limits.js";
import {
  classifyOutputTokenContinuation,
  hasAssistantReasoningContent,
} from "./turn-output-token-continuation.js";
import type { ModelStepRequestOptions, ModelStepResult } from "./model-step-contract.js";
import { recoverFailedModelStep } from "./model-step-failure.js";
import { buildAutomationCreateLimitFallback } from "./model-step-automation-limit.js";
import { recoverModelStepAfterContextExceeded } from "./model-step-context-recovery.js";
import { settleModelStepTools } from "./model-step-tools.js";
import { persistModelStepStart } from "./model-step-start-persistence.js";
export async function runModelBackedTurnStepImpl(
  this: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  options: ModelStepRequestOptions,
  assistantMessageId: MessageId,
): Promise<ModelStepResult> {
  const model = state.model;
  const modelStepIndex = state.modelStepCount;
  const modelStartedAt = Date.now();
  const assistantCreatedAt = modelStartedAt;
  const assistantPersistenceAnchor = captureAssistantPersistenceAnchor(this);
  const querySource = querySourceForTask(this.config.taskType);
  const executionModelSelection = { providerId: model.providerId, modelId: model.modelId };
  // 请求预算由 Agent 执行链显式决定。普通 Turn 选择打满模型声明的上限，
  // ModelFactory 不再把该请求参数伪装成长期 ModelSelection/Active Model 状态。
  const executionMaxOutputTokens = model.optionSpecs.maxOutputTokens.max;
  const executionContextWindow = model.properties.contextWindow;
  const modelTraceContext = createChildTraceContext(state.turnTraceContext, {
    attributes: {
      providerId: String(model.providerId),
      modelId: String(model.modelId),
      iteration: state.toolCallCount === 0 ? 0 : Math.ceil(state.toolCallCount / 10),
      querySource,
    },
  });

  await persistModelStepStart.call(
    this,
    state,
    options,
    modelTraceContext,
    assistantMessageId,
    assistantCreatedAt,
    model,
    querySource,
  );
  const streamingToolCoordinator = createStreamingToolCoordinator(this, state, {
    assistantMessageId,
    model,
    toolSearch: options.toolSearch,
    traceContext: modelTraceContext,
  });
  const networkEventStartIndex = state.events.length;
  let latestStreamSnapshot: RuntimeModelStreamSnapshot = { reasoning: [], text: "" };
  const streamRecoveryRequest = state.pendingStreamRecoveryRequest;
  state.pendingStreamRecoveryRequest = undefined;
  let latestModelRequestId: string | undefined;
  let latestFailedModelRequestId: string | undefined;
  const recordModelNetworkStatus = (event: ModelNetworkStatusEvent): void => {
    if (event.type === "model_request_started") {
      latestModelRequestId = event.requestId;
      return;
    }
    if (event.type === "model_stream_stalled" || event.type === "model_request_failed") {
      latestFailedModelRequestId = event.requestId;
    }
  };

  // model-anomaly-fallbacks.md §5：按请求创建；重发预算用完时为空实现。
  const repetitionGuard = createModelStepRepetitionGuard(this, state);
  const anomalyGuardMarkers = takePendingAnomalyGuardMarkers(state);
  let result: RuntimeModelTextResult;
  try {
    const baselineMaxOutputTokens = resolveNormalRequestMaxOutputTokens({
      modelMaxOutputTokens: executionMaxOutputTokens,
    });
    result = await this.runModelTextRequest({
      abortSignal: state.turnAbortSignal,
      assistantMessageId,
      events: state.events,
      maxOutputTokens: resolveModelStepMaxOutputTokens({
        baselineMaxOutputTokens,
        contextWindow: executionContextWindow,
        estimatedCurrentUsage: estimateCurrentModelInputTokens(
          options.messages,
          options.sourceEntries,
        ),
        modelContextBudgetStrategy: this.config.modelContextBudgetStrategy,
      }),
      latestRealUserMessageIndex: options.latestRealUserMessageIndex,
      messages: options.messages,
      sourceEntries: options.sourceEntries,
      originEntries: options.originEntries,
      model,
      onStreamSnapshot: (snapshot) => {
        latestStreamSnapshot = snapshot;
      },
      onModelNetworkStatus: recordModelNetworkStatus,
      onStreamReasoningDelta: (text) => {
        streamingToolCoordinator.recordReasoningDelta(text);
        repetitionGuard.onReasoningDelta(text);
      },
      onStreamTextDelta: (text) => {
        streamingToolCoordinator.recordTextDelta(text);
        repetitionGuard.onTextDelta(text);
      },
      onStreamToolInputDelta: (toolCallId, delta) => {
        streamingToolCoordinator.recordToolInputDelta(delta);
        repetitionGuard.onToolInputDelta(toolCallId, delta);
      },
      // 先检测再交给 coordinator：同一回复里第 5 个相同调用不应再被提前执行。
      onStreamToolCall: (toolCall) => {
        repetitionGuard.onToolCall(toolCall);
        streamingToolCoordinator.accept(toolCall);
      },
      streamRecovery: streamRecoveryRequest,
      ...(anomalyGuardMarkers ? { anomalyGuardMarkers } : {}),
      tools: options.tools,
      toolSearchEnabled: options.toolSearch?.mode === "native",
      traceContext: modelTraceContext,
    });
    throwIfTurnAborted(state.turnAbortSignal);
    completeRepetitionGuardStep(state);
  } catch (error) {
    return await recoverFailedModelStep.call(
      this,
      error,
      state,
      assistantMessageId,
      model,
      modelTraceContext,
      networkEventStartIndex,
      modelStartedAt,
      latestFailedModelRequestId,
      latestModelRequestId,
      executionModelSelection,
      assistantCreatedAt,
      streamingToolCoordinator,
      latestStreamSnapshot,
      modelStepIndex,
      options,
    );
  }

  state.modelResponse = result.text;
  state.modelStepCount += 1;
  state.tokenCount += getModelUsageTotalTokens(result.usage);

  if (result.usage.cacheReadTokens && result.usage.cacheReadTokens > 0) {
    this.messageHistory.setCacheHit(result.usage.cacheReadTokens);
  }

  // 服务端内置工具在流中已切成独立的前序轮次（各自带结果提交），不是本 step 的最终调用：
  // 续写、超窗、fileChanges 不计它们；空结果判定仍算作有内容（最后一轮正文可以为空）。
  // web_search 等未切轮的 provider 调用仍按完整 tool call 处理（docs/model-request-output-tokens.md）。
  const extractedToolCalls = this.extractToolCallsFromResult(result);
  const providerRoundCallIds = new Set(
    (result.providerToolRounds ?? []).map((round) => round.toolCall.id),
  );
  let toolCalls = extractedToolCalls.filter((toolCall) => !providerRoundCallIds.has(toolCall.id));
  const providerExecutedToolCallCount = extractedToolCalls.length - toolCalls.length;
  const providerToolCallCount = toolCalls.length;
  const localTerminalResponse = state.automationCreateLimitReached === true;
  if (state.automationCreateLimitReached && toolCalls.length > 0) {
    // 即使 provider 在 tools=[] 后仍幻觉出工具调用，也不能重新进入执行器；
    // 上限命中后的当前用户 turn 已经是纯文本终止边界。
    this.logger?.warn("Ignored tool calls after automation create limit was reached", {
      event: "automation.create_limit.tool_calls_ignored",
      module: "core.runtime",
      status: "completed",
      toolCallCount: toolCalls.length,
    });
    toolCalls = [];
    state.modelResponse = buildAutomationCreateLimitFallback(state.input);
  } else if (state.automationCreateLimitReached && state.modelResponse.trim().length === 0) {
    state.modelResponse = buildAutomationCreateLimitFallback(state.input);
  }
  if (result.textBlocks && state.modelResponse !== result.text) {
    // fallback 替换了模型文字：只保留一个 fallback 文字块，序号排在已有块之后，
    // 写库与 live history 都读 result.textBlocks，两边保持一致。
    result.textBlocks = [
      {
        type: "text",
        text: state.modelResponse,
        blockIndex: maxResultBlockIndex(result) + 1,
      },
    ];
  }
  const usage = result.usage ?? {};
  const responseLength = state.modelResponse.length;
  const rawFinishReason = readRawFinishReason(result.providerMetadata);
  // Automation create-limit 已经接管当前响应的终止语义；若在清空
  // provider tool calls 后仍重新解释 length/context reason，纯文本终态会再续跑 3 次。
  const outputTokenContinuation = localTerminalResponse
    ? "none"
    : classifyOutputTokenContinuation({
        continuationCount: state.turnRequestState.outputTokenContinuationCount,
        finishReason: result.finishReason,
        rawFinishReason,
        toolCallCount: providerToolCallCount,
      });
  this.logger?.info("Model response diagnostics", {
    ...traceContextToLogContext(modelTraceContext),
    event: "model.response.diagnostics",
    finishReason: result.finishReason,
    module: "core.runtime",
    providerMetadataKeys: objectKeys(result.providerMetadata),
    rawFinishReason,
    responseEmpty: responseLength === 0,
    responseLength,
    status: "completed",
    toolCallCount: toolCalls.length,
    usageCacheReadTokens: usage.cacheReadTokens,
    usageCacheWriteTokens: usage.cacheWriteTokens,
    usageInputTokens: usage.inputTokens,
    usageOutputTokens: usage.outputTokens,
    usageReasoningTokens: usage.reasoningTokens,
    usageTotalTokens: usage.totalTokens,
  });
  if (
    !localTerminalResponse &&
    outputTokenContinuation === "none" &&
    toolCalls.length === 0 &&
    isContextExceededFinishReason(result.finishReason, rawFinishReason)
  ) {
    // 超窗 provider 可能返回空内容和 zero usage；必须先识别 overflow，
    // 否则会被 suspicious empty 包成普通 ModelError，后续 reactive compact 无法触发。
    const contextError = createModelContextExceededFinishError({
      finishReason: result.finishReason,
      rawFinishReason,
    });
    if (
      await recoverModelStepAfterContextExceeded.call(
        this,
        state,
        contextError,
        modelStepIndex,
        options.requestEntries,
      )
    ) {
      return "continue";
    }
    throw contextError;
  }
  if (
    !localTerminalResponse &&
    isContentFilteredEmptyModelResult(
      result.finishReason,
      rawFinishReason,
      responseLength,
      toolCalls.length + providerExecutedToolCallCount,
    )
  ) {
    this.logger?.warn("Model output was blocked by provider content filter", {
      ...traceContextToLogContext(modelTraceContext),
      event: "model.response.content_filtered",
      finishReason: result.finishReason,
      module: "core.runtime",
      rawFinishReason,
      status: "completed",
    });
    throw createContentFilteredModelResultError({
      finishReason: result.finishReason,
      model: executionModelSelection,
      rawFinishReason,
    });
  }
  if (
    !localTerminalResponse &&
    outputTokenContinuation === "none" &&
    isSuspiciousEmptyModelResult(
      result.finishReason,
      responseLength,
      toolCalls.length + providerExecutedToolCallCount,
      usage,
    )
  ) {
    this.logger?.warn("Model returned an empty non-stop result", {
      ...traceContextToLogContext(modelTraceContext),
      event: "model.response.suspicious_empty",
      finishReason: result.finishReason,
      module: "core.runtime",
      rawFinishReason,
      responseLength,
      status: "completed",
      toolCallCount: toolCalls.length,
      usageTotalTokens: usage.totalTokens,
    });
    finalizeSuspiciousEmptyModelResult({
      finishReason: result.finishReason,
      model: executionModelSelection,
      providerMetadata: result.providerMetadata,
      rawFinishReason,
    });
  }
  // AI SDK 可能把非标准 output-limit 归一化为 other；Runtime 已确认恢复语义后，
  // live 事件与持久化必须统一使用 length，同时由上方 diagnostics 保留 provider 原始事实。
  if (outputTokenContinuation !== "none") result.finishReason = "length";
  for (const reasoning of result.reasoning ?? []) {
    if (!hasAssistantReasoningContent(reasoning)) continue;
    await this.persistPart(
      {
        id: createPartId(),
        sessionID: this.sessionId,
        messageID: assistantMessageId,
        type: "reasoning",
        text: reasoning.text,
        ...(reasoning.blockIndex !== undefined ? { blockIndex: reasoning.blockIndex } : {}),
        metadata: reasoning.providerOptions,
        time: {
          start: modelStartedAt,
          end: Date.now(),
        },
      },
      modelTraceContext,
    );
  }
  await persistTextBlockParts(
    this,
    {
      messageId: assistantMessageId,
      textBlocks: result.textBlocks,
      text: state.modelResponse,
      time: { start: modelStartedAt, end: Date.now() },
    },
    modelTraceContext,
  );

  const cacheHit =
    querySource === "main_turn" ? recordMainTurnCacheHitUsage(this, result.usage) : undefined;
  // subagent 的文件 checkpoint 已经持久化，但旧 gate 只允许 main_turn 把
  // 汇总写入 ModelComplete，导致 child 详情无法从权威事件恢复摘要和撤销入口。
  const supportsTurnFileChanges = querySource === "main_turn" || querySource === "subagent";
  const fileChanges =
    supportsTurnFileChanges && toolCalls.length === 0
      ? buildTurnFileChangeSummary(this.currentTurnFileChanges, String(state.userMessageId))
      : undefined;
  const modelCompleteEvent = this.createEvent(
    SessionEventType.ModelComplete,
    {
      content: state.modelResponse,
      // 桌面 continuous 实时事件只携带当前 model_complete payload。
      // 如果主轮次只发 usage 不发 contextWindow，旧 task stream 无法生成 usage_update，
      // 长程任务中输入栏会拿不到 context meter 的 size 而隐藏。
      ...(querySource === "main_turn" && executionContextWindow !== undefined
        ? { contextWindow: executionContextWindow }
        : {}),
      querySource,
      stopReason: result.finishReason,
      usage: result.usage,
      ...(cacheHit ? { cacheHit } : {}),
      ...(fileChanges ? { fileChanges } : {}),
      ...(querySource === "main_turn" && result.contextUsageBreakdown
        ? { contextUsageBreakdown: result.contextUsageBreakdown }
        : {}),
      toolCallCount: toolCalls.length,
    },
    modelTraceContext,
  );
  await this.appendEvent(modelCompleteEvent, modelTraceContext);
  state.events.push(modelCompleteEvent);
  this.lastAssistantCompletedAtMs = Date.now();
  await recordMainTurnModelUsage(this, state, {
    assistantMessageId,
    model,
    modelTraceContext,
    networkEventStartIndex,
    result,
    startedAt: modelStartedAt,
    status: "completed",
    toolCallCount: toolCalls.length,
  });
  state.turnMachine = new TurnMachineImpl(
    state.turnMachine.receiveModelResponse(state.modelResponse),
  );
  throwIfTurnAborted(state.turnAbortSignal);

  this.logger?.info("Model request completed", {
    ...traceContextToLogContext(modelTraceContext),
    durationMs: Date.now() - modelStartedAt,
    event: "model.request.completed",
    module: "core.runtime",
    status: "completed",
    totalTokens: state.tokenCount,
    toolCallCount: toolCalls.length,
  });

  return await settleModelStepTools.call(
    this,
    toolCalls,
    streamingToolCoordinator,
    outputTokenContinuation,
    state,
    options,
    assistantPersistenceAnchor,
    assistantCreatedAt,
    assistantMessageId,
    modelTraceContext,
    result,
    model,
  );
}

function maxResultBlockIndex(result: RuntimeModelTextResult): number {
  const indices = [
    ...(result.reasoning ?? []),
    ...(result.textBlocks ?? []),
    ...(result.toolCalls ?? []),
    ...(result.providerToolRounds ?? []).flatMap((round) => [
      ...round.reasoning,
      ...(round.textBlocks ?? []),
      round.toolCall,
    ]),
  ].map((block) => block.blockIndex ?? -1);
  return Math.max(-1, ...indices);
}
