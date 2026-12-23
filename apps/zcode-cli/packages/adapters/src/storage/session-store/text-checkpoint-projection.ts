import { isDeepStrictEqual } from "node:util";
import { conversationArtifactUriSchema, executionStateSchema } from "@zcode/shared";
import { z } from "zod";
import {
  SESSION_ENTRY_EXECUTION_STATE,
  SESSION_ENTRY_MODEL_SELECTION,
  SESSION_ENTRY_PROMPT_SNAPSHOT,
  SESSION_ENTRY_WORKSPACE_CHECKPOINT,
  PERMISSION_FULL_ACCESS_ENTRY,
  TextCheckpointError,
  textCheckpointSchema,
  type MessageWithParts,
  type SessionEntryInfo,
  type SessionInfo,
  type SessionInputRecord,
  type TextCheckpoint,
  type Logger,
} from "@zcode/contracts";

export const checkpointOriginSchema = z
  .object({
    missingTitleSource: z.boolean(),
    missingTitleMessageID: z.boolean(),
    title: z.string(),
    titleSource: z.string().nullable(),
    titleMessageID: z.string().nullable(),
  })
  .strict();
function unsupported(cause?: unknown): never {
  throw new TextCheckpointError("unsupported_state", cause === undefined ? undefined : { cause });
}
function empty(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    (typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0)
  );
}
function noExtra(value: Record<string, unknown>): void {
  if (Object.values(value).some((item) => item !== undefined)) unsupported();
}
function fullIntent(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && "queueItemId" in value;
}

// 主会话从本机配置生成 system 前缀并缓存。同库恢复沿用快照；跨位置导出不能带走前缀里的本机资料。
// 只识别当前纯文本快照及清除标记，未来含附件、工具或其他状态的结构须先定义迁移合同。
const nonEmpty = z.string().min(1);
const promptSnapshot = z.union([
  z.strictObject({ cleared: z.literal(true) }),
  z.strictObject({
    model: z.strictObject({ providerId: nonEmpty, modelId: nonEmpty }),
    system: z.array(
      z.strictObject({
        role: z.literal("system"),
        content: z.string(),
        cacheControl: z
          .strictObject({
            type: z.literal("ephemeral"),
            ttl: z.enum(["5m", "1h"]).optional(),
            scope: z.enum(["global", "org"]).optional(),
          })
          .optional(),
      }),
    ),
  }),
]);

const strings = z.array(z.string());
const announcement = z.discriminatedUnion("source", [
  z.strictObject({ source: z.literal("model") }),
  z.strictObject({ source: z.literal("date") }),
  z.strictObject({
    source: z.literal("environment"),
    environment: z.strictObject({
      full: z.boolean(),
      snapshot: z.strictObject({
        cwd: z.string(),
        platform: z.string(),
        shell: z.string(),
        osVersion: z.string(),
        isGitRepository: z.boolean(),
        additionalWorkingDirectories: strings,
        visualizationDirectory: z.string().optional(),
        desktopContext: z.boolean().optional(),
      }),
    }),
  }),
  z.strictObject({
    source: z.literal("skills_listing"),
    skillsListingDelta: z.strictObject({ names: strings, fingerprints: strings }),
  }),
  z.strictObject({
    source: z.literal("agent_listing_delta"),
    agentListingDelta: z.strictObject({
      addedTypes: strings,
      addedLines: strings,
      removedTypes: strings,
      isInitial: z.boolean(),
      showConcurrencyNote: z.boolean(),
    }),
  }),
]);
const localSources = new Set<string>(
  announcement.options.map((option) => option.shape.source.value),
);
const localMetadata = z.strictObject({
  source: nonEmpty,
  visibility: z.literal("model-only"),
  runtimeMessage: announcement.optional(),
});
const createdAt = z.number().int().nonnegative();
const localNotice = z.strictObject({
  info: z.strictObject({
    role: z.literal("user"),
    id: nonEmpty,
    sessionID: nonEmpty,
    agent: nonEmpty,
    time: z.strictObject({ created: createdAt }),
    synthetic: z.literal(true),
    source: z.literal("agent_listing_delta").optional(),
    visibility: z.literal("model-only"),
    anchor: z
      .strictObject({ origin: z.literal("synthetic"), turnId: nonEmpty.optional() })
      .optional(),
    modelSelection: textCheckpointSchema.shape.modelSelection.optional(),
    metadata: localMetadata.extend({
      forkOrigin: z.strictObject({ sessionId: nonEmpty, messageId: nonEmpty }).optional(),
    }),
    semantics: z.strictObject({
      origin: z.literal("agent_runtime"),
      kind: z.literal("system_reminder"),
      source: nonEmpty,
      uiVisibility: z.literal("hidden"),
      providerVisibility: z.literal("visible"),
      transcriptVisibility: z.literal("hidden"),
    }),
  }),
  parts: z.tuple([
    z.strictObject({
      id: nonEmpty,
      sessionID: nonEmpty,
      messageID: nonEmpty,
      type: z.literal("text"),
      synthetic: z.literal(true),
      text: nonEmpty,
      time: z.strictObject({ start: createdAt, end: createdAt }),
      metadata: localMetadata,
    }),
  ]),
});

// fork 按值复制，父会话可独立删除。以子会话中保留的原生分叉分隔线核对来源，不回查父库。
function forkPrefix(session: SessionInfo, messages: MessageWithParts[]) {
  const { parentID } = session;
  if (session.taskType !== "fork" || !parentID || parentID === session.id) return;
  const end = messages.findIndex(
    ({ info, parts }) =>
      info.role === "assistant" &&
      info.semantics?.kind === "timeline_event" &&
      parts.some(
        (part) =>
          part.type === "timeline" &&
          part.timelineType === "session_fork" &&
          part.status === "completed" &&
          part.parentSessionId === parentID &&
          isDeepStrictEqual(info.metadata?.forkOrigin, {
            parentSessionId: parentID,
            targetMessageId: part.targetMessageId,
          }),
      ),
  );
  if (end < 0) return;
  return { parentID, end, localIds: new Set<string>(messages.map(({ info }) => info.id)) };
}

// 仅凭来源名不能省略整行：未知 metadata、命令锚点或额外 part 都可能携带不可丢的事实。
function regenerable(
  message: MessageWithParts,
  sessionID: string,
  index: number,
  fork: ReturnType<typeof forkPrefix>,
): boolean {
  if (message.info.semantics?.kind !== "system_reminder") return false;
  const source = message.info.semantics.source;
  if (!source || !localSources.has(source)) return false;
  const parsed = localNotice.safeParse(message);
  if (!parsed.success) unsupported();
  const {
    info,
    parts: [part],
  } = parsed.data;
  if (
    info.sessionID !== sessionID ||
    part.sessionID !== sessionID ||
    part.messageID !== info.id ||
    info.metadata.source !== source ||
    part.metadata.source !== source ||
    part.metadata.runtimeMessage?.source !== source
  )
    unsupported();
  // cloneMessageForFork 只在复制消息上追加父标识，不改变 part 或赋予任何执行权限。
  const { forkOrigin, ...metadata } = info.metadata;
  if (
    forkOrigin &&
    (!fork ||
      index >= fork.end ||
      forkOrigin.sessionId !== fork.parentID ||
      fork.localIds.has(forkOrigin.messageId))
  )
    unsupported();
  // 普通 Agent 目录由 synthetic notice 写入，增量只在 part；compact 与其他公告走同一双写路径。
  if (info.source) {
    if (info.source !== source || metadata.runtimeMessage) unsupported();
  } else if (
    (source === "agent_listing_delta" && info.anchor) ||
    !isDeepStrictEqual(metadata, part.metadata)
  )
    unsupported();
  return true;
}

export function projectTextCheckpoint(
  session: SessionInfo,
  messages: MessageWithParts[],
  entries: SessionEntryInfo[],
  inputs: SessionInputRecord[],
  todos?: unknown[],
  logger?: Logger,
): TextCheckpoint {
  if (
    !["interactive", "fork"].includes(session.taskType) ||
    (session.revert &&
      (session.revert.kind !== "conversation_rewind" || session.revert.scope !== "conversation")) ||
    session.time.compacting ||
    // 软删除已归原生会话 owner；导出不得把删除会话当成可恢复的活动文本。
    session.time.deleted ||
    session.summaryDiffs?.length
  )
    unsupported();
  const selected = entries.filter((entry) => entry.type === SESSION_ENTRY_MODEL_SELECTION);
  if (selected.length !== 1) unsupported();
  let origin: z.infer<typeof checkpointOriginSchema> | undefined;
  let execution: unknown;
  let branchEffects: unknown;
  const commandFacts: unknown[] = [];
  let localOnlyEntryCount = 0;
  let localReadStateCount = 0;
  let permissionReset = false;
  for (const entry of entries) {
    if (entry.type === SESSION_ENTRY_MODEL_SELECTION) continue;
    if (entry.type === SESSION_ENTRY_PROMPT_SNAPSHOT) {
      if (
        entry.sessionID !== session.id ||
        entry.id !== `${session.id}:runtime-prompt-snapshot` ||
        !promptSnapshot.safeParse(entry.data).success
      )
        unsupported();
      ++localOnlyEntryCount;
      continue;
    }
    // 这三类事实只属于来源的执行环境、授权与本地文件回滚。同步不能搬运授权，
    // 也不能把缺少本地快照的回滚记录装成目标可用；源存储仍保留全部记录。
    if (
      entry.type === "runtime/bash_shell_selection" ||
      entry.type === PERMISSION_FULL_ACCESS_ENTRY ||
      entry.type === SESSION_ENTRY_WORKSPACE_CHECKPOINT
    ) {
      ++localOnlyEntryCount;
      continue;
    }
    if (entry.type === "v4/command_fact") {
      commandFacts.push({ id: entry.id, time: entry.time, data: entry.data });
      continue;
    }
    if (entry.type === "runtime/checkpoint_origin") {
      const parsed = checkpointOriginSchema.safeParse(entry.data);
      if (!parsed.success) unsupported();
      origin = parsed.data;
      continue;
    }
    if (entry.type === "runtime/branch_effects") {
      branchEffects =
        entry.data && typeof entry.data === "object" && "effects" in entry.data
          ? entry.data.effects
          : entry.data;
      continue;
    }
    if (entry.type !== SESSION_ENTRY_EXECUTION_STATE) unsupported();
    const state = executionStateSchema.strict().safeParse(entry.data);
    if (!state.success) unsupported();
    // 历史完整访问不能成为目标的执行授权；仅收紧可执行投影，保留原历史与 Plan。
    const mode = state.data.mode === "guarded" ? "guarded" : "build";
    permissionReset ||= mode !== state.data.mode;
    execution = { id: entry.id, time: entry.time, data: { ...state.data, mode } };
  }
  const fork = forkPrefix(session, messages);
  const omitted = new Set(
    messages
      .filter((message, index) => regenerable(message, session.id, index, fork))
      .map((message) => String(message.info.id)),
  );
  // 回退前缀也包含隐藏公告。显式空数组表示没有保留消息，省略它会让恢复按目标重算旧分支。
  // 只过滤已验证公告的原始 ID，单值边界和未知引用仍交给检查点合同校验。
  const keepMessageId = (id: string) => !omitted.has(id);
  const { revert } = session;
  const portableRevert = Array.isArray(revert?.keptMessageIDs)
    ? { ...revert, keptMessageIDs: revert.keptMessageIDs.filter(keepMessageId) }
    : revert;
  const portableMessages = messages
    .filter((message) => !omitted.has(String(message.info.id)))
    .map(({ info, parts }) => {
      const { sessionID: _sessionID, anchor, ...original } = info;
      if (String(info.sessionID) !== String(session.id)) unsupported();
      const commonAnchor = anchor
        ? {
            ...anchor,
            ...(Array.isArray(anchor.orderedMessageIds)
              ? { orderedMessageIds: anchor.orderedMessageIds.filter(keepMessageId) }
              : {}),
          }
        : undefined;
      let portableInfo: unknown;
      if (original.role === "user") {
        // 旧轮的可见工具目录与环境均为投影，不是授权；目标从当前配置重新解析。
        const {
          contextSnapshot: _environment,
          tools: _toolProjection,
          metadata,
          ...rest
        } = original;
        portableInfo = { ...rest, anchor: commonAnchor, ...(empty(metadata) ? {} : { metadata }) };
      } else {
        const { path: _sourcePath, metadata, ...rest } = original;
        portableInfo = { ...rest, anchor: commonAnchor, ...(empty(metadata) ? {} : { metadata }) };
      }
      return {
        info: portableInfo,
        parts: parts
          .filter((item) => item.type !== "reasoning")
          .map((item) => {
            const { sessionID, messageID, ...rest } = item;
            if (sessionID !== session.id || messageID !== info.id) unsupported();
            if (item.type === "tool") {
              if (item.state.status !== "completed" && item.state.status !== "error") unsupported();
              const state = { ...item.state };
              // readFileState 是来源文件的读取/编辑前置缓存，目标必须重新读取，不能跨端沿用。
              if (state.metadata && "readFileState" in state.metadata) {
                const { readFileState: _localRead, ...metadata } = state.metadata;
                state.metadata = metadata;
                ++localReadStateCount;
              }
              const display = state.metadata?.display;
              if (
                display &&
                typeof display === "object" &&
                "kind" in display &&
                display.kind === "bash_output" &&
                "outputPath" in display &&
                display.outputPath
              )
                unsupported();
              if (
                state.metadata?.serialization &&
                typeof state.metadata.serialization === "object"
              ) {
                const serialization = {
                  ...(state.metadata.serialization as Record<string, unknown>),
                };
                const uri = serialization.artifactUri ?? serialization.artifactPath;
                if (
                  serialization.artifactPath !== undefined &&
                  !conversationArtifactUriSchema.safeParse(uri).success
                )
                  unsupported();
                if (uri) {
                  serialization.artifactUri = uri;
                  serialization.artifactPath = uri;
                }
                state.metadata = { ...state.metadata, serialization };
              }
              if (state.status === "completed" && state.attachments)
                state.attachments = state.attachments.map((file) => {
                  const { sessionID: owner, messageID: message, ...portable } = file;
                  if (owner !== session.id || message !== info.id) unsupported();
                  return portable as typeof file;
                });
              // 原生落库允许空 part metadata；它不包含已完成工具元数据的 schemaVersion。
              const {
                sessionID: _toolSession,
                messageID: _toolMessage,
                metadata,
                ...toolPart
              } = item;
              return { ...toolPart, ...(empty(metadata) ? {} : { metadata }), state };
            }
            return rest;
          }),
      };
    });
  const portableInputs = inputs.map((input) => {
    const { sessionID: _sessionID, payload, ...rest } = input;
    if (input.sessionID !== session.id) unsupported();
    const canonical = payload.conversationInputIntent;
    if (fullIntent(canonical)) {
      return { ...rest, payload };
    }
    const { text, conversationInputIntent, intent, ...extra } = payload;
    noExtra(extra);
    if (conversationInputIntent !== undefined && intent !== undefined) unsupported();
    const source = conversationInputIntent ?? intent;
    // 输入原样经唯一 codec 校验；不能只取 sourceCommandId 丢掉 V4 顺序与去重事实。
    if (source && (typeof source !== "object" || Array.isArray(source))) unsupported();
    const fact = source as Record<string, unknown> | undefined;
    return {
      ...rest,
      payload: {
        text,
        ...(fact ? { conversationInputIntent: fact } : {}),
      },
    };
  });
  const preserveMissingTitle = origin?.title === session.title;
  const titleSource =
    preserveMissingTitle &&
    origin?.missingTitleSource &&
    origin.titleSource === (session.titleSource ?? null)
      ? undefined
      : session.titleSource;
  const titleMessageID =
    preserveMissingTitle &&
    origin?.missingTitleMessageID &&
    origin.titleMessageID === (session.titleMessageID ?? null)
      ? undefined
      : session.titleMessageID;
  const parsed = textCheckpointSchema.safeParse({
    format: "zcode.text-checkpoint",
    version:
      commandFacts.length ||
      session.parentID ||
      session.revert ||
      titleSource ||
      session.lastOutcome ||
      branchEffects ||
      execution ||
      todos?.length ||
      // 失败消息即使没有 execution entry 也必须沿 v4，不能降成拒绝错误事实的旧格式。
      messages.some(
        (m) =>
          m.info.role === "assistant" &&
          (m.info.error || m.info.finish !== "stop" || m.info.time.completed === undefined),
      ) ||
      portableMessages.some(
        (m) =>
          m.parts.some((p) => ["tool", "compaction"].includes(p.type)) ||
          (m.info as { synthetic?: boolean; summary?: unknown }).synthetic ||
          (m.info as { summary?: unknown }).summary,
      )
        ? 4
        : portableMessages.some((message) => message.parts.some((part) => part.type === "file"))
          ? 3
          : portableMessages.some(
                (message) => (message.info as { metadata?: unknown }).metadata !== undefined,
              ) || portableInputs.some((input) => fullIntent(input.payload.conversationInputIntent))
            ? 2
            : 1,
    session: {
      id: session.id,
      traceID: session.traceID,
      ...(session.parentID ? { parentID: session.parentID, taskType: session.taskType } : {}),
      ...(portableRevert ? { revert: portableRevert } : {}),
      ...(titleSource ? { titleSource } : {}),
      ...(titleMessageID ? { titleMessageID } : {}),
      ...(session.lastOutcome ? { lastOutcome: session.lastOutcome } : {}),
      ...(session.lastOutcomeInputId
        ? { lastOutcomeInputId: session.lastOutcomeInputId, lastOutcomeAt: session.lastOutcomeAt }
        : {}),
      slug: session.slug,
      title: session.title,
      version: session.version,
      time: { created: session.time.created, updated: session.time.updated },
    },
    modelSelection: selected[0]!.data,
    modelSelectionEntryId: selected[0]!.id,
    messages: portableMessages,
    inputs: portableInputs,
    ...(execution ? { execution } : {}),
    ...(branchEffects ? { branchEffects } : {}),
    ...(commandFacts.length ? { commandFacts } : {}),
    ...(todos?.length ? { todos } : {}),
  });
  if (!parsed.success) unsupported(parsed.error);
  if (omitted.size || localOnlyEntryCount || localReadStateCount || permissionReset)
    logger?.info("Text checkpoint source-local state excluded", {
      event: "session.text_checkpoint",
      phase: "projection",
      status: "completed",
      sessionId: session.id,
      localOnlyEntryCount,
      localAnnouncementCount: omitted.size,
      localReadStateCount,
      permissionReset,
    });
  return parsed.data;
}
