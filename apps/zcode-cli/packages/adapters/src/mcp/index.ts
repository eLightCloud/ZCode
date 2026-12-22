import type {
  Logger,
  McpElicitationPort,
  McpElicitationTrace,
  McpNotificationPort,
  McpPort,
  McpServerStatus,
} from "@zcode/contracts";
import type { OfficialMcpAuthFailureKind } from "@zcode/shared";
import { randomUUID } from "node:crypto";
import type { SharedZCodeCredentialStore } from "../auth/shared-credentials.js";
import type { NetworkEgressEnvPolicy } from "./network.js";
import type { McpNodeFallbackProvider } from "./node-fallback.js";
import type { McpOAuthRuntimeOptions } from "./oauth.js";
import {
  createMcpConnectionPool,
  type McpConnectionContext,
  type McpConnectionPool,
} from "./pool.js";
import { McpResourceSubscriptionRegistry } from "./resource-subscriptions.js";
import type { McpTelemetryTracker } from "./telemetry.js";
import type { CreateMcpAdapterOptions, McpServerRecord } from "./mcp-adapter-contract.js";
import type { NodeMcpAdapterApi } from "./mcp-adapter-api.js";
import * as implementation0 from "./mcp-adapter-connection-api.js";
import * as implementation2 from "./mcp-adapter-connection-cleanup.js";
import * as implementation3 from "./mcp-adapter-connection-state.js";
import * as implementation8 from "./mcp-adapter-interactive-auth.js";
import * as implementation1 from "./mcp-adapter-open.js";
import * as implementation6 from "./mcp-adapter-resources.js";
import * as implementation7 from "./mcp-adapter-stdio-auth.js";
import * as implementation4 from "./mcp-adapter-tool-api.js";
import * as implementation5 from "./mcp-adapter-tool-execution.js";

export {
  MCP_NOTIFICATION_MESSAGE,
  MCP_NOTIFICATION_RESOURCES_LIST_CHANGED,
  MCP_NOTIFICATION_RESOURCES_UPDATED,
  MCP_NOTIFICATION_TOOLS_LIST_CHANGED,
} from "./mcp-adapter-contract.js";

export type { CreateMcpAdapterOptions } from "./mcp-adapter-contract.js";

export {
  createMcpConnectionPool,
  type McpConnectionPool,
  type McpConnectionPoolOptions,
} from "./pool.js";

export {
  createMcpTelemetryTracker,
  resolvePluginName,
  type McpTelemetryTracker,
  type McpTrackedProcess,
} from "./telemetry.js";

export function createMcpAdapter(options: CreateMcpAdapterOptions = {}): McpPort {
  return new NodeMcpAdapter(options);
}

export function createMcpAdapterConnectionPool(
  options: CreateMcpAdapterOptions = {},
): McpConnectionPool {
  return createMcpConnectionPool({
    logger: options.logger,
    telemetry: options.telemetry,
    createAdapter: ({ connectionContext, workingDirectory, workspaceKey }) =>
      createMcpAdapter({
        ...options,
        connectionContext,
        workingDirectory: workingDirectory ?? options.workingDirectory,
        ...(workspaceKey ? { workspaceKey } : {}),
      }),
  });
}

class NodeMcpAdapter implements McpPort {
  declare onSnapshotChanged: NodeMcpAdapterApi["onSnapshotChanged"];
  declare connectConfiguredServers: NodeMcpAdapterApi["connectConfiguredServers"];
  declare connectServer: NodeMcpAdapterApi["connectServer"];
  declare disconnectServer: NodeMcpAdapterApi["disconnectServer"];
  declare status: NodeMcpAdapterApi["status"];
  declare pingServer: NodeMcpAdapterApi["pingServer"];
  declare listTools: NodeMcpAdapterApi["listTools"];
  declare getToolSnapshot: NodeMcpAdapterApi["getToolSnapshot"];
  declare waitForServer: NodeMcpAdapterApi["waitForServer"];
  declare listResources: NodeMcpAdapterApi["listResources"];
  declare listResourceTemplates: NodeMcpAdapterApi["listResourceTemplates"];
  declare subscribeResource: NodeMcpAdapterApi["subscribeResource"];
  declare unsubscribeResource: NodeMcpAdapterApi["unsubscribeResource"];
  declare unsubscribeResourcesBySubscriber: NodeMcpAdapterApi["unsubscribeResourcesBySubscriber"];
  declare resourceSubscriptionCounts: NodeMcpAdapterApi["resourceSubscriptionCounts"];
  declare callTool: NodeMcpAdapterApi["callTool"];
  declare readResource: NodeMcpAdapterApi["readResource"];
  declare close: NodeMcpAdapterApi["close"];
  declare onAppConnectionInvalidated: NodeMcpAdapterApi["onAppConnectionInvalidated"];
  declare private isCurrentConnection: import("./mcp-adapter-context.js").NodeMcpAdapterContext["isCurrentConnection"];
  declare appConnectionSnapshot: NodeMcpAdapterApi["appConnectionSnapshot"];
  private readonly adapterInstanceId = randomUUID();
  private readonly clientName: string;
  private readonly clientVersion: string;
  private readonly connectionContext?: McpConnectionContext;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly logger?: Logger;
  private readonly mcpOAuth?: McpOAuthRuntimeOptions;
  private readonly network?: NetworkEgressEnvPolicy;
  private readonly nodeFallback?: McpNodeFallbackProvider;
  private readonly officialMcpAuth?: CreateMcpAdapterOptions["officialMcpAuth"];
  private readonly telemetry?: McpTelemetryTracker;
  private readonly connectionGenerations = new Map<string, number>();
  private credentialStore?: SharedZCodeCredentialStore;
  /**
   * 官方鉴权失败分类的暂存槽。不能从 error 对象读——SDK 的 version
   * negotiation 会把 OfficialMcpAuthError 重新包装成普通 Error，instanceof 失效；
   * 也不允许按错误文本反解。因此在抛出点写入，failConnection 取用后立即清除。
   */
  private readonly lastOfficialAuthKind = new Map<string, OfficialMcpAuthFailureKind>();
  /**
   * span → 服务端 request id。只有官方 MCP 会写入（唯一能看到响应头的地方是 auth fetch
   * wrapper），供 in-band 失败（HTTP 200 + `isError`）把 id 带回 tool result。
   *
   * 用 span 而不是 traceId 作键：traceId 覆盖整个顶层 session，同一 session 的多次调用
   * 共用它，关联会串号；span 是一次 tool call 的粒度。
   *
   * 有界并即取即删：拿不到匹配的 span（如 initialize / tools/list，它们没有 `_meta`）
   * 就让条目自然被挤出，绝不"取最近一次"兜底——那会把上一次调用的 id 贴到这一次的失败上。
   */
  private readonly serverRequestIdBySpan = new Map<string, string>();
  private readonly connectionDiagnosticByServer = new Map<
    string,
    Pick<McpServerStatus, "failureKind" | "serverRequestId">
  >();
  private readonly records = new Map<string, McpServerRecord>();
  /** 内建 stdio server 最近的自动重启时刻；非恢复的连接清零。 */
  private readonly builtinRestarts = new Map<string, number[]>();
  /** waitForServer 的授权边界 waiter：启动转为 OAuth pending 时由 onAuthorizationRequired 唤醒。 */
  private readonly authorizationWaiters = new Map<string, Set<() => void>>();
  private readonly workingDirectory?: string;
  private readonly workspaceKey?: string;
  private readonly elicitation?: McpElicitationPort;
  private readonly notifications?: McpNotificationPort;
  /** 资源订阅登记表 serverName → uri → subscriberKey；唯一 owner，连接层计数。 */
  private readonly resourceSubscriptions = new McpResourceSubscriptionRegistry();
  /** tools/list_changed 累计次数，runtime 按此判断是否需要重注册。 */
  /** 每次成功替换某个 server 的工具列表就递增，作为 McpServerToolSnapshot.toolsVersion。 */
  private toolsVersionCounter = 0;
  private readonly snapshotListeners = new Set<() => void>();
  private snapshotNotificationPending = false;
  /** close() 之后迟到的调用错误不能再发起重连。 */
  private closed = false;
  /** 每个 server 当前正在执行的工具调用 trace；elicitation 借此归属到会话 / 工具行。 */
  private readonly activeCallTraces = new Map<string, McpElicitationTrace>();
  constructor(options: CreateMcpAdapterOptions) {
    this.clientName = options.clientName ?? "zcode";
    this.clientVersion = options.clientVersion ?? "0.0.0";
    this.connectionContext = options.connectionContext;
    this.env = options.env;
    this.logger = options.logger?.child({
      ...this.connectionContext,
      module: "adapters.mcp",
    });
    this.mcpOAuth = options.mcpOAuth;
    this.network = options.network;
    this.nodeFallback = options.nodeFallback;
    this.officialMcpAuth = options.officialMcpAuth;
    this.telemetry = options.telemetry;
    this.workingDirectory = options.workingDirectory;
    this.workspaceKey = options.workspaceKey;
    this.elicitation = options.elicitation;
    this.notifications = options.notifications;
  }
  private readonly appConnectionListeners = new Map<string, Set<() => void>>();
  async waitForAppConnection(
    name: string,
  ): Promise<{ identity: string; generation: number } | null> {
    const record = this.records.get(name);
    if (!record) return null;
    const generation = this.connectionGenerations.get(name) ?? 0;
    // 会话恢复先于 MCP 握手完成；复用已有连接任务，避免首次打开把 connecting 误判为失败。
    await record.connecting;
    return this.isCurrentConnection(name, generation) ? this.appConnectionSnapshot(name) : null;
  }
}

for (const methods of [
  implementation0,
  implementation1,
  implementation2,
  implementation3,
  implementation4,
  implementation5,
  implementation6,
  implementation7,
  implementation8,
]) {
  for (const [name, value] of Object.entries(methods)) {
    Object.defineProperty(NodeMcpAdapter.prototype, name, {
      value,
      writable: true,
      configurable: true,
    });
  }
}

export {
  createMcpNodeFallbackProvider,
  type CreateMcpNodeFallbackProviderOptions,
  type McpNodeFallback,
  type McpNodeFallbackProvider,
} from "./node-fallback.js";

export {
  createInMemoryMcpToolCatalog,
  type InMemoryMcpToolCatalogOptions,
} from "./tool-catalog-cache.js";

export {
  createDynamicMcpConfigSource,
  createMcpConfigSourceRegistry,
  type McpConfigSourceRegistry,
  type McpConfigurationSourceOptions,
} from "./config-source.js";
