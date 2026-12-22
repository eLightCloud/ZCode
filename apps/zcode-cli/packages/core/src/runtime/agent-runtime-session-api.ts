import type { ModelRequestSessionFeature } from "@zcode/contracts";
import type {
  CollaborationMode,
  MessageId,
  ModelSelection,
  ProjectId,
  SessionGoal,
  TraceContext,
  TurnInputIntentMetadata,
  ExecutionShellSelection,
} from "./deps.js";
import type { AgentRuntimeConfig } from "./types.js";
export interface AgentRuntimeSessionApi {
  lastPermissionGrantId?: string;
  retire(): Promise<void>;
  close(): Promise<void>;
  beginShutdown(): void;
  closeBrowserSession(): Promise<void>;
  closeOwnedWork(): Promise<void>;
  updateConfig(patch: Pick<AgentRuntimeConfig, "mode" | "planEnabled" | "outputStyle">): void;
  initializeSessionShellEnvironmentIfNeeded(
    selection: ExecutionShellSelection | (() => ExecutionShellSelection),
  ): boolean;
  getSessionShellSelection(): ExecutionShellSelection | undefined;
  getMode(): CollaborationMode;
  getPlanEnabled(): boolean;
  grantPermissionMode(
    interactionId: string,
    mode: "guarded" | "yolo",
    signal?: AbortSignal,
  ): Promise<string>;
  setExecutionState(
    input: { mode?: string; planEnabled?: boolean },
    traceContext?: TraceContext,
  ): Promise<void>;
  getSessionModelSelection(): ModelSelection | undefined;
  setSessionModelSelection(selection: ModelSelection | undefined): void;
  getProjectId(): ProjectId;
  ensureSessionPersistedForExternalActivity(
    input: string,
    options?: { traceContext?: TraceContext },
  ): Promise<void>;
  maybeStartSessionTitleGenerationFromExternalInput(
    input: string,
    options?: { goalSummaryTargetID?: string; traceContext?: TraceContext },
  ): void;
  /** renameSession：用户显式重命名（titleSource=custom，发 SessionTitleUpdated）。 */
  setCustomSessionTitle(input: { title: string; traceContext: TraceContext }): Promise<void>;
  maybeStartGoalSummaryTitleGeneration(
    input: string,
    targetID: string,
    options?: { traceContext?: TraceContext },
  ): boolean;
  recordExternalUserPrompt(
    input: string,
    options?: {
      goalSummaryTargetID?: string;
      goalBefore?: SessionGoal | null;
      traceContext?: TraceContext;
      intent?: TurnInputIntentMetadata;
    },
  ): Promise<MessageId>;
  recordPendingModelChange(input: {
    fromModel?: ModelSelection;
    fromModelLabel?: string;
    toModel: ModelSelection;
    toModelLabel: string;
  }): void;
  /**
   * context 组成（docs/design/v2/model/context-composition.md）：有效的请求组成且模型相同时返回它，
   * 否则按所查模型预演下一个请求。预演不落库、不写历史；没有可用模型时为 null。
   */
  getContextComposition(
    input?: import("./context-composition/query.js").ContextCompositionQuery,
  ): Promise<import("./context-composition/state.js").ContextCompositionMeasurement | null>;
  /** 组成变更时同步调用；合并与修订号由订阅方（bootstrap tracker）负责。 */
  subscribeContextCompositionChanged(
    listener: import("./context-composition/state.js").ContextCompositionChangeListener,
  ): () => void;
  /** 会话外部改了会影响组成的状态（换模型）：最近一次请求组成作废并通知。 */
  markContextCompositionChanged(): void;
  /**
   * 记录本会话用过一项能力（docs/design/v2/model/session-features-header.md）。只增不减，
   * 已有时 no-op 返回 false；此后的模型请求在 `x-zcode-session-features` 中带上它。
   */
  recordSessionFeature(input: {
    feature: ModelRequestSessionFeature;
    traceContext?: TraceContext;
  }): boolean;
}
