import { type CommandEnvelope, type ConversationSnapshot } from "@zcode/shared/zcode-protocol-v4";
import { localTtftNow } from "@zcode/shared/zcode-protocol-v4";

// V4 conversation 网关（host 通道层 CLI 侧）。
// 职责：per-session ConversationTopicPublisher 注册表 + flushWindowMs 定时调度
// + v4/command → CommandInbox → 宿主 executor 的收口。
//
// 分层纪律：
// - 本类不做网络 IO：物理帧经 host.emitWireFrame 交给宿主（stdio notification / 测试收集器）。
// - 命令副作用不在本类实现：inbox 裁决通过后经 host.executeCommand 调宿主操作
//   未实现的命令通过结构化错误返回。
// - flush 定时器是唯一的时间源，publisher 本身保持纯推进（边界不变）。

import type {
  CommandAck,
  CommandsQueryResult,
  ConversationInputIntent,
} from "@zcode/shared/zcode-protocol-v4";

import {
  PROTOCOL_V4_LIMITS,
  commandsQueryParamsSchema,
  commandsQueryResultSchema,
  parseCommandEnvelope,
} from "@zcode/shared/zcode-protocol-v4";

import { ConversationTopicPublisher } from "./conversation-topic-publisher.js";

import { V4CommandNoopError, V4CommandNotImplementedError } from "./gateway-support.js";

import type { ConversationV4GatewayMethodsContext } from "./gateway-context.js";
/**
 * v4/command：inbox 六态裁决；accepted 时执行副作用并把终态随响应返回。
 *
 * 这里曾经"立即回初始 ACK、后台 settle"，
 * 导致 createSession/forkAssistant 的调用方拿不到 result.sessionId（settle 只回填
 * 幂等表，只有同 commandId 重试才能读到）——违反
 * 「accepted 即时带 result」。命令副作用本身是快返回的（sendPrompt 后台起 turn），
 * await 不会把 RPC 挂到整个 turn 结束，所以同步等待终态。
 * settle 仍然固化结果供 duplicate 重放。
 */

export async function handleCommand(
  this: ConversationV4GatewayMethodsContext,
  rawParams: unknown,
): Promise<CommandAck> {
  let ttftCapacityRejected = false;
  const ttftCommand =
    typeof rawParams === "object" && rawParams !== null && "ttft" in rawParams
      ? parseCommandEnvelope(rawParams)
      : undefined;
  if (ttftCommand?.ok && ttftCommand.envelope.ttft) {
    const sessionId = ttftCommand.envelope.sessionId;
    const control = sessionId ? this.publishers.get(sessionId)?.getSnapshot().control : undefined;
    ttftCapacityRejected = !this.localTtft.receive(ttftCommand.envelope, control?.canStop === true);
  }
  // READY 只存在于冷恢复窗口；正常命令直接进入 inbox，避免重复解析信封。
  if (this.readyFlights.size > 0) {
    const parsed = parseCommandEnvelope(rawParams);
    const sessionId = parsed.ok ? parsed.envelope.sessionId : null;
    const ready = sessionId === null ? undefined : this.readyFlights.get(sessionId);
    if (ready && sessionId !== null && !this.historyOpenings.has(sessionId)) await ready;
  }

  const outcome = await this.inbox.handle(rawParams);
  if (outcome.kind === "ack")
    return {
      ...outcome.ack,
      ...(ttftCapacityRejected ? { ttftExcluded: "capacity" as const } : {}),
    };
  this.localTtft.admitted(outcome.envelope.commandId);
  let durableInputIntent: ConversationInputIntent | null = null;
  let settledAck: CommandAck | null = null;
  type CommandFinal = Parameters<typeof outcome.settle>[0];
  const reportError = (scope: string, error: unknown): void => {
    try {
      this.host.onError?.(scope, error);
    } catch {
      // 错误观察器不能反向破坏 command final 与 session FIFO 的收口。
    }
  };
  const settleOnce = (final: CommandFinal): CommandAck => {
    if (settledAck) return settledAck;
    const ack = {
      ...outcome.ack,
      ...final,
      ...(ttftCapacityRejected ? { ttftExcluded: "capacity" as const } : {}),
    };
    outcome.settle(final);
    settledAck = ack;
    return ack;
  };
  const cancelDurableInput = async (reason: string): Promise<void> => {
    if (!durableInputIntent) return;
    try {
      await this.host.cancelCommandInput?.(outcome.envelope, outcome.queueItemId, reason);
    } catch (cancelError) {
      // 原命令 ACK 必须保留真实执行结果；ledger cancel 失败单独告警，不能覆盖原错误。
      reportError("v4.command.input.cancel", cancelError);
    }
  };
  const releaseDurableInput = (
    final: Pick<CommandAck, "status" | "reasonCode" | "message" | "result">,
  ) => {
    if (!durableInputIntent || outcome.envelope.sessionId === null) return;
    try {
      this.inbox.releaseLiveInput(
        {
          sessionId: outcome.envelope.sessionId,
          commandId: durableInputIntent.sourceCommandId,
        },
        { ...outcome.ack, ...final },
      );
    } catch (releaseError) {
      reportError("v4.command.input.release", releaseError);
    }
  };
  try {
    const admission = {
      admissionSeq: outcome.admissionSeq,
      admittedAt: outcome.admittedAt,
      queueItemId: outcome.queueItemId,
    };
    const admissionPublisher =
      outcome.envelope.type === "createSession"
        ? new ConversationTopicPublisher(`pending-${outcome.envelope.commandId}`, "admission", {
            now: this.now,
          })
        : outcome.envelope.sessionId === null
          ? null
          : this.ensurePublisher(outcome.envelope.sessionId);
    const admissionProjectionBytes = admissionPublisher?.measureInputAdmissionProjectionBytes(
      outcome.envelope,
      admission,
    );
    if (
      admissionProjectionBytes !== null &&
      admissionProjectionBytes !== undefined &&
      admissionProjectionBytes > PROTOCOL_V4_LIMITS.logicalFrameAssemblyMaxBytes
    ) {
      return settleOnce({
        status: "failed",
        reasonCode: "proto.payloadTooLarge",
        message: `conversation projection would exceed ${PROTOCOL_V4_LIMITS.logicalFrameAssemblyMaxBytes} bytes`,
      });
    }
    durableInputIntent = (await this.host.admitCommandInput?.(outcome.envelope, admission)) ?? null;
    if (durableInputIntent && outcome.envelope.sessionId !== null) {
      this.inbox.pinLiveInput(outcome.envelope.sessionId, durableInputIntent);
    }
    const result = await this.host.executeCommand(outcome.envelope, admission);
    // Bug 根因：首输入标题先于 deferred 提升发出，列表会过滤它；ACK 后若初始化/Hook
    // 尚未结束便没有下一事件。沿用成功执行边界补发当前摘要，不等待 TurnStarted。
    const admittedSessionId =
      result?.type === "createSession" ? result.sessionId : outcome.envelope.sessionId;
    if (admittedSessionId) this.publishCurrentSummaryToIndex(admittedSessionId);
    // 新建/侧聊命令采用结果会话的开关，避免把父会话或当前 App 设置误记到新会话。
    const telemetrySessionId =
      result?.type === "createSession" || result?.type === "createSelectionSideSession"
        ? result.sessionId
        : outcome.envelope.sessionId;
    const memoryEnabled = telemetrySessionId
      ? this.host.getSessionMemoryEnabled?.(telemetrySessionId)
      : undefined;
    const final = {
      status: "accepted" as const,
      ...(result ? { result } : {}),
      ...(memoryEnabled !== undefined ? { memoryEnabled } : {}),
    };
    return settleOnce(final);
  } catch (error) {
    // noop 不是失败（同值切换收口）：不进 onError，noop ACK 返回。
    if (error instanceof V4CommandNoopError) {
      await cancelDurableInput(error.reasonCode);
      const final = {
        status: "noop" as const,
        reasonCode: error.reasonCode,
      };
      releaseDurableInput(final);
      return settleOnce(final);
    }
    reportError("v4.command.execute", error);
    // 携带 reasonCode 的领域错误（V4PromptRejectedError / heldQueueDispositionRequired 等）
    // 原样上行，客户端才能按 guard 错误码分流；否则归一 executionFailed。
    const domainReasonCode =
      typeof (error as { reasonCode?: unknown } | null)?.reasonCode === "string"
        ? String((error as { reasonCode: string }).reasonCode)
        : null;
    const final = {
      status: "failed" as const,
      reasonCode:
        error instanceof V4CommandNotImplementedError
          ? "fault.command.notImplemented"
          : (domainReasonCode ?? "fault.command.executionFailed"),
      message: error instanceof Error ? error.message : String(error),
    };
    await cancelDurableInput(final.reasonCode);
    releaseDurableInput(final);
    return settleOnce(final);
  } finally {
    if (!settledAck) {
      // publisher/measure/admission 任一同步异常过去会跳过 settle，
      // 导致相同 command 永久等待、同 session FIFO 也无法继续 admission。
      const final = {
        status: "failed" as const,
        reasonCode: "fault.command.executionFailed",
        message: "command admission terminated before a durable final was recorded",
      };
      releaseDurableInput(final);
      settleOnce(final);
    }
  }
}

/** v4/commands/query：同 key 与 handleCommand 共用 CommandInbox gate。 */

export async function queryCommands(
  this: ConversationV4GatewayMethodsContext,
  rawParams: unknown,
): Promise<CommandsQueryResult> {
  const receivedAt = localTtftNow();
  const params = commandsQueryParamsSchema.parse(rawParams);
  // 校准是纯时钟探测，不能触发命令账本查询、恢复或 admission gate。
  if (params.clock)
    return {
      results: params.commands.map((key) => ({ key, result: "unknown" as const })),
      clock: { instanceId: this.localTtft.instanceId, receivedAt, sentAt: localTtftNow() },
    };
  await Promise.all(
    params.commands.map((key) => {
      const ready = key.sessionId === null ? undefined : this.readyFlights.get(key.sessionId);
      return ready;
    }),
  );
  const results = await this.inbox.query(params.commands);
  return commandsQueryResultSchema.parse({
    results: results.map((item) => {
      const turn = this.commandTurn(item.key);
      return turn ? { ...item, turn } : item;
    }),
  });
}

/** durable session_input 已提交后、Core 启动前发布；仍由原 owner 控制生命周期。 */
export function admitPendingInput(
  this: ConversationV4GatewayMethodsContext,
  sessionId: string,
  envelope: CommandEnvelope,
  admittedAt: number,
): void {
  const publisher = this.ensurePublisher(sessionId);
  const snapshot = publisher.getSnapshot();
  if (
    snapshot.pendingCommands.some((command) => command.commandId === envelope.commandId) ||
    snapshot.queue.items.some((item) => item.sourceCommandId === envelope.commandId)
  )
    return;
  this.updatePendingInputs(sessionId, publisher, [
    ...snapshot.pendingCommands,
    {
      commandId: envelope.commandId,
      clientId: envelope.clientId,
      type: envelope.type,
      state: "accepted",
      at: admittedAt,
    },
  ]);
}

export function cancelPendingInput(
  this: ConversationV4GatewayMethodsContext,
  sessionId: string,
  commandId: string,
): void {
  const publisher = this.publishers.get(sessionId);
  if (!publisher) return;
  const pending = publisher.getSnapshot().pendingCommands;
  const remaining = pending.filter((command) => command.commandId !== commandId);
  if (remaining.length !== pending.length)
    this.updatePendingInputs(sessionId, publisher, remaining);
}

export function updatePendingInputs(
  this: ConversationV4GatewayMethodsContext,
  sessionId: string,
  publisher: ConversationTopicPublisher,
  pending: ConversationSnapshot["pendingCommands"],
): void {
  publisher.setPendingCommands(pending);
  const sequence = this.getOrCreateRawSequenceState(sessionId);
  sequence.lastTransportSeq = publisher.getSnapshot().seq;
  sequence.offset = sequence.lastTransportSeq - sequence.sourceEventSeq;
  for (const [routeKey, state] of this.flushStates) {
    if (state.sessionId === sessionId) this.scheduleFlush(routeKey, state, publisher);
  }
}

/** The host has durably recorded a timeline-only command's completion. */
export function settleTimelineCommand(
  this: ConversationV4GatewayMethodsContext,
  sessionId: string,
  commandId: string,
): void {
  this.inbox.releaseLiveInput({ sessionId, commandId });
}
