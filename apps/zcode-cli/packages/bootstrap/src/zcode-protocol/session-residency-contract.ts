import type { ZCodeProtocolAgentServerContext } from "./server-types.js";
import { deactivateSessionRecord, readSessionBusyState } from "./session-residency.js";

/** 删除执行面只读在途、常驻与存储事实，释放时仍由唯一的 lifecycle owner 完成预检。 */
export interface SessionDataProtocolHost {
  readonly deps: Pick<ZCodeProtocolAgentServerContext["deps"], "env" | "sessionDataFiles"> & {
    readonly sessionStore?: Pick<
      NonNullable<ZCodeProtocolAgentServerContext["deps"]["sessionStore"]>,
      | "listOwnedSessionTrees"
      | "listArtifactReferrers"
      | "purgeSessions"
      | "inspectSessionDeletions"
      | "beginSessionDeletion"
      | "completeSessionDeletion"
    >;
  };
  readonly logger?: ZCodeProtocolAgentServerContext["logger"];
  loaded(id: string): boolean;
  pending(id: string): boolean;
  residency(id: string): "idle" | "busy" | null;
  release(id: string): Promise<void>;
  forgetIndexed(id: string): void;
}

export function sessionDataProtocolHost(
  context: ZCodeProtocolAgentServerContext,
): SessionDataProtocolHost {
  return {
    deps: {
      sessionStore: context.deps.sessionStore,
      sessionDataFiles: context.deps.sessionDataFiles,
      env: context.deps.env,
    },
    logger: context.logger,
    loaded: (id) => context.sessions.has(id),
    pending: (id) =>
      context.sessionCreationIds?.has(id) === true ||
      (context.sessionRequestCounts?.get(id) ?? 0) > 0,
    residency: (id) => readSessionBusyState(context, id),
    release: (id) => deactivateSessionRecord(context, id),
    forgetIndexed: (id) => context.v4Gateway?.forgetIndexedSession(id),
  };
}
