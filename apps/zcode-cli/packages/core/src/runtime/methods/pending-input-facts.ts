import {
  CoreErrorType,
  createCoreError,
  type PendingTurnInput,
  type QueryId,
  type TraceContext,
  type TurnSteerInput,
  type TurnId,
} from "../deps.js";
import type { ActiveTurnKind, ActiveTurnSteeringState } from "../types.js";
import type { AgentRuntimeInternal } from "../internal.js";
export function hasSteerInput(
  request: Pick<TurnSteerInput, "attachments" | "input" | "intent">,
): boolean {
  return (
    request.input.trim().length > 0 ||
    Boolean(request.attachments?.length) ||
    Boolean(request.intent?.conversationQuotes?.length)
  );
}

export function createPendingInputId(this: AgentRuntimeInternal, turnId: TurnId): string {
  this.pendingInputSequence += 1;
  return `pending_${turnId}_${this.pendingInputSequence}`;
}

export function createTurnInProgressError(
  kind: ActiveTurnKind,
  activeTurnId: TurnId,
  nextTurnId: TurnId,
): Error {
  return createCoreError(
    CoreErrorType.TurnInProgress,
    `Cannot start ${kind} turn while another turn is active`,
    {
      context: {
        activeTurnId,
        nextTurnId,
      },
      recoverable: true,
    },
  );
}

export function hasPendingInput(
  this: AgentRuntimeInternal,
  activeTurn: ActiveTurnSteeringState,
): boolean {
  return this.activeTurn === activeTurn && activeTurn.pendingInputs.length > 0;
}

export function pendingInputDelivery(
  pendingInput: PendingTurnInput | undefined,
): "guide" | "queue" {
  const delivery = pendingInput?.delivery ?? pendingInput?.intent?.admittedDelivery;
  return delivery === "guide" ? "guide" : "queue";
}

export function firstInlineGuideIndex(activeTurn: ActiveTurnSteeringState): number {
  // pendingInputs 同时承载 future queue 与 current-turn guide，只检查
  // 数组队首，导致先入队的普通消息把后续显式 guide 永久挡住。delivery 才是消费车道；
  // 这里只在 guide 子序列内保持 admission FIFO，普通 queue 留在原位等待外层提升。
  return activeTurn.pendingInputs.findIndex(isInlineGuide);
}

export function hasInlineGuidePendingInput(
  this: AgentRuntimeInternal,
  activeTurn: ActiveTurnSteeringState,
): boolean {
  const guideIndex = firstInlineGuideIndex(activeTurn);
  const pendingInput = guideIndex >= 0 ? activeTurn.pendingInputs[guideIndex] : undefined;
  return (
    this.activeTurn === activeTurn &&
    !this.permissionFullAccessPending &&
    !this.queueExternalDrainActive &&
    !this.pendingInputReservations.has(pendingInput?.id ?? "") &&
    pendingInput?.commandKind !== "sendGoalCommand" &&
    pendingInput?.commandKind !== "compact" &&
    pendingInputDelivery(pendingInput) === "guide"
  );
}

export async function pendingInputTargetTurnId(
  runtime: AgentRuntimeInternal,
  pendingInputId: string,
): Promise<TurnId | undefined> {
  const active = runtime.activeTurn?.pendingInputs.find((item) => item.id === pendingInputId);
  if (active) return active.turnId;
  const projection = await runtime.rebuildProjection();
  return projection.pendingSteerInputs.find((item) => item.pendingInputId === pendingInputId)
    ?.targetTurnId;
}

export function isInlineGuide(pendingInput: PendingTurnInput): boolean {
  return (
    pendingInput.commandKind !== "sendGoalCommand" &&
    pendingInput.commandKind !== "compact" &&
    pendingInputDelivery(pendingInput) === "guide"
  );
}

/**
 * 用户亲手 steer 进来的输入（App、远控、bot 都标 `user_steer`）。协调者、信箱、工具跟进也走 steer，
 * 它们不算。入队时和取出时共用这一个判据；取出后写进历史的 metadata 在带附件或 source 时不留标记，
 * 所以不能从历史反推。
 */
export function isUserSteer(input: Pick<PendingTurnInput, "inputPresentation">): boolean {
  return input.inputPresentation === "user_steer";
}

export function withQueryId(
  traceContext: TraceContext,
  queryId: QueryId | undefined,
): TraceContext {
  return queryId ? { ...traceContext, queryId } : traceContext;
}
