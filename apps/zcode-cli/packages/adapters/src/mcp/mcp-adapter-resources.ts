import { SdkError, SdkErrorCode } from "@modelcontextprotocol/client";
import {
  type McpCallToolOptions,
  type McpListResourcesRequest,
  type McpListResourcesResult,
  type McpListResourceTemplatesResult,
  type McpResourceSubscriptionRequest,
  McpResourceSubscribeUnsupportedError,
} from "@zcode/contracts";
import { resolve } from "node:path";
import {
  createMcpDeadline,
  remainingMcpDeadlineMs,
  waitWithinMcpDeadline,
  type McpDeadline,
} from "./timeout.js";
import {
  DEFAULT_MCP_TIMEOUT_MS,
  type McpClient,
  MCP_NOTIFICATION_TOOLS_LIST_CHANGED,
  MCP_NOTIFICATION_RESOURCES_UPDATED,
  MCP_NOTIFICATION_RESOURCES_LIST_CHANGED,
  MCP_NOTIFICATION_MESSAGE,
  type McpServerRecord,
} from "./mcp-adapter-contract.js";
import { pickResourceDescriptor, isPeerAnsweredError } from "./mcp-adapter-protocol.js";
import type { NodeMcpAdapterContext } from "./mcp-adapter-context.js";
/** `resources/list`，分页游标透传。 */

export async function listResources(
  this: NodeMcpAdapterContext,
  request: McpListResourcesRequest,
  options: McpCallToolOptions = {},
): Promise<McpListResourcesResult> {
  const { record, deadline, timeoutMessage } = await this.resolveForResourceRequest(
    request.serverName,
    "resources/list",
    options,
  );
  const result = await record.client.listResources(
    request.cursor ? { cursor: request.cursor } : {},
    { signal: options.signal, timeout: remainingMcpDeadlineMs(deadline, timeoutMessage) },
  );
  return {
    resources: (result.resources ?? []).map((resource) => {
      const { uri, ...rest } = pickResourceDescriptor(resource);
      return { uri: uri ?? "", ...rest };
    }),
    ...(typeof result.nextCursor === "string" ? { nextCursor: result.nextCursor } : {}),
  };
}

export async function listResourceTemplates(
  this: NodeMcpAdapterContext,
  request: McpListResourcesRequest,
  options: McpCallToolOptions = {},
): Promise<McpListResourceTemplatesResult> {
  const { record, deadline, timeoutMessage } = await this.resolveForResourceRequest(
    request.serverName,
    "resources/templates/list",
    options,
  );
  const result = await record.client.listResourceTemplates(
    request.cursor ? { cursor: request.cursor } : {},
    { signal: options.signal, timeout: remainingMcpDeadlineMs(deadline, timeoutMessage) },
  );
  return {
    resourceTemplates: (result.resourceTemplates ?? []).map((template) => {
      const item = template as Record<string, unknown>;
      return {
        uriTemplate: typeof item.uriTemplate === "string" ? item.uriTemplate : "",
        ...pickResourceDescriptor(item, false),
      };
    }),
    ...(typeof result.nextCursor === "string" ? { nextCursor: result.nextCursor } : {}),
  };
}

/**
 * 按 (serverName, uri) 计数的订阅。同一连接被多个 session 共享时只向 server 订阅一次；
 * server 没声明 resources.subscribe 能力 → McpResourceSubscribeUnsupportedError。
 */
export async function subscribeResource(
  this: NodeMcpAdapterContext,
  request: McpResourceSubscriptionRequest,
  options: McpCallToolOptions = {},
): Promise<void> {
  options.signal?.throwIfAborted();
  const registration = this.resourceSubscriptions.begin(
    request.serverName,
    request.uri,
    request.subscriberKey,
  );
  try {
    const { record, deadline, timeoutMessage } = await this.resolveForResourceRequest(
      request.serverName,
      "resources/subscribe",
      options,
    );
    if (!record.client.getServerCapabilities()?.resources?.subscribe) {
      throw new McpResourceSubscribeUnsupportedError(request.serverName);
    }
    await waitWithinMcpDeadline(
      this.syncResourceSubscription(request.serverName, record, request.uri),
      deadline,
      timeoutMessage,
      options.signal,
    );
    options.signal?.throwIfAborted();
    registration.commit();
  } catch (error) {
    // 单次取消不能删掉同 key 已成功或仍在等待的登记；仅归零时收敛远端副作用。
    if (registration.release()) {
      void this.unsubscribeOnServer(request.serverName, request.uri, {});
    }
    throw error;
  }
  this.logger?.info("MCP resource subscribed", {
    event: "mcp.resource.subscribe",
    mcpServerName: request.serverName,
    uri: request.uri,
    status: "completed",
  });
}

export async function unsubscribeResource(
  this: NodeMcpAdapterContext,
  request: McpResourceSubscriptionRequest,
  options: McpCallToolOptions = {},
): Promise<void> {
  const removed = this.resourceSubscriptions.remove(
    request.serverName,
    request.uri,
    request.subscriberKey,
  );
  if (!removed?.last) return;
  await this.unsubscribeOnServer(request.serverName, request.uri, options);
}

export async function unsubscribeResourcesBySubscriber(
  this: NodeMcpAdapterContext,
  subscriberKeyPrefix: string,
): Promise<number> {
  const released = this.resourceSubscriptions.removeByPrefix(subscriberKeyPrefix);
  for (const { serverName, uri } of released) {
    await this.unsubscribeOnServer(serverName, uri, {});
  }
  return released.length;
}

/** 登记表快照（测试 / 诊断）：serverName → uri → 订阅者数。 */

export function resourceSubscriptionCounts(
  this: NodeMcpAdapterContext,
): Record<string, Record<string, number>> {
  return this.resourceSubscriptions.counts();
}

export async function unsubscribeOnServer(
  this: NodeMcpAdapterContext,
  serverName: string,
  uri: string,
  options: McpCallToolOptions,
): Promise<void> {
  const record = this.records.get(serverName);
  if (!record?.client || record.status.status !== "connected") return;
  try {
    const sent = await waitWithinMcpDeadline(
      this.syncResourceSubscription(serverName, record, uri),
      createMcpDeadline(options.timeoutMs ?? record.config.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS),
      `MCP resources/unsubscribe ${serverName} timed out`,
      options.signal,
    );
    // 远端本来就没有订阅时不发 RPC；修复前这种情况也记录"退订完成"，日志与实际请求不符。
    if (!sent) return;
    this.logger?.info("MCP resource unsubscribed", {
      event: "mcp.resource.unsubscribe",
      mcpServerName: serverName,
      uri,
      status: "completed",
    });
  } catch (error) {
    // 退订失败只记日志：登记表已清，server 多发的通知因没有订阅者会被丢弃。
    this.logger?.warn("MCP resource unsubscribe failed", {
      event: "mcp.resource.unsubscribe",
      mcpServerName: serverName,
      uri,
      error: error instanceof Error ? error.message : String(error),
      status: "failed",
    });
  }
}

export async function resolveForResourceRequest(
  this: NodeMcpAdapterContext,
  serverName: string,
  operation: string,
  options: McpCallToolOptions,
): Promise<{
  record: McpServerRecord & { client: McpClient };
  deadline: McpDeadline;
  timeoutMessage: string;
}> {
  const timeoutMs =
    options.timeoutMs ?? this.records.get(serverName)?.config.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS;
  const deadline = createMcpDeadline(timeoutMs);
  const timeoutMessage = `MCP ${operation} ${serverName} timed out after ${timeoutMs}ms`;
  const record = await this.resolveConnectedRecord(
    serverName,
    deadline,
    timeoutMessage,
    options.signal,
  );
  return { record, deadline, timeoutMessage };
}

/**
 * server 主动通知。订阅类通知附上当前登记的 subscriberKey（宿主据此按会话拆分）；
 * tools/list_changed 标脏并在后台刷新该 server；没有端口时 SDK 默认丢弃。
 */
export function installNotificationHandlers(
  this: NodeMcpAdapterContext,
  client: McpClient,
  serverName: string,
): void {
  const setNotificationHandler = (client as unknown as { setNotificationHandler?: unknown })
    .setNotificationHandler;
  if (typeof setNotificationHandler !== "function") return;
  // SDK 2.x：第一个参数是通知方法名（spec 方法直接用字符串），schema 是可选的第二个参数。
  const typed = client as unknown as {
    setNotificationHandler(method: string, handler: (notification: unknown) => void): void;
  };
  typed.setNotificationHandler(MCP_NOTIFICATION_TOOLS_LIST_CHANGED, () => {
    const record = this.records.get(serverName);
    // 按 client 身份核对来源：被替换的旧连接迟到的通知不能给同名新连接标脏。
    if (!record || record.client !== client) return;
    record.toolsStale = true;
    // 各 server 独立在后台刷新，下一次正常请求读快照时采用。
    void this.refreshTools(serverName);
    this.notifications?.onNotification({ kind: "toolListChanged", serverName });
  });
  typed.setNotificationHandler(MCP_NOTIFICATION_RESOURCES_UPDATED, (notification) => {
    const uri = (notification as { params?: { uri?: unknown } }).params?.uri;
    if (typeof uri !== "string") return;
    this.notifications?.onNotification({
      kind: "resourceUpdated",
      serverName,
      uri,
      subscribers: this.resourceSubscriptions.subscribers(serverName, uri),
    });
  });
  typed.setNotificationHandler(MCP_NOTIFICATION_RESOURCES_LIST_CHANGED, () => {
    this.notifications?.onNotification({
      kind: "resourceListChanged",
      serverName,
      subscribers: this.resourceSubscriptions.allSubscribers(serverName),
    });
  });
  typed.setNotificationHandler(MCP_NOTIFICATION_MESSAGE, (notification) => {
    const params = (notification as { params?: Record<string, unknown> }).params ?? {};
    this.notifications?.onNotification({
      kind: "loggingMessage",
      serverName,
      level: typeof params.level === "string" ? params.level : "info",
      ...(typeof params.logger === "string" ? { logger: params.logger } : {}),
      data: params.data,
    });
  });
}

/** 同 URI 的远端副作用按序完成；发送时读取登记表。返回本次是否真正发出了订阅/退订请求。 */
export function syncResourceSubscription(
  this: NodeMcpAdapterContext,
  serverName: string,
  record: McpServerRecord,
  uri: string,
): Promise<boolean> {
  const client = record.client;
  const states = (record.resourceSubscriptions ??= new Map());
  const state: { subscribed: boolean | undefined; task?: Promise<boolean> } = states.get(uri) ?? {
    subscribed: false,
  };
  states.set(uri, state);
  // 前一请求的错误由其 caller 或恢复入口处理；后续意图仍需有机会收敛。
  const task = (state.task ?? Promise.resolve())
    .catch(() => {})
    .then(async () => {
      if (
        this.records.get(serverName) !== record ||
        !client ||
        record.client !== client ||
        record.status.status !== "connected"
      )
        throw new SdkError(SdkErrorCode.ConnectionClosed, "Connection closed");
      record.abortController?.signal.throwIfAborted();
      const subscribed = this.resourceSubscriptions.subscribers(serverName, uri).length > 0;
      if (subscribed === state.subscribed) return false;
      const options = {
        signal: record.abortController?.signal,
        timeout: record.config.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS,
      };
      try {
        if (subscribed) await client.subscribeResource({ uri }, options);
        else await client.unsubscribeResource({ uri }, options);
        state.subscribed = subscribed;
        return true;
      } catch (error) {
        // 服务端明确拒绝时远端状态不变；其他失败不证明远端未执行，下一次申请必须重新确认。
        // 修复前拒绝也置为未知，随后会多发一次无意义的退订。
        if (!isPeerAnsweredError(error)) state.subscribed = undefined;
        throw error;
      }
    })
    .finally(() => {
      if (state.task !== task) return;
      state.task = undefined;
      if (state.subscribed === false) states.delete(uri);
    });
  state.task = task;
  return task;
}
