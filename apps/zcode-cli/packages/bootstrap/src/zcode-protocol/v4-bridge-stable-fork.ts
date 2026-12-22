import { resolveWorkspaceHookTrustIdentityForWorkspace } from "@zcode/adapters/config";
import { workspaceRefWithCwd } from "./workspace.js";
import { projectIdFromDirectory } from "../app/paths.js";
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

import type { V4CommandCoreHost } from "../zcode-protocol-v4/commands/types.js";

import type { SessionId } from "@zcode/contracts";

import { derivedSessionModelSelection } from "./fork-model-selection.js";

import type { ZCodeProtocolAgentServerContext } from "./server-types.js";

import { registerCommittedForkBestEffort } from "./v4-bridge-fork-commit.js";

import { stableForkMode } from "./v4-bridge-fork-input.js";

export function createV4StableForkHost(context: ZCodeProtocolAgentServerContext) {
  return {
    forkStableConversation: async (sessionId, options) => {
      const { goalBoundary, revisionAtDecision, sourceCommandId, target } = options;
      const record = context.sessions.get(sessionId);
      if (!record) throw new Error("proto.sessionNotFound");
      // 先校验再读历史：远程 workspace 在任何持久化之前结构化拒绝。
      const ownerProjectPath = options.targetCwd
        ? await resolveWorkspaceHookTrustIdentityForWorkspace({
            workspacePath: options.targetCwd.cwd,
            ...(context.deps.env ? { env: context.deps.env } : {}),
          })
        : undefined;
      const targetCwd =
        options.targetCwd && ownerProjectPath
          ? {
              directory: workspaceRefWithCwd(record.workspace, options.targetCwd.cwd).workspacePath,
              // 权限与记忆的项目身份按映射回源仓库的路径派生（docs/git/worktree.md §6.6.3）。
              projectID: projectIdFromDirectory(ownerProjectPath),
              ownerProjectPath,
              worktreeCreation: options.targetCwd.worktreeCreation,
            }
          : undefined;
      const store = context.deps.sessionStore;
      if (!store) throw new Error("fault.command.stableForkStoreUnavailable");
      const messages = await store.messages({ sessionID: sessionId as SessionId });
      const boundary = messages.find(
        (message) => String(message.info.id) === target.boundaryMessageId,
      );
      if (boundary?.info.role !== "assistant") {
        throw new Error("guard.forkTargetAmbiguous");
      }
      // 分叉继承分叉点的会话选型；加速轮消息记录的是单轮执行 Selection，必须跳过后退回父会话常驻选型。
      const modelSelection = derivedSessionModelSelection(
        boundary.info.providerId && boundary.info.modelId
          ? {
              providerId: boundary.info.providerId,
              modelId: boundary.info.modelId,
              ...(boundary.info.reasoningLevel
                ? { options: { reasoningLevel: boundary.info.reasoningLevel } }
                : {}),
            }
          : undefined,
        record.app.runtime.getSessionModelSelection(),
      );
      const fork = await record.app.runtime.forkStableConversationAtMessage({
        modelSelection,
        target,
        goalBoundary,
        sourceCommandId,
        revisionAtDecision,
        traceContext: record.traceContext,
        // Host 预分配的 childSessionId 作为 child ID。幂等仍以 (parent, sourceCommandId) 的
        // command fact 为准：同 commandId 重试由 commitForkBundle 返回已提交的同一 child。
        // child 留在同一 workspace 与进程，下面照常注册（cwd 取自持久化的子会话目录）。
        ...(targetCwd && options.targetCwd
          ? { forkedSessionId: options.targetCwd.childSessionId as SessionId, targetCwd }
          : {}),
      });
      await registerCommittedForkBestEffort(context, record, fork, {
        commandId: sourceCommandId,
        runtimeConfig: {
          mode: stableForkMode(boundary.info.mode, record.app.getMode()),
          model: modelSelection ? `${modelSelection.providerId}/${modelSelection.modelId}` : "",
          ...(modelSelection?.options?.reasoningLevel
            ? { thoughtLevel: modelSelection.options.reasoningLevel }
            : {}),
        },
        // core 已按 copied message/verifier 边界复制 goal；禁止再用 parent 当前 target 覆盖。
        inheritLatestTarget: false,
      });
      return { forkedSessionId: String(fork.forkedSessionId) };
    },
  } satisfies Partial<V4CommandCoreHost>;
}
