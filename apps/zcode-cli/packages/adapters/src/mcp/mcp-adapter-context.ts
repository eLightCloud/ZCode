import type { AuthProvider, OAuthClientProvider } from "@modelcontextprotocol/client";
import type {
  Logger,
  McpCallToolOptions,
  McpCallToolRequest,
  McpConnectionSnapshot,
  McpConnectOptions,
  McpElicitationPort,
  McpElicitationTrace,
  McpListResourcesRequest,
  McpListResourcesResult,
  McpListResourceTemplatesResult,
  McpNotificationPort,
  McpReadResourceRequest,
  McpReadResourceResult,
  McpResourceSubscriptionRequest,
  McpServerConfig,
  McpServerStatus,
  McpServerToolSnapshot,
  McpToolCallResult,
  McpToolDescriptor,
  McpWaitForServerOptions,
} from "@zcode/contracts";
import type { McpServerFailureKind, OfficialMcpAuthFailureKind } from "@zcode/shared";
import type { SharedZCodeCredentialStore } from "../auth/shared-credentials.js";
import type { NetworkEgressEnvPolicy } from "./network.js";
import type { McpNodeFallback, McpNodeFallbackProvider } from "./node-fallback.js";
import type { InteractiveAuthorizationTrigger } from "./oauth-errors.js";
import type { McpInteractiveAuthorizationOutcome } from "./oauth-interactive.js";
import type { McpOAuthRuntimeOptions } from "./oauth-provider-support.js";
import type { OfficialMcpServerResponseInfo } from "./official-auth.js";
import type { McpConnectionContext } from "./pool-contract.js";
import type { McpResourceSubscriptionRegistry } from "./resource-subscriptions.js";
import type { McpTelemetryTracker } from "./telemetry.js";
import type { McpDeadline } from "./timeout.js";
import type {
  CreateMcpAdapterOptions,
  McpClient,
  McpTransport,
  AuthorizationCodeOAuthConfig,
  OfficialMcpAuthMetaPayload,
  McpServerRecord,
  StartConnectionMode,
} from "./mcp-adapter-contract.js";
export interface NodeMcpAdapterContext {
  readonly adapterInstanceId: string;
  readonly clientName: string;
  readonly clientVersion: string;
  readonly connectionContext: McpConnectionContext | undefined;
  readonly env: NodeJS.ProcessEnv | undefined;
  readonly logger: Logger | undefined;
  readonly mcpOAuth: McpOAuthRuntimeOptions | undefined;
  readonly network: NetworkEgressEnvPolicy | undefined;
  readonly nodeFallback: McpNodeFallbackProvider | undefined;
  readonly officialMcpAuth: CreateMcpAdapterOptions["officialMcpAuth"] | undefined;
  readonly telemetry: McpTelemetryTracker | undefined;
  readonly connectionGenerations: Map<string, number>;
  credentialStore: SharedZCodeCredentialStore | undefined;
  readonly lastOfficialAuthKind: Map<string, OfficialMcpAuthFailureKind>;
  readonly serverRequestIdBySpan: Map<string, string>;
  readonly connectionDiagnosticByServer: Map<
    string,
    Pick<McpServerStatus, "failureKind" | "serverRequestId">
  >;
  readonly records: Map<string, McpServerRecord>;
  readonly builtinRestarts: Map<string, number[]>;
  readonly authorizationWaiters: Map<string, Set<() => void>>;
  readonly workingDirectory: string | undefined;
  readonly workspaceKey: string | undefined;
  readonly elicitation: McpElicitationPort | undefined;
  readonly notifications: McpNotificationPort | undefined;
  readonly resourceSubscriptions: McpResourceSubscriptionRegistry;
  toolsVersionCounter: number;
  readonly snapshotListeners: Set<() => void>;
  snapshotNotificationPending: boolean;
  closed: boolean;
  onSnapshotChanged(listener: () => void): () => void;
  notifySnapshot(): void;
  readonly activeCallTraces: Map<string, McpElicitationTrace>;
  connectConfiguredServers(
    servers: Record<string, McpServerConfig>,
    options?: McpConnectOptions,
  ): Promise<McpConnectionSnapshot>;
  connectServer(
    name: string,
    config: McpServerConfig,
    options?: McpConnectOptions,
  ): Promise<McpServerStatus>;
  startConnection(
    name: string,
    config: McpServerConfig,
    options: McpConnectOptions,
    mode?: StartConnectionMode,
  ): Promise<McpServerStatus>;
  revalidateConnection(
    name: string,
    record: McpServerRecord,
    options: McpConnectOptions,
  ): Promise<McpServerStatus>;
  disconnectServer(name: string): Promise<McpServerStatus | undefined>;
  status(): Promise<Record<string, McpServerStatus>>;
  pingServer(name: string, options?: { timeoutMs?: number }): Promise<boolean>;
  listTools(): Promise<McpToolDescriptor[]>;
  getToolSnapshot(): Record<string, McpServerToolSnapshot>;
  waitForServer(name: string, options: McpWaitForServerOptions): Promise<{ timedOut: boolean }>;
  watchAuthorizationLink(name: string): { published: Promise<void>; dispose(): void };
  reconnectAfterAuthorizationFailure(name: string): Promise<McpServerStatus> | undefined;
  refreshTools(name: string): Promise<void>;
  runToolsRefresh(name: string, record: McpServerRecord): Promise<void>;
  listResources(
    request: McpListResourcesRequest,
    options?: McpCallToolOptions,
  ): Promise<McpListResourcesResult>;
  listResourceTemplates(
    request: McpListResourcesRequest,
    options?: McpCallToolOptions,
  ): Promise<McpListResourceTemplatesResult>;
  subscribeResource(
    request: McpResourceSubscriptionRequest,
    options?: McpCallToolOptions,
  ): Promise<void>;
  unsubscribeResource(
    request: McpResourceSubscriptionRequest,
    options?: McpCallToolOptions,
  ): Promise<void>;
  unsubscribeResourcesBySubscriber(subscriberKeyPrefix: string): Promise<number>;
  resourceSubscriptionCounts(): Record<string, Record<string, number>>;
  unsubscribeOnServer(serverName: string, uri: string, options: McpCallToolOptions): Promise<void>;
  syncResourceSubscription(
    serverName: string,
    record: McpServerRecord,
    uri: string,
  ): Promise<boolean>;
  resolveForResourceRequest(
    serverName: string,
    operation: string,
    options: McpCallToolOptions,
  ): Promise<{
    record: McpServerRecord & { client: McpClient };
    deadline: McpDeadline;
    timeoutMessage: string;
  }>;
  installNotificationHandlers(client: McpClient, serverName: string): void;
  callTool(request: McpCallToolRequest, options?: McpCallToolOptions): Promise<McpToolCallResult>;
  reconnectForRetry(input: {
    name: string;
    record: McpServerRecord & { client: McpClient };
    toolName: string;
    deadline: McpDeadline;
    timeoutMessage: string;
    options: McpCallToolOptions;
    trigger?: InteractiveAuthorizationTrigger;
  }): Promise<(McpServerRecord & { client: McpClient }) | undefined>;
  readResource(
    request: McpReadResourceRequest,
    options?: McpCallToolOptions,
  ): Promise<McpReadResourceResult>;
  resolveConnectedRecord(
    serverName: string,
    deadline: McpDeadline,
    timeoutMessage: string,
    signal: AbortSignal | undefined,
  ): Promise<McpServerRecord & { client: McpClient }>;
  rememberServerResponse(serverName: string, response: OfficialMcpServerResponseInfo): void;
  takeServerRequestId(spanId: string | undefined): string | undefined;
  resolveOfficialStdioAuthMeta(
    serverName: string,
    config: McpServerConfig,
    signal: AbortSignal | undefined,
  ): Promise<OfficialMcpAuthMetaPayload | undefined>;
  installElicitationHandler(client: McpClient, serverName: string): void;
  callToolOnClient(
    client: McpClient,
    request: McpCallToolRequest,
    timeoutMs: number,
    signal: AbortSignal | undefined,
    onProgress?: McpCallToolOptions["onProgress"],
  ): Promise<McpToolCallResult>;
  callToolOnClientInner(
    client: McpClient,
    request: McpCallToolRequest,
    timeoutMs: number,
    signal: AbortSignal | undefined,
    onProgress?: McpCallToolOptions["onProgress"],
  ): Promise<McpToolCallResult>;
  connectionTask(name: string): Promise<McpServerStatus> | undefined;
  invalidateConnection(name: string, generation: number, client: McpClient): boolean;
  admitBuiltinRestart(name: string, config: McpServerConfig): boolean;
  close(): Promise<void>;
  waitForSharedConnection(
    name: string,
    record: McpServerRecord,
    options: McpConnectOptions,
  ): Promise<McpServerStatus>;
  openServerConnection(input: {
    config: McpServerConfig;
    generation: number;
    name: string;
    /** false 表示恢复期：遇到需要交互授权的错误直接失败，不打开授权页面。 */
    interactive: boolean;
    oauthAuthorizationTimeoutMs?: number;
    /** 工具调用遇到授权错误：先完成交互授权再建立连接。 */
    oauthTrigger?: InteractiveAuthorizationTrigger;
    abortController: AbortController;
    timeoutMs: number;
    workingDirectory?: string;
    oauthAuthorizationAttempted?: boolean;
  }): Promise<McpServerStatus>;
  authorizeThenConnect(
    input: Parameters<NodeMcpAdapterContext["openServerConnection"]>[0],
    config: Extract<McpServerConfig, { type: "http" | "sse" }>,
    oauthConfig: AuthorizationCodeOAuthConfig,
    trigger: InteractiveAuthorizationTrigger,
    startedAt: number,
  ): Promise<McpServerStatus>;
  runInteractiveOAuthAuthorization(input: {
    config: Extract<McpServerConfig, { type: "http" | "sse" }>;
    generation: number;
    name: string;
    oauthConfig: AuthorizationCodeOAuthConfig;
    serverUrl: string;
    signal: AbortSignal;
    trigger: InteractiveAuthorizationTrigger;
  }): Promise<McpInteractiveAuthorizationOutcome>;
  failConnection(input: {
    client?: McpClient;
    config: McpServerConfig;
    connectDurationMs?: number;
    error: unknown;
    failureKind?: McpServerFailureKind;
    generation: number;
    getRecentStderr?: () => string | undefined;
    listToolsDurationMs?: number;
    name: string;
    startedAt: number;
    transport?: McpTransport;
  }): Promise<McpServerStatus>;
  createTransport(
    config: McpServerConfig,
    serverName: string,
    generation: number,
    _oauthAuthorizationTimeoutMs?: number,
    workingDirectory?: string,
    signal?: AbortSignal,
    nodeFallback?: McpNodeFallback,
  ): Promise<{ transport: McpTransport }>;
  createOfficialAuthFetch(
    config: McpServerConfig,
    serverName: string,
    generation: number,
  ): typeof globalThis.fetch | undefined;
  createOAuthClientProvider(
    serverName: string,
    config: McpServerConfig,
  ): AuthProvider | OAuthClientProvider | undefined;
  resolveCredentialStore(): SharedZCodeCredentialStore;
  createAuthorizationCodeOAuthOptions(
    config: McpServerConfig,
    serverName: string,
    generation: number,
    oauthAuthorizationTimeoutMs?: number,
  ): McpOAuthRuntimeOptions | undefined;
  attachStdioLogging(name: string, transport: McpTransport): () => string | undefined;
  closeRecord(name: string, record?: McpServerRecord | undefined): Promise<void>;
  closeClientAndTransport(
    name: string,
    client?: McpClient,
    transport?: McpTransport,
  ): Promise<void>;
  terminateStdioProcessTree(name: string, transport?: McpTransport): Promise<void>;
  readonly appConnectionListeners: Map<string, Set<() => void>>;
  onAppConnectionInvalidated(name: string, listener: () => void): () => void;
  appConnectionSnapshot(name: string): { identity: string; generation: number } | null;
  nextConnectionGeneration(name: string): number;
  isCurrentConnection(name: string, generation: number): boolean;
  commitConnected(
    name: string,
    record: McpServerRecord,
    client: McpClient,
    tools: McpToolDescriptor[],
    status: McpServerStatus,
  ): boolean;
  commitUnavailable(name: string, record: McpServerRecord, status: McpServerStatus): void;
  updateCurrentRecord(
    name: string,
    generation: number,
    patch: Partial<Pick<McpServerRecord, "client" | "transport">>,
  ): void;
  updateCurrentRecordStatus(
    name: string,
    generation: number,
    patch: Partial<McpServerStatus>,
  ): void;
  createStatus(
    config: McpServerConfig,
    status: McpServerStatus["status"],
    extra?: {
      authorization?: McpServerStatus["authorization"];
      error?: string;
      errorCode?: string;
      failureKind?: McpServerStatus["failureKind"];
      protocolEra?: McpServerStatus["protocolEra"];
      serverRequestId?: string;
      toolCount?: number;
    },
  ): McpServerStatus;
}
