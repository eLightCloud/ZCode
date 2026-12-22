import type { ModelId } from "./model-identity.js";
import type { ModelProviderId } from "./model-identity.js";
import type { ModelToolReferenceContentBlock } from "../tools/tool-search.js";
// ============================================================
// Model Protocol - provider-neutral model contracts
// ============================================================

export type ModelMessageRole = "system" | "user" | "assistant" | "tool";

export interface ModelToolCall {
  id: string;
  name: string;
  input: unknown;
  providerExecuted?: boolean;
  /** 本次模型响应内的块到达序号，与 text / reasoning 块共用序号空间；旧数据可缺失。 */
  blockIndex?: number;
  /**
   * Provider 要求原样回传的不透明数据，只含 `google` 命名空间（Gemini thoughtSignature）。
   * 其他 Provider 的 metadata 不进入这里，避免改变已有协议的回放请求；见 google-gemini-protocols.md §4。
   */
  providerReplay?: Record<string, unknown>;
}

export type AttachmentKind = "local_file" | "resource" | "inline";

export interface AttachmentRef {
  id: string;
  kind: AttachmentKind;
  uri?: string;
  path?: string;
  mimeType?: string;
  sizeBytes?: number;
  sha256?: string;
  /** PDF 的页数；只有用户附件 PDF 块带有，缺失表示未知。 */
  pageCount?: number;
  placeholder?: string;
}

export interface ModelTextContentBlock {
  type: "text";
  text: string;
  /** assistant 块到达序号，只用于请求投影排序，不进入 provider 请求。 */
  blockIndex?: number;
  /**
   * Provider 要求原样回传的不透明数据，只含 `google` 命名空间（Gemini thoughtSignature）。
   * 其他 Provider 的 metadata 不进入这里，避免改变已有协议的回放请求；见 google-gemini-protocols.md §4。
   */
  providerReplay?: Record<string, unknown>;
}

export interface ModelReasoningContentBlock {
  type: "reasoning";
  text: string;
  providerOptions?: Record<string, unknown>;
  /** assistant 块到达序号，只用于请求投影排序，不进入 provider 请求。 */
  blockIndex?: number;
}

export interface ModelImageContentBlock {
  type: "image";
  mediaType: string;
  dataUrl: string;
  detail?: "auto" | "low" | "high" | "original";
  source?: AttachmentRef;
}

export interface ModelFileContentBlock {
  type: "file";
  mediaType: string;
  name?: string;
  uri?: string;
  dataUrl?: string;
  text?: string;
  source?: AttachmentRef;
}

/** 视频输入内容块（provider-neutral，与 image 同构；只承载 base64 dataUrl）。 */
export interface ModelVideoContentBlock {
  type: "video";
  mediaType: string;
  dataUrl: string;
  source?: AttachmentRef;
}

export interface ModelResourceLinkContentBlock {
  type: "resource_link";
  uri: string;
  name?: string;
  title?: string;
}

export type ModelMessageContentBlock =
  | ModelToolReferenceContentBlock
  | ModelTextContentBlock
  | ModelReasoningContentBlock
  | ModelImageContentBlock
  | ModelVideoContentBlock
  | ModelFileContentBlock
  | ModelResourceLinkContentBlock;

export type ModelMessageContent = string | ModelMessageContentBlock[];

export interface ModelCacheControl {
  type: "ephemeral";
  ttl?: "5m" | "1h";
  scope?: "global" | "org";
}

export interface ModelInputMessage {
  role: ModelMessageRole;
  content: ModelMessageContent;
  cacheControl?: ModelCacheControl;
  toolCalls?: ModelToolCall[];
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  providerId?: ModelProviderId;
  modelId?: ModelId;
  /**
   * 这条 assistant 由一次签名修复后成功的请求产出：它之前的已签名/redacted reasoning
   * （OpenAI Responses 为加密推理）已被服务端判为失效，之后的请求投影一律不再发送
   * （见 anthropic-reasoning-history-replay.md、openai-responses-tool-continuation-boundary.md）。
   */
  signedReasoningReset?: boolean;
}

/** Text / Tool Part 的 metadata 中保存 providerReplay 的键；见 google-gemini-protocols.md §4.3。 */
export const PROVIDER_REPLAY_PART_METADATA_KEY = "providerReplay";

/** 从 Part.metadata 读取 providerReplay；不是对象时视为没有。 */
export function providerReplayFromPartMetadata(
  metadata: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  const value = metadata?.[PROVIDER_REPLAY_PART_METADATA_KEY];
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** 生成写入 Part.metadata 的片段；没有 providerReplay 时返回空对象，已有协议写入内容不变。 */
export function providerReplayPartMetadata(
  providerReplay: Record<string, unknown> | undefined,
): Record<string, unknown> {
  return providerReplay ? { [PROVIDER_REPLAY_PART_METADATA_KEY]: providerReplay } : {};
}

export function modelMessageContentToText(content: ModelMessageContent): string {
  if (typeof content === "string") return content;

  return content.map(modelMessageContentBlockToText).filter(Boolean).join("\n\n");
}

/**
 * blockIndex 是否合法（非负整数）。库、runtime、请求投影判定"有序"都用它，三层结论才一致。
 * 见 apps/zcode-cli/docs/design/v2/model/assistant-block-order.md。
 */
export function isBlockIndex(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0;
}

/**
 * 每一项的序号都合法（isBlockIndex）时，返回按序号稳定排序的新数组；
 * 有任何一项缺失或非法时返回 undefined，由调用方决定退回哪种顺序。
 */
export function sortByCompleteIndex<T>(
  items: readonly T[],
  indexOf: (item: T) => unknown,
): T[] | undefined {
  if (!items.every((item) => isBlockIndex(indexOf(item)))) return undefined;
  return [...items].sort((left, right) => (indexOf(left) as number) - (indexOf(right) as number));
}

export function modelMessageContentBlockToText(block: ModelMessageContentBlock): string {
  switch (block.type) {
    case "text":
      return block.text;
    case "reasoning":
      return "";
    case "tool_reference":
      return block.toolName;
    case "image":
      return attachmentPlaceholder("Attached", block.mediaType, block.source?.placeholder);
    case "video":
      return attachmentPlaceholder("Attached", block.mediaType, block.source?.placeholder);
    case "file":
      if (block.text !== undefined && block.text.length > 0) return block.text;
      return attachmentPlaceholder(
        "Attached",
        block.mediaType,
        block.name ?? block.source?.placeholder,
      );
    case "resource_link":
      return `[Resource: ${block.title ?? block.name ?? block.uri}]`;
  }
}

export function attachmentPlaceholder(prefix: string, mediaType: string, name?: string): string {
  return name && name.length > 0 ? `[${prefix} ${mediaType}: ${name}]` : `[${prefix} ${mediaType}]`;
}
