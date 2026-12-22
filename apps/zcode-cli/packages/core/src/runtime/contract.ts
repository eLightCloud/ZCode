/** 单一原生执行 owner 的既有配置、接纳、取消与恢复合同。 */
export type {
  StableConversationForkGoalBoundary,
  StableConversationForkTarget,
  StableConversationForkTargetCwd,
  WorkspaceForkResult,
  AgentRuntimeConfig,
  AgentRuntimeDeps,
  ExecuteTurnOptions,
  PromptAdmissionOptions,
  PromptAdmissionReceipt,
  StopActiveForegroundExecutionOptions,
  StopActiveForegroundExecutionResult,
  ResumeSessionOptions,
  ResumeSessionResult,
} from "./types.js";
export type {
  WorkspaceCheckpointSummary,
  ConversationRewindResult,
} from "./workspace-recovery-types.js";

/** Capabilities used by the feature ledger. Session persistence remains runtime-owned. */
export type SessionFeatureRuntime = Pick<
  import("./internal.js").AgentRuntimeInternal,
  | "sessionFeatures"
  | "logger"
  | "rootTraceContext"
  | "sessionId"
  | "sessionPersisted"
  | "registry"
  | "sessionStore"
  | "sessionFeaturesWrite"
>;

/**
 * 内置 `/workflow` 命令名（bootstrap/src/builtin-workflow-command.ts 的 BUILTIN_WORKFLOW_COMMAND_NAME）。
 * core 不依赖 bootstrap，这里按保留字表里的字面量写；用户消息持久化的是 `displayInput`——命令原文。
 * 会话能力标签（session-features）的历史推导复用同一判据。
 */
export const WORKFLOW_COMMAND_TEXT_PATTERN = /^\/workflow(?:\s|$)/i;

import { isHiddenReminderMessage } from "./helpers/conversation.js";
import { cloneMessageForFork, clonePartForFork } from "./helpers/steering.js";
import { emptyTokenUsageInfo } from "./helpers/tool-result.js";
import { formatConversationForkNoticeBody } from "./helpers/rewind.js";
import { slugify } from "./helpers/project.js";
import { buildExecutionStateEntry, readRuntimeExecutionState } from "./execution-state.js";
import { buildForkedPromptSnapshotEntry } from "./helpers/prompt-snapshot.js";
import { cloneModelSelection } from "./model-selection.js";
import { buildSyntheticUserNoticePartMetadata } from "./methods/synthetic-notice-metadata.js";
import { buildChildEnvironmentUpdate } from "./methods/context-refresh.js";
import { buildRuntimeReminderMessage } from "./methods/runtime-reminder-persistence.js";

/** Stable fork inputs and the existing atomic writer. No turn, tool execution or queue access. */
export type ForkCommitRuntime = Pick<
  import("./internal.js").AgentRuntimeInternal,
  | "sessionId"
  | "config"
  | "workspaceRoot"
  | "workingDirectory"
  | "latestContextBuildResult"
  | "sessionStore"
  | "promptSnapshot"
  | "getSessionModelSelection"
  | "rootTraceContext"
  | "logger"
  | "createEvent"
  | "appendEvent"
>;

/** Synchronous child projections shared by atomic and legacy fork. Only the caller commits the resulting bundle. */
export const forkProjection = {
  isHiddenReminderMessage,
  cloneMessageForFork,
  clonePartForFork,
  emptyTokenUsageInfo,
  formatConversationForkNoticeBody,
  slugify,
  buildExecutionStateEntry,
  readRuntimeExecutionState,
  buildForkedPromptSnapshotEntry,
  cloneModelSelection,
  buildSyntheticUserNoticePartMetadata,
  buildChildEnvironmentUpdate,
  buildRuntimeReminderMessage,
} as const;
