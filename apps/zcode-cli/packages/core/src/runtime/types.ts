import type {
  ToolSearchExecutionContext,
  RuntimeInputPresentation,
  JsonSchema,
  AgentExecutionTelemetryPort,
  AgentTelemetryCausation,
  BackgroundResultOriginMeta,
  CoordinatorResponsePort,
  ModelRequestAuth,
  ModelRequestDependencies,
  ModelSelection,
  WorkspaceHookBundleSnapshot,
  PendingTurnAttachment,
  DeliverableStorePort,
} from "@zcode/contracts";
import type { SessionControlBinding } from "../tool/session-control/contract.js";
import type {
  ExecutionState,
  RequestVerificationReason,
  ZCodeProviderAccountAccess,
} from "@zcode/shared";
import type { GetAgentDefinitions, LoadAgentDefinitions } from "../subagent/definitions.js";
import {
  PermissionService,
  ToolScheduler,
  type CompactPhase,
  type CompactReason,
  type CompactTrigger,
  type CollaborationMode,
  type Logger,
  type AttachmentStorageMetadata,
  type MessageId,
  type MessageVisibility,
  type FilePartSource,
  type ModelRequestAdmission,
  type Model,
  type ModelMessageContentBlock,
  type ModelUsageSummary,
  type MessageWithParts,
  type PendingTurnInput,
  type TurnInputIntentMetadata,
  type TurnSteerResult,
  type PartId,
  type PermissionBrokerPort,
  type PermissionUpdate,
  type QueryId,
  type RewindScope,
  type SessionEvent,
  type SessionEventSink,
  type SessionEventStorePort,
  type SessionId,
  type SessionMailboxPort,
  type SessionProjection,
  type SessionStorePort,
  type ContextSourcePort,
  type DynamicWorkflowRunPort,
  type DynamicWorkflowSnippetPort,
  type ModelCatalogPort,
  type ExecutionPort,
  type BrowserControlPort,
  type AutomationPort,
  type OffPeakPort,
  type TopicResourcePort,
  type PluginDiscoveryPort,
  type FileSystemPort,
  type HttpClientPort,
  type ImageProcessorPort,
  type PdfDocumentPort,
  type SkillPort,
  type McpPort,
  type McpConfigurationSource,
  type McpToolCatalogPort,
  type SubagentPort,
  type ToolArtifactStorePort,
  type WorkflowPort,
  type WorkflowEscalatePort,
  type WorkflowWebSearchBudgetPort,
  type WorkflowSubmitPort,
  type TraceContext,
  type TraceId,
  type TurnId,
  type SessionHistoryHydrationResult,
  type SyntheticUserMessageSource,
  type HookRunner,
  type ToolExecutionResult,
  type ToolExecutor,
  type ToolRegistry,
  type ContextBuilder,
} from "./deps.js";
import type { EffectiveModelSelectionResolver } from "@zcode/shared/model-selection";
import type { RuntimeMessageEntry } from "../agent/message-history.js";
import type { RuntimeTaskRegistry } from "../runtime-task/registry.js";
import type { WorkspaceHookRuntimeAdmissionPort } from "../hooks/workspace-hook-runtime-admission.js";
import type { ModelExecutionContext } from "./model-execution-types.js";

export type { AgentRuntimeConfig, MemoryRuntimeConfig } from "./runtime-config.js";
export type { StableConversationForkTargetCwd } from "./workspace-recovery-types.js";

export type {
  ModelExecutionContext,
  ProviderContextUsageSnapshot,
  RunModelTextRequestOptions,
  RuntimeModelStreamSnapshot,
  StreamedToolExecutionResult,
  RuntimeModelTextResult,
  ContextUsageTokenMethod,
  ContextUsageConfidence,
  ContextUsageMetric,
  ContextUsageCategory,
  ContextUsageToolDetail,
  ContextUsageSkillDetail,
  ContextUsageMessageRoleBreakdown,
} from "./model-execution-types.js";
export type {
  WorkspaceRewindRestoredFile,
  WorkspaceRewindResult,
  WorkspaceFileRewindAction,
  WorkspaceFileRewindUnsafeReason,
  WorkspaceFileRewindSafeFile,
  WorkspaceFileRewindUnsafeFile,
  WorkspaceFileRewindIgnoredFile,
  WorkspaceFileRewindPreview,
  WorkspaceFileRewindApplyResult,
  ConversationRewindResult,
  WorkspaceForkResult,
  StableConversationForkTarget,
  StableConversationForkGoalBoundary,
  StableConversationForkChildMetadata,
  StableConversationForkOptions,
  SelectionSideChatCreateOptions,
  ConversationBeforeInputForkOptions,
  WorkspaceCheckpointSummary,
} from "./workspace-recovery-types.js";

// -----------------------------------------------
// Agent Runtime
// -----------------------------------------------

export interface ResumeSessionOptions {
  /** 中止 cold-resume admission wait；不会伪造 Workspace Hook review decision。 */
  abortSignal?: AbortSignal;
  traceContext?: TraceContext;
  /** 冷恢复调用方提供的调用级已物化结果；不进入生命周期缓存，修补后按返回值重新读取。 */
  persistedMessages?: MessageWithParts[];
  /**
   * 本次 invocation 已解析出的 mode。显式 --mode 与 headless 默认 yolo 都属于调用级覆盖，
   * 必须高于历史 session mode；交互式 resume 未指定时保持 undefined，让历史 mode 生效。
   */
  modeOverride?: CollaborationMode;
  /**
   * 调用方已算出的完整执行状态（模式与 Plan），覆盖历史 mode 与落盘的执行状态。子会话恢复时传入：
   * 子会话模式必须按父会话当前状态重算，不能沿用子会话落盘时的模式。
   */
  executionStateOverride?: ExecutionState;
}

export interface MainTurnCacheHitAggregate {
  requestCount: number;
  totalInputTokens: number;
  totalCacheReadTokens: number;
  totalCacheWriteTokens: number;
}

export type BackgroundTaskNotificationSealReason = "subagent_terminal" | "subagent_cancelled";

export interface SealBackgroundTaskNotificationsInput {
  reason: BackgroundTaskNotificationSealReason;
  traceContext?: TraceContext;
}

export interface PendingModelChangeTimeline {
  createdAt: number;
  fromModel?: ModelSelection;
  fromModelLabel?: string;
  requestId: string;
  toModel: ModelSelection;
  toModelLabel: string;
}

export interface EnqueueSubagentMessageInput {
  responseId: string;
  agentId: string;
  agentType: string;
  childSessionId: SessionId;
  childToolCallId: string;
  parentToolCallId?: string;
  summary: string;
  message: string;
  traceContext: TraceContext;
}

export interface AgentRuntimeDeps {
  /** 只读目录入口；必须同步读取内存，不在请求收集阶段进行 I/O。 */
  getAgentDefinitions?: GetAgentDefinitions;
  /** 新父上下文读取一次；子执行不得继承此加载器。 */
  loadAgentDefinitions?: LoadAgentDefinitions;
  agentTelemetry?: AgentExecutionTelemetryPort;
  agentTelemetryCausation?: AgentTelemetryCausation;
  agentTelemetryCausationMode?: "child" | "linked_root";
  appVersion?: string;
  eventStore: SessionEventStorePort;
  sessionStore?: SessionStorePort;
  sessionMailboxPort?: SessionMailboxPort;
  modelFactory: RuntimeModelFactory;
  /** 可选宿主能力：解析未来执行的显式意图；不用于修改已冻结 Model。 */
  resolveEffectiveModelSelection?: EffectiveModelSelectionResolver;
  modelIoDir?: string;
  providerRuntimeHeadersPort?: ProviderRuntimeHeadersPort;
  /** 回复语言来源：Host 的回复语言设置，只给主线程注入；没有设置时为 null（runtime 发清除公告），读取失败时 reject（runtime 跳过本次公告）。见 docs/i18n/agent-reply-language.md。 */
  readReplyLanguage?: (input: {
    sessionId: SessionId;
    signal?: AbortSignal;
    traceContext: TraceContext;
  }) => Promise<string | null>;
  permissionService?: PermissionService;
  permissionBroker?: PermissionBrokerPort;
  toolScheduler?: ToolScheduler;
  toolRegistry?: ToolRegistry;
  toolExecutor?: ToolExecutor;
  hookRunner?: HookRunner;
  workspaceHookAdmission?: WorkspaceHookRuntimeAdmissionPort;
  workspaceHookSnapshot?: WorkspaceHookBundleSnapshot;
  executionPort?: ExecutionPort;
  /** browser-use 控制端口；透传到 ToolExecutionContext.browserControlPort 供 node_repl 使用。 */
  browserControlPort?: BrowserControlPort;
  fileSystemPort?: FileSystemPort;
  httpClientPort?: HttpClientPort;
  imageProcessorPort?: ImageProcessorPort;
  pdfDocumentPort?: PdfDocumentPort;
  skillPort?: SkillPort;
  /** child 工厂返回的借用端口自带标记；历史 parentSessionId 不决定连接所有权。 */
  mcpPort?: McpPort;
  mcpConfigurationSource?: McpConfigurationSource;
  mcpToolCatalogPort?: McpToolCatalogPort;
  /**
   * MCP 启动策略，由入口显式传入，默认 blocking：首个请求等全部 server 启动结束。
   * background 只用缓存命中与已就绪 server 的工具，其余 server 就绪后在下一次正常请求生效。
   */
  mcpStartupPolicy?: McpStartupPolicy;
  subagentPort?: SubagentPort;
  coordinatorResponsePort?: CoordinatorResponsePort;
  /** 工作流 actor 提交终态结果的端口；存在即作为 submit_result 工具的注册门。 */
  workflowSubmitPort?: WorkflowSubmitPort;
  /**
   * mono 子代理的 typed `submit_result`：在场时注册的工具声明是 `{ result: <这份 schema> }` 而非
   * 任意 JSON。只改
   * provider 可见的声明与 strict 资格；handler、权限、终止语义与 workflowSubmitPort 单独在场时相同。
   * 没有端口时忽略（端口才是注册门）。
   */
  workflowSubmitSchema?: JsonSchema;
  /**
   * 工作流 actor 升级阻塞问题的端口；存在即作为 escalate 工具的注册门。与 workflowSubmitPort 同一注入方式与同一条门。
   */
  workflowEscalatePort?: WorkflowEscalatePort;
  /**
   * 工作流 actor 每个 ask 的 WebSearch 预算（计数与重置归 driver）。缺席即无上限，
   * 所以主会话与 Agent 子代理不受影响。
   */
  webSearchBudget?: WorkflowWebSearchBudgetPort;
  /**
   * 模型请求的进程级准入端口：在场时
   * 每次模型请求尝试先经它拿票据；沿调用上下文到 adapter。dwf actor runtime 拿 driver 的 per-actor
   * 包装（受闸门约束），主 runtime 拿治理器的 observer（只喂信号）；缺席即不设闸门。
   */
  modelRequestAdmission?: ModelRequestAdmission;
  /**
   * 主代理 subagent（`Agent` 工具）的准入端口工厂：派生 subagent 时以**当前**父 sessionId 调用，
   * 结果作为子 runtime 的 `modelRequestAdmission`（受闸门约束，同一父会话的 subagent 共用一条队列）。
   * 缺席时子 runtime 沿用父的 `modelRequestAdmission`。
   */
  subagentModelRequestAdmission?: (parentSessionId: string) => ModelRequestAdmission;
  onOffPeakLifecycleEvent?: (
    event: import("./off-peak/lifecycle.js").OffPeakLifecycleEvent,
  ) => void;
  /** Immutable inherited execution provenance for a derived runtime. */
  modelRequestPurpose?: "automation";
  workflowPort?: WorkflowPort;
  /** workflow run 的提交/观察/取消端口；存在即 CreateWorkflow 真启动，缺席则回占位诊断。 */
  dynamicWorkflowRunPort?: DynamicWorkflowRunPort;
  dynamicWorkflowSnippetPort?: DynamicWorkflowSnippetPort;
  /** 模型目录端口；缺席则 ListModels 报能力缺席，CreateWorkflow 的 subagent_model 被拒。 */
  modelCatalogPort?: ModelCatalogPort;
  runtimeTaskRegistry?: RuntimeTaskRegistry;
  artifactStore?: ToolArtifactStorePort;
  deliverableStore?: DeliverableStorePort;
  sessionControl?: SessionControlBinding;
  automationPort?: AutomationPort;
  offPeakPort?: OffPeakPort;
  topicResourcePort?: TopicResourcePort;
  pluginDiscoveryPort?: PluginDiscoveryPort;
  contextSourcePort?: ContextSourcePort;
  eventSink?: SessionEventSink;
  logger?: Logger;
  traceContext?: TraceContext;
  contextBuilder?: ContextBuilder; // Optional, will be created from config
  now?: () => Date;
  isRemoteWorkspace?: () => boolean;
  memoryRoot?: string;
}

export interface RuntimeModelFactoryInput {
  selection: ModelSelection;
  /** 只绑定到本次创建的 Model，不进入公共 ModelRequest 或 Session 持久化。 */
  requestDependencies?: ModelRequestDependencies;
}

export type RuntimeModelFactory = (input: RuntimeModelFactoryInput) => Model;

/**
 * 面向协议客户端的 provider runtime headers 端口。
 *
 * 入参的 sessionId 必须能路由到客户端持有的会话。child runtime 的账本身份不能
 * 直接用于客户端请求，否则客户端无法找到会话并返回响应，首个模型请求会一直等待。
 * 子 runtime 通过 deriveChildClientPorts 派生端口，将请求路由到父端口绑定的客户端会话。
 */
export interface ProviderRuntimeHeadersPort {
  shouldRefreshBeforeModelRequest?(input: { providerId: string; modelId: string }): boolean;
  refreshBeforeModelRequest(input: {
    accountAccess?: ZCodeProviderAccountAccess;
    expectedAccountScope?: string;
    rejectedProjectTokenFingerprint?: string;
    abortSignal?: AbortSignal;
    modelId: string;
    providerId: string;
    reason: RequestVerificationReason;
    sessionId: SessionId;
    traceContext: TraceContext;
    turnId?: TurnId;
  }): Promise<{
    headersApplied: boolean;
    requestAuth?: ModelRequestAuth;
  }>;
}

export interface TurnResult {
  response: string;
  turnId: TurnId;
  traceId: TraceId;
  usage?: ModelUsageSummary;
  events: SessionEvent[];
  projection: SessionProjection;
}

export interface ExecuteTurnOptionsBase {
  /** 内存后台命令归属；不进入 canonical intent 或持久化模型默认。 */
  offPeakExecutionId?: string;
  executionSelection?: ModelSelection;
  abortSignal?: AbortSignal;
  /** Runtime-only inherited Automation purpose, captured before a child enters its queue. */
  modelRequestPurpose?: "automation";
  browserAmbientContext?: {
    tabCount: number;
    currentUrl?: string;
  };
  continueActiveTargetAfterTurn?: boolean;
  displayInput?: string;
  /**
   * `input` 从此下标起是调用方追加的引擎文本（dwf ask 尾注 / nudge）。只进 TurnStarted 与用户
   * 消息 metadata 供 GUI 折叠；模型历史、持久 text part 仍是全文（amend-resume 的转录复制要全文）。
   */
  epilogueStart?: number;
  inputId?: string;
  intent?: TurnInputIntentMetadata;
  sharedContextRefs?: TurnInputIntentMetadata["sharedContextRefs"];
  queryId?: QueryId;
  inputSource?: SyntheticUserMessageSource;
  inputPresentation?: RuntimeInputPresentation;
  inputVisibility?: MessageVisibility;
  originMeta?: BackgroundResultOriginMeta;
  /** 仅用于冻结 background notification batch 的整批因果来源，不用于展示。 */
  backgroundSource?: BackgroundResultOriginMeta["backgroundSource"];
  /** 由 runtime command drain 计算，表示本轮消费过 subagent 后台结果。 */
  backgroundSubagentResultConsumed?: boolean;
  /** 由 runtime command drain 计算，表示本轮消费过 dynamic-workflow run 的通知（完成 / 提问）。 */
  workflowResultConsumed?: boolean;
  recordedInputMessageId?: MessageId;
  skipInputRecord?: boolean;
  skipUserPromptSubmitHooks?: boolean;
  targetId?: string;
  /** 仅当前 turn 对 provider 隐藏的工具；不修改 session runtime 的持久工具面。 */
  toolDisallowlist?: readonly string[];
  traceContext?: TraceContext;
  /** 当前 Submission 的 Selection 只用于本次执行，并可绑定逐请求依赖。 */
  modelExecution?: ModelExecutionContext;
}

export type ExecuteTurnOptions = ExecuteTurnOptionsBase &
  import("@zcode/contracts").TurnBackgroundAttribution;

/**
 * Core prompt admission 的调用参数。Bootstrap 只提供输入事实和期望投递语义，
 * start/queue 的选择由持有该 session 状态的 AgentRuntime 原子完成。
 */
export type PromptAdmissionOptions = ExecuteTurnOptions & {
  commandKind?: "sendText" | "sendGoalCommand" | "compact";
  delivery?: "auto" | "start_turn" | "steer_active_turn";
  expectedTurnId?: TurnId;
  /** busy 时的产品队列语义；附件或不可 steer 时由 Core 回退 queue。 */
  queueDelivery?: "guide" | "queue";
  /** 强制进入 FIFO；用于携带只能在未来独立 turn 安装的临时运行模型。 */
  requireQueue?: boolean;
  /** queue promotion 等内部调用要求 admission 必须 idle，否则直接拒绝。 */
  requireIdle?: boolean;
};

export type PromptAdmissionReceipt =
  | {
      kind: "started";
      completion: Promise<TurnResult>;
      turnId: TurnId;
    }
  | TurnSteerResult;

export type ActiveTargetLoopTrigger = "manual" | "user-prompt" | "task-notification";

export interface ContinueActiveTargetLoopOptions {
  abortSignal?: AbortSignal;
  inputId?: string;
  intent?: TurnInputIntentMetadata;
  traceContext?: TraceContext;
  trigger: ActiveTargetLoopTrigger;
  verifyBeforeFirstContinue?: boolean;
}

export interface ActiveForegroundExecutionState {
  /** 仅当前后台通知批次的共同来源，不是唤醒轮的 inputId。 */
  producerContextRef?: string;
  controller: AbortController;
  disposeParentAbort: () => void;
  foregroundExecutionId: string;
  preserveQueueAutoDrainOnCancel: boolean;
}

export interface StopActiveForegroundExecutionOptions {
  expectedForegroundExecutionId?: string;
  preserveQueueAutoDrainOnCancel?: boolean;
  reason?: string;
}

export type StopActiveForegroundExecutionResult =
  | { kind: "stopped"; foregroundExecutionId: string }
  | { kind: "idle" }
  | { kind: "mismatch"; activeForegroundExecutionId: string };

export type ForegroundPromotionLeaseMode = "after-current" | "idle-only";

export interface ForegroundPromotionLeaseState {
  leaseId: string;
  promotedInputId: string;
}

export type AcquireForegroundPromotionLeaseResult =
  | { kind: "acquired"; leaseId: string }
  | { kind: "busy" }
  | { kind: "conflict"; leaseId: string };

export interface ActiveTurnInfo {
  kind: ActiveTurnKind;
  /** 本轮的 inputId（TurnStarted.inputId 的同一个值）；workflow run 的发起锚点从这里取。 */
  inputId?: string;
  queueLength: number;
  steerable: boolean;
  turnId: TurnId;
}

export interface RuntimeTurnFileChangeEntry {
  checkpointMissing?: boolean;
  messageId?: string;
  discontinuous?: boolean;
  afterContent?: string | null;
  beforeContent: string | null;
  fallbackAdditions: number;
  fallbackDeletions: number;
  path: string;
  toolNames: Set<string>;
  writeCount: number;
}

export type RuntimeTurnFileChangeMap = Map<string, RuntimeTurnFileChangeEntry>;

export interface CompactTimelineContext {
  operationId: string;
  messageId: MessageId;
  partId: PartId;
  trigger: CompactTrigger;
  phase: CompactPhase;
  compactReason: CompactReason;
  sourceCommandId?: string;
  startedAt: number;
  preCompactTokenCount?: number;
}

export interface ResumeSessionResult extends SessionHistoryHydrationResult {
  directory: string;
  /** 当前恢复候选：允许仅有有效模型身份供界面补选档位，不代表 Runtime 已绑定。 */
  modelSelection?: ModelSelection;
  /** resume 是否写回了当前 materialization 无法完整反映的 compact 修补事实。 */
  persistedMessagesReloadRequired: boolean;
  readFileStateRestoredCount: number;
  readFileStateSkippedUnreadableEditCount: number;
  traceId: TraceId;
}

export interface PermissionDecisionResult {
  allowed: boolean;
  reason?: string;
  modifiedInput?: unknown;
  permissionUpdates?: PermissionUpdate[];
}

export interface ExecuteToolsOptions {
  onFileMutation?: import("../tool/executor/types.js").ToolExecuteOptions["onFileMutation"];
  toolSearch?: ToolSearchExecutionContext;
  pluginDiscoveryUi?: boolean;
  /** 产生这批调用的 assistant 回复；未注册 MCP 工具的等待预算按它共享。 */
  responseId?: string;
  automationTurn?: boolean;
  automationId?: string;
  offPeakTurn?: boolean;
  signal?: AbortSignal;
  traceContext?: TraceContext;
  /** 仅透传给当前 turn 同步等待的 Agent child。 */
  subagentModelOverride?: import("@zcode/contracts").SubagentRunOptions["modelOverride"];
  model?: Model;
  onBatchStart?: (toolCallIds: string[]) => Promise<void>;
  /** 已完成副作用的结果必须在批次事件异步保存之前同步交回唯一事实源。 */
  onBatchResults?: (results: ToolExecutionResult[]) => void;
}

export interface ExecuteToolsResult {
  results: ToolExecutionResult[];
  events: SessionEvent[];
}

export type ActiveTurnKind = "regular" | "compact" | "rewind";

export const INLINE_TEXT_ATTACHMENT_MAX_BYTES = 64 * 1024;

export const INLINE_MEDIA_ATTACHMENT_MAX_BYTES = 20 * 1024 * 1024;

export const MAX_IMAGE_ATTACHMENT_DIMENSION = 2000;

export interface ResolvedTurnAttachment {
  contentBlock: ModelMessageContentBlock;
  filename?: string;
  metadata: AttachmentStorageMetadata;
  mime: string;
  source?: FilePartSource;
  url: string;
}

export interface PreparedImageData {
  dataUrl: string;
  mediaType: string;
  metadata?: AttachmentStorageMetadata["image"];
}

export interface ActiveTurnSteeringState {
  /** 供本轮交付和在本轮启动的后台任务使用；混入其他来源后清空。 */
  producerContextRef?: string;
  loadedPluginId?: string;
  kind: ActiveTurnKind;
  // active turn 被 Stop 时，goal reminder 不能插进尚未闭合的 tool results。
  // deferral 只在 regular model/tool loop 内打开，退出 loop 时先关闭再物化 pending。
  goalStateChangeReminderDeferralOpen: boolean;
  pendingGoalStateChangeReminder?: {
    text: string;
  };
  pendingInputs: PendingTurnInput[];
  steerable: boolean;
  traceContext: TraceContext;
  turnId: TurnId;
  /** 本轮的 inputId（与 TurnStarted.inputId 同源）；regular turn 在 beginActiveTurn 时记下。 */
  inputId?: string;
}

export interface ActiveTurnStartReservation {
  kind: ActiveTurnKind;
  traceContext: TraceContext;
  turnId: TurnId;
}

export interface DrainedPendingInputDiagnostics {
  pluginDiscoveryUi?: boolean;
  injectedMessageIds: MessageId[];
  /** 行内 Guide 本身携带的原子 Submission 配置；由下一次 model-step 边界消费。 */
  intent?: TurnInputIntentMetadata;
  latestMessageId: MessageId | undefined;
  pendingInputIds: string[];
  queryIds?: QueryId[];
  /** 本次 drain 已提交 canonical history 的不可变 entries，供 turn-local query 同步推进。 */
  runtimeEntries: readonly RuntimeMessageEntry[];
  /** 本次 drain 注入的输入附带的工具隐藏列表，下一次 provider 请求必须继续生效。 */
  toolDisallowlist?: readonly string[];
  /** 本次取出的输入里至少一条是用户亲手 steer 的（`user_steer`）；信箱、工具跟进、协调者都不算。 */
  userSteered: boolean;
}

export type ParsedRewindCommand =
  | {
      action: "apply";
      targetCheckpointId?: string;
    }
  | {
      action: "fork";
      targetCheckpointId?: string;
    }
  | {
      action: "cascade-message";
      scope: RewindScope;
      targetMessageId: MessageId;
    }
  | {
      action: "message";
      scope: RewindScope;
      targetMessageId: MessageId;
    }
  | {
      action: "status";
    };

export type McpStartupPolicy = "blocking" | "background";

/** composer 编辑态写回排队项（docs/ui/composer-edit-mode.md）；可选字段缺省 = 保留原值。 */
export interface EditPendingInputOptions {
  pendingInputId: string;
  /**
   * 缺省 = 保留原输入，只改配置（applyQueueItemsConfig）。不能由调用方用投影 text 回填：
   * 投影 text 经过 genUi 归一化，写回会丢掉输入里的上下文。
   */
  newText?: string;
  /** 携带时必须持有该编辑器的锁；成功后同一调用释放锁。 */
  editorId?: string;
  attachmentRefs?: NonNullable<TurnInputIntentMetadata["attachmentRefs"]>;
  attachments?: PendingTurnAttachment[];
  conversationQuotes?: TurnInputIntentMetadata["conversationQuotes"];
  modelSelection?: ModelSelection;
  mode?: TurnInputIntentMetadata["mode"];
  planEnabled?: boolean;
  /** 用户改了模型：入队时冻结的 Highspeed 卡不能再覆盖用户的新选择。 */
  dropHighspeed?: boolean;
}

/** editLocked = 该项被他人锁定且调用方未持锁；lockLost = 调用方声明的锁已不在。 */
export type EditPendingInputResult = "edited" | "missing" | "editLocked" | "lockLost";

export type LockPendingInputEditResult = "locked" | "missing" | "reserved" | "lockedByOther";
