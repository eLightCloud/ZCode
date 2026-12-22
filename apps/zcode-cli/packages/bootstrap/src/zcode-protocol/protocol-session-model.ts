import {
  resolveTurnModelAdmissionMessage,
  RUNTIME_MODEL_UNAVAILABLE_ERROR_CODE,
  MODEL_UNAVAILABLE_REASON_CODE,
} from "../zcode-protocol-v4/commands/prompt-turn.js";
import { type ModelSelection } from "@zcode/contracts";
import {
  zcodeSessionSetModeParamsSchema,
  zcodeSessionSetModelParamsSchema,
  zcodeSessionSetThoughtLevelParamsSchema,
  type ZCodeSessionCreateParams,
} from "@zcode/shared";
import {
  ProtocolRequestError,
  assertExpectedRevision,
  parseParams,
  requireSession,
  type ZCodeProtocolAgentServerContext,
  type ZCodeProtocolSessionRecord,
} from "./server-types.js";
import { runSessionModelConfigMutation } from "../zcode-protocol-v4/model-config-mutation.js";
import { afterStateMutation } from "./protocol-state-notifications.js";

// 原协议 host 的单一职责；复用同一 session record / Core owner，不创建第二状态。
export function resolveSupportedAppThoughtLevel(
  app: Pick<ZCodeProtocolSessionRecord["app"], "listThoughtLevels">,
  thoughtLevel: string | undefined,
): string | undefined {
  const normalizedThoughtLevel = thoughtLevel?.trim();
  if (!normalizedThoughtLevel) {
    return undefined;
  }
  const supportedLevels = app.listThoughtLevels();
  return supportedLevels.includes(normalizedThoughtLevel) ? normalizedThoughtLevel : undefined;
}

export async function setModel(context: ZCodeProtocolAgentServerContext, rawParams: unknown) {
  const params = parseParams(zcodeSessionSetModelParamsSchema, rawParams);
  const record = requireSession(context, params.sessionId);
  assertExpectedRevision(record, params.expectedRevision);
  await runSessionModelConfigMutation(record.app, async () => {
    // 完整 Session 配置命令不能经身份字符串丢掉 reasoning；由共享 setter 原子校验/保存。
    await record.app.setModel(params.model);
  });
  return await afterStateMutation(context, record, "model_changed");
}

export async function setThoughtLevel(
  context: ZCodeProtocolAgentServerContext,
  rawParams: unknown,
) {
  const params = parseParams(zcodeSessionSetThoughtLevelParamsSchema, rawParams);
  if (!params.thoughtLevel) {
    throw new ProtocolRequestError(-32602, "thoughtLevel is required");
  }
  const thoughtLevel = params.thoughtLevel;
  const record = requireSession(context, params.sessionId);
  assertExpectedRevision(record, params.expectedRevision);
  await runSessionModelConfigMutation(record.app, async () => {
    await record.app.setThoughtLevel(thoughtLevel);
  });
  return await afterStateMutation(context, record, "thought_level_changed");
}

export async function setMode(context: ZCodeProtocolAgentServerContext, rawParams: unknown) {
  const params = parseParams(zcodeSessionSetModeParamsSchema, rawParams);
  const record = requireSession(context, params.sessionId);
  assertExpectedRevision(record, params.expectedRevision);
  await record.app.setMode(params.mode);
  return await afterStateMutation(context, record, "mode_changed");
}

export function assertExpectedProviderRevision(
  _context: ZCodeProtocolAgentServerContext,
  _record: ZCodeProtocolSessionRecord,
  expectedProviderRevision: string | undefined,
): void {
  // 兼容旧客户端字段。Provider revision 已由进程 Registry 自己管理，不再接受 Host CAS。
  void expectedProviderRevision;
}

export function toRuntimeModelSelection(
  model: ZCodeSessionCreateParams["model"],
): ModelSelection | undefined {
  if (!model) return undefined;
  return {
    modelId: model.modelId,
    providerId: model.providerId,
    ...(model.options ? { options: model.options } : {}),
  };
}

/**
 * 旧协议入口（session/send、session/compact、goal 续跑）的模型准入：判定与 V4 preflight 共用
 * prompt-turn 的 resolveTurnModelAdmissionMessage（含 execution 作用域的退回声明规则），
 * 拒绝沿用 restoreWarning 的 -32031 信封并带稳定 code / reasonCode，
 * Renderer 据此本地化为「模型已不可用，请重新选择」，不展示 Registry 内部文案。
 */
export function assertLegacyTurnModelAvailable(
  record: ZCodeProtocolSessionRecord,
  admission: Parameters<typeof resolveTurnModelAdmissionMessage>[1],
): void {
  const message = resolveTurnModelAdmissionMessage(record, admission);
  if (!message) return;
  throw new ProtocolRequestError(-32031, message, {
    code: RUNTIME_MODEL_UNAVAILABLE_ERROR_CODE,
    reasonCode: MODEL_UNAVAILABLE_REASON_CODE,
    sessionId: record.app.sessionId,
    workspace: record.workspace,
  });
}
