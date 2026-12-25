import { borrowChildMcpAccess } from "./helpers/child-mcp-access.js";
import { isBorrowedMcpPort } from "../subagent/borrowed-mcp-port.js";
import { createMcpSession, type McpSession } from "../mcp/runtime/session.js";
import { configureOffPeakRuntime, controlOffPeakRuntime } from "./off-peak/runtime.js";
import {
  createTurnAgentDefinitions,
  createAgentDefinitionsReader,
  type GetAgentDefinitions,
} from "../subagent/definitions.js";
import { DEFAULT_ZCODE_MODEL_CONTEXT_BUDGET_STRATEGY, resolveExecutionState } from "@zcode/shared";
import type { ModelRequestSessionFeature } from "@zcode/contracts";
import {
  createDenyPermissionBroker,
  createRootTraceContext,
  createToolRegistry,
  defaultPermissionConfig,
  EventReducer,
  MessageHistoryImpl,
  PermissionService,
  ToolScheduler,
  traceContextToLogContext,
  type Logger,
  type MessageId,
  type ModelSelection,
  type ModelToolContract,
  type PermissionBrokerPort,
  type SessionEventSink,
  type SessionEventStorePort,
  type SessionId,
  type SessionStorePort,
  type ContextSourcePort,
  type ExecutionPort,
  type FileSystemPort,
  type ImageProcessorPort,
  type PdfDocumentPort,
  type SkillLoadOutcome,
  type SkillPort,
  type McpPort,
  type DynamicWorkflowRunPort,
  type ModelCatalogPort,
  type SubagentPort,
  type ToolArtifactStorePort,
  type TraceContext,
  type MessageHistory,
  type ReadFileStateMap,
  type ToolExecutor,
  type ToolRegistry,
  type ContextBuilder,
  type ContextBuildResult,
  type ContextSourceSnapshot,
  type HookRunner,
  type PendingInputEditLock,
  type TurnId,
  getCurrentModelInvocationContext,
} from "./deps.js";
import { installAgentRuntimeMethods } from "./methods/index.js";
import { createRuntimeCommandQueue, type RuntimeCommandQueue } from "./command-queue.js";
import { initializeRuntimeTooling } from "./helpers/runtime-tools.js";
import {
  createTotalTokensBudgetState,
  type TotalTokensBudgetState,
} from "./helpers/total-tokens-budget.js";
import { resolveInitialDynamicWorkflowToolsActivated } from "./methods/dynamic-workflow-activation.js";
import type { DynamicWorkflowActivationSource } from "./methods/dynamic-workflow-activation-types.js";
import type {
  ActiveForegroundExecutionState,
  ActiveTurnStartReservation,
  ActiveTurnSteeringState,
  AgentRuntimeConfig,
  AgentRuntimeDeps,
  ForegroundPromotionLeaseState,
  PendingModelChangeTimeline,
  MainTurnCacheHitAggregate,
  RuntimeTurnFileChangeMap,
  McpStartupPolicy,
} from "./types.js";
import type { AgentRuntimeInternal } from "./internal.js";
import { InMemoryRuntimeTaskRegistry, type RuntimeTaskRegistry } from "../runtime-task/registry.js";
import type { WorkflowBlockedReminderClock } from "../runtime-task/workflow-blocked-reminder.js";
import type { BackgroundSubagentStallClock } from "../subagent/background-stall.js";
import { createWorkflowBlockedReminder } from "./methods/dynamic-workflow-blocked-reminder.js";
import { createSubagentStallReminder } from "./methods/subagent-stall-reminder.js";
import { createMemoryRecallState, type MemoryRecallState } from "../memory/recall/index.js";
import type { ProjectMemoryRecallPrefetch } from "./helpers/project-memory-recall-types.js";
import type { ProjectMemoryExtractionScheduler } from "./helpers/project-memory-extraction-types.js";
import type { ProjectMemoryUpdate } from "./helpers/project-memory-dream-types.js";
import { projectPersistentAgentMemoryTools } from "../subagent/persistent-memory.js";
import { RuntimeTelemetryFacade } from "../telemetry/runtime-telemetry.js";
import type { WorkspaceHookRuntimeAdmissionPort } from "../hooks/workspace-hook-runtime-admission.js";
import { disposeNodeReplSession } from "../tool/session-tools-api.js";
import { cloneModelSelection } from "./model-selection.js";
import type { AgentRuntimeExecutionApi } from "./agent-runtime-execution-api.js";
import type { AgentRuntimeInputApi } from "./agent-runtime-input-api.js";
import type { AgentRuntimeSessionApi } from "./agent-runtime-session-api.js";
import type { AgentRuntimeWorkspaceApi } from "./agent-runtime-workspace-api.js";
/** session 启动时本 caller 等待 OAuth 授权的上限；授权事务本身继续存活。 */
const MCP_SESSION_OAUTH_WAIT_MS = 15_000;

// 既有公开 API 接口与唯一原型安装器共同描述此 owner。
export class AgentRuntime {
  controlOffPeakExecution(
    input: import("@zcode/shared").OffPeakControlParams,
  ): Promise<import("@zcode/shared").OffPeakControlResult> {
    return controlOffPeakRuntime(
      this as unknown as import("./internal.js").AgentRuntimeInternal,
      input,
    );
  }
  private sessionId: SessionId;
  private turnNumber: number;
  private config: AgentRuntimeConfig;
  private appVersion: string;
  private permissionService: PermissionService;
  private permissionBroker: PermissionBrokerPort;
  private toolScheduler: ToolScheduler;
  private eventReducer: EventReducer;
  private eventStore: SessionEventStorePort;
  private rootTraceContext: TraceContext;
  private logger?: Logger;
  private eventSinks = new Set<SessionEventSink>();
  private now: () => Date;
  private isRemoteWorkspace: () => boolean;
  private registry: ToolRegistry;
  private executor: ToolExecutor;
  private hookRunner?: HookRunner;
  private workspaceHookAdmission?: WorkspaceHookRuntimeAdmissionPort;
  private modelFactory: AgentRuntimeDeps["modelFactory"];
  private modelIoDir?: string;
  private providerRuntimeHeadersPort?: AgentRuntimeDeps["providerRuntimeHeadersPort"];
  private readReplyLanguage?: AgentRuntimeDeps["readReplyLanguage"];
  private browserControlPort?: AgentRuntimeDeps["browserControlPort"];
  /** 模型请求准入端口；随每次模型请求进调用上下文。 */
  private modelRequestAdmission?: AgentRuntimeDeps["modelRequestAdmission"];
  private readonly modelRequestPurpose?: AgentRuntimeDeps["modelRequestPurpose"];
  private sessionModelSelection: ModelSelection | undefined;
  private messageHistory: MessageHistory;
  private readFileState: ReadFileStateMap;
  private cachedTools: ModelToolContract[] | null = null;
  private sessionControlKind: "cli" | "app" | undefined;
  /** launch.md「On demand: activation」：onDemand 会话出生为 false，`activateDynamicWorkflowTools` 翻为 true。 */
  private dynamicWorkflowToolsActivated: boolean;
  private dynamicWorkflowActivationSource?: DynamicWorkflowActivationSource;
  /** docs/design/v2/model/session-features-header.md：本会话用过的能力标签，出生为空。 */
  private sessionFeatures = new Set<ModelRequestSessionFeature>();
  private sessionFeaturesWrite: Promise<void> = Promise.resolve();
  private contextBuilder: ContextBuilder | null = null;
  private contextInitialized = false;
  private contextSourceSnapshot?: ContextSourceSnapshot;
  private latestContextBuildResult?: ContextBuildResult;
  private memoryRoot?: string;
  private memoryIndexContent?: string;
  private memoryRecallState: MemoryRecallState;
  private memoryRecallPrefetch?: ProjectMemoryRecallPrefetch;
  private memoryExtractionScheduler?: ProjectMemoryExtractionScheduler;
  private memoryDreamLastScanAtMs = 0;
  private pendingMemoryUpdate?: ProjectMemoryUpdate;
  private contextSourcePort?: ContextSourcePort;
  private skillPort?: SkillPort;
  private mcpPort?: McpPort;
  private mcpSession?: McpSession;
  private mcpStartupPolicy: McpStartupPolicy;
  private mcpTrustAdmissionRead = false;
  private residencyBlockingWorkCount = 0;
  private readonly residencyBlockingWork = new Set<Promise<unknown>>();
  private ownedWorkClose?: Promise<void>;
  private readonly shutdownController = new AbortController();
  private resourceClose?: Promise<void>;
  private retirement?: Promise<void>;
  private readonly workChanged = new Set<() => void>();
  private registeredMcpToolNames?: string[];
  private readonly offeredMcpTools = new Map<string, string>();
  private mcpServerWaitDeclared = false;
  private readonly mcpPendingToolWaitByResponse = new Map<string, number>();
  private readonly mcpPendingToolWaitExhausted = new Map<string, string>();
  private mcpToolsSignature?: string;
  private subagentPort?: SubagentPort;
  private readonly getAgentDefinitions: GetAgentDefinitions;
  private readonly prepareAgentDefinitions: ReturnType<
    typeof createTurnAgentDefinitions
  >["prepare"];
  private dynamicWorkflowRunPort?: DynamicWorkflowRunPort;
  private modelCatalogPort?: ModelCatalogPort;
  private runtimeTaskRegistry: RuntimeTaskRegistry;
  // 「run 还欠着决定、主代理闲着」的提醒钟；由命令队列的忙 / 闲沿驱动，beginShutdown 停掉。
  private workflowBlockedReminder: WorkflowBlockedReminderClock;
  private subagentStallReminder?: BackgroundSubagentStallClock;
  private branchGeneration = 0;
  private artifactStore?: ToolArtifactStorePort;
  private executionPort?: ExecutionPort;
  private fileSystemPort?: FileSystemPort;
  private imageProcessorPort?: ImageProcessorPort;
  private pdfDocumentPort?: PdfDocumentPort;
  private skillLoadOutcome?: SkillLoadOutcome;
  private workingDirectory: string;
  private workspaceRoot: string;
  private sessionStore?: SessionStorePort;
  private sessionPersisted = false;
  private needsPlanModeExitReminder = false;
  private pendingPreviousRuntimeAgentNotice?: string;
  private transcriptAgentOutputFiles = new Map<string, string>();
  private latestConversationMessageId?: MessageId;
  private latestAssistantMessageId?: MessageId;
  private latestAssistantTurnId?: TurnId;
  private mainTurnCacheHitAggregate: MainTurnCacheHitAggregate = {
    requestCount: 0,
    totalInputTokens: 0,
    totalCacheReadTokens: 0,
    totalCacheWriteTokens: 0,
  };
  private totalTokensBudget: TotalTokensBudgetState = createTotalTokensBudgetState();
  private currentTurnFileChanges: RuntimeTurnFileChangeMap = new Map();
  private lastAssistantCompletedAtMs?: number;
  private autoCompactConsecutiveFailures = 0;
  private runtimeCommandQueue: RuntimeCommandQueue;
  private runtimeCommandDrainActive = false;
  private activeForegroundExecution?: ActiveForegroundExecutionState;
  /** sendQueuedNow 的 Core 调度权；只活在当前进程，匹配 runtime command 出队即消费。 */
  private foregroundPromotionLease?: ForegroundPromotionLeaseState;
  private activeTurn?: ActiveTurnSteeringState;
  private activeTurnStartReservation?: ActiveTurnStartReservation;
  private pendingInputSequence = 0;
  /** sendQueuedNow reservation；只活在当前 CLI 进程，防 drain/多端重复提升。 */
  private pendingInputReservations = new Map<string, string>();
  /** composer 编辑态冻结锁；只活在当前 CLI 进程，与 reservation 互斥。 */
  private pendingInputEditLocks = new Map<string, PendingInputEditLock>();
  // v4 setAutoDrain：false 时排队输入不自动消费
  // （turn-stop 不续跑、roundtrip 间不 drain），保留成 held 供显式消费。
  private queueAutoDrain = true;
  // 暂停队列恢复后由 CLI 按投影 FIFO 逐项提升。这个窗口内禁止 core 只看当前
  // activeTurn.pendingInputs 做行内 drain，否则新入队消息会越过仍留在投影中的旧暂停项。
  private queueExternalDrainActive = false;
  private shuttingDown = false;
  private backgroundTaskNotificationsSealed = false;
  private backgroundTaskNotificationSealReason?: "subagent_terminal" | "subagent_cancelled";
  private pendingModelChangeTimeline?: PendingModelChangeTimeline;
  private pendingWorktreeCreation?: import("@zcode/contracts").WorktreeCreationFact;
  private sessionStartHookRan = false;
  private sessionTitleGenerationAttempted = false;
  private agentTelemetry: RuntimeTelemetryFacade;

  constructor(sessionId: SessionId, config: AgentRuntimeConfig, deps: AgentRuntimeDeps) {
    const runtime = this as unknown as AgentRuntimeInternal;
    this.sessionId = sessionId;
    this.turnNumber = 0;
    // 3.12.2：兼容旧 Host/内部调用传入 legacy，但本版本 Runtime、日志和子 Agent 只使用 preflight。
    this.config = {
      ...config,
      modelContextBudgetStrategy: DEFAULT_ZCODE_MODEL_CONTEXT_BUDGET_STRATEGY,
    };
    Object.assign(this.config, resolveExecutionState(config));
    const definitions = createTurnAgentDefinitions(
      deps.getAgentDefinitions ??
        createAgentDefinitionsReader(this.config.subagents?.profiles ?? [], {
          productName: this.config.productName,
          builtInModelSelectionOverrides: this.config.subagents?.builtInModelSelectionOverrides,
          builtInModelInheritParent: this.config.subagents?.builtInModelInheritParent,
        }),
      deps.loadAgentDefinitions,
    );
    // Host 每轮加载的快照会替代启动配置；在统一读取出口补齐 Memory 工具，
    // 避免子 Agent 有持久记忆提示却没有 Write/Edit，也不回写原始配置。
    this.getAgentDefinitions = () =>
      projectPersistentAgentMemoryTools(definitions.get(), this.config.memory);
    this.prepareAgentDefinitions = definitions.prepare;
    this.agentTelemetry = new RuntimeTelemetryFacade({
      agentName: config.agentName,
      causation: deps.agentTelemetryCausation,
      causationMode: deps.agentTelemetryCausationMode,
      parentSessionId: config.parentSessionId,
      port: deps.agentTelemetry,
      sessionId,
      taskType: config.taskType,
    });
    this.permissionService =
      deps.permissionService ?? new PermissionService(defaultPermissionConfig);
    this.permissionBroker = deps.permissionBroker ?? createDenyPermissionBroker();
    this.toolScheduler =
      deps.toolScheduler ??
      new ToolScheduler({
        maxConcurrency: this.config.toolConcurrency?.maxConcurrency,
      });
    this.eventReducer = new EventReducer();
    this.eventStore = deps.eventStore;
    this.sessionStore = deps.sessionStore;
    this.rootTraceContext = deps.traceContext ?? createRootTraceContext({ sessionId });
    this.appVersion = deps.appVersion ?? "0.0.0";
    this.logger = deps.logger?.child({
      ...traceContextToLogContext(this.rootTraceContext),
      module: "core.runtime",
    });
    if (deps.eventSink) {
      this.eventSinks.add(deps.eventSink);
    }
    this.now = deps.now ?? (() => new Date());
    this.isRemoteWorkspace = deps.isRemoteWorkspace ?? (() => false);
    this.modelFactory = deps.modelFactory;
    this.modelIoDir = deps.modelIoDir;
    this.providerRuntimeHeadersPort = deps.providerRuntimeHeadersPort;
    this.readReplyLanguage = deps.readReplyLanguage;
    this.browserControlPort = deps.browserControlPort;
    this.modelRequestAdmission = deps.modelRequestAdmission;
    configureOffPeakRuntime(runtime, deps.onOffPeakLifecycleEvent);
    this.modelRequestPurpose =
      deps.modelRequestPurpose ?? getCurrentModelInvocationContext()?.modelRequestPurpose;
    // 旧会话的选择缺失不能阻断历史恢复；不在这里制造默认模型。
    this.sessionModelSelection =
      config.modelSelection && cloneModelSelection(config.modelSelection);
    // 条目时间与静默提醒的判定读同一个时钟（meta-user-context.md「Silent-turn reminder」）。
    this.messageHistory = new MessageHistoryImpl(() => this.now().getTime());
    this.readFileState = new Map();
    this.memoryRecallState = createMemoryRecallState();
    this.runtimeCommandQueue = createRuntimeCommandQueue();
    this.workingDirectory = config.workingDirectory ?? ".";
    this.contextSourcePort = deps.contextSourcePort;
    this.skillPort = deps.skillPort;
    this.mcpPort = deps.mcpPort;
    this.mcpStartupPolicy = deps.mcpStartupPolicy ?? "blocking";
    this.runtimeTaskRegistry = deps.runtimeTaskRegistry ?? new InMemoryRuntimeTaskRegistry();
    if (deps.deliverableStore) {
      this.runtimeTaskRegistry.setDeliveryProducerResolver?.((turnId) =>
        this.activeTurn?.turnId === turnId ? this.activeTurn.producerContextRef : undefined,
      );
    }
    this.runtimeTaskRegistry.setActiveBranchGeneration?.(this.branchGeneration);
    this.workflowBlockedReminder = createWorkflowBlockedReminder(runtime);
    this.subagentStallReminder = createSubagentStallReminder(runtime);
    this.artifactStore = deps.artifactStore;
    this.executionPort = deps.executionPort;
    this.fileSystemPort = deps.fileSystemPort;
    this.imageProcessorPort = deps.imageProcessorPort;
    this.pdfDocumentPort = deps.pdfDocumentPort;
    this.subagentPort = deps.subagentPort ?? runtime.createDefaultSubagentPort(deps);
    this.dynamicWorkflowRunPort = deps.dynamicWorkflowRunPort;
    // GUI「配置」解析子代理模型用的目录（与工具上下文拿的是同一个端口）。
    this.modelCatalogPort = deps.modelCatalogPort;
    this.registry = deps.toolRegistry ?? createToolRegistry();
    this.workspaceRoot = this.workingDirectory;
    // 必须先于工具装配：registerRuntimeBuiltInTools 的灰度门读的就是这个状态。
    this.dynamicWorkflowToolsActivated = resolveInitialDynamicWorkflowToolsActivated(this.config);
    const tooling = initializeRuntimeTooling(runtime, deps, sessionId);
    this.hookRunner = tooling.hookRunner;
    this.workspaceHookAdmission = deps.workspaceHookAdmission;
    this.executor = tooling.executor;

    this.contextBuilder = deps.contextBuilder ?? null;
    if (this.contextBuilder) {
      runtime.initializeMessageHistoryFromContext(this.contextBuilder, this.rootTraceContext);
      this.contextInitialized = true;
    }
    if (deps.mcpPort)
      this.mcpSession = createMcpSession({
        port: deps.mcpPort,
        borrowed: isBorrowedMcpPort(deps.mcpPort),
        configuration: config.mcp,
        source: deps.mcpConfigurationSource,
        catalog: runtime.isRemoteWorkspace() ? undefined : deps.mcpToolCatalogPort,
        connectOptions: {
          // 会话关闭只取消本会话的 MCP 等待与调用，共享连接仍由 pool 与其余 lease 持有。
          signal: this.shutdownSignal,
          oauthAuthorizationTimeoutMs: MCP_SESSION_OAUTH_WAIT_MS,
          trace: this.rootTraceContext,
          workingDirectory: this.workingDirectory,
          workspaceIdentity: config.workspaceIdentity?.toString(),
          ...(config.workspaceKey ? { workspaceKey: config.workspaceKey } : {}),
        },
        logger: this.logger,
        trackStartup: (promise) => runtime.trackResidencyBlockingWork(promise),
      });
    runtime.startMcpStartup(this.rootTraceContext);
  }

  /** 子代理只请求本 owner 构造同一原生实现，不反向导入安装器的宿主类。 */
  private createChildRuntime(
    sessionId: SessionId,
    config: AgentRuntimeConfig,
    deps: AgentRuntimeDeps,
  ): AgentRuntimeInternal {
    return new AgentRuntime(sessionId, config, deps) as unknown as AgentRuntimeInternal;
  }

  get shutdownSignal(): AbortSignal {
    return this.shutdownController.signal;
  }

  /** 观察原有后台所有者的完成事件；是否空闲仍只由 hasResidencyBlockingWork 判定。 */
  onResidencyWorkChanged(notify: () => void): () => void {
    this.workChanged.add(notify);
    const removeTaskListener = this.runtimeTaskRegistry.subscribe?.(notify);
    const removeEventListener = this.subscribeEvents({ onSessionEvent: notify });
    return () => {
      this.workChanged.delete(notify);
      removeTaskListener?.();
      removeEventListener();
    };
  }

  /** child 不再接收执行，但既有后台工作可以自然结束；释放完成后 owner 才能移除引用。 */
  retire(): Promise<void> {
    this.beginShutdown();
    this.retirement ??= (async () => {
      await this.drainMemoryExtractions(null);
      while (this.residencyBlockingWork.size > 0 || this.hasRunningBackgroundTasks()) {
        // 先订阅再检查/等待，避免 ledger 或 task 恰好归零时丢掉唯一一次通知。
        const changed = Promise.withResolvers<void>();
        const notify = () => changed.resolve();
        const unsubscribe = this.runtimeTaskRegistry.subscribe?.(notify);
        this.workChanged.add(notify);
        try {
          if (this.residencyBlockingWork.size > 0 || this.hasRunningBackgroundTasks())
            await changed.promise;
        } finally {
          unsubscribe?.();
          this.workChanged.delete(notify);
        }
      }
      await this.sessionFeaturesWrite;
      await this.releaseRuntimeResources();
    })();
    return this.retirement;
  }

  /** 强制停止所属工作；与自然释放共用资源关闭 flight，失败只重试仍未释放的资源。 */
  async close(): Promise<void> {
    const work = await Promise.allSettled([this.closeOwnedWork()]);
    const resources = await Promise.allSettled([this.releaseRuntimeResources()]);
    const errors = [...work, ...resources].flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (errors.length) throw new AggregateError(errors, "Runtime cleanup failed");
  }

  private releaseRuntimeResources(): Promise<void> {
    this.resourceClose ??= this.closeBrowserSession().catch((error) => {
      this.resourceClose = undefined;
      throw error;
    });
    return this.resourceClose;
  }

  closeOwnedWork(): Promise<void> {
    this.beginShutdown();
    this.stopActiveForegroundExecution({ reason: "session_closed" });
    this.ownedWorkClose ??= (async () => {
      const results = await Promise.allSettled([
        this.subagentPort?.close?.(),
        this.cancelRunningRuntimeBackgroundTasks({ reason: "session_closed" }),
        this.drainMemoryExtractions(null),
      ]);
      // 既有 ledger 还包含 title、MCP startup、工具 part 和 turn 收尾；关闭不能只观察计数。
      while (this.residencyBlockingWork.size > 0) {
        await Promise.allSettled(this.residencyBlockingWork);
      }
      await this.sessionFeaturesWrite;
      const errors = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      );
      if (errors.length) throw new AggregateError(errors, "Session owned work cleanup failed");
    })().catch((error) => {
      // 子 owner 保留失败句柄；重试必须重新进入它，而不是永久返回旧 rejection。
      this.ownedWorkClose = undefined;
      throw error;
    });
    return this.ownedWorkClose;
  }

  async closeBrowserSession(): Promise<void> {
    this.beginShutdown();
    disposeNodeReplSession(this.sessionId);
    try {
      await this.browserControlPort?.closeSession?.({
        sessionId: this.sessionId,
        traceContext: this.rootTraceContext,
      });
    } catch (error) {
      // 上层并行关闭各资源；这里必须传播失败，防止生命周期把未释放的浏览器视为安全。
      this.logger?.warn("Browser session cleanup failed", {
        error: error instanceof Error ? error.message : String(error),
        event: "browser.session_cleanup.failed",
      });
      throw error;
    }
  }

  /**
   * child 只借用创建时的范围；不能把继承的配置重新提交给父连接 owner。
   * 只等待范围内仍在连接的 server：修复前每个 child 都等父会话全部 MCP 启动完成，
   * 一个无关的慢 server 会拖住所有 subagent / workflow child。
   * `waitFor` 可比借用范围大（子 agent 的 tools 引用的 server 也要等），借用范围仍只认 scoped。
   */
  async createChildMcpAccess(
    scopedServerNames?: readonly string[],
    deniedServerNames?: ReadonlySet<string>,
    options: { waitFor?: readonly string[] } = {},
  ) {
    return borrowChildMcpAccess(
      this.mcpPort,
      this.mcpSession,
      scopedServerNames,
      deniedServerNames,
      options,
    );
  }

  beginShutdown(): void {
    // ExecutionPort.close() 会把后台 Bash 收口为 cancelled；若允许
    // teardown terminal event 再唤醒模型，并与随后关闭的 session store 竞态。
    this.shuttingDown = true;
    this.shutdownController.abort(new Error("Session runtime closed"));
    this.mcpSession?.close();
    // 同一条理由：会话在关，提醒钟不能再到点唤起一轮。
    this.workflowBlockedReminder.stop();
    this.subagentStallReminder?.dispose();
    // 关闭单个 session 后进程仍存活，
    // 因此必须先终止该 runtime 的 Extraction，不能只在超时后放弃等待。
    this.memoryExtractionScheduler?.shutdown();
    this.memoryRecallPrefetch?.abortController.abort();
  }
}

export interface AgentRuntime
  extends
    AgentRuntimeSessionApi,
    AgentRuntimeInputApi,
    AgentRuntimeExecutionApi,
    AgentRuntimeWorkspaceApi {}

installAgentRuntimeMethods(AgentRuntime);
