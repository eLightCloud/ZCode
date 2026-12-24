import { ProtocolRequestError, type ZCodeProtocolAgentServerContext } from "./server-types.js";
import { type SessionInfo } from "@zcode/contracts";
import type { WorkspaceId } from "@zcode/contracts";
import { classifyLocalSessionDirectory } from "@zcode/adapters/config";
import { projectIdFromDirectory } from "../app/paths.js";
import {
  type ZCodeWorkspaceRef,
  parseRemoteWorkspaceIdentity,
  isAuxiliarySessionKind,
  zcodeProtocolErrorCodes,
} from "@zcode/shared";
import { isAbsolute, resolve } from "node:path";
import { resolveRemoteWorkspaceExecutionPath } from "@zcode/core";
import { getPersistedSession } from "./protocol-session-snapshot.js";

/** 预检与原子修复共享精确识别规则；识别本身只读，不能提前改写历史。 */
export function resolveLegacyRemoteSessionWorkspace(
  context: ZCodeProtocolAgentServerContext,
  session: SessionInfo,
) {
  const directory = session.path ?? session.directory;
  return !session.workspaceID && session.directory === directory
    ? resolveLegacyRemoteWorkspace(context, directory)
    : null;
}

/**
 * 本地会话目录是否属于 workspace（docs/git/worktree.md §9.3 归属判定）。冷恢复 / 激活校验与
 * 本地冷列表、sessionsIndex/reconcile 共用这一函数，不能各写一份：
 * - 与 workspace 是同一个真实目录（含大小写差异）；
 * - cwd 是受管 worktree，严格 resolver 映射回该真实目录；
 * - cwd 是已删除的受管 worktree（文件系统无法证明），才用创建时持久化的 projectID 兜底。
 * 修复原因：冷恢复曾把 resolver 结果（realpath，磁盘真实大小写）和 workspace key（保留用户输入的
 * 大小写）按字符串比较，key 大小写不同或 worktree 已删除时报 project.session-lineage-invalid。
 * projectID 是有损 slug，不同项目可能相同（如 "my project" 与 "my-project"），不能作为一般的归属
 * 证明，否则另一个项目的会话可以挂在当前 key 下执行（MR !3520 review CR-01）。
 */
export async function isLocalSessionDirectoryInWorkspace(
  context: Pick<ZCodeProtocolAgentServerContext, "deps">,
  session: { directory: string; projectID?: string },
  workspacePath: string,
): Promise<boolean> {
  if (session.directory === workspacePath) return true;
  const relation = await classifyLocalSessionDirectory({
    directory: session.directory,
    workspacePath,
    ...(context.deps.env ? { env: context.deps.env } : {}),
  });
  if (relation === "same" || relation === "worktree") return true;
  return (
    relation === "removed-worktree" &&
    session.projectID !== undefined &&
    session.projectID === projectIdFromDirectory(workspacePath)
  );
}

export async function isSameSessionWorkspacePath(
  context: ZCodeProtocolAgentServerContext,
  storedPath: string,
  workspace: ZCodeWorkspaceRef,
  projectID?: string,
): Promise<boolean> {
  if (
    storedPath === workspace.workspacePath ||
    (isAbsolute(storedPath) &&
      isAbsolute(workspace.workspacePath) &&
      resolve(storedPath) === resolve(workspace.workspacePath))
  )
    return true;
  // 受管 worktree 的 cwd 不等于项目 workspace（本地与远程相同，docs/git/worktree.md §3.13）。项目目录
  // 取 workspace 身份：本地 key 就是项目目录；远程 identity 中的路径是这台机器（远端）上的项目目录，
  // 不能用可能已换成 cwd 的 workspacePath。存储的 cwd 与请求的执行路径都要按统一归属判定证明属于该项目，
  // 不能取消归属校验或把任意不同目录视为合法的冷恢复/激活请求；无法解析的远程 identity 一律拒绝。
  const projectDirectory = workspaceProjectDirectory(workspace);
  if (!projectDirectory) return false;
  return (
    (await isLocalSessionDirectoryInWorkspace(
      context,
      { directory: storedPath, ...(projectID ? { projectID } : {}) },
      projectDirectory,
    )) &&
    (await isLocalSessionDirectoryInWorkspace(
      context,
      { directory: workspace.workspacePath },
      projectDirectory,
    ))
  );
}

/**
 * workspace 的项目目录：本地为 key；远程为 identity 中的路径在本机的执行路径；无法解析时为 null。
 * 修复原因：合并 staging 后，identity 中的 /C:/ 规定只是跨端表示（Windows 执行端还原为 C:\，
 * docs/remote/server-remote-workspace-connection.md）。这里曾直接返回 identity 路径，Windows 远端
 * worktree 任务冷恢复时，worktree 映射回的源仓库 C:\… 与 /C:/… 不等，归属判定失败。
 */
export function workspaceProjectDirectory(workspace: ZCodeWorkspaceRef): string | null {
  const identity =
    workspace.workspaceIdentity?.trim() ||
    (workspace.workspaceKey.startsWith("remote:") ? workspace.workspaceKey : "");
  if (!identity) return workspace.workspaceKey;
  const remote = parseRemoteWorkspaceIdentity(identity);
  return remote ? resolveRemoteWorkspaceExecutionPath(remote.workspacePath) : null;
}

export async function resolvePersistedDirectorySession(
  context: ZCodeProtocolAgentServerContext,
  session: SessionInfo,
  workspace: ZCodeWorkspaceRef,
  resolveOwner: boolean,
): Promise<SessionInfo | null> {
  const expectedKey = workspace.workspaceIdentity?.trim() || workspace.workspacePath;
  const visited = new Set<string>();
  let current: SessionInfo | null = session;
  while (current && current.time.deleted === undefined && !visited.has(current.id)) {
    visited.add(current.id);
    // 旧 WSL 记录必须先按原修复规则解释归属，否则新增预检会挡住本来可恢复的数据。
    const legacy = resolveLegacyRemoteSessionWorkspace(context, current);
    const identity = current.workspaceID?.trim() || legacy?.workspaceIdentity;
    const path = legacy?.workspacePath ?? (current.path || current.directory);
    const key = identity || path;
    const auxiliary = isAuxiliarySessionKind(current.taskType);
    // 旧 root 曾保存规范化 cwd；只在目标 OS 的绝对路径词法等价时兼容，绝不重写身份 key。
    const samePath = await isSameSessionWorkspacePath(context, path, workspace, current.projectID);
    const sameIdentity =
      key === expectedKey || (!identity && !workspace.workspaceIdentity?.trim() && samePath);
    if (samePath && sameIdentity && (!resolveOwner || !auxiliary)) return current;
    // 历史 child 的执行 cwd 不能否定完整父链；显式身份、缺父、删除、环仍不能跨归属。
    if (!auxiliary || !current.parentID || (identity && (!sameIdentity || !samePath))) return null;
    current = (await context.deps.sessionStore?.getSession(current.parentID)) ?? null;
  }
  return null;
}

/** 激活前验证既有会话归属；restart 必须在释放旧实例之前调用。 */
export async function validateSessionActivationWorkspace(
  context: ZCodeProtocolAgentServerContext,
  sessionId: string,
  workspace?: ZCodeWorkspaceRef,
): Promise<void> {
  if (!workspace) return; // 旧协议调用仍由持久记录提供上下文。
  const active = context.sessions.get(sessionId);
  if (active) {
    // key 相同不保证显式 identity 相同；与在途操作一样逐字段校验，避免错误请求关闭原实例。
    if (
      active.workspace.workspaceKey !== workspace.workspaceKey ||
      !(await isSameSessionWorkspacePath(context, active.workspace.workspacePath, workspace)) ||
      active.workspace.workspaceIdentity !== workspace.workspaceIdentity ||
      active.workspace.remoteSessionId !== workspace.remoteSessionId
    )
      throw new Error("project.session-lineage-invalid");
    return;
  }
  const session = await getPersistedSession(context, sessionId);
  // 宿主预留的 ID 会先带工作区尝试恢复。只有存储确认该 ID 不存在时，才允许宿主按原 ID 创建。
  // 不能将存储不可用、并发创建、软删除或归属校验失败当作缺失。
  if (
    !session &&
    context.deps.sessionStore &&
    !context.sessionCreationIds?.has(sessionId) &&
    !context.sessions.has(sessionId)
  ) {
    context.logger?.info("Session absent during workspace activation", {
      event: "zcode_protocol.session.activation_missing",
      sessionId,
    });
    throw new ProtocolRequestError(
      zcodeProtocolErrorCodes.sessionUnavailable,
      `Session not found: ${sessionId}`,
    );
  }
  if (
    !session ||
    !(await resolvePersistedDirectorySession(
      context,
      session,
      workspace,
      context.sessionDirectorySourceEnabled === true,
    ))
  )
    throw new Error("project.session-lineage-invalid");
}

function resolveLegacyRemoteWorkspace(
  context: ZCodeProtocolAgentServerContext,
  legacyWorkspaceDirectory: string,
): { workspaceIdentity: WorkspaceId; workspacePath: string } | null {
  const currentWorkspacePath = context.deps.cwd ?? process.cwd();
  const direct = parseRemoteWorkspaceIdentity(legacyWorkspaceDirectory);
  if (direct?.kind === "wsl" && direct.workspacePath === currentWorkspacePath) {
    return {
      workspaceIdentity: legacyWorkspaceDirectory as WorkspaceId,
      workspacePath: direct.workspacePath,
    };
  }

  const identityPrefix = currentWorkspacePath === "/" ? "/" : `${currentWorkspacePath}/`;
  if (!legacyWorkspaceDirectory.startsWith(identityPrefix)) return null;
  const embeddedIdentity = legacyWorkspaceDirectory.slice(identityPrefix.length);
  const embedded = parseRemoteWorkspaceIdentity(embeddedIdentity);
  if (
    embedded?.kind !== "wsl" ||
    `${identityPrefix}${embeddedIdentity}` !== legacyWorkspaceDirectory ||
    embedded.workspacePath !== currentWorkspacePath
  ) {
    return null;
  }

  // 只接受当前 app-server cwd 直接拼出的精确形态，不在任意路径中模糊搜索 remote: 前缀。
  return {
    workspaceIdentity: embeddedIdentity as WorkspaceId,
    workspacePath: embedded.workspacePath,
  };
}
