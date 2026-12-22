import type {
  McpCallToolOptions,
  McpCallToolRequest,
  McpConnectionSnapshot,
  McpConnectOptions,
  McpListResourcesRequest,
  McpListResourcesResult,
  McpListResourceTemplatesResult,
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
export interface NodeMcpAdapterApi {
  onSnapshotChanged(listener: () => void): () => void;
  connectConfiguredServers(
    servers: Record<string, McpServerConfig>,
    options?: McpConnectOptions,
  ): Promise<McpConnectionSnapshot>;
  connectServer(
    name: string,
    config: McpServerConfig,
    options?: McpConnectOptions,
  ): Promise<McpServerStatus>;
  disconnectServer(name: string): Promise<McpServerStatus | undefined>;
  status(): Promise<Record<string, McpServerStatus>>;
  pingServer(name: string, options?: { timeoutMs?: number }): Promise<boolean>;
  listTools(): Promise<McpToolDescriptor[]>;
  getToolSnapshot(): Record<string, McpServerToolSnapshot>;
  waitForServer(name: string, options: McpWaitForServerOptions): Promise<{ timedOut: boolean }>;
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
  callTool(request: McpCallToolRequest, options?: McpCallToolOptions): Promise<McpToolCallResult>;
  readResource(
    request: McpReadResourceRequest,
    options?: McpCallToolOptions,
  ): Promise<McpReadResourceResult>;
  close(): Promise<void>;
  onAppConnectionInvalidated(name: string, listener: () => void): () => void;
  appConnectionSnapshot(name: string): { identity: string; generation: number } | null;
}
