import {
  telemetryInputOrigin,
  TELEMETRY_INPUT_ORIGIN_ATTRIBUTE,
} from "./input-intent-persistence.js";
import { traceContextToLogContext } from "../deps.js";
import type { RuntimeCommand } from "../command-queue.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { runActiveTargetContinuationLoop } from "./target-continuation-loop.js";
export async function runPostCommandActiveTargetLoop(
  this: AgentRuntimeInternal,
  command: RuntimeCommand,
  abortSignal: AbortSignal,
): Promise<Awaited<ReturnType<AgentRuntimeInternal["continueActiveTargetLoop"]>> | null> {
  if (command.mode === "prompt" && command.options?.continueActiveTargetAfterTurn === true) {
    const originalTrace = command.options.traceContext ?? command.traceContext;
    const inputOrigin = telemetryInputOrigin(command.options.intent, originalTrace.attributes);
    return await runActiveTargetContinuationLoop.call(this, {
      abortSignal,
      inputId: command.options.inputId,
      traceContext: inputOrigin
        ? {
            ...originalTrace,
            attributes: {
              ...originalTrace.attributes,
              [TELEMETRY_INPUT_ORIGIN_ATTRIBUTE]: inputOrigin,
            },
          }
        : originalTrace,
      trigger: "user-prompt",
      verifyBeforeFirstContinue: true,
    });
  }
  if (command.mode === "task-notification") {
    try {
      return await runActiveTargetContinuationLoop.call(this, {
        abortSignal,
        traceContext: command.traceContext,
        trigger: "task-notification",
        verifyBeforeFirstContinue: true,
      });
    } catch (error) {
      this.logger?.warn("Post-command goal continuation failed", {
        ...traceContextToLogContext(command.traceContext),
        errorMessage: error instanceof Error ? error.message : String(error),
        event: "target.continuation.after_command_failed",
        module: "core.runtime",
      });
    }
  }
  return null;
}
