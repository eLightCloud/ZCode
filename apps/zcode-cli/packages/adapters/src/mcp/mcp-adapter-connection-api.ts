import {
  type McpConnectionSnapshot,
  type McpConnectOptions,
  type McpServerConfig,
  type McpServerStatus,
  type McpWaitForServerOptions,
  mcpConfigKey,
} from "@zcode/contracts";
import { resolve } from "node:path";
import { McpTimeoutError, withTimeout } from "./timeout.js";
import {
  MCP_RECOVERY_ATTEMPTS,
  MCP_RECOVERY_INITIAL_DELAY_MS,
  DEFAULT_MCP_TIMEOUT_MS,
  MCP_PING_TIMEOUT_MS,
  type McpServerRecord,
  type StartConnectionMode,
} from "./mcp-adapter-contract.js";
import { isPeerAnsweredError, waitForMcpRetry } from "./mcp-adapter-protocol.js";
import type { NodeMcpAdapterContext } from "./mcp-adapter-context.js";
export async function connectConfiguredServers(
  this: NodeMcpAdapterContext,
  servers: Record<string, McpServerConfig>,
  options: McpConnectOptions = {},
): Promise<McpConnectionSnapshot> {
  const startedAt = Date.now();
  const serverNames = Object.keys(servers);
  this.logger?.info("MCP configured servers connection started", {
    event: "mcp.configured_servers.connect.started",
    serverCount: serverNames.length,
    serverNames,
    status: "started",
  });
  const configuredNames = new Set(Object.keys(servers));
  // 先同步撤下旧记录并登记全部新记录，不能让新配置读取或缓存旧目录。
  const disconnecting = Array.from(this.records.keys())
    .filter((name) => !configuredNames.has(name))
    .map((name) => this.disconnectServer(name));
  const connecting = Object.entries(servers).map(([name, config]) =>
    this.connectServer(name, config, options),
  );
  await Promise.all([...disconnecting, ...connecting]);

  const statuses = await this.status();
  const tools = await this.listTools();
  const statusCounts = Object.values(statuses).reduce<Record<string, number>>((counts, status) => {
    counts[status.status] = (counts[status.status] ?? 0) + 1;
    return counts;
  }, {});
  this.logger?.info("MCP configured servers connection completed", {
    durationMs: Date.now() - startedAt,
    event: "mcp.configured_servers.connect.completed",
    serverCount: serverNames.length,
    status: "completed",
    statusCounts,
    toolCount: tools.length,
  });
  return {
    statuses,
    tools,
  };
}

export async function connectServer(
  this: NodeMcpAdapterContext,
  name: string,
  config: McpServerConfig,
  options: McpConnectOptions = {},
): Promise<McpServerStatus> {
  const existing = this.records.get(name);
  // 相同配置只复用当前记录；显式断开后的记录不再代表这份配置，需要重新连接。
  if (
    existing &&
    existing.status.status !== "disconnected" &&
    mcpConfigKey(existing.config) === mcpConfigKey(config)
  ) {
    return options.revalidate
      ? this.revalidateConnection(name, existing, options)
      : this.waitForSharedConnection(name, existing, options);
  }
  return this.startConnection(name, config, options);
}

export async function disconnectServer(
  this: NodeMcpAdapterContext,
  name: string,
): Promise<McpServerStatus | undefined> {
  const record = this.records.get(name);
  if (!record) return undefined;

  this.nextConnectionGeneration(name);
  const status = this.createStatus(record.config, "disconnected");
  this.records.set(name, {
    config: record.config,
    status,
    tools: [],
  });
  this.notifySnapshot();
  // 关闭只操作旧记录对象；迟到完成不能覆盖随后建立的新连接。
  await this.closeRecord(name, record);
  return status;
}

export async function status(
  this: NodeMcpAdapterContext,
): Promise<Record<string, McpServerStatus>> {
  return Object.fromEntries(
    Object.entries(this.getToolSnapshot()).map(([name, record]) => [name, record.status]),
  );
}

// HTTP/SSE MCP 服务被停掉时不会派发 onclose（没有常驻流可断），record 会长期停在
// connected；设置页刷新读到的就是这份"无声死亡"的旧快照，看起来像刷新按钮没生效。
// ping 是 MCP 基础协议方法，用它把 transport 存活性显式化。

// HTTP/SSE MCP 服务被停掉时不会派发 onclose（没有常驻流可断），record 会长期停在
// connected；设置页刷新读到的就是这份"无声死亡"的旧快照，看起来像刷新按钮没生效。
// ping 是 MCP 基础协议方法，用它把 transport 存活性显式化。
export async function pingServer(
  this: NodeMcpAdapterContext,
  name: string,
  options: { timeoutMs?: number } = {},
): Promise<boolean> {
  const record = this.records.get(name);
  if (!record?.client || record.status.status !== "connected") {
    return false;
  }
  const timeoutMs = Math.min(
    options.timeoutMs ?? MCP_PING_TIMEOUT_MS,
    record.config.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS,
  );
  const generation = this.connectionGenerations.get(name) ?? 0;
  try {
    await record.client.ping({ timeout: timeoutMs });
    return true;
  } catch (error) {
    // server 回了 JSON-RPC 错误（例如未实现 ping）说明连接本身是活的，不能据此拆连接。
    if (isPeerAnsweredError(error)) {
      return true;
    }
    // 探测失败与 transport 断连共用失效入口：远程保留 pending 目录进入恢复，stdio 进入 failed。
    // 修复前 stdio 只把状态改成 disconnected，既不关闭仍在运行的进程，也不发布终态。
    const { client, transport } = record;
    if (this.invalidateConnection(name, generation, client) && record.config.type === "stdio")
      void this.closeClientAndTransport(name, client, transport);
    this.logger?.warn("MCP server ping failed", {
      ...this.connectionContext,
      error: error instanceof Error ? error.message : String(error),
      event: "mcp.server.ping.failed",
      mcpServerName: name,
      status: "failed",
      transport: record.config.type,
    });
    return false;
  }
}

export async function close(this: NodeMcpAdapterContext): Promise<void> {
  this.closed = true;
  const startedAt = Date.now();
  const serverCount = this.records.size;
  for (const name of this.records.keys()) {
    this.nextConnectionGeneration(name);
  }
  await Promise.all(Array.from(this.records.keys()).map((name) => this.closeRecord(name)));
  this.records.clear();
  this.snapshotListeners.clear();
  this.connectionDiagnosticByServer.clear();
  this.logger?.info("MCP adapter closed", {
    durationMs: Date.now() - startedAt,
    event: "mcp.adapter.closed",
    serverCount,
    status: "completed",
  });
}

export function onSnapshotChanged(this: NodeMcpAdapterContext, listener: () => void): () => void {
  this.snapshotListeners.add(listener);
  return () => {
    this.snapshotListeners.delete(listener);
  };
}

export function notifySnapshot(this: NodeMcpAdapterContext): void {
  if (this.snapshotNotificationPending) return;
  this.snapshotNotificationPending = true;
  queueMicrotask(() => {
    this.snapshotNotificationPending = false;
    for (const listener of this.snapshotListeners) {
      // 修复前一个 listener 抛错会在 microtask 里成为未捕获异常（CLI 按致命错误退出），
      // 后面的 listener 也收不到通知。分发边界隔离每个订阅者，错误记 error 日志。
      try {
        listener();
      } catch (error) {
        this.logger?.error(
          "MCP snapshot listener failed",
          error instanceof Error ? error : new Error(String(error)),
          { event: "mcp.snapshot.listener_failed" },
        );
      }
    }
  });
}

export async function startConnection(
  this: NodeMcpAdapterContext,
  name: string,
  config: McpServerConfig,
  options: McpConnectOptions,
  mode: StartConnectionMode = {},
): Promise<McpServerStatus> {
  const { recovering = false, oauthTrigger, retainTools = false } = mode;
  // 修复原因：close() 等待旧连接关闭期间，修复前仍可登记新记录；close 随后清空记录，
  // 新连接完成时读不到记录而抛 TypeError。关闭后不再启动连接，也不登记记录。
  if (this.closed) return this.createStatus(config, "disconnected");
  // 恢复、调用期授权与授权失败后的重连都保留已公告的目录，避免 pending 期间工具被误判为消失。
  const keepTools = recovering || oauthTrigger !== undefined || retainTools;
  // 配置变化、显式重连等非恢复连接重新开始计数。
  if (!recovering) this.builtinRestarts.delete(name);
  const startedAt = Date.now();
  const timeoutMs = config.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS;
  const generation = this.nextConnectionGeneration(name);
  this.lastOfficialAuthKind.delete(name);
  this.connectionDiagnosticByServer.delete(name);
  this.logger?.info("MCP server connection started", {
    event: "mcp.server.connect.started",
    mcpServerName: name,
    status: "started",
    timeoutMs,
    transport: config.type,
  });
  const previous = this.records.get(name);

  if (config.enabled === false) {
    const status = this.createStatus(config, "disabled");
    this.records.set(name, { config, status, tools: [] });
    this.notifySnapshot();
    await this.closeRecord(name, previous);
    this.logger?.info("MCP server connection skipped", {
      durationMs: Date.now() - startedAt,
      event: "mcp.server.connect.skipped",
      mcpServerName: name,
      status: "completed",
      transport: config.type,
    });
    return status;
  }

  const abortController = new AbortController();
  const connectingStatus = this.createStatus(config, "connecting");
  const record: McpServerRecord = {
    abortController,
    config,
    status: keepTools
      ? this.createStatus(config, "connecting", { toolCount: previous?.tools.length })
      : connectingStatus,
    tools: keepTools ? (previous?.tools ?? []) : [],
    toolsVersion: keepTools ? previous?.toolsVersion : undefined,
  };
  // 修复原因：过去先 await 关闭旧连接再登记新记录，这段间隙里 waitForServer 只能看到旧的
  // connected/failed 记录，会立即报告"已结束"。现在同步登记新的 connecting 记录，再关闭旧记录对象。
  this.records.set(name, record);
  this.notifySnapshot();
  const connecting = (async () => {
    if (previous) await this.closeRecord(name, previous);
    let status = record.status;
    const attempts = recovering ? MCP_RECOVERY_ATTEMPTS : 1;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt > 0)
        await waitForMcpRetry(
          MCP_RECOVERY_INITIAL_DELAY_MS * 2 ** (attempt - 1),
          abortController.signal,
        );
      if (abortController.signal.aborted || !this.isCurrentConnection(name, generation))
        return this.records.get(name)?.status ?? record.status;
      status = await this.openServerConnection({
        config,
        generation,
        name,
        interactive: !recovering,
        oauthAuthorizationTimeoutMs: options.oauthAuthorizationTimeoutMs,
        ...(attempt === 0 && oauthTrigger ? { oauthTrigger } : {}),
        abortController,
        timeoutMs,
        workingDirectory: options.workingDirectory ?? this.workingDirectory,
      });
      // 需要授权时结束恢复：恢复期不弹交互授权，重试也不会成功。
      if (
        status.status === "connected" ||
        status.status === "disabled" ||
        status.status === "untrusted" ||
        status.failureKind === "official_origin_untrusted" ||
        status.failureKind === "oauth_authorization_failed"
      )
        break;
    }
    return status;
  })()
    .catch((error) => {
      if (abortController.signal.aborted || !this.isCurrentConnection(name, generation))
        return this.records.get(name)?.status ?? record.status;
      return this.failConnection({ name, config, generation, startedAt, error });
    })
    .then((status) => {
      // 连接任务末尾是失败的唯一提交方；修复前 failConnection 也提交，订阅者会收到两次终态。
      if (this.isCurrentConnection(name, generation) && record.status.status !== "connected") {
        this.commitUnavailable(name, record, status);
      }
      return this.records.get(name)?.status ?? status;
    });
  record.connecting = connecting;
  // 过去 `oauthAuthorizationTimeoutMs`（session 的 15 秒）被当成 OAuth 事务寿命，
  // 15 秒后连同 callback listener 一起关掉，真人根本来不及在浏览器里完成授权（现场证据：
  // 一次成功授权耗时约 74 秒）。现在它只作为**本 caller 的等待预算**：到点返回当时的
  // snapshot（含授权 URL），后台连接与 300 秒授权事务继续存活。
  return await this.waitForSharedConnection(name, record, options);
}

export async function revalidateConnection(
  this: NodeMcpAdapterContext,
  name: string,
  record: McpServerRecord,
  options: McpConnectOptions,
): Promise<McpServerStatus> {
  const state = record.status.status;
  // 进行中的连接/恢复/授权只报告当前状态，重复刷新不能替换已有任务。
  if (state === "connecting" || state === "disabled" || state === "untrusted") {
    return record.status;
  }
  if (state === "connected") {
    // 探测无副作用；caller 取消只结束自己的等待，探测结果仍由失效入口处理。
    const alive = await withTimeout(
      this.pingServer(name),
      undefined,
      "MCP server revalidation cancelled",
      options.signal,
    ).catch(() => undefined);
    if (alive !== false) return this.records.get(name)?.status ?? record.status;
  }
  const current = this.records.get(name);
  // 远程探测失败已由失效入口换成恢复记录：报告当前状态，不替换恢复，也不等它结束。
  if (current !== record) return current?.status ?? record.status;
  return this.startConnection(name, record.config, { ...options, revalidate: false });
}

export async function waitForServer(
  this: NodeMcpAdapterContext,
  name: string,
  options: McpWaitForServerOptions,
): Promise<{ timedOut: boolean }> {
  options.signal?.throwIfAborted();
  // 修复原因：MCP App 打开也传 reconnect，过去会走授权失败重连并发起交互授权；授权只挂在执行准入上。
  const connecting = options.reconnect
    ? (this.connectionTask(name) ??
      (options.reauthorize ? this.reconnectAfterAuthorizationFailure(name) : undefined))
    : this.records.get(name)?.connecting;
  const record = this.records.get(name);
  if (!connecting || record?.status.authorization) return { timedOut: false };
  const authorization = this.watchAuthorizationLink(name);
  try {
    // 复用同一个启动 Promise；成功、失败或转为授权 pending 都代表"本次等待结束"，结果由调用方读快照。
    await withTimeout(
      Promise.race([
        connecting.then(
          () => undefined,
          () => undefined,
        ),
        authorization.published,
      ]),
      options.timeoutMs,
      `MCP server ${name} startup wait timed out after ${options.timeoutMs}ms`,
      options.signal,
    );
    return { timedOut: false };
  } catch (error) {
    if (error instanceof McpTimeoutError) return { timedOut: true };
    throw error;
  } finally {
    authorization.dispose();
  }
}

/** 授权链接发布时结束等待；只登记 waiter，不取消授权或共享连接。 */
export function watchAuthorizationLink(
  this: NodeMcpAdapterContext,
  name: string,
): { published: Promise<void>; dispose(): void } {
  const published = Promise.withResolvers<void>();
  const waiters = this.authorizationWaiters.get(name) ?? new Set<() => void>();
  this.authorizationWaiters.set(name, waiters);
  waiters.add(published.resolve);
  return {
    published: published.promise,
    dispose: () => {
      waiters.delete(published.resolve);
      if (waiters.size === 0 && this.authorizationWaiters.get(name) === waiters) {
        this.authorizationWaiters.delete(name);
      }
    },
  };
}
