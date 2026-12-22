import { projectActiveSessionMessages } from "../active-transcript/index.js";
import { resolvePersistedDirectorySession } from "./protocol-session-workspace.js";
import {
  resolveSubagentLeftoverInput,
  loadPreviousRuntimeRunMetadata,
  collectSubagentParentMessageIds,
} from "./subagent-session-query.js";
import { createConfig, resolvePath } from "@zcode/adapters/config";
import { getSubagentOutputRootDir, getCliStorageRoot } from "../app/paths.js";
import { createCoreError, CoreErrorType } from "@zcode/contracts";
import { limitMessages } from "./protocol-session-snapshot.js";
import { mapSnapshotMessages } from "./mapper.js";
import { type ZCodeProtocolSessionRecord } from "./server-types.js";
import { isTranscriptVisibleMessage } from "../active-transcript/index.js";
import {
  TASK_LIST_SESSION_TYPES,
  isTaskListSessionType,
} from "../zcode-protocol-v4/task-list-session-membership.js";
import {
  type MessageWithParts,
  SessionEventType,
  type SessionId,
  type UsageStorePort,
} from "@zcode/contracts";
import {
  zcodeProtocolErrorCodes,
  zcodeSessionEventsParamsSchema,
  zcodeSessionListParamsSchema,
  zcodeSessionMessagesParamsSchema,
  zcodeSessionReadParamsSchema,
  elideSessionSnapshotForIndex,
  zcodeSessionSubscribeParamsSchema,
  zcodeSessionSubagentsParamsSchema,
  zcodeTaskTokenUsageParamsSchema,
  zcodeUsageStatsParamsSchema,
} from "@zcode/shared";
import { buildWorkspaceRef, mapSessionInfo, resolveSessionContextUsage } from "./mapper.js";
import {
  ProtocolRequestError,
  parseParams,
  requireSession,
  type ZCodeProtocolAgentServerContext,
} from "./server-types.js";
import { buildAppUsageSnapshot, resolveTzOffsetMs } from "./usage-stats-builder.js";
import {
  collectSubagentChildSessionIds,
  paginateEndedSubagents,
  projectSessionSubagents,
} from "./subagent-session-query.js";
import {
  snapshot,
  readSessionMessages,
  getPersistedSession,
  readActiveSessionMessages,
} from "./protocol-session-snapshot.js";
import { readProtocolSessionEvents, getProtocolEventSeq } from "./protocol-event-replay.js";

// 原协议 host 的单一职责；复用同一 session record / Core owner，不创建第二状态。
export async function listSessions(context: ZCodeProtocolAgentServerContext, rawParams: unknown) {
  const params = parseParams(zcodeSessionListParamsSchema, rawParams ?? {});
  const store = context.deps.sessionStore;
  // 显式 ID 查询只读持久化身份，供 Host 修复旧索引；不能为了识别 child 激活 runtime。
  const candidates = params.sessionIds
    ? await Promise.all(params.sessionIds.map((id) => store?.getSession(id as SessionId) ?? null))
    : store
      ? await store.listSessions({
          directory: params.workspace?.workspacePath,
          limit: params.limit ?? 50,
          taskTypes: [...TASK_LIST_SESSION_TYPES],
        })
      : [];
  const scoped = await Promise.all(
    candidates.map(async (session) => {
      if (!session || session.time.deleted !== undefined) return null;
      const includeDirectorySource = Boolean(
        params.sessionIds && context.sessionDirectorySourceEnabled,
      );
      const source = params.workspace
        ? await resolvePersistedDirectorySession(
            context,
            session,
            params.workspace,
            includeDirectorySource,
          )
        : session;
      if (!source) return null;
      return {
        session,
        directorySessionId:
          includeDirectorySource && params.workspace ? String(source.id) : undefined,
      };
    }),
  );
  const stored = scoped.filter((entry) => entry !== null);
  const storedIds = new Set(stored.map(({ session }) => String(session.id)));
  const sessions = stored.map(({ session, directorySessionId }) => ({
    ...mapSessionInfo({
      session,
      workspace:
        params.workspace ?? buildWorkspaceRef({ workspacePath: session.path ?? session.directory }),
    }),
    ...(directorySessionId ? { directorySessionId } : {}),
  }));
  if (params.sessionIds) return { sessions };
  for (const record of context.sessions.values()) {
    if (record.persistence === "deferred") continue;
    if (!isTaskListSessionType(record.taskType)) continue;
    if (storedIds.has(record.app.sessionId)) continue;
    if (params.workspace && params.workspace.workspaceKey !== record.workspace.workspaceKey)
      continue;
    sessions.push(
      mapSessionInfo({
        app: record.app,
        workspace: record.workspace,
        taskType: record.taskType,
        parentSessionId: record.parentSessionId,
      }),
    );
  }
  return { sessions };
}

export async function listSessionSubagents(
  context: ZCodeProtocolAgentServerContext,
  rawParams: unknown,
  persistedMessages?: MessageWithParts[],
  includeAllEnded = false,
) {
  const params = parseParams(zcodeSessionSubagentsParamsSchema, rawParams ?? {});
  const store = context.deps.sessionStore;
  const liveParent = context.sessions.get(params.sessionId);
  if (!store) {
    return {
      parentMessageIdsByChildId: undefined as Record<string, string[]> | undefined,
      revision: liveParent?.stateRevision ?? 0,
      childSessionIds: [],
      running: [],
      ended: { total: 0, items: [] },
    };
  }

  const parentSession = await store.getSession(params.sessionId as SessionId);
  if (!parentSession) {
    // 诊断：hydrate 会复用子任务种子读取；若 task index/旧 ACP task 残留了无效 ID，
    // 这里会把“持久化记录不存在”包装成 v4.hydrate，必须记录调用阶段而不是只看错误文本。
    context.logger?.warn("ZCode Protocol session subagents has no persisted parent", {
      activeSessionCount: context.sessions.size,
      activeSession: Boolean(liveParent),
      event: "zcode_protocol.session.persisted_missing",
      module: "bootstrap.zcode_protocol",
      operation: "session_subagents",
      sessionId: params.sessionId,
    });
    throw new ProtocolRequestError(
      zcodeProtocolErrorCodes.sessionUnavailable,
      `Session not found: ${params.sessionId}`,
    );
  }
  const messages = persistedMessages ?? (await store.messages({ sessionID: parentSession.id }));
  const parentEvents = liveParent
    ? await liveParent.eventStore.getEvents(parentSession.id).catch(() => [])
    : [];
  const childSessionIds = collectSubagentChildSessionIds(parentSession, messages, parentEvents);
  const childEntries = await Promise.all(
    childSessionIds.map(async (childSessionId) => {
      const childSession = await store.getSession(childSessionId as SessionId);
      if (!childSession || childSession.taskType !== "subagent_child") return null;
      const childMessages = await store.messages({
        sessionID: childSession.id,
      });
      const liveChild = context.sessions.get(childSessionId);
      const childProjection = liveChild
        ? await liveChild.app.runtime.getProjection().catch(() => undefined)
        : undefined;
      return { childMessages, childProjection, childSession, childSessionId };
    }),
  );
  const persistedChildren = childEntries.filter(
    (entry): entry is NonNullable<typeof entry> => entry !== null,
  );
  const parentProjection = liveParent
    ? await liveParent.app.runtime.getProjection().catch(() => undefined)
    : undefined;
  // 是否为上一代 runtime 的遗留按父会话 runtime 的登记表判断，不按进程启动时间：同一进程里父会话
  // runtime 被常驻池回收后重建时，启动时间在本进程启动之后，按时间会漏判。所以这里预读全部后台启动的
  // Agent 的 metadata.json。
  const leftoverInput = resolveSubagentLeftoverInput(liveParent?.app.runtime);
  const previousRuntimeRunMetadata = await loadPreviousRuntimeRunMetadata({
    parentSession,
    messages,
    parentEvents,
    // 与 create-app 写入时同一目录规则；只有 launch ACK 不带 output_file 时才解析配置。
    resolveOutputRootDir: () => {
      try {
        const configResult = createConfig({
          env: context.deps.env,
          workingDirectory: parentSession.directory,
        });
        return getSubagentOutputRootDir(
          getCliStorageRoot(resolvePath(configResult.config.storage.dir)),
        );
      } catch {
        return undefined;
      }
    },
  }).catch(() => new Map());
  const projection = projectSessionSubagents({
    revision: liveParent?.stateRevision ?? parentSession.time.updated,
    parentSession,
    messages,
    childSessionsById: new Map(
      persistedChildren.map((entry) => [entry.childSessionId, entry.childSession]),
    ),
    childMessagesById: new Map(
      persistedChildren.map((entry) => [entry.childSessionId, entry.childMessages]),
    ),
    childProjectionsById: new Map(
      persistedChildren.flatMap((entry) =>
        entry.childProjection ? [[entry.childSessionId, entry.childProjection]] : [],
      ),
    ),
    ...(parentProjection ? { parentProjection } : {}),
    ...(parentEvents.length > 0 ? { parentEvents } : {}),
    ...leftoverInput,
    previousRuntimeRunMetadata,
  });
  const ended = paginateEndedSubagents(projection.ended, {
    cursor: params.endedCursor,
    limit: params.endedLimit,
  });
  return {
    ...(includeAllEnded
      ? {
          parentMessageIdsByChildId: collectSubagentParentMessageIds(
            parentSession,
            messages,
            parentEvents,
          ),
        }
      : {}),
    revision: projection.revision,
    childSessionIds: persistedChildren.map((entry) => entry.childSessionId),
    running: projection.running,
    ended: {
      total: projection.ended.length,
      items: includeAllEnded ? projection.ended : ended.items,
      ...(!includeAllEnded && ended.nextCursor ? { nextCursor: ended.nextCursor } : {}),
    },
  };
}

const APP_USAGE_RANGE_DAYS: Record<string, number> = { "7d": 7, "30d": 30 };

export async function getUsageStats(context: ZCodeProtocolAgentServerContext, rawParams: unknown) {
  const params = parseParams(zcodeUsageStatsParamsSchema, rawParams ?? {});
  const timeZone = params.timeZone ?? "UTC";
  const until = Date.now();
  const tzOffsetMs = resolveTzOffsetMs(timeZone, until);
  const rangeDays = APP_USAGE_RANGE_DAYS[params.range] ?? 30;
  const since = params.range === "all" ? 0 : until - rangeDays * 86_400_000;
  const buildOptions = {
    range: params.range,
    timeZone,
    tzOffsetMs,
    generatedAt: until,
    since,
    until,
  };

  // SessionStorePort 与 UsageStorePort 是分离接口，但实际 store 同时实现两者；
  // 沿用 core/usage-observability 的运行时收窄方式访问只读聚合方法。
  const usageStore = context.deps.sessionStore as Partial<UsageStorePort> | undefined;
  if (!usageStore?.queryAppUsage) {
    // 无 usage store（不应发生）：返回空快照而非抛错，便于 UI 显示空态。
    return buildAppUsageSnapshot(
      {
        totals: {
          totalTokens: 0,
          inputTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          cacheCreationTokens: 0,
          cacheReadTokens: 0,
          modelRequestCount: 0,
          modelErrorCount: 0,
          avgTimeToFirstTokenMs: null,
        },
        turnTotals: {
          totalSessions: 0,
          totalTurns: 0,
          avgTurnDurationMs: null,
          longestSessionMs: 0,
        },
        toolTotals: { toolCallCount: 0, toolErrorCount: 0 },
        models: [],
        tools: [],
        days: [],
        dayModels: [],
      },
      buildOptions,
    );
  }

  const result = await usageStore.queryAppUsage({ since, until, tzOffsetMs });
  return buildAppUsageSnapshot(result, buildOptions);
}

export async function readSession(context: ZCodeProtocolAgentServerContext, rawParams: unknown) {
  const params = parseParams(zcodeSessionReadParamsSchema, rawParams);
  const record = requireSession(context, params.sessionId, {
    deliveryKind: params.deliveryKind,
    operation: "session_read",
  });
  record.deliveryKind = params.deliveryKind ?? record.deliveryKind;
  const result = await snapshot(context, record, undefined, {
    contentProfile: params.contentProfile,
    messageLimit: params.messageLimit,
    modelAvailability: "current",
  });
  // task index resync 只需标题/搜索文本/可见性/状态，完整历史单行可达 ~15MB 会打满 host stdio；
  // 读取时已裁掉不参与派生的正文；保留 input/metadata 完成待办等计算后，再执行最终协议裁剪。
  return params.contentProfile === "index" ? elideSessionSnapshotForIndex(result) : result;
}

/**
 * V4 冷恢复 usage 的窄读取：复用 legacy snapshot 的 meter 计算，但不映射完整协议快照。
 */
export async function readSessionContextUsage(
  context: ZCodeProtocolAgentServerContext,
  sessionId: string,
  persistedMessages?: MessageWithParts[],
) {
  const record = context.sessions.get(sessionId);
  if (!record) return undefined;
  const [resolvedPersistedMessages, session, events] = await Promise.all([
    persistedMessages ?? readSessionMessages(context, record),
    getPersistedSession(context, sessionId),
    record.eventStore.getEvents(sessionId as SessionId),
  ]);
  // 保持 legacy buildSessionSnapshot 的取数顺序：先固定持久事实，再读取 runtime
  // projection。运行中首订阅若恰逢 ModelComplete/rewind，不能因窄读把 projection
  // 提前到并行阶段而制造新的跨水位组合。
  const projection = await record.app.runtime.getProjection();
  const messages = projectActiveSessionMessages(
    resolvedPersistedMessages,
    session,
    events.filter((event) => event.type === SessionEventType.RewindTriggered),
  );
  return resolveSessionContextUsage({
    messages,
    persistedContextUsageBreakdownEvents: events,
    projection,
  });
}

export async function readMessages(context: ZCodeProtocolAgentServerContext, rawParams: unknown) {
  const params = parseParams(zcodeSessionMessagesParamsSchema, rawParams);
  // Bug 根因：forward 只服务会话控制的 ReadSession，但这里一律 requireSession，冷会话（例如用户
  // 只用 #sess 引用、从未打开过）没有活跃 record 就抛 sessionUnavailable，被 Host 压成
  // "App control failed"；同一引用的 summary 视图不需要 runtime，所以能读、正文读不了。
  // 规格 0.9：forward 在 record 缺失时从会话库冷读，与独立 CLI 的读取口径一致；
  // backward（桌面分页历史）保持原行为，仍要求活跃 record。
  const record =
    params.direction === "forward"
      ? context.sessions.get(params.sessionId)
      : requireSession(context, params.sessionId);
  const allMessages = record
    ? await readForwardVisibleMessages(context, record, params.direction)
    : await readColdVisibleMessages(context, params.sessionId);
  const afterMessageIndex = params.afterMessageId
    ? allMessages.findIndex((message) => String(message.info.id) === params.afterMessageId)
    : -1;
  // forward 的 cursor 必须命中；找不到（例如两页之间发生 rewind）时报错，不能从头重读造成重复页。
  if (params.direction === "forward" && params.afterMessageId && afterMessageIndex < 0)
    throw createCoreError(CoreErrorType.InvalidInput, "Message cursor is no longer available", {
      recoverable: true,
    });
  const messages = afterMessageIndex >= 0 ? allMessages.slice(afterMessageIndex + 1) : allMessages;
  // App 从最早消息向后分页；若仍截尾，limit+1 探测会跳过首页及 cursor 后的消息。
  // 只有显式 forward 改为取头部，其他消费者继续使用原来的最近历史窗口。
  const page =
    params.direction === "forward"
      ? messages.slice(0, params.limit)
      : limitMessages(messages, params.limit);
  // 冷读没有 runtime 可回填历史图片的 data URL，保留 zcode-artifact:// 引用（hydrate 失败即保留原值）。
  // ReadSession 两侧都只取 text part，回填只会放大结果（见规格 0.4 的 32 KiB 现场）。
  return {
    // 原先直接返回 Core 的 id/sessionID/messageID，真实客户端严格 wire schema 因此拒绝整页历史。
    // 与 session/read 共用完整映射，保留媒体回填和工具展示元数据，并继续过滤仅供 Agent 恢复的字段。
    messages: await mapSnapshotMessages(
      record?.app ?? {
        readToolResultArtifact: () => {
          throw new Error("Cold session read does not hydrate artifacts");
        },
      },
      page,
    ),
  };
}

export async function readEvents(context: ZCodeProtocolAgentServerContext, rawParams: unknown) {
  const params = parseParams(zcodeSessionEventsParamsSchema, rawParams);
  const record = requireSession(context, params.sessionId);
  return {
    events: await readProtocolSessionEvents(context, record, record.deliveryKind, {
      afterSeq: params.afterSeq,
      limit: params.limit,
    }),
  };
}

export async function subscribeSession(
  context: ZCodeProtocolAgentServerContext,
  rawParams: unknown,
) {
  const params = parseParams(zcodeSessionSubscribeParamsSchema, rawParams);
  const record = requireSession(context, params.sessionId);
  record.deliveryKind = params.deliveryKind;
  // 兼容保护：旧 replayable 流没有 unsubscribe RPC。这里只记录真正的 subscribe，
  // 不复用会被 session/read 写入的 deliveryKind，避免普通读取永久阻止 resident 回收。
  record.legacyStreamSubscribed = true;
  const events =
    params.afterSeq === undefined
      ? []
      : await readProtocolSessionEvents(context, record, record.deliveryKind, {
          afterSeq: params.afterSeq,
        });
  return {
    eventSeq: await getProtocolEventSeq(context, record, record.deliveryKind),
    events,
    sessionId: params.sessionId,
    snapshot: params.includeSnapshot
      ? await snapshot(context, record, undefined, {
          modelAvailability: "current",
        })
      : undefined,
  };
}

export async function getTaskTokenUsage(
  context: ZCodeProtocolAgentServerContext,
  rawParams: unknown,
) {
  const params = parseParams(zcodeTaskTokenUsageParamsSchema, rawParams ?? {});
  const usageStore = context.deps.sessionStore as Partial<UsageStorePort> | undefined;
  if (!usageStore?.queryTaskUsage) {
    return {
      sessionId: params.sessionId,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      modelRequestCount: 0,
      modelErrorCount: 0,
      inputBaselineBySource: {},
    };
  }

  const usage = await usageStore.queryTaskUsage({
    sessionID: params.sessionId as SessionId,
  });
  return {
    sessionId: params.sessionId,
    totalTokens: usage.totalTokens,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    reasoningTokens: usage.reasoningTokens,
    cacheCreationTokens: usage.cacheCreationTokens,
    cacheReadTokens: usage.cacheReadTokens,
    modelRequestCount: usage.modelRequestCount,
    modelErrorCount: usage.modelErrorCount,
    inputBaselineBySource: usage.inputBaselineBySource,
  };
}

export async function readForwardVisibleMessages(
  context: ZCodeProtocolAgentServerContext,
  record: ZCodeProtocolSessionRecord,
  direction: "forward" | "backward" | undefined,
): Promise<MessageWithParts[]> {
  const activeMessages = await readActiveSessionMessages(context, record);
  // forward 只服务会话控制的 ReadSession。staging 起运行时提醒、环境信息与中断标记也以隐藏
  // user 消息落库；不先过滤会把它们当成用户原话返回，并让分页 limit 与 cursor 落在隐藏消息上。
  return direction === "forward"
    ? activeMessages.filter(isTranscriptVisibleMessage)
    : activeMessages;
}

/**
 * 冷会话的 active 分支：没有活跃 runtime 就没有内存 rewind 事件，只按 session.revert 投影，
 * 与独立 CLI 的 readVisibleMessages 同口径。读取不恢复 runtime、不认领 owner、不改 CLI 事实。
 */
export async function readColdVisibleMessages(
  context: ZCodeProtocolAgentServerContext,
  sessionId: string,
): Promise<MessageWithParts[]> {
  const sessionStore = context.deps.sessionStore;
  const session = sessionStore ? await getPersistedSession(context, sessionId) : null;
  if (!sessionStore || !session || session.time.deleted)
    throw new ProtocolRequestError(
      zcodeProtocolErrorCodes.sessionUnavailable,
      `Session is not available: ${sessionId}`,
    );
  const messages = await sessionStore.messages({ sessionID: sessionId as SessionId });
  return projectActiveSessionMessages(messages, session, []).filter(isTranscriptVisibleMessage);
}
