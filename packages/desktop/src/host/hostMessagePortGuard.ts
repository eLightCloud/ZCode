import type { IChannelServer } from "@zcode/rpc";
import {
  hostIncomingMessageSchema,
  type LocalRuntimeMaintenance,
  type RuntimeMaintenanceParams,
} from "@zcode/shared";

export interface CloseableTransferredPort {
  close(): void;
}

export interface HostIncomingMessageEventLike {
  data: unknown;
  ports: readonly CloseableTransferredPort[];
}

function closeTransferredPort(port: CloseableTransferredPort | undefined): void {
  try {
    port?.close();
  } catch {
    // rejection cleanup 是 best effort；close 异常不能遮蔽原始 schema/初始化错误。
  }
}

/** schema invalid 时 transferred port 不会再被任何 ChannelServer 接管，必须就地关闭。 */
export function parseHostIncomingMessageEvent(
  event: HostIncomingMessageEventLike,
): ReturnType<typeof hostIncomingMessageSchema.safeParse> {
  // clean pnpm install 下 zod 会位于 @zcode/shared 私有 node_modules；导出函数若
  // 依赖推断返回型，.d.ts 会引用不可移植的私有 ZodSafeParseResult 路径。
  const result = hostIncomingMessageSchema.safeParse(event.data);
  if (!result.success) {
    for (const port of event.ports) closeTransferredPort(port);
  }
  return result;
}

/** AttachServicePort 早于 activeServices 就绪时拒绝并关闭，避免远端 RPC 永久 pending。 */
export function rejectUnavailableAttachedServicePort(
  port: CloseableTransferredPort,
  servicesReady: boolean,
): boolean {
  if (servicesReady) return false;
  closeTransferredPort(port);
  return true;
}

/** Own admission across all local and remote attachments, including calls whose ports closed. */
export function createHostUpdateReadiness(
  busy: () => boolean,
  log: (event: string, operationId: string) => void,
) {
  let maintenance: LocalRuntimeMaintenance | undefined;
  let owner: string | undefined;
  let calls = 0;

  async function check({ action, operationId }: RuntimeMaintenanceParams): Promise<boolean> {
    if (!maintenance || (owner && owner !== operationId)) return false;
    try {
      if (action !== "cancel") {
        if (calls || busy() || (action === "status" && !owner)) return false;
        // Hold synchronously before awaiting the CLI. The local maintenance owner serializes
        // a later cancel behind any pending begin, even when main already timed out.
        owner = operationId;
      } else if (!owner) return true;
      const result = await maintenance({ action, operationId, mode: "pause" });
      if (owner !== operationId) return false;
      if (action !== "cancel") {
        return result.state === "held" && result.operationId === operationId && !calls && !busy();
      }
      if (result.state === "released") {
        owner = undefined;
        return true;
      }
    } catch {
      log("update.readiness.host_error", operationId);
    }
    if (action === "cancel" && owner === operationId) {
      // A suspended CLI may answer after the first cancellation expired. Keep admission closed
      // until the exact local owner confirms release. Never retry the install itself.
      log("update.readiness.release_unconfirmed", operationId);
      setTimeout(() => {
        if (owner === operationId) void check({ action, operationId });
      }, 1_000).unref();
    }
    return false;
  }

  return {
    configure: (capability: LocalRuntimeMaintenance) => {
      maintenance = capability;
    },
    reserved: () => owner !== undefined,
    check,
    protect(server: IChannelServer): IChannelServer {
      return {
        registerChannel(name, channel) {
          server.registerChannel(name, {
            listen: channel.listen.bind(channel),
            async call<T>(...args: Parameters<typeof channel.call>) {
              if (owner) throw new Error("Desktop restart admission closed");
              calls++;
              try {
                return await channel.call<T>(...args);
              } finally {
                calls--;
              }
            },
          });
        },
      };
    },
  };
}
