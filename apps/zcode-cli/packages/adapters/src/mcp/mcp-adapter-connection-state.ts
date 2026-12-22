import {
  type McpServerConfig,
  type McpServerStatus,
  type McpToolDescriptor,
  mcpConfigKey,
} from "@zcode/contracts";
import { createHash } from "node:crypto";
import {
  MCP_BUILTIN_RESTART_LIMIT,
  MCP_BUILTIN_RESTART_WINDOW_MS,
  type McpClient,
  type McpServerRecord,
} from "./mcp-adapter-contract.js";
import { retainsCatalog } from "./mcp-adapter-protocol.js";
import type { NodeMcpAdapterContext } from "./mcp-adapter-context.js";
export function onAppConnectionInvalidated(
  this: NodeMcpAdapterContext,
  name: string,
  listener: () => void,
): () => void {
  const listeners = this.appConnectionListeners.get(name) ?? new Set();
  listeners.add(listener);
  this.appConnectionListeners.set(name, listeners);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) this.appConnectionListeners.delete(name);
  };
}

export function appConnectionSnapshot(
  this: NodeMcpAdapterContext,
  name: string,
): { identity: string; generation: number } | null {
  const record = this.records.get(name);
  if (!record?.client || record.status.status !== "connected") return null;
  // 只向宿主输出摘要；配置中的凭据不进入协议或日志。配置身份与连接复用使用同一个 key。
  return {
    identity: createHash("sha256")
      .update(
        JSON.stringify([
          process.platform,
          process.execPath,
          this.workingDirectory ?? "",
          name,
          mcpConfigKey(record.config),
        ]),
      )
      .digest("hex"),
    generation: this.connectionGenerations.get(name) ?? 0,
  };
}

export function nextConnectionGeneration(this: NodeMcpAdapterContext, name: string): number {
  const generation = (this.connectionGenerations.get(name) ?? 0) + 1;
  this.connectionGenerations.set(name, generation);
  // 回调可能增删监听器；先固定本次通知的接收者。
  for (const listener of Array.from(this.appConnectionListeners.get(name) ?? [])) listener();
  return generation;
}

export function isCurrentConnection(
  this: NodeMcpAdapterContext,
  name: string,
  generation: number,
): boolean {
  return this.connectionGenerations.get(name) === generation;
}

export function updateCurrentRecord(
  this: NodeMcpAdapterContext,
  name: string,
  generation: number,
  patch: Partial<Pick<McpServerRecord, "client" | "transport">>,
): void {
  if (!this.isCurrentConnection(name, generation)) return;
  const record = this.records.get(name);
  if (!record) return;
  Object.assign(record, patch);
}

export function updateCurrentRecordStatus(
  this: NodeMcpAdapterContext,
  name: string,
  generation: number,
  patch: Partial<McpServerStatus>,
): void {
  if (!this.isCurrentConnection(name, generation)) return;
  const record = this.records.get(name);
  if (!record) return;
  record.status = {
    ...record.status,
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  this.notifySnapshot();
}

export function createStatus(
  this: NodeMcpAdapterContext,
  config: McpServerConfig,
  status: McpServerStatus["status"],
  extra: {
    authorization?: McpServerStatus["authorization"];
    error?: string;
    errorCode?: string;
    failureKind?: McpServerStatus["failureKind"];
    protocolEra?: McpServerStatus["protocolEra"];
    serverRequestId?: string;
    toolCount?: number;
  } = {},
): McpServerStatus {
  return {
    status,
    transport: config.type,
    toolCount: extra.toolCount ?? 0,
    updatedAt: new Date().toISOString(),
    authorization: extra.authorization,
    error: extra.error,
    errorCode: extra.errorCode,
    failureKind: extra.failureKind,
    protocolEra: extra.protocolEra,
    serverRequestId: extra.serverRequestId,
  };
}

/** 执行准入与 MCP App 打开时调用：复用已有任务；显式断开或 stdio 意外断连的记录重新连接。 */
export function connectionTask(
  this: NodeMcpAdapterContext,
  name: string,
): Promise<McpServerStatus> | undefined {
  const record = this.records.get(name);
  if (!record || record.connecting) return record?.connecting;
  if (
    record.status.status === "disconnected" ||
    record.status.failureKind === "unexpected_disconnect"
  )
    // 保留了目录的记录（内建 server 超过重启上限）重连期间目录不变；其余记录没有目录，行为不变。
    return this.startConnection(
      name,
      record.config,
      {},
      { retainTools: record.toolsVersion !== undefined },
    );
  return undefined;
}

/** 失效先撤销执行资格并登记恢复，所有事件与探测共用同一个转换。 */
export function invalidateConnection(
  this: NodeMcpAdapterContext,
  name: string,
  generation: number,
  client: McpClient,
): boolean {
  const record = this.records.get(name);
  if (!this.isCurrentConnection(name, generation) || record?.client !== client) return false;
  if (record.status.status !== "connected") {
    // discovery 的响应与断连可能相邻到达；已关闭的候选不能随后提交为 ready。
    record.client = undefined;
    return false;
  }
  // 修复原因：内建 node_repl 进程被外部终止（例如 `pkill -f node`）后过去按普通 stdio 进入 failed。
  // 会话视图在下一步撤下它的工具，模型不再调用，执行准入重连到不了；同 workspace 的新会话
  // 也复用这条 failed 记录，整个 workspace 的 node_repl 一直不可用。内建 server 不在设置页列出，
  // 用户也无法手动重连，所以由 adapter 立即走后台恢复，并限制重启频率。
  if (
    record.config.type === "http" ||
    record.config.type === "sse" ||
    this.admitBuiltinRestart(name, record.config)
  ) {
    // 同步关闭旧 client：在途请求（包括触发失效的那次）一律以连接关闭结束，HTTP 调用据此重试一次；
    // 结果不取决于关闭任务与各请求错误传播的先后。
    client.onclose = undefined;
    void client.close().catch(() => undefined);
    // 同步登记 pending 并保留有效目录；关闭旧连接、有限重试由同一任务完成。
    void this.startConnection(name, record.config, {}, { recovering: true });
  } else {
    this.nextConnectionGeneration(name);
    record.abortController?.abort(new Error("MCP connection closed"));
    this.commitUnavailable(
      name,
      record,
      this.createStatus(record.config, "failed", {
        error: "MCP server connection closed unexpectedly",
        errorCode: "ConnectionClosed",
        failureKind: "unexpected_disconnect",
      }),
    );
  }
  return true;
}

/**
 * 来源 builtin 的 stdio server 意外退出后能否自动重启：窗口内未到上限就登记这一次。
 * builtin 包括宿主注入的 node_repl 和官方市场插件声明的 server。
 */
export function admitBuiltinRestart(
  this: NodeMcpAdapterContext,
  name: string,
  config: McpServerConfig,
): boolean {
  if (config.type !== "stdio" || config.source?.kind !== "builtin") return false;
  const now = Date.now();
  const recent = (this.builtinRestarts.get(name) ?? []).filter(
    (restartedAt) => now - restartedAt < MCP_BUILTIN_RESTART_WINDOW_MS,
  );
  const admitted = recent.length < MCP_BUILTIN_RESTART_LIMIT;
  if (admitted) recent.push(now);
  else
    this.logger?.warn("MCP built-in server restart limit reached", {
      event: "mcp.server.restart.limit_reached",
      mcpServerName: name,
      restartCount: recent.length,
      windowMs: MCP_BUILTIN_RESTART_WINDOW_MS,
    });
  this.builtinRestarts.set(name, recent);
  return admitted;
}

/** discovery 与目录刷新共用提交：先验证来源，再一次写入状态、目录和任务槽，最后通知。 */
export function commitConnected(
  this: NodeMcpAdapterContext,
  name: string,
  record: McpServerRecord,
  client: McpClient,
  tools: McpToolDescriptor[],
  status: McpServerStatus,
): boolean {
  if (
    this.records.get(name) !== record ||
    record.client !== client ||
    record.abortController?.signal.aborted ||
    status.status !== "connected"
  )
    return false;
  record.status = { ...status, toolCount: tools.length };
  record.tools = tools;
  record.toolsVersion = ++this.toolsVersionCounter;
  record.connecting = undefined;
  this.notifySnapshot();
  return true;
}

/** 终态与目录一次写入；迟到任务只能结束自己的记录。 */
export function commitUnavailable(
  this: NodeMcpAdapterContext,
  name: string,
  record: McpServerRecord,
  status: McpServerStatus,
): void {
  if (this.records.get(name) !== record) return;
  record.status = status;
  // 修复原因：授权未完成就结束、内建 server 超过重启上限时，修复前清空目录，工具离开模型视图，
  // 执行准入的重连没有入口。这两种保留目录，下一次执行准入重连；其他失败仍清空。
  if (!retainsCatalog(record.config, status)) {
    record.tools = [];
    record.toolsVersion = undefined;
  }
  record.connecting = undefined;
  this.notifySnapshot();
}
