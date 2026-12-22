import {
  type ModelToolContract,
  SEND_MESSAGE_TOOL_NAME,
  type CompactPhase,
  type CompactReason,
  type CompactTrigger,
} from "@zcode/contracts";
import {
  buildToolSearchAnnouncement,
  collectDiscoveredTools,
  compactDiscoveryMetadata,
} from "../../tool/model-surface-api.js";
import { buildCompactTaskStatusEntries } from "../helpers/compact-task-status.js";
import { canReadBackgroundOutputFile } from "../../tool/execution-host-api.js";
import { compactToolSearchDelivery } from "../../tool/search/history.js";
import { collectRuntimeAgentListing } from "../helpers/agent-listing.js";
import {
  CompactTimelineStatus,
  SessionEventType,
  createMessageId,
  buildCompactSummaryMessage,
  buildManualCompactBoundary,
  createCompactBoundaryId,
  getUsageTotalTokens,
  type SessionEvent,
  type TraceContext,
  type Model,
  type MessageId,
} from "../deps.js";
import {
  countCompactPreservedRuntimeMessages,
  buildPostCompactRuntimeEntries,
  estimateRuntimeEntryTokens,
  throwIfTurnAborted,
  readApprovedPlanFileReferenceEntry,
  replaceReadFileStateAfterCompact,
  restorePostCompactFiles,
  buildRuntimeModeReminderBodyForTask,
  hasFullRuntimeModeReminder,
  CompactEntrySelection,
} from "../helpers/index.js";
import {
  buildCompactLeadingAnnouncements,
  collectSkillsListing,
  rebuildContextPrefix,
  resolveSessionContextAnnouncement,
  restateContextAfterCompact,
} from "./context-refresh.js";
import type { CompactTimelineContext } from "../types.js";
import type { RuntimeModelTextResult } from "../model-execution-types.js";
import type { AgentRuntimeInternal } from "../internal.js";
import {
  legacySyntheticRuntimeMetadata,
  systemReminderAttachmentEntry,
  type RuntimeMessageEntry,
} from "../../agent/message-history.js";
import { selectPersistedCompactTail } from "../helpers/compact-preservation.js";
import {
  formatCompactSummaryOrThrow,
  persistCompactTimelineEvent,
} from "./compact-active-helpers.js";
import { resetProjectMemoryRecall } from "../helpers/project-memory-recall.js";
import { supersedeContextComposition } from "../context-composition/state.js";
import { preserveCanonicalContextPrefix } from "./turn-output-token-continuation.js";
import {
  applyRereadInstructionSources,
  buildRereadInstructionContext,
  rereadInstructionSources,
} from "./context.js";
import { setReadFileStateEntry } from "../../tool/read-file-state.js";
import { clearPromptSnapshot } from "../helpers/prompt-snapshot.js";
import { discardPendingSessionStartContext, runCompactSessionStartHooks } from "./hooks.js";
import type { CompactActiveOptions } from "./compact-active-options.js";
import { requiredPluginCompactReminder } from "./required-plugin.js";
export async function commitCompactSummary(
  this: AgentRuntimeInternal,
  result: RuntimeModelTextResult,
  options: CompactActiveOptions,
  modelTraceContext: TraceContext,
  preservedEntries: RuntimeMessageEntry[],
  compactModel: Model,
  events: SessionEvent[],
  currentSelection: CompactEntrySelection,
  activeEntries: RuntimeMessageEntry[],
  useMidConversationSystem: boolean,
  compactReason: CompactReason,
  customInstructions: string | undefined,
  lastSummarizedMessageId: MessageId | undefined,
  phase: CompactPhase,
  preCompactTokenCount: number,
  entriesToSummarize: RuntimeMessageEntry[],
  turnTraceContext: TraceContext,
  trigger: CompactTrigger,
  compactTimeline: CompactTimelineContext,
  maxAttempts: number,
  attempt: number,
  registry: ReturnType<AgentRuntimeInternal["getToolRegistry"]>,
  compactCandidates: readonly ModelToolContract[],
): Promise<Awaited<ReturnType<AgentRuntimeInternal["compactActiveConversation"]>>> {
  const summary = formatCompactSummaryOrThrow(this, result, modelTraceContext);
  const persistedSummary = summary;
  // 修复原因：文件恢复曾用读取状态里缓存的视图，补回的可能是旧内容或片段；现在重读当前文件。
  // plan 文件、补回文件和指令文件互不依赖，并行读取。
  const [planFileReferenceEntry, fileRestore, instructionReread] = await Promise.all([
    this.fileSystemPort
      ? readApprovedPlanFileReferenceEntry({
          abortSignal: options.abortSignal,
          fileSystemPort: this.fileSystemPort,
          sessionId: this.sessionId,
          traceContext: modelTraceContext,
          workspaceRoot: this.workspaceRoot,
        })
      : undefined,
    restorePostCompactFiles(this, {
      abortSignal: options.abortSignal,
      preservedEntries,
      traceContext: modelTraceContext,
    }),
    rereadInstructionSources(this, modelTraceContext, options.abortSignal),
  ]);
  // Bug 根因：compact 丢弃旧公告后曾依赖下一次请求补齐，纯 Continue 无正常收集机会。
  // 在取消检查后按保留历史重建，使用继续执行的作用域，不使用摘要候选工具。
  throwIfTurnAborted(options.abortSignal);
  // 重读的指令内容只用于 summary 之前的完整公告；compact 落库后才交给 runtime。
  const rereadInstructionContext = instructionReread
    ? buildRereadInstructionContext(this, instructionReread, compactModel)
    : undefined;
  const preCompactDiscoveredTools = collectDiscoveredTools(activeEntries);
  const discovery = compactDiscoveryMetadata({
    boundaryId: createCompactBoundaryId(),
    preCompactDiscoveredTools: [...preCompactDiscoveredTools],
  });
  // 新检查点尚未提交；公告使用同一候选分类，避免把即将提升的工具重新公告为待加载。
  const toolSearchDelivery = compactToolSearchDelivery(
    activeEntries,
    preservedEntries,
    (name) => registry.get(name) !== undefined,
  );
  const deliveryCarrier = {
    message: { role: "user" as const, content: "" },
    toolSearchDelivery,
  };
  const toolAnnouncement = buildToolSearchAnnouncement(
    {
      model: compactModel,
      mode: this.config.toolSearch?.mode,
      tools: options.getContinuationTools?.() ?? this.getTools(compactModel),
      registry,
      entries: [...preservedEntries, deliveryCarrier],
      mcp: this.mcpServerStatusFacts,
    },
    preCompactDiscoveredTools,
  );
  const agentListingEntry = collectRuntimeAgentListing(
    this,
    preservedEntries,
    options.agentListingTools ?? this.getTools(options.model ?? compactModel),
  );
  const skillsListingEntry = collectSkillsListing(
    this,
    preservedEntries,
    options.agentListingTools ?? this.getTools(options.model ?? compactModel),
  );
  // 保留段非空时，请求前公告放在 summary 之前（去掉保留段已有的来源），Git 按当前目录重读；
  // 保留段为空时由下一次请求的请求前公告追加在末尾，Git 也在那时读取。
  const leadingReminderEntries =
    preservedEntries.length > 0
      ? buildCompactLeadingAnnouncements(
          this,
          preservedEntries,
          await resolveSessionContextAnnouncement(
            this,
            preservedEntries,
            "compaction",
            modelTraceContext,
            options.abortSignal,
          ),
          rereadInstructionContext,
        )
      : [];
  // 计划模式下 compaction 重发完整的 plan 提醒。
  // 修复原因：输入附件与 auto/reactive compaction 在同一次循环中，且先于 compaction 收集；
  // 保留段可能已带本次收集的完整提醒，无条件重发会出现两条完整提醒，周期也多算一次。
  // 保留段只有简短提醒时，完整说明已被摘要，仍要重发。
  // 修复原因：这里曾不区分子会话，子会话 compact 后又收到主会话的五阶段提醒；与轮内收集共用选择逻辑。
  const planModeReminderBody = hasFullRuntimeModeReminder(preservedEntries)
    ? null
    : buildRuntimeModeReminderBodyForTask([], {
        mode: this.getMode(),
        planEnabled: this.getPlanEnabled(),
        taskType: this.config.taskType,
        tools: compactCandidates,
      });
  const compactSessionStart = await runCompactSessionStartHooks(
    this,
    preservedEntries,
    turnTraceContext,
    options.abortSignal,
    compactModel,
  );
  // hook runner 把取消当作单个 hook 失败，不会抛错；hook 返回后要再检查一次取消，
  // 否则 hook 运行期间点停止，compaction 仍会提交。
  throwIfTurnAborted(options.abortSignal);
  // 后台任务状态：summary 返回后读一次本 runtime 的注册表，之后结束的任务由通知队列送达。
  const continuationToolNames = (
    options.agentListingTools ?? this.getTools(options.model ?? compactModel)
  ).map((tool) => tool.name);
  const taskStatusEntries = buildCompactTaskStatusEntries({
    branchGeneration: this.branchGeneration,
    canContinueAgent: continuationToolNames.includes(SEND_MESSAGE_TOOL_NAME),
    canReadOutputFile: canReadBackgroundOutputFile(continuationToolNames),
    now: this.now(),
    tasks: Object.values(this.runtimeTaskRegistry.all()),
  });
  // compaction 附件顺序：文件恢复 → 任务状态 → plan 文件 → plan 提醒 → ToolSearch 公告
  // → agent listing → skill 列表 → 环境 → 模型 → 输出风格 → 回复语言 → compact SessionStart 上下文。
  // 修复原因：agent listing 排在文件恢复之前，顺序错误。
  const postCompactReminderEntries = [
    ...requiredPluginCompactReminder(this.messageHistory.borrowReadOnlyRuntimeEntries()),
    ...fileRestore.entries,
    ...taskStatusEntries,
    ...(planFileReferenceEntry ? [planFileReferenceEntry] : []),
    ...(planModeReminderBody
      ? [systemReminderAttachmentEntry("runtime_mode", planModeReminderBody)]
      : []),
    ...(toolAnnouncement ? [toolAnnouncement] : []),
    ...(agentListingEntry ? [agentListingEntry] : []),
    ...(skillsListingEntry ? [skillsListingEntry] : []),
    ...restateContextAfterCompact(this, activeEntries, preservedEntries),
    ...(compactSessionStart.entry ? [compactSessionStart.entry] : []),
  ];

  const modelCompleteEvent = this.createEvent(
    SessionEventType.ModelComplete,
    {
      content: summary,
      stopReason: result.finishReason,
      usage: result.usage,
      querySource: "compact",
      toolCallCount: 0,
    },
    modelTraceContext,
  );
  await this.appendEvent(modelCompleteEvent, modelTraceContext);
  events.push(modelCompleteEvent);

  const summaryMessageId = createMessageId();
  const summaryMessageContent = buildCompactSummaryMessage(persistedSummary, {
    // 与 summary 之前的请求前公告用同一判定：保留段非空。
    preservedMessagesKept: preservedEntries.length > 0,
    suppressFollowup: true,
  });
  const preservation = this.sessionStore
    ? await selectPersistedCompactTail({
        sessionStore: this.sessionStore,
        sessionId: this.sessionId,
        groupsPreserved: currentSelection.groupsPreserved,
        summaryMessageId,
      })
    : { keptMessageCount: countCompactPreservedRuntimeMessages(preservedEntries) };
  // 新写入的记录（请求前公告、summary、compaction 附件）与它们的 live 条目用同一个时间；
  // 保留段条目带着原时间。静默提醒按条目时间计时，冷恢复读回的时间与 live 相同。
  const compactCreated = this.now().getTime();
  const withCompactTime = (entries: readonly RuntimeMessageEntry[]) =>
    entries.map((entry) => ({ ...entry, time: compactCreated }));
  const leadingEntries = withCompactTime(leadingReminderEntries);
  const postCompactAttachmentEntries = withCompactTime(postCompactReminderEntries);
  const summaryEntry = {
    message: { role: "user" as const, content: summaryMessageContent },
    metadata: { ...legacySyntheticRuntimeMetadata(), compactBoundary: discovery },
    ...(toolSearchDelivery ? { toolSearchDelivery } : {}),
    time: compactCreated,
  };
  const postCompactEntries = buildPostCompactRuntimeEntries(activeEntries, summaryEntry, {
    leadingReminderEntries: leadingEntries,
    postCompactReminderEntries: postCompactAttachmentEntries,
    preservedEntries,
  });
  const truePostCompactTokenCount = estimateRuntimeEntryTokens(postCompactEntries, {
    useMidConversationSystem,
  });
  const providerPostCompactTokenCount = getUsageTotalTokens(result.usage);
  const compactBoundary = buildManualCompactBoundary({
    ...discovery,
    autoCompactThreshold: options.autoCompactThreshold,
    compactReason,
    customInstructions,
    lastSummarizedMessageId,
    phase,
    postCompactTokenCount: providerPostCompactTokenCount,
    preCompactTokenCount,
    summarizedMessageCount: entriesToSummarize.length,
    summaryMessageId,
    traceContext: turnTraceContext,
    trigger,
    ...(currentSelection.groupsPreserved > 0
      ? {
          keptMessageCount: preservation.keptMessageCount,
        }
      : {}),
    preservedSegment: preservation.preservedSegment,
    truePostCompactTokenCount,
    willRetriggerNextTurn:
      options.autoCompactThreshold !== undefined
        ? truePostCompactTokenCount >= options.autoCompactThreshold
        : undefined,
  });

  // 发现检查点跟随 summary 原子保存；持久化成功后才替换 Runtime 历史。
  await this.persistCompactSummary(
    summaryMessageId,
    summaryMessageContent,
    persistedSummary,
    compactBoundary,
    modelTraceContext,
    {
      created: compactCreated,
      model: compactModel,
      operationId: compactTimeline.operationId,
      leadingReminderEntries: leadingEntries,
      postCompactReminderEntries: postCompactAttachmentEntries,
      toolSearchDelivery,
    },
  );

  const compactBoundaryEvent = this.createEvent(
    SessionEventType.CompactBoundary,
    compactBoundary,
    turnTraceContext,
  );
  await this.appendEvent(compactBoundaryEvent, turnTraceContext);
  events.push(compactBoundaryEvent);

  const compactCompletedPayload = this.buildCompactTimelinePayload(compactTimeline, {
    ...(maxAttempts > 1 ? { attempt, maxAttempts } : {}),
    boundaryId: compactBoundary.boundaryId,
    endedAt: Date.now(),
    postCompactTokenCount: providerPostCompactTokenCount,
    replace: true,
    status: CompactTimelineStatus.Completed,
    summaryMessageId,
    tailStartMessageId: lastSummarizedMessageId,
    truePostCompactTokenCount,
  });
  await persistCompactTimelineEvent(
    this,
    SessionEventType.CompactCompleted,
    compactCompletedPayload,
    turnTraceContext,
    events,
  );

  // compaction 已提交：compact 有结果时替换还没提交的 startup / resume 结果；没有结果时保留，下一轮照常提交。
  if (compactSessionStart.hasContext) discardPendingSessionStartContext(this);
  this.latestConversationMessageId = summaryMessageId;
  this.messageHistory.replaceMessages(
    options.activeEntries
      ? preserveCanonicalContextPrefix(
          this.messageHistory.borrowReadOnlyRuntimeEntries(),
          postCompactEntries,
        )
      : postCompactEntries,
  );
  replaceReadFileStateAfterCompact(this.readFileState, fileRestore.readFileStateEntries);
  if (instructionReread) {
    applyRereadInstructionSources(this, instructionReread, compactModel);
    // MEMORY.md 的读取状态与 runtime 持有的索引一致；必须在上面的整表替换之后写入。
    if (instructionReread.memoryIndex) {
      setReadFileStateEntry(this.readFileState, instructionReread.memoryIndex.readFileStateEntry);
    }
  }
  resetProjectMemoryRecall(this);
  // compaction 之后的窗口按当前代码重新组装 system：清掉 prompt 快照，并重建历史和
  // 本轮请求的前缀，下一次主循环请求重新记录。不重建时旧 system 会被当成新快照记下来。
  const entries = (await clearPromptSnapshot(this, turnTraceContext))
    ? rebuildContextPrefix(this, {
        model: compactModel,
        turnRequestEntries: postCompactEntries,
      })
    : postCompactEntries;
  supersedeContextComposition(this, "compact");

  return {
    displayText: "Compacted",
    entries,
    outcome: "compacted",
    tokenCount: providerPostCompactTokenCount,
  };
}
