import { resolveStoredWorkspaceDirectories } from "./workspace.js";
import { isLocalSessionDirectoryInWorkspace, activateSessionRuntime } from "./server-operations.js";
import { getSessionLifecycle } from "./session-residency.js";
import { SessionLifecycleError } from "../session-lifecycle/index.js";
import { normalizeStoredTitleSource } from "./v4-bridge-session-facts.js";
import type { ZCodeWorkspaceRef } from "@zcode/shared";
import { V4_NOTIFICATIONS } from "@zcode/shared/zcode-protocol-v4";
import type { V4GatewayHost } from "../zcode-protocol-v4/v4-gateway.js";
import type { Logger } from "@zcode/contracts";
import type { SessionId } from "@zcode/contracts";
import type { ZCodeProtocolAgentServerContext } from "./server-types.js";
import type { ZCodeProtocolSessionRecord } from "./server-types.js";
import { persistHighspeedTimingOnTurnTerminal } from "./v4-bridge-highspeed-timing.js";
import { parseRemoteWorkspaceIdentity } from "@zcode/shared";
import type { MessageWithParts } from "@zcode/contracts";
import { discardFailedSessionResume } from "./protocol-session-lifecycle.js";
// v4 网关 binder。
// 定位：ConversationV4Gateway 是域无关的通道运行时，本文件把它绑到协议服务器上下文：
// - 帧出口 = context.notify（stdio NDJSON notification，与旧 session/event 同一条管道并存）；
// - 命令执行 = V4CommandExecutor（zcode-protocol-v4/commands/，原生直驱 core）；
//   20 命令全部原生，supports() 未命中（未知命令）→ notImplemented。
// - 过渡钩子（ensureModelReady / afterLegacyStateMutation / closeSession /
//   createSessionRecord / child record registration / resumePersistedSession）在此注入旧协议实现，随旧协议一同删除。
//
// 不做桥接：依赖方向只允许 旧目录 → v4 目录。
// 本文件在旧目录，import v4 executor 合法；v4 目录禁止反向 import 本目录任何模块。

export function createV4GatewayLifecycleHost(
  context: ZCodeProtocolAgentServerContext,
  log: Logger | undefined,
  autoDrainV4QueueIfReady: (record: ZCodeProtocolSessionRecord) => Promise<void>,
): Pick<
  V4GatewayHost,
  | "cliVersion"
  | "sessionExists"
  | "reconcileSessions"
  | "onDebug"
  | "onTargetCompleted"
  | "onHighspeedTurnTerminal"
  | "retainSessionRuntime"
  | "loadPersistedMessages"
  | "resumePersistedSession"
  | "emitWireFrame"
  | "emitLocalTtftFacts"
  | "emitConversationTelemetryFact"
  | "emitPluginUiToolResult"
  | "emitCuaPermissionObservation"
> {
  return {
    cliVersion: context.deps.version,
    sessionExists: (sessionId) =>
      context.sessions.has(sessionId) && (context.sessionLifecycle?.isReady(sessionId) ?? true),
    reconcileSessions: async ({ workspaceId, sessionIds }) => {
      const store = context.deps.sessionStore;
      if (!store) throw new Error("Session store is unavailable");
      const remote = parseRemoteWorkspaceIdentity(workspaceId);
      const directories = resolveStoredWorkspaceDirectories(workspaceId);
      const directory = directories[0]!;
      const sessions = await Promise.all(
        [...new Set(sessionIds)].map(async (sessionId) => {
          const session = await store.getSession(sessionId as SessionId);
          // workspace 还包含 cwd 位于受管 worktree、映射回该目录的会话（§6.6.2）；本地与远程相同（§3.13）。
          const sameWorkspace =
            session &&
            (remote
              ? session.workspaceID === workspaceId &&
                // 精确目录含 Windows 旧记录的 identity 路径；cwd 位于受管 worktree 时映射回该目录（§3.13）。
                (directories.includes(session.directory) ||
                  (await isLocalSessionDirectoryInWorkspace(context, session, directory)))
              : (!session.workspaceID || session.workspaceID === workspaceId) &&
                (await isLocalSessionDirectoryInWorkspace(context, session, directory)));
          if (!sameWorkspace) return { sessionId, exists: false as const, deleted: false as const };
          return {
            sessionId,
            exists: true as const,
            // 首次 Host 镜像也可能由 reconcile 触发，不能丢掉 fork 的持久父身份。
            ...(session.parentID ? { parentSessionId: String(session.parentID) } : {}),
            deleted: session.time.deleted !== undefined,
            title: session.title,
            titleSource: normalizeStoredTitleSource(session.titleSource),
            createdAt: session.time.created,
            updatedAt: session.time.updated,
            ...(session.lastOutcome ? { lastOutcome: session.lastOutcome } : {}),
          };
        }),
      );
      return { sessions };
    },
    onDebug: (message) => log?.debug(message),
    onTargetCompleted: (sessionId) => {
      const record = context.sessions.get(sessionId);
      if (!record) return;
      // background task-notification 的 goal verifier 不经过 v4 prompt 的
      // finally/afterLegacyStateMutation；TargetChanged(complete) 虽已提交，future queue
      // 因而没有下一次 mutation 来重评。这里只 detached 触发既有 gate，不能阻塞投影。
      void Promise.resolve()
        .then(() => autoDrainV4QueueIfReady(record))
        .catch((error: unknown) => {
          context.logger?.warn("v4 auto-drain reevaluation after target completion failed", {
            error: error instanceof Error ? error.message : String(error),
            sessionId,
          });
        });
    },
    onHighspeedTurnTerminal: (sessionId, event, snapshot) => {
      persistHighspeedTimingOnTurnTerminal(context, sessionId, event, snapshot);
    },
    // Gateway 的单一 READY promise 负责并发与水位；binder 只恢复 runtime 并返回 M0/M1。
    retainSessionRuntime: async (sessionId) =>
      (await context.sessionResidentPool?.acquireOperation(sessionId)) ?? (() => undefined),
    loadPersistedMessages: async (sessionId) => {
      const store = context.deps.sessionStore;
      if (!store || !(await store.getSession(sessionId as SessionId)))
        throw new Error("fault.subscribe.sessionNotFound");
      return store.messages({ sessionID: sessionId as SessionId });
    },
    resumePersistedSession: async (
      sessionId,
      resumeThoughtLevel,
      workspace?: ZCodeWorkspaceRef,
      additionalDirectories?: string[],
      persistedMessages?: MessageWithParts[],
    ) => {
      const existingRecord = context.sessions.get(sessionId);
      let activated: Awaited<ReturnType<typeof activateSessionRuntime>> | undefined;
      try {
        // 必须先登记生命周期，再读取启动信息。否则 restart 会等待旧 opening，
        // 迟到的旧读取又加入 restart，双方永久等待。
        await getSessionLifecycle(context).initialize(
          sessionId,
          async () => {
            const persisted = await context.deps.sessionStore?.getSession(sessionId as SessionId);
            if (!persisted || persisted.time.deleted !== undefined) {
              throw new SessionLifecycleError("sessionNotFound", `Session not found: ${sessionId}`);
            }
            activated = await activateSessionRuntime(
              context,
              {
                sessionId,
                // attachment 的 workspace 身份与附加目录仍由原恢复入口传递。
                ...(workspace ? { workspace } : {}),
                ...(additionalDirectories !== undefined ? { additionalDirectories } : {}),
                ...(resumeThoughtLevel ? { thoughtLevel: resumeThoughtLevel } : {}),
              },
              { reusePersistedMessages: true, persistedMessages },
            );
          },
          workspace,
        );
      } catch (error) {
        if (!(error instanceof SessionLifecycleError) || error.code !== "sessionNotFound")
          throw error;
        context.logger?.warn("ZCode Protocol v4 cold resume has no persisted session", {
          activeSessionCount: context.sessions.size,
          event: "zcode_protocol.v4.resume_persisted_missing",
          module: "bootstrap.zcode_protocol",
          sessionId,
        });
        return { status: "notFound" };
      }
      const record = activated?.record ?? context.sessions.get(sessionId);
      if (!record) throw new Error("Session runtime unavailable after initialization");
      return {
        status: "resumed",
        persistedMessages: activated?.persistedMessages,
        ...(!existingRecord
          ? { disposeOnFailure: () => discardFailedSessionResume(context, sessionId, record) }
          : {}),
      };
    },
    emitWireFrame: (wire) =>
      context.notify({
        method: V4_NOTIFICATIONS.conversationFrame,
        params: wire,
      }),
    emitLocalTtftFacts: (facts) =>
      context.notify({ method: V4_NOTIFICATIONS.localTtftFacts, params: facts }),
    emitConversationTelemetryFact: (fact) =>
      context.notify({
        method: V4_NOTIFICATIONS.conversationTelemetryFact,
        params: fact,
      }),
    emitPluginUiToolResult: (result) =>
      context.notify({ method: V4_NOTIFICATIONS.pluginUiToolResult, params: result }),
    emitCuaPermissionObservation: (observation) =>
      context.notify({
        method: V4_NOTIFICATIONS.cuaPermissionObservation,
        params: observation,
      }),
  };
}
