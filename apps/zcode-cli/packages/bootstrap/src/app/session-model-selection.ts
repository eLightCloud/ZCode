import type { CreateSessionFacadeDeps } from "./session-facade-contract.js";
import { SESSION_ENTRY_MODEL_SELECTION } from "@zcode/contracts";
import { traceContextToLogContext } from "@zcode/contracts";
import type { ModelSelection } from "@zcode/provider";

export async function persistSessionModelSelection(deps: CreateSessionFacadeDeps): Promise<void> {
  if (!deps.sessionStore.saveSessionEntry) return;
  const selection = readUserModelSelection(deps);
  if (!selection) return;
  const timestamp = Date.now();
  try {
    await deps.sessionStore.saveSessionEntry({
      id: `${deps.sessionId}:runtime-model-selection`,
      sessionID: deps.sessionId,
      type: SESSION_ENTRY_MODEL_SELECTION,
      touchSession: false,
      time: { created: timestamp, updated: timestamp },
      // 模型与思考档位是 session-local 原子选型；切换后立即落同一稳定 entry，
      // 不必等下一条消息，也不会在冷恢复时读取 workspace/draft 的全局最新选择。
      // 同时配置补写不代表用户新活动，不能触发 session.time_updated 变成“刚刚”。
      data: {
        modelId: selection.modelId,
        providerId: selection.providerId,
        ...(selection.options ? { options: selection.options } : {}),
      },
    });
  } catch (error) {
    const logContext = {
      ...traceContextToLogContext(deps.traceContext),
      error: error instanceof Error ? error.message : String(error),
      modelId: selection.modelId,
      module: "bootstrap",
      providerId: selection.providerId,
      thoughtLevel: selection.options?.reasoningLevel,
    };
    // Bug 原因（ZCT-2109847556412547072）：App 在 deferred 会话首条消息前设置选型/档位时，
    // session 行尚未创建，entry 写入必然报 FOREIGN KEY，却以 warn 进入生产日志，误导排查。
    // 首次持久化（ensureSessionPersisted）会以当时的 Session Selection 补写同一 entry，
    // 所以仅在会话仍未持久化时降为 debug。仍先尝试写入而不是预先跳过：若首次持久化正在进行，
    // 预判跳过会漏写比其读取更晚的选择。
    if (!deps.runtime.isSessionPersisted()) {
      deps.logger.debug("Session model selection persistence deferred until session is persisted", {
        ...logContext,
        event: "session.model_selection.persist_deferred",
        status: "waiting",
      });
      return;
    }
    // 选型已经在当前 runtime 生效；持久化失败不能反向伪装成切换失败，但必须留生产日志。
    deps.logger.warn("Session model selection persistence failed", {
      ...logContext,
      event: "session.model_selection.persist_failed",
      status: "failed",
    });
  }
}

/** 仅供仍以 provider/model 字符串工作的内部 App facade；不是 ModelSelection 序列化。 */
export function formatLegacyRuntimeModelValue(selection: ModelSelection | undefined): string {
  return selection ? `${selection.providerId}/${selection.modelId}` : "";
}

export function readUserModelSelection(deps: CreateSessionFacadeDeps): ModelSelection | undefined {
  return deps.cliDefaultSelection
    ? deps.cliDefaultSelection.get()
    : deps.runtime.getSessionModelSelection();
}
