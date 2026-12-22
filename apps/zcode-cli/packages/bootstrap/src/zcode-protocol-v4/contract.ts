import type { ProductProjection } from "./product-projection.js";

/** 候选投影的归约与度量接口，不暴露 publisher、订阅或安装状态。 */
export type MaterializationProjection = Pick<
  ProductProjection,
  | "establishedStreamingAppend"
  | "applyEvent"
  | "applyEventAtomically"
  | "beginHydrationReplay"
  | "getSnapshot"
  | "applyHydrationEvent"
  | "completeHydrationReplay"
>;
export { workflowRunDeltaGrowthUpperBound } from "./conversation-workflow-run-deltas.js";
export { resolveStableForkTargetFromTranscript } from "./stable-fork-target.js";
export {
  ConversationTelemetryFactNormalizer,
  streamingParentToolCallId,
} from "./conversation-telemetry-facts.js";
export type {
  V4InteractionAnswer,
  V4InteractionRegistrationOptions,
} from "./interaction-registry.js";
