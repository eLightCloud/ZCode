import {
  telemetryInputOrigin,
  TELEMETRY_INPUT_ORIGIN_ATTRIBUTE,
} from "./input-intent-persistence.js";
import { prepareOffPeakTurn } from "../off-peak/runtime.js";
import {
  createChildTraceContext,
  createQueryId,
  createTurnId,
  TurnMachineImpl,
  type QueryId,
  type SessionEvent,
} from "../deps.js";
import { parseCompactCommand, parseRewindCommand, createTurnAbortScope } from "../helpers/index.js";
import type { ExecuteTurnOptions, ActiveTurnStartReservation } from "../types.js";
import type { AgentRuntimeInternal } from "../internal.js";
export function beginRegularTurnScope(
  this: AgentRuntimeInternal,
  input: string,
  options: ExecuteTurnOptions | undefined,
  startReservation: ActiveTurnStartReservation | undefined,
): RegularTurnScope {
  const offPeakTurn = prepareOffPeakTurn(this, options);
  options = offPeakTurn.options;
  const admittedModelSelection =
    options?.intent?.modelSelection ??
    (options && "executionSelection" in options
      ? options.executionSelection
      : this.getSessionModelSelection());
  // 加速轮期间新输入可以更新 Session 续跑选择；卡过期必须回到本轮启动时的普通模型。
  const highspeedFallbackSelection = options?.modelExecution?.selectionFallback
    ? structuredClone(
        "highspeedFallbackSelection" in options.modelExecution
          ? options.modelExecution.highspeedFallbackSelection
          : this.getSessionModelSelection(),
      )
    : undefined;
  const admittedOutputStyle = this.config.outputStyle;
  const typedText =
    options?.intent?.inputSyntax === "resolved" && options.intent.kind === "sendText";
  const compactInstructions = typedText ? null : parseCompactCommand(input);
  const rewindCommand = typedText ? null : parseRewindCommand(input);
  const turnId = startReservation?.turnId ?? createTurnId();
  const queryId = options?.queryId ?? (options?.inputId as QueryId | undefined) ?? createQueryId();
  const displayInput = options?.displayInput ?? input;
  const inputOrigin = telemetryInputOrigin(options?.intent, options?.traceContext?.attributes);
  const baseTurnTraceContext =
    startReservation?.traceContext ??
    createChildTraceContext(options?.traceContext ?? this.rootTraceContext, {
      queryId,
      sessionId: this.sessionId,
      turnId,
      attributes: {
        turnNumber: this.turnNumber,
      },
    });
  const turnTraceContext = inputOrigin
    ? {
        ...baseTurnTraceContext,
        attributes: {
          ...baseTurnTraceContext.attributes,
          [TELEMETRY_INPUT_ORIGIN_ATTRIBUTE]: inputOrigin,
        },
      }
    : baseTurnTraceContext;
  const traceId = turnTraceContext.traceId;
  const turnStartedAtMs = Date.now();
  const targetRunInputID = options?.inputId ?? String(turnId);
  const events: SessionEvent[] = [];
  const machineState: { turnMachine: TurnMachineImpl } = {
    turnMachine: TurnMachineImpl.create(this.sessionId, this.turnNumber, input, traceId, turnId),
  };
  this.currentTurnFileChanges = new Map();
  if (!startReservation) this.reserveTurnStart(turnId, turnTraceContext, "regular");

  const turnAbortScope = createTurnAbortScope(options?.abortSignal);
  const turnAbortSignal = turnAbortScope.signal;

  return {
    options,
    offPeakTurn,
    highspeedFallbackSelection,
    admittedModelSelection,
    admittedOutputStyle,
    compactInstructions,
    rewindCommand,
    turnId,
    queryId,
    displayInput,
    turnTraceContext,
    traceId,
    turnStartedAtMs,
    targetRunInputID,
    events,
    machineState,
    turnAbortScope,
    turnAbortSignal,
  };
}

interface RegularTurnScope {
  options: ExecuteTurnOptions | undefined;
  offPeakTurn: ReturnType<typeof prepareOffPeakTurn>;
  highspeedFallbackSelection: ReturnType<AgentRuntimeInternal["getSessionModelSelection"]>;
  admittedModelSelection: ReturnType<AgentRuntimeInternal["getSessionModelSelection"]>;
  admittedOutputStyle: AgentRuntimeInternal["config"]["outputStyle"];
  compactInstructions: ReturnType<typeof parseCompactCommand>;
  rewindCommand: ReturnType<typeof parseRewindCommand>;
  turnId: ReturnType<typeof createTurnId>;
  queryId: ReturnType<typeof createQueryId>;
  displayInput: string;
  turnTraceContext: import("../deps.js").TraceContext;
  traceId: import("../deps.js").TraceContext["traceId"];
  turnStartedAtMs: number;
  targetRunInputID: string;
  events: SessionEvent[];
  machineState: { turnMachine: TurnMachineImpl };
  turnAbortScope: ReturnType<typeof createTurnAbortScope>;
  turnAbortSignal: AbortSignal;
}
