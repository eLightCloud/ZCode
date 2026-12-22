import { TransactionalMap, settleTransactions } from "./projection-transactions.js";
import { type TurnHeaderRow, type RowActions } from "@zcode/shared/zcode-protocol-v4";
import {
  createSessionId,
  parseCheckpointCreatedPayload,
  turnFileChangeSummarySchema,
} from "@zcode/contracts";
import { availabilityContextOf, computeAvailability } from "./projection-state.js";
import {
  ROW_ACTIONS_UNCHANGED,
  nextRowActions,
  TURN_HEADER_ACTION_GROUPS,
  USER_INPUT_ACTION_GROUPS,
  ASSISTANT_TEXT_ACTION_GROUPS,
} from "./projection-row-actions.js";
// ProductProjection —— CLI 权威投影第二 reducer。
// 输入：CLI 事件日志（SessionEvent，权威事实源）；输出：ConversationDelta[]。
// 快照推进复用协议规范 apply（applyConversationDeltas）——投影演进与 delta 流
// 逐字节一致是构造保证，黄金测试再用独立重放交叉验证。
//
// 覆盖：session/turn 生命周期、流式文本/思考、tool call 状态机、
// 权限交互、turn-steer 队列、usage、错误态、迟到终态拒收、
// compact marker、goal 状态机、fork marker。传输外壳（TopicFrame/subscribe）在后续片。
import type { SessionEvent } from "@zcode/contracts";

import { SessionEventType } from "@zcode/contracts";

import { clearSettledOutputPreviews } from "./product-projection-bash-progress.js";

// review 单调性裁决单一来源；projection 只实现“应用策略”（advance/no_current 接受，
// 其余忽略；跨 flow 等 onSessionResumed 清空）。
// （改直连 monotonicity subpath；discovery barrel 的该 re-export
// 会在 packages/ui 的 Desktop 构建链解析失败，App 重启后打不开。）

import type {
  AssistantTextRow,
  ConversationDelta,
  ConversationRow,
} from "@zcode/shared/zcode-protocol-v4";

import {
  applyConversationDeltas,
  applyConversationDeltasMutable,
  createMutableConversationSnapshotAccumulator,
} from "@zcode/shared/zcode-protocol-v4";

import { normalizeConversationEvent } from "./event-normalizer.js";

import { deltaBumpsRevision } from "./projection-state.js";

import type { ProductProjectionContext } from "./projection-context.js";
/** 应用一个权威事件，返回该事件产生的 delta 序列（可能为空）。 */

export function applyEvent(
  this: ProductProjectionContext,
  event: SessionEvent,
): ConversationDelta[] {
  return this.applyEventInternal(event, true);
}

/**
 * 冷恢复批量路径只允许在尚未发布的候选 projection 上使用。begin 后 rows.window
 * 原地推进，避免每个事件复制增长数组；publisher 在完整校验通过前不会 adopt 候选。
 */

export function beginHydrationReplay(this: ProductProjectionContext): void {
  if (this.hydrationAccumulator) throw new Error("hydration replay already active");
  // 冷恢复只能重建展示，历史 spawn 不能重新授予内存执行的停止能力。
  this.liveSubagentStopControlByChildId.clear();
  this.hydrationAccumulator = createMutableConversationSnapshotAccumulator(this.snapshot);
  this.snapshot = this.hydrationAccumulator.snapshot;
  this.rowIndexById = this.hydrationAccumulator.rowIndexById;
}

export function applyHydrationEvent(
  this: ProductProjectionContext,
  event: SessionEvent,
): ConversationDelta[] {
  if (!this.hydrationAccumulator) throw new Error("hydration replay is not active");
  return this.applyEventInternal(event, false);
}

/**
 * 把批量期间延迟的 command actions 收敛到当前快照。actions 是同一 reducer 的派生
 * materialization，不单独递增 revision；触发它变化的结构/guard 事件已经记账。
 */

export function completeHydrationReplay(this: ProductProjectionContext): ConversationDelta[] {
  if (!this.hydrationAccumulator) throw new Error("hydration replay is not active");
  const deltas = this.materializeCommandRowActions([]);
  applyConversationDeltasMutable(this.hydrationAccumulator, deltas);
  this.hydrationAccumulator = null;
  // 批量回放期间 rowIndexById 与 accumulator 共用同一个普通 Map（mutable apply 直接改它）。结束后换成
  // TransactionalMap，保持“hydration 之外共享表始终是 TransactionalMap”（02-projection「原子事件事务」）。
  this.rowIndexById = new TransactionalMap(this.rowIndexById);
  return deltas;
}

export function applyEventInternal(
  this: ProductProjectionContext,
  event: SessionEvent,
  materializeActions: boolean,
): ConversationDelta[] {
  if (event.type === SessionEventType.SubagentSpawned) {
    const childSessionId = this.stringPayload(
      event.payload as Record<string, unknown>,
      "childSessionId",
    );
    // live spawn 已经过 core persist-before-publish 闸门；若它是旧 ghost 的合法 resume，
    // 以新事件恢复资格。hydration 期间 seed 尚未建立排除集合，不会误放历史引用。
    if (childSessionId) this.invalidSubagentChildSessionIds.delete(childSessionId);
  }
  const runtimeTurnId = String(event.turnId ?? this.currentTurnId ?? "turn-unknown");
  const productTurnId =
    event.type === SessionEventType.TurnStarted
      ? undefined
      : (this.productTurnIdByRuntimeTurnId.get(runtimeTurnId) ?? runtimeTurnId);
  // 在归约前取，与 publisher 快路径（ingest）对同一状态判定“是否为已打开流式行的追加”。
  const streamingAppend = materializeActions && this.establishedStreamingAppend(event) !== null;
  const firstNewRowId = this.nextRowId;
  const reduced =
    event.type === SessionEventType.CheckpointCreated ||
    event.type === SessionEventType.WorkspaceFileChangeSummary
      ? this.onFileChanges(event)
      : event.type === SessionEventType.AssistantFeedbackUpdated
        ? this.onAssistantFeedbackUpdated(event)
        : event.type === SessionEventType.HighspeedMetricsUpdated
          ? this.onHighspeedMetricsUpdated(event)
          : event.type === SessionEventType.TurnExecutionModelFallback
            ? this.onTurnExecutionModelFallback(event)
            : (() => {
                const fact = normalizeConversationEvent(event, {
                  productTurnId,
                  openAssistantSegments: this.openAssistantSegments(),
                });
                this.normalizationDiagnostics.push(...fact.diagnostics);
                return this.reduce(fact);
              })();
  // 只有真实输入已接纳才收起上一轮结束明细；保留权威记录和运行项，供目录与冷恢复使用。
  // Goal/Todo 属于会话常驻状态，不随 Activity 的展示阶段变化。
  const hasNewUserInput = reduced.some(
    (delta) =>
      (delta.op === "row.upserted" || delta.op === "row.appended") &&
      delta.row.kind === "userInput" &&
      delta.row.origin === "realUser" &&
      delta.row.rowId >= firstNewRowId,
  );
  if (hasNewUserInput) {
    const runningChildren = new Set(
      this.snapshot.subagents?.running.map((item) => item.childSessionId),
    );
    reduced.push({
      op: "state.updated",
      patch: {
        activitySummaryDismissed: {
          at: this.ms(event),
          workIds: this.snapshot.backgroundWorks
            .filter((work) => work.status !== "running")
            .map((work) => work.workId),
          subagentIds: (this.snapshot.subagents?.childSessionIds ?? []).filter(
            (id) => !runningChildren.has(id),
          ),
          workflowRunIds: [...this.workflowOutcomeByRunId]
            .filter(([, run]) => run.status !== "running" && run.status !== "pending")
            .map(([runId]) => runId),
        },
      },
    });
  }
  // child 生命周期还会修改持久身份校验/停止控制侧表；重复行可无 delta，但合法 spawn
  // 仍须解除 cold seed 的幽灵排除，不能仅按可见行变化判断。
  const rewind = event.payload as {
    scope?: string;
    branchGeneration?: number;
    branchCutAfterMessageId?: string;
    removedMessageIds?: string[];
  };
  const removedMessageIds =
    event.type === SessionEventType.RewindTriggered &&
    (rewind.scope === "conversation" || rewind.scope === "both") &&
    rewind.branchGeneration !== undefined &&
    rewind.branchCutAfterMessageId !== undefined
      ? rewind.removedMessageIds
      : undefined;
  const subagentDeltas =
    removedMessageIds !== undefined ||
    event.type === SessionEventType.SubagentSpawned ||
    event.type === SessionEventType.SubagentStopped ||
    this.shouldMaterializeSubagentProjection(reduced)
      ? this.materializeSubagentProjection(reduced, removedMessageIds)
      : [];
  // 接纳先于 TurnStarted；只在同一归约事务已有执行/队列事实或明确失败时移除，
  // 不能在 ACK 后补 pending，否则快速完成会留下永久幽灵条目。
  const payload = event.payload as {
    inputId?: string;
    sourceCommandId?: string;
    intent?: { sourceCommandId?: string };
  };
  const pendingCommandId =
    payload.inputId ?? payload.sourceCommandId ?? payload.intent?.sourceCommandId;
  const resolvesPending =
    event.type === SessionEventType.TurnStarted ||
    event.type === SessionEventType.TurnSteerQueued ||
    event.type === SessionEventType.TurnError ||
    event.type === SessionEventType.TurnComplete ||
    event.type === SessionEventType.CompactStarted ||
    event.type === SessionEventType.CompactCompleted ||
    event.type === SessionEventType.CompactFailed;
  const pendingCommands =
    resolvesPending && pendingCommandId
      ? this.snapshot.pendingCommands.filter((command) => command.commandId !== pendingCommandId)
      : this.snapshot.pendingCommands;
  const pendingDeltas: ConversationDelta[] =
    pendingCommands.length !== this.snapshot.pendingCommands.length
      ? [{ op: "state.updated", patch: { pendingCommands } }]
      : [];
  const reducedWithSubagents = [...reduced, ...subagentDeltas, ...pendingDeltas];
  // row、命令 target 与 actions 必须属于同一个 materialization transaction。
  // 旧实现只维护 side-map/最新行判断，UI action 由别处推断，cold/tool-only/failed
  // 轮会出现“入口可见但 target 不可解析”，新目标出现后旧入口也不会撤销。
  const deltas =
    materializeActions &&
    this.shouldMaterializeCommandRowActions(streamingAppend, reducedWithSubagents)
      ? [...reducedWithSubagents, ...this.materializeCommandRowActions(reducedWithSubagents)]
      : reducedWithSubagents;
  // 最近记录属于完整会话投影；前端尾部窗口和虚拟行卸载不能改变它。
  let latest = this.snapshot.latestFileChanges ?? null;
  if (deltas.some((delta) => delta.op === "row.removed")) {
    latest =
      applyConversationDeltas(this.snapshot, deltas).rows.window.findLast(
        (row): row is TurnHeaderRow =>
          row.kind === "turnHeader" && (row.fileChanges?.files ?? 0) > 0,
      ) ?? null;
  } else {
    for (const delta of deltas) {
      if (
        (delta.op === "row.upserted" || delta.op === "row.appended") &&
        delta.row.kind === "turnHeader" &&
        (delta.row.fileChanges?.files ?? 0) > 0 &&
        (!latest || delta.row.rowId >= latest.rowId)
      )
        latest = delta.row;
    }
  }
  if (latest !== (this.snapshot.latestFileChanges ?? null)) {
    deltas.push({ op: "state.updated", patch: { latestFileChanges: latest } });
  }
  // 发送空轮不能清头像；只有真实新活动/恢复开始，才把输入边界升级为头像边界。
  // 从同一事务的投影 delta 识别启动，重放和双端无需另存 UI 轮次状态。
  // BackgroundTask* 仅在内存，冷恢复需读取持久化工具启动；不能把排队/待审批算作启动。
  const startsBackgroundBash = deltas.some(
    (delta) =>
      (delta.op === "row.upserted" || delta.op === "row.appended") &&
      delta.row.kind === "toolCall" &&
      delta.row.toolName === "Bash" &&
      delta.row.status === "running" &&
      typeof delta.row.input === "object" &&
      delta.row.input !== null &&
      "run_in_background" in delta.row.input &&
      delta.row.input.run_in_background === true,
  );
  // SubagentSpawned 仅在内存；成功恢复回执持久化，冷重放据此还原批次。
  // 只认工具固定回执，不把 queued/steered、待审批或失败误判为恢复启动。
  const resumedChildren = deltas.flatMap((delta) => {
    if (
      (delta.op !== "row.upserted" && delta.op !== "row.appended") ||
      delta.row.kind !== "toolCall" ||
      delta.row.toolName !== "SendMessage" ||
      delta.row.status !== "success"
    )
      return [];
    const receipt =
      /^Agent "([^"]+)" was stopped \([^)]+\); resumed it in the background with your message\./.exec(
        delta.row.output?.text ?? "",
      );
    return receipt ? [createSessionId(`subagent_${receipt[1]}`)] : [];
  });
  if (
    resumedChildren.length > 0 ||
    startsBackgroundBash ||
    deltas.some(
      (delta) =>
        delta.op === "workflowRun.updated" ||
        (delta.op === "state.updated" && (delta.patch.backgroundWorks || delta.patch.subagents)),
    )
  ) {
    let avatarBoundary = this.snapshot.activitySummaryDismissed;
    let newActivity = startsBackgroundBash || resumedChildren.length > 0;
    const activeChildren = new Set([
      ...(this.snapshot.subagents?.running.map((item) => item.childSessionId) ?? []),
      ...resumedChildren,
    ]);
    const activeRuns = new Set(
      (this.snapshot.workflowRuns?.runs ?? [])
        .filter((run) => run.status === "running" || run.status === "pending")
        .map((run) => run.runId),
    );
    for (const delta of deltas) {
      if (delta.op === "state.updated") {
        if (delta.patch.activitySummaryDismissed)
          avatarBoundary = delta.patch.activitySummaryDismissed;
        if (
          delta.patch.backgroundWorks?.some(
            (work) =>
              work.status === "running" &&
              !this.snapshot.backgroundWorks.some(
                (old) => old.workId === work.workId && old.status === "running",
              ),
          )
        )
          newActivity = true;
        if (delta.patch.subagents) {
          for (const child of delta.patch.subagents.running) {
            if (!activeChildren.has(child.childSessionId)) newActivity = true;
            activeChildren.add(child.childSessionId);
          }
        }
      } else if (
        delta.op === "workflowRun.updated" &&
        (delta.run?.status === "running" || delta.run?.status === "pending")
      ) {
        if (!activeRuns.has(delta.runId)) newActivity = true;
        activeRuns.add(delta.runId);
      }
    }
    if (newActivity && avatarBoundary) {
      const next = {
        ...avatarBoundary,
        subagentIds: avatarBoundary.subagentIds.filter((id) => !activeChildren.has(id)),
        workflowRunIds: avatarBoundary.workflowRunIds.filter((id) => !activeRuns.has(id)),
      };
      if (JSON.stringify(next) !== JSON.stringify(this.snapshot.activityAvatarDismissed)) {
        deltas.push({ op: "state.updated", patch: { activityAvatarDismissed: next } });
      }
    }
  }
  // 旧计数跨批累计；只在新活动推进头像边界时重建，空轮不清除数字。
  const batchBoundary = deltas.findLast(
    (delta) => delta.op === "state.updated" && delta.patch.activityAvatarDismissed,
  );
  if (batchBoundary?.op === "state.updated") {
    this.completedActivityTotal = this.recountCompletedActivities(
      batchBoundary.patch.activityAvatarDismissed,
    );
  }
  // 预览外 child 的结果也会改变完整数，不能用有界预览是否变化决定是否发布。
  // 派生标量读取为常数成本，并与索引一起在当前候选事务中提交或回滚。
  const completedActivityCount = this.countCompletedActivities();
  if (completedActivityCount !== this.snapshot.completedActivityCount) {
    deltas.push({ op: "state.updated", patch: { completedActivityCount } });
  }
  const finalDeltas = this.attachRevision(clearSettledOutputPreviews(deltas));
  if (this.hydrationAccumulator) {
    applyConversationDeltasMutable(this.hydrationAccumulator, finalDeltas);
    this.snapshot.seq = event.sequenceNumber;
  } else {
    const previousRowsLength = this.snapshot.rows.window.length;
    this.snapshot = {
      ...applyConversationDeltas(this.snapshot, finalDeltas),
      seq: event.sequenceNumber,
    };
    this.updateRowIndexAfterImmutableApply(previousRowsLength, finalDeltas);
  }
  this.updateToolIndexesAfterDeltas(finalDeltas);
  return finalDeltas;
}

/**
 * 基于本事件归约后的 prospective rows 原子生成 edit/retry actions。
 * action=true 必须蕴含命令层同 revision 下能解析出持久 message target；最新目标
 * 改变时同时 upsert 旧、新两行，客户端不需要按数组位置补推断。
 */

export function materializeCommandRowActions(
  this: ProductProjectionContext,
  reduced: ConversationDelta[],
): ConversationDelta[] {
  const prospective = applyConversationDeltas(this.snapshot, reduced);
  const rows = prospective.rows.window;
  const availabilityContext = availabilityContextOf(prospective);
  const compactActive = availabilityContext.compacting;
  const completionBlockingActive = availabilityContext.activeWorkCount > 0;
  let latestEditable: ConversationRow | undefined;
  let latestAssistant: AssistantTextRow | undefined;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index]!;
    if (
      !latestEditable &&
      !compactActive &&
      row.kind === "userInput" &&
      row.origin === "realUser"
    ) {
      latestEditable = row;
    }
    if (!latestAssistant && row.kind === "assistantText") {
      latestAssistant = row;
    }
    if (latestEditable && latestAssistant) break;
  }
  // retry 的前置条件不依赖下面的正向扫描。满足时，正向扫描顺带找本轮第一条 realUser 行：
  // 与原来的 rows.find 同一顺序、同一条件，结果相同，省掉一次全窗扫描。
  const retryCandidate =
    !completionBlockingActive &&
    latestAssistant?.state === "complete" &&
    this.messageIdByRowId.has(latestAssistant.rowId)
      ? latestAssistant
      : undefined;
  const retryTurnId = retryCandidate?.turnId;
  // header 只经 turnHeaderRowIdByTurnId 按 rowId 查，原来的全行 Map 只用到这一种行。
  const headerByRowId = new Map<number, TurnHeaderRow>();
  const latestAssistantRowIdByTurn = new Map<string, number>();
  let canonicalUserRow: ConversationRow | undefined;
  for (const row of rows) {
    if (row.kind === "turnHeader") {
      headerByRowId.set(row.rowId, row);
      continue;
    }
    if (row.kind === "userInput") {
      if (
        canonicalUserRow === undefined &&
        row.turnId === retryTurnId &&
        row.origin === "realUser"
      ) {
        canonicalUserRow = row;
      }
      continue;
    }
    if (row.kind !== "assistantText") continue;
    const current = latestAssistantRowIdByTurn.get(row.turnId);
    if (current === undefined || row.rowId > current) {
      latestAssistantRowIdByTurn.set(row.turnId, row.rowId);
    }
  }
  const headerOfTurn = (turnId: string): TurnHeaderRow | undefined => {
    const headerId = this.turnHeaderRowIdByTurnId.get(turnId);
    return headerId === undefined ? undefined : headerByRowId.get(headerId);
  };
  // 旧逻辑只按“最新完整 assistant”挑 retry，background result 的
  // synthetic turn 因此会错误获得入口；若只在 find 条件里过滤 synthetic，又会跳过
  // 最新 background assistant，让更早真实用户轮的 retry 复活。这里必须先锁定全时间线
  // 最新 assistant，再校验同轮 realUser canonical cause，保证普通 retry 不跨轮回退。
  const latestRetryable = (() => {
    if (!retryCandidate) return undefined;
    const header = headerOfTurn(retryCandidate.turnId);
    if (header === undefined || header.state === "running") return undefined;
    const canonicalUserEntityId = canonicalUserRow
      ? this.entityIdByRowId.get(canonicalUserRow.rowId)
      : undefined;
    if (!canonicalUserEntityId || !this.editTargetByEntityId.has(canonicalUserEntityId)) {
      return undefined;
    }
    return retryCandidate;
  })();
  const latestEditableEntityId =
    latestEditable === undefined ? null : (this.entityIdByRowId.get(latestEditable.rowId) ?? null);
  // edit action 与命令 resolver 必须共用 canonical target authority。过去 drain 分支只
  // 登记 messageId，UI 因而显示 Edit，但提交必被 resolver 以 actionUnavailable 拒绝。
  const latestEditableRowId =
    latestEditable &&
    latestEditableEntityId &&
    this.messageIdByRowId.has(latestEditable.rowId) &&
    this.editTargetByEntityId.has(latestEditableEntityId)
      ? latestEditable.rowId
      : null;
  // entity target 历史表会保留旧记录；仅撤销 row action 不足以阻止
  // entityId 直查绕过 latest-only 语义。当前可编辑 authority 与 actions 在同一次
  // materialization 中更新，resolver 不再遍历 rows，也不把 rowId 当 canonical key。
  this.currentEditableEntityId = latestEditableRowId === null ? null : latestEditableEntityId;
  const latestRetryableRowId = latestRetryable?.rowId ?? null;
  const deltas: ConversationDelta[] = [];

  for (const row of rows) {
    let nextActions: RowActions | undefined | typeof ROW_ACTIONS_UNCHANGED;
    if (row.kind === "turnHeader") {
      nextActions = nextRowActions(
        row.actions,
        TURN_HEADER_ACTION_GROUPS,
        row.state !== "running" && row.fileChanges?.state === "active",
      );
    } else if (row.kind === "userInput") {
      nextActions = nextRowActions(
        row.actions,
        USER_INPUT_ACTION_GROUPS,
        row.rowId === latestEditableRowId,
      );
    } else if (row.kind === "assistantText") {
      const header = headerOfTurn(row.turnId);
      const canFork =
        row.state === "complete" &&
        header?.state === "completedSuccess" &&
        latestAssistantRowIdByTurn.get(row.turnId) === row.rowId &&
        this.messageIdByRowId.has(row.rowId);
      nextActions = nextRowActions(
        row.actions,
        ASSISTANT_TEXT_ACTION_GROUPS,
        row.rowId === latestRetryableRowId,
        canFork,
      );
    } else {
      continue;
    }
    if (nextActions === ROW_ACTIONS_UNCHANGED) continue;
    const nextRow: ConversationRow = { ...row, actions: nextActions };
    if (!nextActions) delete nextRow.actions;
    deltas.push({ op: "row.upserted", row: nextRow });
  }
  const availability = computeAvailability(availabilityContext);
  if (JSON.stringify(availability) !== JSON.stringify(prospective.availability)) {
    deltas.push({ op: "state.updated", patch: { availability } });
  }
  return deltas;
}

// revision 递进：本事件含任一结构性 delta → revision +1，
// 且携带规则要求 deltas 中必含 state.updated.revision。

export function attachRevision(
  this: ProductProjectionContext,
  deltas: ConversationDelta[],
): ConversationDelta[] {
  if (!deltas.some(deltaBumpsRevision)) return deltas;
  const revision = this.snapshot.revision + 1;
  const last = deltas[deltas.length - 1];
  if (last?.op === "state.updated") {
    return [...deltas.slice(0, -1), { op: "state.updated", patch: { ...last.patch, revision } }];
  }
  return [...deltas, { op: "state.updated", patch: { revision } }];
}

import type { ConversationSnapshot } from "@zcode/shared/zcode-protocol-v4";
export function applyEventAtomically(
  this: ProductProjectionContext,
  event: SessionEvent,
  accept: (snapshot: ConversationSnapshot, deltas: readonly ConversationDelta[]) => boolean,
): ConversationDelta[] | null {
  const transactions: TransactionalMap<unknown, unknown>[] = [];
  let accepted = false;
  let failure: { error: unknown } | null = null;
  try {
    const candidate = this.cloneProjection(transactions);
    const deltas = candidate.applyEvent(event);
    if (!accept(candidate.snapshot, deltas)) return null;
    this.adoptProjection(candidate);
    accepted = true;
    return deltas;
  } catch (error) {
    failure = { error };
    throw error;
  } finally {
    settleTransactions(transactions, accepted, failure);
  }
}

export function onFileChanges(
  this: ProductProjectionContext,
  event: SessionEvent,
): ConversationDelta[] {
  if (String(event.sessionId) !== this.snapshot.sessionId) return [];
  const checkpoint =
    event.type === SessionEventType.CheckpointCreated
      ? parseCheckpointCreatedPayload(event.payload)
      : undefined;
  const summary = checkpoint
    ? checkpoint.fileChanges
    : turnFileChangeSummarySchema.parse(event.payload);
  if (!summary || summary.files === 0) return [];
  const messageId = checkpoint
    ? String(checkpoint.targetMessageId ?? checkpoint.messageId)
    : (summary as { messageId?: string }).messageId;
  if (!messageId) return [];
  // 按稳定消息归属，不能把迟到 checkpoint 归到当前 runtime 的新 queue 轮。
  const target = [...this.messageIdByRowId].find(([, id]) => id === messageId);
  const turnId = target ? this.findRow(target[0])?.turnId : undefined;
  const rowId = turnId ? this.turnHeaderRowIdByTurnId.get(turnId) : undefined;
  const row = rowId === undefined ? undefined : this.findRow(rowId);
  if (row?.kind !== "turnHeader") return [];
  if ((row.fileChanges?.version ?? 0) >= (summary.version ?? 0)) return [];
  return [
    {
      op: "row.upserted",
      // 收尾可能晚于 Stop/TurnError，不重开结束行，也不清除已撤销状态。
      row: {
        ...row,
        fileChanges: {
          files: summary.files,
          additions: summary.additions,
          deletions: summary.deletions,
          version: summary.version,
          ...(summary.discontinuous ? { discontinuous: true } : {}),
          state: row.fileChanges?.state ?? "active",
        },
      },
    },
  ];
}

/**
 * live 事件的 actions 物化准入（docs/v4-refactor/02-projection.md「命令 actions 的物化时机」）。
 *
 * 性能问题根因：每个 token 都整窗物化 actions（建全行 Map、倒序扫描、逐行 JSON 比较），长会话
 * 流式输出时 CLI 每个事件的成本随历史线性增长（8000 行时每个事件超过 1ms）。
 *
 * 物化读取：prospective 行的种类、状态、轮次、userInput.origin、rowId 顺序与现有 actions，
 * turnHeader 的 fileChanges.state，control 的 phase 与 activeWorks，goal.status、queue 与
 * pendingInteractions，以及 messageIdByRowId / entityIdByRowId / editTargetByEntityId /
 * turnHeaderRowIdByTurnId 侧表；输出行 actions、availability 并写 currentEditableEntityId。
 * row.delta 只追加文本字段，流式追加路径也不写这些侧表，所以当本事件归约结果全是 row.delta
 * （或为空）时，物化结果必为空、可编辑目标不变。
 * 流式追加也可能附带其他增量（清除 apiRetry 的 state.updated、subagent 增量），这时照常物化。
 *
 * 前提：事件到达前 actions 已与当前状态一致。其他 live 事件都会物化，cold batch 结束时收敛一次；
 * 新增只产生 row.delta 却改写上述输入的 reducer，或在事件之外改写这些输入的写入方，必须自己物化。
 */
export function shouldMaterializeCommandRowActions(
  this: ProductProjectionContext,
  streamingAppend: boolean,
  reduced: readonly ConversationDelta[],
): boolean {
  return !streamingAppend || reduced.some((delta) => delta.op !== "row.delta");
}
