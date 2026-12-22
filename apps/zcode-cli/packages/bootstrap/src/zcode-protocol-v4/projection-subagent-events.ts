import { sameChildIds, boundEndedSubagentPreviews } from "./projection-subagent-previews.js";
import {
  type PendingInteraction,
  type BackgroundWorkSummary,
} from "@zcode/shared/zcode-protocol-v4";
// ProductProjection —— CLI 权威投影第二 reducer。
// 输入：CLI 事件日志（SessionEvent，权威事实源）；输出：ConversationDelta[]。
// 快照推进复用协议规范 apply（applyConversationDeltas）——投影演进与 delta 流
// 逐字节一致是构造保证，黄金测试再用独立重放交叉验证。
//
// 覆盖：session/turn 生命周期、流式文本/思考、tool call 状态机、
// 权限交互、turn-steer 队列、usage、错误态、迟到终态拒收、
// compact marker、goal 状态机、fork marker。传输外壳（TopicFrame/subscribe）在后续片。
import type { SessionEvent } from "@zcode/contracts";

// review 单调性裁决单一来源；projection 只实现“应用策略”（advance/no_current 接受，
// 其余忽略；跨 flow 等 onSessionResumed 清空）。
// （改直连 monotonicity subpath；discovery barrel 的该 re-export
// 会在 packages/ui 的 Desktop 构建链解析失败，App 重启后打不开。）

import type {
  ConversationDelta,
  ConversationRow,
  RunningSubagentSummary,
  SubagentProjectionState,
  SubagentRow,
} from "@zcode/shared/zcode-protocol-v4";

import type { ProductProjectionContext } from "./projection-context.js";
/**
 * Subagent row 与摘要投影在同一个 event transaction 内 materialize。
 * 旧 UI 在 spawn 后另查 session/subagents；7 个并发 child 中查询若恰好落在
 * 最后一个 session 持久化前，就会永久缓存 6，直到切换 Session 才重查。现在 renderer
 * 只消费这里随 row 一起提交的完整态，不再存在事件/查询双时钟。
 */

export function shouldMaterializeSubagentProjection(
  this: ProductProjectionContext,
  reduced: readonly ConversationDelta[],
): boolean {
  // Bug 原因：仅 batch 按真实输入筛选，live 文本/工具流也反复物化全部 child 历史。
  // 三条路径共用同一依赖判定；无关行和 Workflow 进度不改变 child 行或执行/权限状态。
  let backgroundWorks = this.snapshot.backgroundWorks;
  let pendingInteractions = this.snapshot.pendingInteractions;
  for (const delta of reduced) {
    switch (delta.op) {
      case "row.appended":
      case "row.upserted":
        if (delta.row.kind === "subagent" || this.findRow(delta.row.rowId)?.kind === "subagent") {
          return true;
        }
        break;
      case "row.delta":
        if (this.findRow(delta.rowId)?.kind === "subagent") return true;
        break;
      case "row.removed":
        // 后缀删除可能同时移除 subagent row；不为判定再预扫描一次 rows。
        return true;
      case "state.updated":
        if (delta.patch.pendingInteractions !== undefined)
          pendingInteractions = delta.patch.pendingInteractions;
        if (delta.patch.backgroundWorks !== undefined)
          backgroundWorks = delta.patch.backgroundWorks;
        break;
      case "pluginUi.resourceUpdated":
      case "pluginUi.resourceListChanged":
      case "pluginUi.instanceClosed":
      case "pluginUi.appToolCall":
      // 非行 op：只动 workflowRuns 状态键，与 subagent 行投影的输入没有交集。
      case "workflowRun.updated":
      case "workflowRun.removed":
        break;
      default: {
        const exhaustiveDelta: never = delta;
        return exhaustiveDelta;
      }
    }
  }
  // 普通审批不改变 child 等待状态；不能因为主代理审批扫描完整历史索引。
  if (pendingInteractions !== this.snapshot.pendingInteractions) {
    const before = this.waitingSubagentChildIds(this.snapshot.pendingInteractions);
    const after = this.waitingSubagentChildIds(pendingInteractions);
    if (before.size !== after.size || [...before].some((id) => !after.has(id))) return true;
  }
  if (backgroundWorks === this.snapshot.backgroundWorks) return false;
  // Bash 也更新后台列表，但 child 摘要只依赖受阻与 parked 的身份集合；列表变化不等于依赖变化。
  // parked（07-subagent.md「子代理自己的后台工作」）只改后台列表，不比较它，等待后台任务的显示就不会更新。
  return (
    !sameChildIds(
      this.blockedSubagentChildIds(this.snapshot.backgroundWorks),
      this.blockedSubagentChildIds(backgroundWorks),
    ) ||
    !sameChildIds(
      this.parkedSubagentChildIds(this.snapshot.backgroundWorks),
      this.parkedSubagentChildIds(backgroundWorks),
    )
  );
}

export function materializeSubagentProjection(
  this: ProductProjectionContext,
  reduced: readonly ConversationDelta[],
  removedMessageIds?: readonly string[],
): ConversationDelta[] {
  let previous: SubagentProjectionState = this.snapshot.subagents ?? {
    revision: 0,
    childSessionIds: [],
    running: [],
    endedTotal: 0,
  };
  // 读取本事务的权威子会话状态。
  for (const delta of reduced) {
    if (delta.op !== "state.updated") continue;
    if (delta.patch.subagents !== undefined) previous = delta.patch.subagents;
  }
  const previousRunningById = new Map(previous.running.map((item) => [item.childSessionId, item]));
  // 按身份索引上一版摘要，避免每个 child 都扫描 ended 列表。
  const previousEndedById = new Map(
    (previous.ended ?? []).map((item) => [item.childSessionId, item]),
  );
  const latestRowByChildId = new Map<string, SubagentRow>();
  const collectSubagentRow = (row: SubagentRow | null): void => {
    if (row?.childSessionId && !this.invalidSubagentChildSessionIds.has(row.childSessionId)) {
      latestRowByChildId.set(row.childSessionId, row);
    }
  };
  // 性能问题根因：旧实现先复制完整 rows 数组，再扫描所有普通 conversation rows。
  // subagentRowIdByAgentId 已是 reducer 查找用的派生索引；这里按 rowId 去重，并通过
  // rowIndexById 恢复当前时间线顺序；row.removed 应用后会清理已失效的 alias。
  const currentRowIds = new Set(this.subagentRowIdByAgentId.values());
  for (const delta of reduced) {
    if (delta.op === "row.upserted") {
      if (delta.row.kind === "subagent" || this.findRow(delta.row.rowId)?.kind === "subagent") {
        currentRowIds.add(delta.row.rowId);
      }
    } else if (delta.op === "row.delta" && this.findRow(delta.rowId)?.kind === "subagent") {
      currentRowIds.add(delta.rowId);
    }
  }
  const currentRows: Array<{ rowIndex: number; row: ConversationRow }> = [];
  for (const rowId of currentRowIds) {
    const rowIndex = this.rowIndexById.get(rowId);
    const row = rowIndex === undefined ? undefined : this.snapshot.rows.window[rowIndex];
    if (rowIndex !== undefined && row !== undefined) currentRows.push({ rowIndex, row });
  }
  currentRows.sort((left, right) => left.rowIndex - right.rowIndex);
  for (const { row } of currentRows) {
    collectSubagentRow(this.prospectiveSubagentRow(row, reduced, 0));
  }
  for (let index = 0; index < reduced.length; index += 1) {
    const delta = reduced[index]!;
    if (delta.op !== "row.appended") continue;
    collectSubagentRow(this.prospectiveSubagentRow(delta.row, reduced, index + 1));
  }

  let pendingInteractions = this.snapshot.pendingInteractions;
  let backgroundWorks = this.snapshot.backgroundWorks;
  for (const delta of reduced) {
    if (delta.op !== "state.updated") continue;
    if (delta.patch.pendingInteractions !== undefined) {
      pendingInteractions = delta.patch.pendingInteractions;
    }
    if (delta.patch.backgroundWorks !== undefined) {
      backgroundWorks = delta.patch.backgroundWorks;
    }
  }
  const waitingChildIds = this.waitingSubagentChildIds(pendingInteractions);
  const blockedChildIds = this.blockedSubagentChildIds(backgroundWorks);
  const parkedChildIds = this.parkedSubagentChildIds(backgroundWorks);

  // 回退旧逻辑把“无投影行”当成身份已撤销，误删较早的持久化成功项。
  // 只撤销明确移除的行／来源；同一 child 还有保留来源时继续计数。
  const removedFrom = reduced.reduce(
    (from, delta) => (delta.op === "row.removed" ? Math.min(from, delta.fromRowId) : from),
    Infinity,
  );
  const revokedChildIds = new Set(
    removedFrom === Infinity
      ? []
      : this.snapshot.rows.window.flatMap((row) =>
          row.rowId >= removedFrom && row.kind === "subagent" && row.childSessionId
            ? [row.childSessionId]
            : [],
        ),
  );
  const removedMessages = new Set(removedMessageIds);
  if (removedFrom !== Infinity || removedMessageIds !== undefined) {
    for (const [childId, outcome] of this.subagentOutcomeByChildId) {
      if (!outcome.parentMessageIds?.length) continue;
      const remaining = outcome.parentMessageIds.filter((id) => !removedMessages.has(id));
      if (remaining.length !== outcome.parentMessageIds.length) {
        this.subagentOutcomeByChildId.set(childId, { ...outcome, parentMessageIds: remaining });
      }
      if (remaining.length > 0) revokedChildIds.delete(childId);
      else revokedChildIds.add(childId);
    }
  }
  for (const childId of latestRowByChildId.keys()) revokedChildIds.delete(childId);
  const retainedEnded = (previous.ended ?? []).filter(
    (item) =>
      !latestRowByChildId.has(item.childSessionId) &&
      !revokedChildIds.has(item.childSessionId) &&
      !this.invalidSubagentChildSessionIds.has(item.childSessionId),
  );
  const childSessionIds = [
    ...new Set([
      ...latestRowByChildId.keys(),
      ...previous.childSessionIds.filter(
        (id) => !revokedChildIds.has(id) && !this.invalidSubagentChildSessionIds.has(id),
      ),
    ]),
  ];
  for (const childId of this.liveSubagentStopControlByChildId.keys()) {
    if (!latestRowByChildId.has(childId) || latestRowByChildId.get(childId)?.status !== "running") {
      this.liveSubagentStopControlByChildId.delete(childId);
    }
  }
  const running: RunningSubagentSummary[] = [];
  for (const [childSessionId, row] of latestRowByChildId) {
    if (row.status !== "running") continue;
    const previousItem = previousRunningById.get(childSessionId);
    const title = previousItem?.title || row.summaryText.trim() || row.subagentType;
    const status: RunningSubagentSummary["status"] = waitingChildIds.has(childSessionId)
      ? "waiting"
      : blockedChildIds.has(childSessionId)
        ? "blocked"
        : "running";
    running.push({
      childSessionId,
      ...(this.liveSubagentStopControlByChildId.get(childSessionId)
        ? { stopControl: this.liveSubagentStopControlByChildId.get(childSessionId) }
        : {}),
      agentId: row.entityId,
      ...(row.parentToolCallId ? { toolCallId: row.parentToolCallId } : {}),
      subagentType: row.subagentType,
      title,
      status,
      // parked 是可选字段，不是 status 新值：旧桌面拒收不认识的 status，丢掉不认识的字段。
      ...(status === "running" && parkedChildIds.has(childSessionId) ? { parked: true } : {}),
      ...(row.startedAt !== undefined ? { startedAt: row.startedAt } : {}),
    });
  }
  running.sort(
    (left, right) =>
      (right.startedAt ?? 0) - (left.startedAt ?? 0) ||
      right.childSessionId.localeCompare(left.childSessionId),
  );
  const endedTotal = childSessionIds.length - running.length;
  const ended = [...latestRowByChildId.entries()].flatMap(([childSessionId, row]) => {
    if (row.status === "running") return [];
    const prior = previousRunningById.get(childSessionId) ?? previousEndedById.get(childSessionId);
    // 冷恢复的持久化 child 结果可能晚于父会话首次 Agent 行；无关事件不能降级它。
    const priorEnded = previousEndedById.get(childSessionId);
    if (priorEnded && (priorEnded.endedAt ?? 0) > (row.endedAt ?? 0)) return [priorEnded];
    return [
      {
        childSessionId,
        agentId: row.entityId,
        subagentType: row.subagentType,
        title: prior?.title || row.subagentType,
        summary: row.summaryText,
        status: row.status,
        ...(row.startedAt !== undefined ? { startedAt: row.startedAt } : {}),
        ...(row.endedAt !== undefined ? { endedAt: row.endedAt } : {}),
      },
    ];
  });
  const allowedChildIds = new Set(childSessionIds);
  for (const childId of this.subagentOutcomeByChildId.keys()) {
    if (!allowedChildIds.has(childId)) this.setSubagentOutcome(childId, undefined);
  }
  // 恢复只是改变结果，不是移除身份；删除已有键会触发事务 Map 的整表顺序备份。
  // 用非终态点更新撤销成功贡献，真实回退的身份清理仍走上面的删除路径。
  for (const item of running)
    this.setSubagentOutcome(item.childSessionId, { status: "running", endedAt: 0 });
  for (const item of ended) {
    const prior = this.subagentOutcomeByChildId.get(item.childSessionId);
    if (!prior || (item.endedAt ?? 0) >= prior.endedAt) {
      this.setSubagentOutcome(item.childSessionId, {
        status: item.status,
        endedAt: item.endedAt ?? 0,
      });
    }
  }
  const semanticState = {
    childSessionIds,
    running,
    endedTotal,
    ended: boundEndedSubagentPreviews([...ended, ...retainedEnded]),
  };
  const dismissed = this.snapshot.activitySummaryDismissed;
  const resumedIds = new Set(running.map((item) => item.childSessionId));
  const visibilityDeltas: ConversationDelta[] = dismissed?.subagentIds.some((id) =>
    resumedIds.has(id),
  )
    ? [
        {
          op: "state.updated",
          patch: {
            activitySummaryDismissed: {
              ...dismissed,
              subagentIds: dismissed.subagentIds.filter((id) => !resumedIds.has(id)),
            },
          },
        },
      ]
    : [];
  if (
    JSON.stringify(semanticState) ===
    JSON.stringify({
      childSessionIds: previous.childSessionIds,
      running: previous.running,
      endedTotal: previous.endedTotal,
      ended: previous.ended ?? [],
    })
  ) {
    return visibilityDeltas;
  }
  return [
    ...visibilityDeltas,
    {
      op: "state.updated",
      patch: {
        subagents: {
          revision: previous.revision + 1,
          ...semanticState,
        },
      },
    },
  ];
}

export function prospectiveSubagentRow(
  this: ProductProjectionContext,
  row: ConversationRow,
  reduced: readonly ConversationDelta[],
  startIndex: number,
): SubagentRow | null {
  let prospective: ConversationRow | null = row;
  for (let index = startIndex; index < reduced.length && prospective; index += 1) {
    const delta = reduced[index]!;
    switch (delta.op) {
      case "row.appended":
      case "state.updated":
      case "pluginUi.resourceUpdated":
      case "pluginUi.resourceListChanged":
      case "pluginUi.instanceClosed":
      case "pluginUi.appToolCall":
      // 非行 op：改不了这一行的 prospective 形态。
      case "workflowRun.updated":
      case "workflowRun.removed":
        break;
      case "row.upserted":
        if (delta.row.rowId === prospective.rowId) prospective = delta.row;
        break;
      case "row.delta":
        if (
          delta.rowId === prospective.rowId &&
          delta.path === "summaryText" &&
          prospective.kind === "subagent"
        ) {
          prospective = {
            ...prospective,
            summaryText: prospective.summaryText + delta.append,
          };
        }
        break;
      case "row.removed":
        if (prospective.rowId >= delta.fromRowId) prospective = null;
        break;
      default: {
        const exhaustiveDelta: never = delta;
        return exhaustiveDelta;
      }
    }
  }
  return prospective?.kind === "subagent" ? prospective : null;
}

// ── subagent 行镜像──
// schema/UI 已有 subagent row，但旧 reducer 未消费 Subagent* 事件；
// cold hydration 即使合成事件也无法恢复下钻行。这里让 live/cold 共用同一状态机。

export function onSubagentSpawned(
  this: ProductProjectionContext,
  event: SessionEvent,
): ConversationDelta[] {
  const payload = event.payload as Record<string, unknown>;
  const agentId = this.subagentAgentId(payload, event);
  const existing = this.findSubagentLifecycleRow(agentId, payload, event);
  if (existing) this.subagentRowIdByAgentId.set(agentId, existing.rowId);
  const childSessionId = this.stringPayload(payload, "childSessionId");
  const taskId = this.stringPayload(payload, "taskId");
  const executionId = this.stringPayload(payload, "executionId");
  if (childSessionId) {
    if (!this.hydrationAccumulator && taskId && executionId) {
      this.liveSubagentStopControlByChildId.set(childSessionId, { taskId, executionId });
    } else {
      this.liveSubagentStopControlByChildId.delete(childSessionId);
    }
  }
  const parentToolCallId = this.stringPayload(payload, "parentToolCallId");
  const resumedBackgroundWork = this.resumedSubagentBackgroundWorkDelta(
    event,
    payload,
    agentId,
    childSessionId,
  );
  if (
    existing?.status === "running" &&
    (!childSessionId || childSessionId === existing.childSessionId) &&
    (!parentToolCallId || parentToolCallId === existing.parentToolCallId) &&
    (payload.background !== true || existing.backgrounded === true)
  ) {
    return resumedBackgroundWork ? [resumedBackgroundWork] : [];
  }
  if (existing) {
    const row: SubagentRow = {
      ...existing,
      status: "running",
      summaryText:
        this.stringPayload(payload, "description") ??
        this.stringPayload(payload, "prompt") ??
        existing.summaryText,
      // resume 事件携带的是 SendMessage call id，但 parentToolCallId 是 row 的创建锚点；
      // 已存在的锚点不能作为生命周期字段被覆盖，否则 UI 无法再关联原 Agent 行。
      ...(!existing.parentToolCallId && parentToolCallId ? { parentToolCallId } : {}),
      ...(childSessionId ? { childSessionId } : {}),
      ...(payload.background === true ? { backgrounded: true as const } : {}),
      ...(payload.background === true ? { workId: agentId } : {}),
      startedAt: this.ms(event),
    };
    delete row.endedAt;
    return [{ op: "row.upserted", row }, ...(resumedBackgroundWork ? [resumedBackgroundWork] : [])];
  }
  const row: SubagentRow = {
    ...this.rowBase(event, this.turnIdOf(event), agentId),
    kind: "subagent",
    ...(this.stringPayload(payload, "parentToolCallId")
      ? { parentToolCallId: this.stringPayload(payload, "parentToolCallId") }
      : {}),
    subagentType: this.stringPayload(payload, "agentType") ?? "subagent",
    status: "running",
    summaryText:
      this.stringPayload(payload, "description") ??
      this.stringPayload(payload, "summaryText") ??
      this.stringPayload(payload, "prompt") ??
      "",
    ...(this.stringPayload(payload, "childSessionId")
      ? { childSessionId: this.stringPayload(payload, "childSessionId") }
      : {}),
    ...(payload.background === true ? { backgrounded: true as const } : {}),
    ...(payload.background === true ? { workId: agentId } : {}),
    startedAt: this.ms(event),
  };
  this.subagentRowIdByAgentId.set(agentId, row.rowId);
  return [{ op: "row.appended", row }, ...(resumedBackgroundWork ? [resumedBackgroundWork] : [])];
}

export function waitingSubagentChildIds(
  this: ProductProjectionContext,
  interactions: readonly PendingInteraction[],
): Set<string> {
  return new Set(
    interactions.flatMap((interaction) => {
      // hook review 等交互没有 origin，不能将其误判为 child 审批。
      const origin = "origin" in interaction.payload ? interaction.payload.origin : undefined;
      return origin?.kind === "subagent" ? [origin.childSessionId] : [];
    }),
  );
}

export function blockedSubagentChildIds(
  this: ProductProjectionContext,
  works: readonly BackgroundWorkSummary[],
): Set<string> {
  return new Set(
    works.flatMap((work) =>
      work.kind === "subagent" && work.status === "running" && work.blocked && work.childSessionId
        ? [work.childSessionId]
        : [],
    ),
  );
}

// 后台子代理 parked：这一轮已结束，在等它自己的后台工作（07-subagent.md「子代理自己的后台工作」）。
// subagents.running 的 parked 只从 backgroundWorks 推出；live、重新计算的判断和 cold seed 共用这一个判断，调用方
// 只给 status 为 running 的项加 parked（waiting、blocked 不显示 parked）。
export function parkedSubagentChildIds(
  this: ProductProjectionContext,
  works: readonly BackgroundWorkSummary[],
): Set<string> {
  return new Set(
    works.flatMap((work) =>
      work.kind === "subagent" && work.status === "running" && work.parked && work.childSessionId
        ? [work.childSessionId]
        : [],
    ),
  );
}

// Bug 原因：每条原子进度都复制并重数完整历史，长会话成本随历史线性增长。
// 复用事务索引，只按身份贡献变化更新标量；拒绝候选时标量不被采用，索引按原事务回滚。
export function setSubagentOutcome(
  this: ProductProjectionContext,
  childId: string,
  outcome: { status: string; endedAt: number } | undefined,
): void {
  const prior = this.subagentOutcomeByChildId.get(childId);
  // 相关权限/执行状态可能要求重建摘要，但未变的 outcome 不应再创建事务写入。
  if (prior?.status === outcome?.status && prior?.endedAt === outcome?.endedAt) return;
  if (!this.workflowChildSessionIds.has(childId)) {
    this.completedActivityTotal +=
      Number(this.isCurrentSubagentSuccess(childId, outcome)) -
      Number(this.isCurrentSubagentSuccess(childId, prior));
  }
  if (outcome) this.subagentOutcomeByChildId.set(childId, { ...prior, ...outcome });
  else this.subagentOutcomeByChildId.delete(childId);
}
