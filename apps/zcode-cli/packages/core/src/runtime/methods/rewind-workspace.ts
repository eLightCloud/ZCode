import {
  RewindScope,
  RewindStrategy,
  SessionEventType,
  activeSessionMessages,
  createMessageId,
  evaluateRewindTarget,
  parseWorkspaceCheckpointArtifact,
  traceContextToLogContext,
  type CheckpointCreatedPayload,
  type MessageId,
  type MessageWithParts,
  type SessionEvent,
  type TraceContext,
  type WorkspaceCheckpointArtifact,
} from "../deps.js";
import {
  activeSuffixMessageIdsForRewind,
  buildMessageRewindEvaluationItems,
  createTurnCancelledError,
  formatWorkspaceRewindNoticeBody,
  isTurnCancellationError,
  selectCheckpointForMessage,
  selectCheckpointsForMessages,
  throwIfTurnAborted,
} from "../helpers/index.js";
import type {
  WorkspaceRewindRestoredFile,
  WorkspaceRewindResult,
} from "../workspace-recovery-types.js";
import type { AgentRuntimeInternal } from "../internal.js";

export async function rewindWorkspaceToMessage(
  this: AgentRuntimeInternal,
  options: {
    abortSignal?: AbortSignal;
    events: SessionEvent[];
    scope: RewindScope;
    targetMessageId: MessageId;
    traceContext: TraceContext;
  },
): Promise<WorkspaceRewindResult> {
  const sessionEvents = await this.eventStore.getEvents(this.sessionId);
  const checkpoint = selectCheckpointForMessage(sessionEvents, options.targetMessageId);
  if (!checkpoint) {
    return this.finishUnavailableRewind({
      events: options.events,
      reason: "target_checkpoint_not_found",
      rewindId: `rewind_${crypto.randomUUID()}`,
      scope: options.scope,
      targetMessageId: options.targetMessageId,
      traceContext: options.traceContext,
    });
  }

  return this.rewindWorkspaceToCheckpoint({
    abortSignal: options.abortSignal,
    events: options.events,
    targetCheckpointId: checkpoint.checkpointId,
    traceContext: options.traceContext,
  });
}

export async function rewindWorkspaceCascadeToMessage(
  this: AgentRuntimeInternal,
  options: {
    abortSignal?: AbortSignal;
    events: SessionEvent[];
    scope: RewindScope;
    targetMessageId: MessageId;
    traceContext: TraceContext;
  },
): Promise<WorkspaceRewindResult> {
  const sessionEvents = await this.eventStore.getEvents(this.sessionId);
  const activeMessages = await readActiveMessagesForWorkspaceRewind.call(this);
  const suffixMessageIds = activeSuffixMessageIdsForRewind(activeMessages, options.targetMessageId);
  const checkpoints = selectCheckpointsForMessages(
    sessionEvents,
    suffixMessageIds.length > 0 ? suffixMessageIds : [options.targetMessageId],
  );
  if (checkpoints.length === 0) {
    return this.finishUnavailableRewind({
      events: options.events,
      reason: "target_checkpoint_not_found",
      rewindId: `rewind_${crypto.randomUUID()}`,
      scope: options.scope,
      targetMessageId: options.targetMessageId,
      traceContext: options.traceContext,
    });
  }

  if (checkpoints.length === 1) {
    return this.rewindWorkspaceToCheckpoint({
      abortSignal: options.abortSignal,
      events: options.events,
      targetCheckpointId: checkpoints[0]!.checkpointId,
      traceContext: options.traceContext,
    });
  }

  return rewindWorkspaceToCheckpoints.call(this, {
    abortSignal: options.abortSignal,
    checkpoints,
    events: options.events,
    targetMessageId: options.targetMessageId,
    traceContext: options.traceContext,
  });
}

async function readActiveMessagesForWorkspaceRewind(
  this: AgentRuntimeInternal,
): Promise<MessageWithParts[]> {
  if (!this.sessionStore) return [];

  const session = await this.sessionStore.getSession(this.sessionId);
  const persistedMessages = await this.sessionStore.messages({
    sessionID: this.sessionId,
  });
  return activeSessionMessages(persistedMessages, {
    branchCutAfterMessageId: session?.revert?.branchCutAfterMessageID,
    rewindCreatedMessageId: session?.revert?.createdMessageID,
    rewindKeptMessageIds: session?.revert?.keptMessageIDs,
    rewindTargetMessageId: session?.revert?.targetMessageID,
  });
}

async function rewindWorkspaceToCheckpoints(
  this: AgentRuntimeInternal,
  options: {
    abortSignal?: AbortSignal;
    checkpoints: CheckpointCreatedPayload[];
    events: SessionEvent[];
    targetMessageId: MessageId;
    traceContext: TraceContext;
  },
): Promise<WorkspaceRewindResult> {
  const baselineCheckpoint = options.checkpoints[0]!;
  const latestCheckpoint = options.checkpoints.at(-1)!;
  const rewindId = `rewind_${crypto.randomUUID()}`;

  if (!this.artifactStore || !this.fileSystemPort) {
    return this.finishUnavailableRewind({
      checkpoint: latestCheckpoint,
      events: options.events,
      reason: !this.artifactStore
        ? "artifact_store_not_configured"
        : "file_system_port_not_configured",
      rewindId,
      targetCheckpointId: latestCheckpoint.checkpointId,
      targetMessageId: options.targetMessageId,
      traceContext: options.traceContext,
    });
  }

  const evaluation = evaluateRewindTarget({
    checkpointAvailable: true,
    items: buildMessageRewindEvaluationItems(await readActiveMessagesForWorkspaceRewind.call(this)),
    scope: RewindScope.Workspace,
    targetMessageId: options.targetMessageId,
  });

  if (
    evaluation.strategy !== RewindStrategy.ActiveChain &&
    evaluation.strategy !== RewindStrategy.FileOnly
  ) {
    return this.finishUnavailableRewind({
      checkpoint: latestCheckpoint,
      evaluation,
      events: options.events,
      reason: evaluation.reason,
      rewindId,
      targetCheckpointId: latestCheckpoint.checkpointId,
      targetMessageId: options.targetMessageId,
      traceContext: options.traceContext,
    });
  }

  const checkpointsToRestore = [...options.checkpoints].reverse();
  const artifacts: Array<{
    checkpoint: CheckpointCreatedPayload;
    artifact: WorkspaceCheckpointArtifact;
  }> = [];
  for (const checkpoint of checkpointsToRestore) {
    throwIfTurnAborted(options.abortSignal);
    try {
      artifacts.push({
        checkpoint,
        artifact: await readWorkspaceCheckpointArtifact.call(this, {
          checkpoint,
          traceContext: options.traceContext,
          abortSignal: options.abortSignal,
        }),
      });
    } catch (error) {
      if (isTurnCancellationError(error, options.abortSignal)) {
        throw createTurnCancelledError(error);
      }
      this.logger?.warn("Workspace cascade rewind checkpoint read failed", {
        ...traceContextToLogContext(options.traceContext),
        checkpointId: checkpoint.checkpointId,
        errorMessage: error instanceof Error ? error.message : String(error),
        event: "rewind.cascade.snapshot.read.failed",
        module: "core.runtime",
        snapshotRef: checkpoint.snapshotRef,
        status: "failed",
      });
      return this.finishUnavailableRewind({
        checkpoint,
        events: options.events,
        reason: "checkpoint_snapshot_unavailable",
        rewindId,
        targetCheckpointId: checkpoint.checkpointId,
        targetMessageId: options.targetMessageId,
        traceContext: options.traceContext,
      });
    }
  }

  const restoredFiles: WorkspaceRewindRestoredFile[] = [];
  for (const { artifact } of artifacts) {
    throwIfTurnAborted(options.abortSignal);
    // cascade 是 UI 消息级撤销的外置高阶接口。一个消息级撤销可能跨过多个
    // 文件变更 checkpoint。先完整读取全部 artifact，再按创建顺序倒序写文件；这样
    // artifact 缺失/损坏这类可预见失败不会发生在 workspace 已经半回退之后。
    restoredFiles.push(
      ...(await this.restoreWorkspaceCheckpointArtifact(
        artifact,
        options.traceContext,
        options.abortSignal,
      )),
    );
  }

  const createdMessageId = createMessageId();
  const noticeBody = `${formatWorkspaceRewindNoticeBody({
    checkpoint: baselineCheckpoint,
    evaluation,
    restoredFiles,
    rewindId,
  })}\nrestoredCheckpoints: ${options.checkpoints.length}`;
  await this.persistSyntheticUserNotice(createdMessageId, noticeBody, options.traceContext);
  this.messageHistory.addAttachment("rewind_notice", noticeBody);

  const event = this.createEvent(
    SessionEventType.RewindTriggered,
    {
      rewindId,
      scope: RewindScope.Workspace,
      strategy: evaluation.strategy,
      targetMessageId: options.targetMessageId,
      targetCheckpointId: baselineCheckpoint.checkpointId,
      compactBoundaryId: evaluation.compactBoundaryId,
      restoredSnapshotRef: baselineCheckpoint.snapshotRef,
      createdMessageId,
      reason: evaluation.reason,
    },
    options.traceContext,
  );
  await this.appendEvent(event, options.traceContext);
  options.events.push(event);

  const fileText = `${restoredFiles.length} file${restoredFiles.length === 1 ? "" : "s"}`;
  const checkpointText = `${options.checkpoints.length} checkpoint${options.checkpoints.length === 1 ? "" : "s"}`;
  const strategyText =
    evaluation.strategy === RewindStrategy.FileOnly
      ? " Workspace files were restored; conversation history stayed at the compacted context."
      : "";

  return {
    checkpoint: baselineCheckpoint,
    evaluation,
    restoredFiles,
    response: `Rewound workspace through ${checkpointText} to checkpoint ${baselineCheckpoint.checkpointId}: restored ${fileText}.${strategyText}`,
    rewindId,
    strategy: evaluation.strategy,
  };
}

async function readWorkspaceCheckpointArtifact(
  this: AgentRuntimeInternal,
  options: {
    abortSignal?: AbortSignal;
    checkpoint: CheckpointCreatedPayload;
    traceContext: TraceContext;
  },
): Promise<WorkspaceCheckpointArtifact> {
  const read = await this.artifactStore!.readToolResultArtifact(
    {
      uri: options.checkpoint.snapshotRef,
      trace: options.traceContext,
    },
    { signal: options.abortSignal },
  );
  return parseWorkspaceCheckpointArtifact(JSON.parse(read.content));
}
