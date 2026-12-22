// Transcript → SessionEvent 合成（「reduce(transcript) ≡ reduce(events)」）。
//
// 动机：v4 投影是事件溯源，但部分历史突变（纯对话 fork 复制 message 不复制 event、
// rewind 截断只动 message 库）会让 session 的事件日志无法覆盖可见 transcript。冷订阅
// hydration 从事件日志重建拿不到这些历史（「fork-child 历史」）。
//
// 本模块把 message 库的 transcript 反向合成为 reducer 能消费的 SessionEvent 序列——
// 从而复用整套 ProductProjection 归约逻辑，不必再写一份 message→row 的平行归约器。
// 合成事件是「视图重建」用途：只需产出与真实事件流「归约等价」的最小序列。
// v4 冷恢复只能重放 ProductProjection 认识的事件；如果 transcript 里的
// tool/reasoning/subagent/compact part 不反向合成，重启后历史可见运行态会从快照里消失。
import type { MessageWithParts, ModelSelection } from "@zcode/contracts";

import { isHighspeedProviderId } from "@zcode/shared";

import type { HydratedTimelineModel } from "./transcript-hydration-contract.js";

export function hydratedModelKey(modelSelection: ModelSelection): string {
  return `${modelSelection.providerId}\u0000${modelSelection.modelId}\u0000${modelSelection.options?.reasoningLevel ?? ""}`;
}

export function modelChangeToModelOf(message: MessageWithParts): HydratedTimelineModel | null {
  for (let index = message.parts.length - 1; index >= 0; index -= 1) {
    const part = message.parts[index]!;
    if (part.type !== "timeline" || part.timelineType !== "model_change") continue;
    if (!part.toModel) return null;
    return {
      modelSelection: {
        providerId: part.toModel.providerId,
        modelId: part.toModel.modelId,
        ...(part.toModel.options ? { options: part.toModel.options } : {}),
      },
      previousModelSelection: part.fromModel
        ? {
            providerId: part.fromModel.providerId,
            modelId: part.fromModel.modelId,
            ...(part.fromModel.options ? { options: part.fromModel.options } : {}),
          }
        : null,
    };
  }
  return null;
}

export function turnModelSnapshot(message: MessageWithParts): ModelSelection | null {
  if (message.info.role === "user") return message.info.modelSelection ?? null;
  if (message.info.semantics?.kind === "timeline_event") return null;
  if (!message.info.providerId || !message.info.modelId) return null;
  return {
    providerId: String(message.info.providerId),
    modelId: String(message.info.modelId),
    ...(message.info.reasoningLevel
      ? { options: { reasoningLevel: message.info.reasoningLevel } }
      : {}),
  };
}

export function acceptedTurnModel(
  message: MessageWithParts,
  pending: HydratedTimelineModel | null,
): HydratedTimelineModel | null {
  const snapshot = turnModelSnapshot(message);
  const model = snapshot ?? pending?.modelSelection;
  // 加速卡是单轮执行模型：不进入会话基线，也不允许改用旧配置记录。
  if (!model || isHighspeedProviderId(model.providerId)) return null;
  if (!snapshot) return pending;
  // 只有特殊的子代理首轮需要保留“正在使用”语义；普通配置意图不能覆盖提交事实。
  return pending?.previousModelSelection === null &&
    pending.modelSelection.providerId === model.providerId &&
    pending.modelSelection.modelId === model.modelId
    ? { modelSelection: model, previousModelSelection: null }
    : { modelSelection: model };
}
