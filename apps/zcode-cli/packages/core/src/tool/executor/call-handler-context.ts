import type {
  SessionEvent,
  ToolExecutionSpanWriter,
  ExecutionShellSelection,
  TraceContext,
  TraceId,
  TurnId,
} from "@zcode/contracts";
import type { ToolExecutionContext, ExecutableToolCall } from "../types.js";
import { createToolModelStatusSink, withDefaultToolModelStatusSink } from "./model-status-sink.js";
import type { CallHandlerState, ToolExecuteOptions, ToolExecutorDeps } from "./types.js";
import { resolveEmbeddedSearchBranchCapability } from "../../embedded-search/capability.js";
import { createInputPreemptionSlot } from "./timeout.js";
export function createToolHandlerContext(
  options: ToolExecuteOptions | undefined,
  deps: ToolExecutorDeps,
  canonicalToolCall: ExecutableToolCall,
  telemetry: ToolExecutionSpanWriter | undefined,
  traceContext: TraceContext,
  traceId: TraceId,
  executionAbortController: AbortController,
  emitEvent: ((event: SessionEvent) => Promise<void>) | undefined,
  turnId: TurnId | undefined,
  handlerState: CallHandlerState,
  bashShellSelection: ExecutionShellSelection | undefined,
  guardedWorkingDirectory: string | undefined,
  inputAdjustments: Readonly<Record<string, unknown>> | undefined,
) {
  const model = options?.model ?? deps.model;
  const embeddedSearchDecision = resolveEmbeddedSearchBranchCapability({
    bashAvailable: deps.registry.has("Bash"),
  });
  // 工具只拿到 register；带 decide 的接管点留在 executor，交给 executeWithTimeout。
  const inputPreemption = createInputPreemptionSlot();
  const context: ToolExecutionContext = {
    toolCallId: canonicalToolCall.id,
    toolSearch: options?.toolSearch,
    telemetry,
    logger: deps.logger,
    automationTurn: options?.automationTurn,
    automationId: options?.automationId,
    offPeakTurn: options?.offPeakTurn,
    traceContext,
    traceId,
    spanId: traceContext.spanId,
    parentSpanId: traceContext.parentSpanId,
    abortSignal: executionAbortController.signal,
    inputPreemption,
    backgroundTaskControlPort: deps.backgroundTaskControlPort,
    emitEvent,
    executionPort: deps.executionPort,
    browserControlPort: deps.browserControlPort,
    browserDocumentationRoot: deps.browserDocumentationRoot,
    fileSystemPort: deps.fileSystemPort,
    trackFileMutation: (operation) => {
      // 先登记再进入 IO；取消/工具事件失败也必须等待已提交的写入结束。
      const pending = Promise.resolve().then(operation);
      handlerState.pendingFileIO.add(pending);
      void pending.then(
        () => handlerState.pendingFileIO.delete(pending),
        () => handlerState.pendingFileIO.delete(pending),
      );
      return pending;
    },
    recordFileMutation: (mutation) => {
      handlerState.fileMutations.push(mutation);
      options?.onFileMutation?.(canonicalToolCall.id, canonicalToolCall.name, mutation);
    },
    httpClientPort: deps.httpClientPort,
    imageProcessorPort: deps.imageProcessorPort,
    pdfDocumentPort: deps.pdfDocumentPort,
    // 工具内部的模型请求默认把状态事件发进会话：deadline 暂停与 driver 相位都靠这条流。
    model: withDefaultToolModelStatusSink(
      model,
      createToolModelStatusSink({ emitEvent, sessionId: deps.sessionId, turnId, traceId }),
    ),
    subagentModelOverride: options?.subagentModelOverride,
    embeddedSearch: {
      ...(deps.embeddedSearchBackend ? { backend: deps.embeddedSearchBackend } : {}),
      enabled: embeddedSearchDecision?.useEmbeddedSearchBranch ?? false,
      ...(deps.nativeSearchEnhancementsEnabled === false ? { findAndGrepEnabled: false } : {}),
    },
    skillPort: deps.skillPort,
    subagentPort: deps.subagentPort,
    coordinatorResponsePort: deps.coordinatorResponsePort,
    workflowSubmitPort: deps.workflowSubmitPort,
    workflowEscalatePort: deps.workflowEscalatePort,
    webSearchBudget: deps.webSearchBudget,
    artifactStore: deps.artifactStore,
    sessionControl: deps.sessionControl,
    automationPort: deps.automationPort,
    offPeakPort: deps.offPeakPort,
    deliverableStore: deps.deliverableStore,
    getProducerContextRef: deps.getProducerContextRef,
    pluginDiscoveryPort: options?.pluginDiscoveryUi ? deps.pluginDiscoveryPort : undefined,
    topicResourcePort: deps.topicResourcePort,
    sessionStore: deps.sessionStore,
    sessionModePort: deps.sessionModePort,
    workflowPort: deps.workflowPort,
    dynamicWorkflowRunPort: deps.dynamicWorkflowRunPort,
    dynamicWorkflowSnippetPort: deps.dynamicWorkflowSnippetPort,
    modelCatalogPort: deps.modelCatalogPort,
    mcpServerWaitPort: deps.mcpServerWaitPort,
    runtimeTaskRegistry: deps.runtimeTaskRegistry,
    readFileState: deps.readFileState,
    recordReadFileStateMetadata: (metadata) => {
      // 修复原因：part 在工具开始前按声明顺序落盘、完成时原地更新；工具结果返回的先后也不等于
      // 写入先后（handler 写入之后还有序列化、hook、结果事件等异步步骤）。冷恢复按这两种顺序重放
      // 快照，并行工具会选错视图。工具写 live 状态后同步调用这里，此刻取号就是 live 的写入顺序。
      handlerState.readFileStateMetadata = {
        ...metadata,
        snapshotIndex: deps.nextReadFileStateSnapshotIndex(),
      };
    },
    recordSkillTelemetryMetadata: (metadata) => {
      handlerState.skillTelemetryMetadata = metadata;
    },
    getDynamicWorkflowToolSurfaceDeferral: deps.getDynamicWorkflowToolSurfaceDeferral,
    recordSubagent: (facts) => {
      handlerState.subagent = facts;
    },
    bashShellSelection,
    setWorkingDirectory: deps.setWorkingDirectory,
    workingDirectory: guardedWorkingDirectory ?? deps.getWorkingDirectory(),
    workspaceRoot: deps.getWorkspaceRoot(),
    workspaceIdentity: deps.workspaceIdentity,
    workspaceKey: deps.workspaceKey,
    remoteSessionId: deps.remoteSessionId,
    clientMode: deps.clientMode,
    deliveryKind: deps.deliveryKind,
    memoryRoot: deps.getMemoryRoot?.(),
    runtimeScope: deps.runtimeScope,
    syncSubagent: deps.syncSubagent,
    providerVisibleToolNames: deps.registry
      .list()
      .filter((name) => deps.registry.getMetadata(name)?.providerVisible !== false),
    sessionId: deps.sessionId,
    turnId,
    ...(inputAdjustments === undefined ? {} : { inputAdjustments }),
  };

  return { context, inputPreemption };
}
