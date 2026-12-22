import type {
  RuntimeInputPresentation,
  ToolSearchAnnouncement,
  ToolSearchMcpDelta,
  ToolSearchDelivery,
  ModelCallWrapper,
  ModelCacheControl,
  ModelMessageContent,
  Model,
  ModelToolCall,
  ModelReasoningContentBlock,
  TokenUsageInfo,
} from "@zcode/contracts";
import type { AgentListingDelta } from "./agent-listing-metadata.js";
import type { SkillsListingDelta } from "../skills/listing-metadata.js";
import type { EnvironmentAnnouncement } from "../context/sections/env-info.js";
import type { InstructionAnnouncement } from "../context/types.js";
import type { SystemReminderSource } from "../system-reminder/source.js";
// ============================================================
// Message History - Maintains conversation context across turns
// ============================================================

// Tool call from model (simple type, no brand)
export interface ToolCallInput {
  modelCallWrapper?: ModelCallWrapper;
  id: string;
  name: string;
  input: unknown;
  /** 本次响应内的块到达序号，见 docs/design/v2/model/assistant-block-order.md。 */
  blockIndex?: number;
  /** 只含 google 命名空间的签名回放数据，语义同 ModelToolCall.providerReplay。 */
  providerReplay?: Record<string, unknown>;
}

// 仅模型协议出口和原始调用诊断使用；内部消费者始终读取目标 name/input。
export function toModelToolCall(call: ToolCallInput): ModelToolCall {
  if (!call.modelCallWrapper) return call;
  return {
    id: call.id,
    name: call.modelCallWrapper,
    input: { name: call.name, input: call.input },
    ...(call.blockIndex !== undefined ? { blockIndex: call.blockIndex } : {}),
    ...(call.providerReplay ? { providerReplay: call.providerReplay } : {}),
  };
}

export type ReasoningContentInput = ModelReasoningContentBlock;

export interface ModelInputMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: ModelMessageContent;
  cacheControl?: ModelCacheControl;
  toolCalls?: ToolCallInput[];
  toolCallId?: string;
  toolName?: string;
  modelCallWrapper?: ModelCallWrapper;
  isError?: boolean;
  providerId?: Model["providerId"];
  modelId?: Model["modelId"];
  /** 签名修复后成功的请求产出的 assistant；它之前的已签名 reasoning 不再回放。 */
  signedReasoningReset?: boolean;
}

export type RuntimeMessageSource =
  | SystemReminderSource
  | "shared_context"
  // 用户停止本轮后追加的普通 user 文本标记，按用户输入参与相邻 user 的换行规则。
  | "interrupt_marker"
  // 输出达到上限后追加的 Continue 提示：普通 user 文本，按隐藏提醒记录持久化，不算用户输入。
  | "output_token_continuation"
  | "real_user"
  | "legacy_synthetic";

export interface RuntimeMessageMetadata {
  compactBoundary?: { boundaryId: string; preCompactDiscoveredTools?: readonly string[] };
  toolSearchAnnouncement?: ToolSearchAnnouncement;
  /**
   * 公告 removedNames 中仍在 registry、只因本轮限制隐藏的名称；请求投影据此渲染中性删除文案。
   * 放在 toolSearchAnnouncement 之外：那个对象按严格 schema 校验，旧版本读到新键会丢掉整条公告事实；
   * 这里是宽松字段，旧版本忽略它。
   */
  toolSearchHiddenNames?: readonly string[];
  toolSearchMcpDelta?: ToolSearchMcpDelta;
  source: RuntimeMessageSource;
  agentListingDelta?: AgentListingDelta;
  /** skills_listing 公告列出的 skill 与整行指纹；之后的请求据此只追加增量。 */
  skillsListingDelta?: SkillsListingDelta;
  environment?: EnvironmentAnnouncement;
  /** context_prefix 公告了哪些指令文件；之后的请求据此判断是否追加增量。 */
  instructions?: InstructionAnnouncement;
  inputPresentation?: RuntimeInputPresentation;
  /** 这条输入的页面状态 reminder 正文；provider 投影排序结束后才在输入旁派生 reminder。 */
  genUiState?: string;
}

export interface RuntimeMessageMessageEntry {
  /** 实际交付定义的内部记录，仅随有效 assistant 提交，不进入 provider 消息。 */
  toolSearchDelivery?: ToolSearchDelivery;
  kind?: "message";
  message: ModelInputMessage;
  metadata?: RuntimeMessageMetadata;
  /** 已提交 assistant 自己的 provider tokens；不会发送到 provider。 */
  tokens?: TokenUsageInfo;
  /**
   * 同一条持久化 assistant 拆出的多条 runtime entry 共用的分组键（服务端内置工具轮次）。
   * compact 按它把这些 entry 视为一组，与按数据库消息分组的持久化边界保持一致；不会发送到 provider。
   */
  compactGroupKey?: string;
  /** 见 {@link RuntimeAttachmentEntry.time}。 */
  time?: number;
}

export interface RuntimeAttachmentEntry {
  kind: "attachment";
  content: string;
  cacheControl?: ModelCacheControl;
  metadata: RuntimeMessageMetadata;
  /**
   * 条目进入历史的时间（毫秒），静默提醒按它计时，不发送到 provider。live 由带时钟的 MessageHistory 记录，
   * 冷恢复取持久化行的时间（meta-user-context.md「Silent-turn reminder」）。
   */
  time?: number;
}

export type RuntimeMessageEntry = RuntimeMessageMessageEntry | RuntimeAttachmentEntry;

export interface CacheStats {
  totalMessages: number;
  cachedMessages: number;
  lastCacheHit: boolean;
  cacheReadTokens?: number;
}

// ============================================================
// Message History Interface
// ============================================================

export interface MessageHistory {
  // Initialize with optional system prompt or context prefix messages
  init(systemPromptOrMessages?: string | Array<ModelInputMessage | RuntimeMessageEntry>): void;

  // Add user message
  addUser(content: ModelMessageContent, metadata?: RuntimeMessageMetadata): void;

  // Add structured internal context that provider projection renders at request time.
  addAttachment(source: SystemReminderSource, content: string): void;

  // Add already-built runtime entries while preserving their source metadata.
  addEntries(entries: readonly RuntimeMessageEntry[]): void;

  // Add assistant message (may include tool calls)
  addAssistant(
    content: string,
    toolCalls?: ToolCallInput[],
    reasoning?: ReasoningContentInput[],
    model?: Pick<Model, "providerId" | "modelId">,
    tokens?: TokenUsageInfo,
    delivery?: ToolSearchDelivery,
  ): void;

  // Add tool result
  addToolResult(
    toolCallId: string,
    toolName: string,
    content: ModelMessageContent,
    success: boolean,
    isError?: boolean,
    modelCallWrapper?: ModelCallWrapper,
  ): void;

  // 借用当前权威 entries，只允许同步只读；跨异步边界时由调用方做数组浅快照。
  borrowReadOnlyRuntimeEntries(): readonly RuntimeMessageEntry[];

  // 创建可写的防御性副本；Runtime 内部普通只读点应使用 borrowReadOnlyRuntimeEntries。
  toRuntimeEntries(): RuntimeMessageEntry[];

  // Replace the active provider-visible history after compact/rewind.
  replaceMessages(messages: readonly (ModelInputMessage | RuntimeMessageEntry)[]): void;

  // Get current message count
  getMessageCount(): number;

  // Cache management
  getCacheStats(): CacheStats;
  setCacheHit(tokens?: number): void;
  setCacheMiss(): void;

  // Reset for new turn
  reset(): void;
}

/**
 * 中断标记的 source。持久化后写进 semantics.source（string，类型检查不到），
 * 冷恢复与 Memory 计数按它识别标记，统一用这个常量比较。
 */
export const INTERRUPT_MARKER_SOURCE = "interrupt_marker" satisfies RuntimeMessageSource;

/** Continue 提示的 source；持久化与冷恢复按它识别，用法同 INTERRUPT_MARKER_SOURCE。 */
export const OUTPUT_TOKEN_CONTINUATION_SOURCE =
  "output_token_continuation" satisfies RuntimeMessageSource;
