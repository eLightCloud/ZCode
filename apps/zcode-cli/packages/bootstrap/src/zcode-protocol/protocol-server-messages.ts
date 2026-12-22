import { V4_METHODS } from "@zcode/shared/zcode-protocol-v4";
import { normalizeStoredTitleSource } from "./v4-bridge-session-facts.js";
import { networkCaptureControlSchema } from "@zcode/shared";
import { localRuntimeMaintenanceParamsSchema } from "@zcode/shared";
import { conversationCheckpointParamsSchema } from "@zcode/shared";
import { TextCheckpointError, checkpointOriginalCommandId, type SessionId } from "@zcode/contracts";
import { resolve } from "node:path";

import { zcodeProtocolMethods } from "@zcode/shared";

import type {
  ZCodeProtocolError,
  ZCodeProtocolMessage,
  ZCodeProtocolRequest,
  ZCodeProtocolRequestId,
  ZCodeProtocolResponse,
} from "@zcode/shared";

import {
  ProtocolRequestError,
  isErrorResponse,
  isNotification,
  isRequest,
  isResponse,
  toProtocolError,
} from "./server-types.js";

import { collectResidencySessionIds } from "./protocol-server-support.js";
import { checkpointIndexProjection } from "./checkpoint-index.js";
import { continuationControl, assertContinuationAdmission } from "./continuation-control.js";
import { continuationContent } from "./continuation-content.js";

import type { ZCodeProtocolAgentServerMethodsContext } from "./protocol-server-context.js";
export async function handleMessage(
  this: ZCodeProtocolAgentServerMethodsContext,
  message: ZCodeProtocolMessage,
): Promise<ZCodeProtocolError | ZCodeProtocolResponse | undefined> {
  this.runtimeResources.assertServing();
  if (isResponse(message)) {
    this.resolveClientRequest(message.id, message.result);
    return undefined;
  }
  if (isErrorResponse(message)) {
    this.rejectClientRequest(
      message.id,
      new ProtocolRequestError(message.error.code, message.error.message, message.error.data),
    );
    return undefined;
  }
  if (isRequest(message)) {
    return await this.handleRequest(message);
  }
  if (isNotification(message)) {
    if (message.method === zcodeProtocolMethods.processNetworkCapture) {
      const control = networkCaptureControlSchema.safeParse(message.params);
      if (control.success) this.networkCapture.setCaptureId(control.data.captureId);
      return undefined;
    }
    this.logger?.debug("ZCode Protocol notification ignored", {
      event: "zcode_protocol.notification.ignored",
      method: message.method,
      module: "bootstrap.zcode_protocol",
    });
  }
  return undefined;
}

export async function handleRequest(
  this: ZCodeProtocolAgentServerMethodsContext,
  request: ZCodeProtocolRequest,
): Promise<ZCodeProtocolError | ZCodeProtocolResponse> {
  // request id 可在前一请求完成后复用；新请求不能继承未消费的旧 outbox。
  this.postResponseOutbox.delete(request.id);
  let releaseResidencyOperation: (() => void) | undefined;
  const deletionRequest =
    request.method === V4_METHODS.sessionDeletionPreview ||
    request.method === V4_METHODS.sessionDeletionPreviewBatch ||
    request.method === V4_METHODS.sessionDeletionExecute;
  const requestSessionIds = deletionRequest ? [] : collectResidencySessionIds(request.params);
  const requestCounts = (this.context.sessionRequestCounts ??= new Map<string, number>());
  // 运行态还未进入 busy 的异步请求也必须阻止删除，避免确认期间恢复与删除交错。
  for (const id of requestSessionIds) requestCounts.set(id, (requestCounts.get(id) ?? 0) + 1);
  const changesPlugins = PLUGIN_PREPARATION_MUTATION_METHODS.has(request.method);
  // 变更前仍按源元数据校验；只在完成后失效，避免一次写入反复打断并发读。
  try {
    if (request.method === zcodeProtocolMethods.sessionContinuation)
      return this.ok(request.id, await continuationControl(this.context, request.params));
    if (request.method === zcodeProtocolMethods.sessionContinuationContent)
      return this.ok(request.id, await continuationContent(this.context, request.params));
    // 生命周期命令自身不能取得普通 operation lease，否则永远将自己判为忙。
    if (request.method === zcodeProtocolMethods.processIdleMaintenance) {
      if (!this.context.sessionResidentPool) throw new Error("Runtime lifecycle unavailable");
      return this.ok(
        request.id,
        await this.context.sessionResidentPool.maintenance(
          localRuntimeMaintenanceParamsSchema.parse(request.params),
        ),
      );
    }
    if (
      request.method === zcodeProtocolMethods.sessionTextCheckpoint ||
      request.method === zcodeProtocolMethods.sessionTextCheckpointIndex
    ) {
      const { sessionId } = conversationCheckpointParamsSchema.parse(request.params);
      const pool = this.context.sessionResidentPool;
      const store = this.context.deps.sessionStore;
      if (!pool || !store?.exportTextCheckpoint)
        throw new ProtocolRequestError(-32000, "Checkpoint unavailable");
      if (
        request.method === zcodeProtocolMethods.sessionTextCheckpointIndex &&
        this.context.sessions.has(sessionId)
      )
        throw new TextCheckpointError("unsupported_state");
      const directory = this.context.deps.cwd ?? process.cwd();
      const { checkpoint, cliFacts } = await pool.withCheckpoint(sessionId, async () => {
        const stored = await store.getSession(sessionId as SessionId);
        if (!stored) throw new TextCheckpointError("session_not_found");
        // tasks 库丢失后不能仅凭全局 session ID 把目录项目补成普通会话。
        if (stored.workspaceID || resolve(stored.directory) !== resolve(directory))
          throw new TextCheckpointError("unsupported_state");
        const checkpoint = await store.exportTextCheckpoint!({ sessionID: sessionId as SessionId });
        const current = await store.getSession(sessionId as SessionId);
        if (
          !current ||
          current.workspaceID ||
          resolve(current.directory) !== resolve(directory) ||
          current.title !== checkpoint.session.title ||
          current.time.created !== checkpoint.session.time.created ||
          current.time.updated !== checkpoint.session.time.updated
        )
          throw new TextCheckpointError("unsupported_state");
        return {
          checkpoint,
          cliFacts: {
            titleSource: normalizeStoredTitleSource(current.titleSource),
            ...(current.lastOutcome ? { lastOutcome: current.lastOutcome } : {}),
            deleted: current.time.deleted !== undefined,
          },
        };
      });
      this.logger?.info("Native checkpoint captured", {
        event: "conversation.sync.capture",
        sessionId,
        outcome: "saved",
      });
      return this.ok(request.id, {
        dataBase64: Buffer.from(JSON.stringify(checkpoint)).toString("base64"),
        originCommandId: checkpointOriginalCommandId(checkpoint),
        ...(request.method === zcodeProtocolMethods.sessionTextCheckpointIndex
          ? { indexProjection: checkpointIndexProjection(checkpoint, directory, cliFacts) }
          : {}),
      });
    }
    await assertContinuationAdmission(
      this.context,
      request.method,
      request.params,
      collectResidencySessionIds(request.params),
    );
    // subscribe hydration、workspace 配置与 resume 都可能跨 await。若只看
    // session 当前状态，sampler 会在 handler 持有旧 record 时把它关闭。进程级 lease
    // 覆盖整个 request；能识别的 sessionIds 额外用于冷恢复闸门与 LRU touch。
    const lifecycleQuery = request.method === zcodeProtocolMethods.sessionLifecycleGetState;
    const lifecycleMutation =
      request.method === zcodeProtocolMethods.sessionLifecycleEnsureReady ||
      request.method === zcodeProtocolMethods.sessionLifecycleStop ||
      request.method === zcodeProtocolMethods.sessionLifecycleRestart;
    // 查询不能续期或触发回收。生命周期变更使用进程 lease，按 session 的互斥由 owner 管理。
    const sessionIds = lifecycleMutation ? [] : collectResidencySessionIds(request.params);
    if (!lifecycleQuery) {
      // 若先一步取得自动重载资格，新请求等新实例就绪才获取租约，不能在旧 Inbox 留下输入。
      for (const id of sessionIds) {
        const flight = this.context.sessionLifecycle?.idleRestartInProgress(id);
        if (flight) await flight;
      }
      releaseResidencyOperation =
        await this.context.sessionResidentPool?.acquireOperation(sessionIds);
    }
    if (!deletionRequest)
      for (const id of collectResidencySessionIds(request.params))
        await this.context.deps.sessionStore?.assertSessionNotDeleting?.(id as SessionId);
    const result = await this.dispatchRequest(request);
    return this.ok(request.id, result);
  } catch (error) {
    this.postResponseOutbox.delete(request.id);
    const protocolError = toProtocolError(error);
    return this.fail(request.id, protocolError.code, protocolError.message, protocolError.data);
  } finally {
    if (changesPlugins) {
      this.context.deps?.pluginPreparation?.invalidate();
      this.context.deps?.pluginDiscovery?.invalidate?.();
    }
    releaseResidencyOperation?.();
    for (const id of requestSessionIds) {
      const remaining = (requestCounts.get(id) ?? 1) - 1;
      if (remaining) requestCounts.set(id, remaining);
      else requestCounts.delete(id);
    }
  }
}

export function requireV4Gateway(
  this: ZCodeProtocolAgentServerMethodsContext,
): NonNullable<ZCodeProtocolAgentServerMethodsContext["context"]["v4Gateway"]> {
  if (!this.context.v4Gateway) {
    throw new ProtocolRequestError(-32603, "v4 gateway is not initialized");
  }
  return this.context.v4Gateway;
}

export function ok(
  this: ZCodeProtocolAgentServerMethodsContext,
  id: ZCodeProtocolRequestId,
  result: unknown,
): ZCodeProtocolResponse {
  return { id, result };
}

export function fail(
  this: ZCodeProtocolAgentServerMethodsContext,
  id: ZCodeProtocolRequestId,
  code: number,
  message: string,
  data?: unknown,
): ZCodeProtocolError {
  return { error: { code, data, message }, id };
}

export const PLUGIN_PREPARATION_MUTATION_METHODS = new Set<string>([
  zcodeProtocolMethods.pluginsSetEnabled,
  zcodeProtocolMethods.pluginsInstall,
  zcodeProtocolMethods.pluginsUninstall,
  zcodeProtocolMethods.pluginsUpdate,
  zcodeProtocolMethods.pluginsRestoreBuiltin,
  zcodeProtocolMethods.pluginsConfigure,
  zcodeProtocolMethods.pluginsMarketplaceAdd,
  zcodeProtocolMethods.pluginsMarketplaceRemove,
  zcodeProtocolMethods.pluginsMarketplaceUpdate,
]);
