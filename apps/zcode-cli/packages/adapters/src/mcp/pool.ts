import type { McpConnectionPool, McpConnectionPoolOptions, PoolEntry } from "./pool-contract.js";
import { createPooledMcpLeaseFactory } from "./pool-lease.js";
export type {
  CreateMcpAdapterForPoolInput,
  McpConnectionContext,
  McpConnectionPoolOptions,
  McpConnectionPool,
} from "./pool-contract.js";

const DEFAULT_IDLE_GRACE_MS = 30_000;

export function createMcpConnectionPool(options: McpConnectionPoolOptions): McpConnectionPool {
  const entries = new Map<string, PoolEntry>();
  const idleGraceMs = options.idleGraceMs ?? DEFAULT_IDLE_GRACE_MS;
  const logger = options.logger?.child({ module: "adapters.mcp.pool" });
  const poolState: { closed: boolean; leaseSequence: number; closePromise?: Promise<void> } = {
    closed: false,
    leaseSequence: 0,
  };
  const closingEntries = new Set<Promise<void>>();
  const snapshotListeners = new Set<() => void>();
  const notifySnapshot = () => {
    for (const listener of snapshotListeners) {
      // 监听者属于不同会话：一个会话的错误不能中断其他会话的通知，也不能变成未捕获异常。
      try {
        listener();
      } catch (error) {
        logger?.error(
          "MCP snapshot listener failed",
          error instanceof Error ? error : new Error(String(error)),
          { event: "mcp.snapshot.listener_failed" },
        );
      }
    }
  };

  const closeEntry = (entry: PoolEntry): Promise<void> => {
    if (entry.closing) return entry.closing;
    const startedAt = Date.now();
    const closing = (async () => {
      if (entry.closeTimer) clearTimeout(entry.closeTimer);
      entry.closeTimer = undefined;
      if (entries.get(entry.key) === entry) entries.delete(entry.key);
      entry.controller.abort(new Error("MCP connection closed"));
      try {
        await entry.adapter.close();
        logger?.info("MCP pooled connection closed", {
          ...entry.connectionContext,
          durationMs: Date.now() - startedAt,
          event: "mcp.pool.connection.closed",
          mcpServerName: entry.serverName,
          status: "completed",
        });
      } catch (error) {
        logger?.warn("MCP pooled connection close failed", {
          ...entry.connectionContext,
          durationMs: Date.now() - startedAt,
          error: error instanceof Error ? error.message : String(error),
          event: "mcp.pool.connection.close.failed",
          mcpServerName: entry.serverName,
        });
        throw error;
      } finally {
        options.telemetry?.unregisterConnection({
          connectionId: entry.connectionContext.mcpConnectionId,
        });
      }
    })();
    entry.closing = closing;
    closingEntries.add(closing);
    const finished = () => closingEntries.delete(closing);
    void closing.then(finished, finished);
    return closing;
  };
  const closeIdleEntry = (entry: PoolEntry): void => {
    // closeEntry 已按连接记录一次；后台宽限回收不向无人等待的 Promise 传播。
    void closeEntry(entry).catch(() => undefined);
  };
  const scheduleClose = (entry: PoolEntry): void => {
    if (entry.closeTimer) return;
    if (idleGraceMs <= 0) {
      closeIdleEntry(entry);
      return;
    }
    entry.closeTimer = setTimeout(() => {
      entry.closeTimer = undefined;
      if (entry.refs.size === 0) closeIdleEntry(entry);
    }, idleGraceMs);
    entry.closeTimer.unref?.();
  };

  const acquireLease = createPooledMcpLeaseFactory(
    poolState,
    entries,
    options,
    logger,
    scheduleClose,
    closeEntry,
    closeIdleEntry,
    notifySnapshot,
    snapshotListeners,
  );

  return {
    acquireLease,
    async close(): Promise<void> {
      if (!poolState.closePromise) {
        poolState.closed = true;
        for (const entry of [...entries.values()]) closeEntry(entry);
        // final lease close 已将 entry 摘出可复用索引，仍须等同一批 adapter 完成。
        poolState.closePromise = Promise.allSettled([...closingEntries]).then((results) => {
          const errors = results.flatMap((result) =>
            result.status === "rejected" ? [result.reason] : [],
          );
          if (errors.length) throw new AggregateError(errors, "MCP pool cleanup failed");
        });
      }
      await poolState.closePromise;
    },
    stats() {
      return {
        activeConnections: entries.size,
        pendingCloseConnections: [...entries.values()].filter((entry) => entry.refs.size === 0)
          .length,
      };
    },
  };
}
