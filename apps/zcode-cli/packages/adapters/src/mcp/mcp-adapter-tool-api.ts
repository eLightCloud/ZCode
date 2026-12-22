import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  type McpCallToolOptions,
  type McpCallToolRequest,
  type McpReadResourceRequest,
  type McpReadResourceResult,
  type McpServerStatus,
  type McpServerToolSnapshot,
  type McpToolCallResult,
  type McpToolDescriptor,
  mcpConfigKey,
} from "@zcode/contracts";
import { ZCODE_OFFICIAL_MCP_AUTH_TYPE } from "@zcode/shared";
import { resolve } from "node:path";
import { normalizeMcpToolDescriptor } from "./descriptor.js";
import {
  classifyInteractiveAuthorizationTrigger,
  type InteractiveAuthorizationTrigger,
} from "./oauth-errors.js";
import type { OfficialMcpServerResponseInfo } from "./official-auth.js";
import { isRetryableCallError } from "./transport-errors.js";
import {
  createMcpDeadline,
  McpTimeoutError,
  remainingMcpDeadlineMs,
  waitWithinMcpDeadline,
  withTimeout,
  type McpDeadline,
} from "./timeout.js";
import {
  DEFAULT_MCP_TIMEOUT_MS,
  MCP_RECONNECT_WAIT_MS,
  MCP_TOOLS_REFRESH_ATTEMPTS,
  MCP_TOOLS_REFRESH_INITIAL_DELAY_MS,
  MAX_TRACKED_SERVER_REQUEST_IDS,
  type McpClient,
  type McpServerRecord,
} from "./mcp-adapter-contract.js";
import {
  retainsCatalog,
  resolveAuthorizationCodeOAuthConfig,
  isRecord,
  waitForMcpRetry,
} from "./mcp-adapter-protocol.js";
import type { NodeMcpAdapterContext } from "./mcp-adapter-context.js";
export async function listTools(this: NodeMcpAdapterContext): Promise<McpToolDescriptor[]> {
  // 只读当前快照：标脏的 server 由后台刷新推进，调用方不能被刷新退避拖住。
  return Object.values(this.getToolSnapshot()).flatMap((record) => record.tools ?? []);
}

export async function callTool(
  this: NodeMcpAdapterContext,
  request: McpCallToolRequest,
  options: McpCallToolOptions = {},
): Promise<McpToolCallResult> {
  const timeoutMs =
    options.timeoutMs ??
    this.records.get(request.serverName)?.config.timeoutMs ??
    DEFAULT_MCP_TIMEOUT_MS;
  const deadline = createMcpDeadline(timeoutMs);
  const timeoutMessage = `MCP tool ${request.serverName}/${request.toolName} timed out after ${timeoutMs}ms`;
  if (options.appConnection) {
    // MCP App 只能在打开时的连接上执行：换代后拒绝，不重试，也不在调用中做授权恢复。
    const snapshot = this.appConnectionSnapshot(request.serverName);
    const current = this.records.get(request.serverName);
    if (
      !snapshot ||
      snapshot.identity !== options.appConnection.identity ||
      snapshot.generation !== options.appConnection.generation ||
      !current?.client
    )
      throw new Error("MCP App connection changed");
    options.signal?.throwIfAborted();
    return await this.callToolOnClient(
      current.client,
      request,
      remainingMcpDeadlineMs(deadline, timeoutMessage),
      options.signal,
      options.onProgress,
    );
  }

  // 模型调用晚绑定当前 client：同配置重连后的新连接直接可用，不固定连接身份。
  const record = await this.resolveConnectedRecord(
    request.serverName,
    deadline,
    timeoutMessage,
    options.signal,
  );
  // 只有调用开始时已分配 session 的 404 才表示会话过期；无状态 server 的 404 是普通错误。
  const hadSessionId =
    record.transport instanceof StreamableHTTPClientTransport &&
    record.transport.sessionId !== undefined;
  try {
    return await this.callToolOnClient(
      record.client,
      request,
      remainingMcpDeadlineMs(deadline, timeoutMessage),
      options.signal,
      options.onProgress,
    );
  } catch (error) {
    const trigger =
      record.config.type !== "stdio" && resolveAuthorizationCodeOAuthConfig(record.config)
        ? classifyInteractiveAuthorizationTrigger(error)
        : undefined;
    if (!trigger && !isRetryableCallError(error, { type: record.config.type, hadSessionId }))
      throw error;
    const revived = await this.reconnectForRetry({
      name: request.serverName,
      record,
      toolName: request.toolName,
      deadline,
      timeoutMessage,
      options,
      ...(trigger ? { trigger } : {}),
    });
    if (!revived) throw error;
    return await this.callToolOnClient(
      revived.client,
      request,
      remainingMcpDeadlineMs(deadline, timeoutMessage),
      options.signal,
      options.onProgress,
    );
  }
}

/**
 * 插件 UI 的 `ui://` 资源读取。与 callTool 共用连接等待 / 断连重连骨架（resolveConnectedRecord），
 * 保证走同一条连接与 OAuth 恢复路径；不做 tool 级 OAuth 二次恢复——资源读取失败直接冒泡，
 * 由 UI 回退到普通卡片。
 */

export async function readResource(
  this: NodeMcpAdapterContext,
  request: McpReadResourceRequest,
  options: McpCallToolOptions = {},
): Promise<McpReadResourceResult> {
  const timeoutMs =
    options.timeoutMs ??
    this.records.get(request.serverName)?.config.timeoutMs ??
    DEFAULT_MCP_TIMEOUT_MS;
  const deadline = createMcpDeadline(timeoutMs);
  const timeoutMessage = `MCP resource ${request.serverName} ${request.uri} timed out after ${timeoutMs}ms`;
  const record = await this.resolveConnectedRecord(
    request.serverName,
    deadline,
    timeoutMessage,
    options.signal,
  );
  const result = await record.client.readResource(
    { uri: request.uri },
    { signal: options.signal, timeout: remainingMcpDeadlineMs(deadline, timeoutMessage) },
  );
  return {
    contents: (result.contents ?? []).map((content) => {
      const item = content as Record<string, unknown>;
      return {
        uri: typeof item.uri === "string" ? item.uri : request.uri,
        ...(typeof item.mimeType === "string" ? { mimeType: item.mimeType } : {}),
        ...(typeof item.text === "string" ? { text: item.text } : {}),
        ...(typeof item.blob === "string" ? { blob: item.blob } : {}),
        ...(isRecord(item._meta) ? { _meta: item._meta } : {}),
      };
    }),
  };
}

/**
 * callTool / readResource 共用：等待共享 connecting 任务、对已断连 record 重连一次、
 * 返回处于 connected 的 record。抽出来是为了让资源读取与工具调用走完全相同的恢复路径。
 */
export async function resolveConnectedRecord(
  this: NodeMcpAdapterContext,
  serverName: string,
  deadline: McpDeadline,
  timeoutMessage: string,
  signal: AbortSignal | undefined,
): Promise<McpServerRecord & { client: McpClient }> {
  const pending = this.connectionTask(serverName);
  if (pending) {
    // 等待只限制本 caller 的预算，连接任务由记录持有，不能取消其他租约的连接。
    await waitWithinMcpDeadline(
      pending.then(() => undefined),
      deadline,
      timeoutMessage,
      signal,
    );
  }

  const record = this.records.get(serverName);
  if (!record?.client || record.status.status !== "connected") {
    throw new Error(`MCP server is not connected: ${serverName}`);
  }
  return record as McpServerRecord & { client: McpClient };
}

/** 连接期诊断按 server 保存；tool call request id 继续按 span 隔离。 */

export function rememberServerResponse(
  this: NodeMcpAdapterContext,
  serverName: string,
  response: OfficialMcpServerResponseInfo,
): void {
  if (
    !response.spanId &&
    response.rpcMethod !== "tools/call" &&
    this.records.get(serverName)?.status.status === "connecting"
  ) {
    if (response.failureKind) {
      this.connectionDiagnosticByServer.set(serverName, {
        failureKind: response.failureKind,
        ...(response.serverRequestId ? { serverRequestId: response.serverRequestId } : {}),
      });
    }
    return;
  }
  if (!response.spanId) return;
  if (!response.serverRequestId) return;
  // 401 重试会对同一 span 产生两条响应，后写覆盖——留下的是最终那次，正是要报的那个。
  this.serverRequestIdBySpan.set(response.spanId, response.serverRequestId);
  while (this.serverRequestIdBySpan.size > MAX_TRACKED_SERVER_REQUEST_IDS) {
    const oldest = this.serverRequestIdBySpan.keys().next();
    if (oldest.done) break;
    this.serverRequestIdBySpan.delete(oldest.value);
  }
}

/** 取出并清除该 span 的 request id。取不到返回 undefined，不做任何兜底猜测。 */

export function takeServerRequestId(
  this: NodeMcpAdapterContext,
  spanId: string | undefined,
): string | undefined {
  if (!spanId) return undefined;
  const requestId = this.serverRequestIdBySpan.get(spanId);
  if (requestId !== undefined) this.serverRequestIdBySpan.delete(spanId);
  return requestId;
}

export function getToolSnapshot(
  this: NodeMcpAdapterContext,
): Record<string, McpServerToolSnapshot> {
  const snapshot: Record<string, McpServerToolSnapshot> = {};
  for (const [name, record] of this.records) {
    // 只读内存，不发起 I/O：标脏的 server 由 list_changed 通知触发刷新，本次仍返回旧列表。
    // 保留目录的不可用记录（见 retainsCatalog）快照照常输出。
    const retainsTools =
      ["connected", "connecting"].includes(record.status.status) ||
      retainsCatalog(record.config, record.status);
    snapshot[name] = {
      status: { ...record.status },
      ...(record.toolsVersion === undefined || !retainsTools
        ? {}
        : { tools: [...record.tools], toolsVersion: String(record.toolsVersion) }),
    };
  }
  return snapshot;
}

/**
 * 授权未完成就结束（到期、失败）的记录保留了目录；执行准入时按普通连接重连一次，单飞靠 record.connecting。
 * 修复前这种状态没有任何重连入口，server 永久停在 needs-auth。期间已在别处完成授权就用最新凭据直接连上；
 * 仍需授权则发起交互授权，链接发布后等待方立即结束。只在执行准入（reauthorize）时触发，MCP App 打开不触发。
 */
export function reconnectAfterAuthorizationFailure(
  this: NodeMcpAdapterContext,
  name: string,
): Promise<McpServerStatus> | undefined {
  const record = this.records.get(name);
  if (
    !record ||
    record.connecting ||
    record.status.failureKind !== "oauth_authorization_failed" ||
    record.toolsVersion === undefined
  )
    return undefined;
  return this.startConnection(name, record.config, {}, { retainTools: true });
}

export function refreshTools(this: NodeMcpAdapterContext, name: string): Promise<void> {
  const record = this.records.get(name);
  if (!record) return Promise.resolve();
  if (!record.toolsStale || record.status.status !== "connected") return Promise.resolve();
  record.toolsRefresh ??= Promise.resolve().then(() => this.runToolsRefresh(name, record));
  return record.toolsRefresh;
}

export async function runToolsRefresh(
  this: NodeMcpAdapterContext,
  name: string,
  record: McpServerRecord,
): Promise<void> {
  // 刷新期间再收到 list_changed 会重新置脏，循环再拉一轮，保证最后一次通知不丢。
  // dirty 循环退出与清理任务槽必须同步，避免 Promise finally 前的新通知丢失。
  try {
    let failures = 0;
    while (record.toolsStale) {
      const client = record.client;
      if (!client || this.records.get(name) !== record || record.status.status !== "connected") {
        return;
      }
      record.toolsStale = false;
      const timeoutMs = record.config.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS;
      try {
        const listed = await withTimeout(
          client.listTools(),
          timeoutMs,
          `MCP server ${name} tool listing timed out after ${timeoutMs}ms`,
        );
        const tools = listed.tools.map((tool) =>
          normalizeMcpToolDescriptor(
            name,
            tool,
            record.config.timeoutMs,
            record.config.type === "http" &&
              record.config.auth?.type === ZCODE_OFFICIAL_MCP_AUTH_TYPE,
            record.config.alwaysLoad,
          ),
        );
        if (!this.commitConnected(name, record, client, tools, record.status)) return;
        failures = 0;
        this.logger?.info("MCP tool list refreshed after list_changed", {
          event: "mcp.tools.refreshed",
          mcpServerName: name,
          toolCount: record.tools.length,
        });
      } catch (error) {
        // 只留 dirty 会让一次性通知永久丢失；由连接所有者有限重试，读快照仍为纯读取。
        record.toolsStale = true;
        this.logger?.warn("MCP tool list refresh failed", {
          event: "mcp.tools.refresh_failed",
          mcpServerName: name,
          error: error instanceof Error ? error.message : String(error),
        });
        if (
          ++failures >= MCP_TOOLS_REFRESH_ATTEMPTS ||
          this.records.get(name) !== record ||
          record.abortController?.signal.aborted
        )
          return;
        try {
          await waitForMcpRetry(
            MCP_TOOLS_REFRESH_INITIAL_DELAY_MS * 2 ** (failures - 1),
            record.abortController?.signal,
          );
        } catch {
          return;
        } // 连接关闭或换代后，重试任务随 owner 取消。
      }
    }
  } finally {
    record.toolsRefresh = undefined;
  }
}

/**
 * 工具调用重试前的唯一入口：自己的记录仍是当前记录时先发起重连（授权错误走调用期授权），
 * 再在 `min(重连等待上限, 剩余预算)` 内等待当前连接任务。修复前会话过期、未发送和授权失效
 * 各有一条恢复路径和各自的目标校验；现在只检查连接是否仍属于这次调用：
 * adapter 未关闭、配置键相同、已连接、工具仍存在、租约持有方允许。
 */
export async function reconnectForRetry(
  this: NodeMcpAdapterContext,
  input: {
    name: string;
    record: McpServerRecord & { client: McpClient };
    toolName: string;
    deadline: McpDeadline;
    timeoutMessage: string;
    options: McpCallToolOptions;
    trigger?: InteractiveAuthorizationTrigger;
  },
): Promise<(McpServerRecord & { client: McpClient }) | undefined> {
  const { name, record, options } = input;
  if (this.closed) return undefined;
  if (this.records.get(name) === record && record.status.status === "connected") {
    if (input.trigger) {
      this.logger?.warn("MCP tool call requires OAuth authorization", {
        event: "mcp.oauth.tool_call.authorization_required",
        mcpServerName: name,
        oauthTriggerReason: input.trigger.reason,
        status: "started",
        toolName: input.toolName,
      });
      void this.startConnection(name, record.config, {}, { oauthTrigger: input.trigger });
    } else {
      // 服务端返回连接关闭时不会触发 onerror；由这里使当前连接失效。
      this.invalidateConnection(name, this.connectionGenerations.get(name) ?? 0, record.client);
    }
  }
  const pending = this.records.get(name);
  // 授权链接已发布时不再等待：这次调用以原始错误结束，由 core 按 needs-auth 状态改写结果，授权在后台继续。
  if (pending?.connecting && !pending.status.authorization) {
    const capAt = Date.now() + MCP_RECONNECT_WAIT_MS;
    const authorization = this.watchAuthorizationLink(name);
    try {
      await waitWithinMcpDeadline(
        // 修复原因：调用期授权要等用户在浏览器里操作，修复前这次调用等满 30 s 才以工具超时结束，
        // 模型不知道需要用户授权。链接发布即结束等待。
        Promise.race([pending.connecting.then(() => undefined), authorization.published]),
        { ...input.deadline, expiresAt: Math.min(input.deadline.expiresAt, capAt) },
        input.timeoutMessage,
        options.signal,
      );
    } catch (error) {
      // 修复原因：重连等待上限先到时修复前报"工具超时"，模型误以为工具本身超时；返回原始错误。
      // 调用自身的预算先到期仍是工具超时。
      if (!(error instanceof McpTimeoutError) || capAt >= input.deadline.expiresAt) throw error;
      return undefined;
    } finally {
      authorization.dispose();
    }
  }
  options.signal?.throwIfAborted();
  const current = this.records.get(name);
  if (
    this.closed ||
    !current?.client ||
    current.status.status !== "connected" ||
    mcpConfigKey(current.config) !== mcpConfigKey(record.config) ||
    !current.tools.some((tool) => tool.toolName === input.toolName) ||
    options.retryAllowed?.() === false
  )
    return undefined;
  return current as McpServerRecord & { client: McpClient };
}
