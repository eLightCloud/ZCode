import { type CommandEnvelope } from "@zcode/shared/zcode-protocol-v4";
import { createHash } from "node:crypto";
// Command inbox：统一命令 admission 与查询入口。
// 三类事实严格分离：in-flight / live input 永远 pinned；只有 settled 进入 512/session LRU。

export function queueItemIdForCommand(commandId: string): string {
  return `queue_${commandId}`;
}

export type GateRelease = () => void;

/**
 * FIFO async gate。返回显式 release 是因为 per-session gate 要跨过 gateway execute，
 * 直到 settle 才释放；普通 with-lock 会在 handle 返回时过早放行下一条 admission。
 */
export class AsyncGateRegistry {
  private readonly tails = new Map<string, Promise<void>>();

  async acquire(key: string): Promise<GateRelease> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let releaseCurrent!: () => void;
    const current = new Promise<void>((resolve) => {
      releaseCurrent = resolve;
    });
    const tail = previous.then(() => current);
    this.tails.set(key, tail);
    await previous;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      releaseCurrent();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    };
  }
}

/** Host 编排、延后发出的 fork 到新 worktree：targetCwd 只有 Host 的 worktree 服务能设置。 */
export function isHostDeferredFork(envelope: CommandEnvelope): boolean {
  return (
    envelope.type === "forkAssistant" &&
    (envelope.payload as { targetCwd?: unknown } | null)?.targetCwd !== undefined
  );
}

export const APP_CONTROL_COMMAND_PREFIX = "app-control-";

// Host 每次派发 createSession 时按当时的项目 roots 和灰度开关补入（zcodeAgentService
// buildConversationCommandEnvelope），不属于调用者请求。
export const HOST_DERIVED_CREATE_SESSION_FIELDS = new Set([
  "additionalDirectories",
  "dynamicWorkflowEnabled",
  "dynamicWorkflowMode",
  "offPeakToolEnabled",
]);

export function requestIdentity(envelope: CommandEnvelope): string | undefined {
  if (!envelope.commandId.startsWith(APP_CONTROL_COMMAND_PREFIX)) return undefined;
  // 同 requestId 改正文曾被当成合法重试，直接回放旧 ACK。摘要随原 owner 条目存活，
  // 不另建 ledger，也不保存凭据正文；issuedAt 和重读得到的 CAS 水位不是业务请求身份。
  let payload = envelope.payload;
  if (envelope.type === "createSession" && payload && typeof payload === "object") {
    // Bug 根因：项目 roots 在两次重试之间变化时，Host 补入的附加目录随之变化（E2E 实测 [] → [新 root]），
    // 同一创建请求被判成 proto.commandConflict。派发时补入的执行上下文不参与请求身份。
    payload = Object.fromEntries(
      Object.entries(payload).filter(([name]) => !HOST_DERIVED_CREATE_SESSION_FIELDS.has(name)),
    );
  }
  if (payload && typeof payload === "object" && "source" in payload) {
    const source = payload.source;
    if (source && typeof source === "object" && "kind" in source && source.kind === "session") {
      // 来源标题可能在重试前自动更新；只排除展示标题，保留来源身份且不改已接纳的来源事实。
      const { title: _title, ...identity } = source as Record<string, unknown>;
      payload = { ...payload, source: identity };
    }
  }
  if (payload && typeof payload === "object" && "modelExecution" in payload) {
    const execution = payload.modelExecution;
    if (execution && typeof execution === "object") {
      // 临时鉴权会轮换，但显式模型、权限与执行策略仍须属于同一业务请求。
      const { requestAuth: _requestAuth, ...policy } = execution as Record<string, unknown>;
      payload = { ...payload, modelExecution: policy };
    }
  }
  const content = JSON.stringify(
    [envelope.clientId, envelope.type, payload],
    (_key, value: unknown) =>
      value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(
            Object.entries(value).sort(([left], [right]) => left.localeCompare(right)),
          )
        : value,
  );
  return createHash("sha256").update(content).digest("hex");
}
