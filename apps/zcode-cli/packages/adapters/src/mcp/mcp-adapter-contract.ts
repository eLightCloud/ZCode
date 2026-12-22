import {
  Client,
  SSEClientTransport,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type {
  Logger,
  McpElicitationPort,
  McpNotificationPort,
  McpOAuthConfig,
  McpServerConfig,
  McpServerStatus,
  McpToolDescriptor,
  OfficialMcpAuthFailureReason,
  OfficialMcpAuthHeadersPort,
  OfficialMcpTrustedOriginRegistry,
} from "@zcode/contracts";
import type { NetworkEgressEnvPolicy } from "./network.js";
import type { McpNodeFallbackProvider } from "./node-fallback.js";
import type { InteractiveAuthorizationTrigger } from "./oauth-errors.js";
import type { McpOAuthRuntimeOptions } from "./oauth-provider-support.js";
import type { McpConnectionContext } from "./pool-contract.js";
import type { McpTelemetryTracker } from "./telemetry.js";
export const DEFAULT_MCP_TIMEOUT_MS = 30_000;

// 存活探测只允许占用很短的时间：它挂在设置页刷新的同步路径上，超时即判死并触发重连。
export const MCP_PING_TIMEOUT_MS = 5_000;

export const MAX_MCP_VERSION_PROBE_TIMEOUT_MS = 5_000;

export const MCP_STDIO_STDERR_LOG_MAX_CHARS = 4_000;

/**
 * span → request id 的暂存条数上限。正常情况下每条都会在同一次 tool call 结束时被取走，
 * 留下的只有无人认领的（如连接期请求），几十条足够，纯为防止长会话下无界增长。
 */
export const MAX_TRACKED_SERVER_REQUEST_IDS = 64;

export interface CreateMcpAdapterOptions {
  clientName?: string;
  clientVersion?: string;
  connectionContext?: McpConnectionContext;
  env?: NodeJS.ProcessEnv;
  logger?: Logger;
  telemetry?: McpTelemetryTracker;
  mcpOAuth?: McpOAuthRuntimeOptions;
  network?: NetworkEgressEnvPolicy;
  /**
   * 桌面 Electron Node 回退：宿主注入时，stdio MCP 的 node/npm/npx 在用户 PATH 缺失时
   * 回退到 Electron 与随包 npm（docs/design/v2/mcp-node-fallback.md）。缺省时 env 不变。
   */
  nodeFallback?: McpNodeFallbackProvider;
  /**
   * 官方 Server MCP 鉴权依赖。trustedOrigins 缺失时仍 fail closed；authHeadersPort
   * 可缺省，此时各请求匿名降级并交给服务端做权威判定。
   */
  officialMcpAuth?: {
    authHeadersPort?: OfficialMcpAuthHeadersPort;
    trustedOrigins: OfficialMcpTrustedOriginRegistry;
    /**
     * 当前 ZCode API origin。stdio 形态没有 `url` 可供校验，targetOrigin 只能由宿主给出
     * ——插件因此无法把身份头导向别的 origin。
     * 与 trustedOrigins 的 `resolveZCodeApiOrigin` 必须同源，否则两侧判定会分叉。
     */
    resolveZCodeApiOrigin?: () => string;
    workspaceIdentity?: string;
  };
  workingDirectory?: string;
  /**
   * 会话所属 workspace 的 key，官方 MCP 授权头请求以它为身份发往 Host。受管 worktree 会话 =
   * 项目，不等于 workingDirectory（docs/git/worktree.md §9.3）。
   */
  workspaceKey?: string;
  /** 有此端口才向 server 宣告 elicitation 能力；缺省时 server 的 elicitation/create 收到 method not found。 */
  elicitation?: McpElicitationPort;
  /** server → client 通知（资源更新 / 列表变化 / 工具列表变化 / 日志）的出口；缺省只记 debug。 */
  notifications?: McpNotificationPort;
}

export type McpClient = Client;

export type McpTransport =
  | StdioClientTransport
  | StreamableHTTPClientTransport
  | SSEClientTransport;

export type AuthorizationCodeOAuthConfig = Extract<McpOAuthConfig, { type: "authorization_code" }>;

/**
 * stdio 官方 MCP 的身份头载荷，随每条出站协议消息的 `_meta` 下发。
 *
 * 失败也下发（`ok: false` + 枚举 reason）；stdio 插件拿不到头时不会去打官方端点。HTTP 路径则
 * 由 adapter 发起无身份的 tools/call，让 ZCode server 返回权威结构化错误。把 reason 交给 stdio
 * 插件才能让它把"未登录"与"无 Coding Plan
 * 套餐"如实呈现给用户，而不是静默降级成一句莫名其妙的失败。
 */
export type OfficialMcpAuthMetaPayload =
  | { ok: true; headers: Record<string, string> }
  | { ok: false; reason: OfficialMcpAuthFailureReason };

/** 订阅的 server → client 通知方法名（MCP 规范）。 */
export const MCP_NOTIFICATION_TOOLS_LIST_CHANGED = "notifications/tools/list_changed";

export const MCP_NOTIFICATION_RESOURCES_UPDATED = "notifications/resources/updated";

export const MCP_NOTIFICATION_RESOURCES_LIST_CHANGED = "notifications/resources/list_changed";

export const MCP_NOTIFICATION_MESSAGE = "notifications/message";

export interface McpServerRecord {
  client?: McpClient;
  abortController?: AbortController;
  connecting?: Promise<McpServerStatus>;
  config: McpServerConfig;
  status: McpServerStatus;
  tools: McpToolDescriptor[];
  /** 收到 tools/list_changed 后置位，后台刷新成功前保持；失败由本任务有限重试，耗尽后由后续通知再次触发。 */
  toolsStale?: boolean;
  /** 后台 tools/list 刷新的 single-flight；同一 record 同时只有一次。 */
  toolsRefresh?: Promise<void>;
  /** 只在拿到成功的 tools/list 后设置；未设置表示"从未拿到列表"，不能当成空列表。 */
  toolsVersion?: number;
  transport?: McpTransport;
  /** 当前 client 已确认的远端订阅及同 URI 串行任务；订阅意图只在登记表。 */
  resourceSubscriptions?: Map<string, { subscribed: boolean | undefined; task?: Promise<boolean> }>;
}

export const MCP_RECOVERY_ATTEMPTS = 5;

export const MCP_RECOVERY_INITIAL_DELAY_MS = 1_000;

/** 内建 stdio server 在滚动窗口内最多自动重启的次数，防止"启动后很快又退出"形成循环。 */
export const MCP_BUILTIN_RESTART_LIMIT = 5;

export const MCP_BUILTIN_RESTART_WINDOW_MS = 10 * 60_000;

/** 工具调用重试前等待重连的上限；实际等待还受调用剩余预算限制。 */
export const MCP_RECONNECT_WAIT_MS = 30_000;

export const MCP_TOOLS_REFRESH_ATTEMPTS = 3;

export const MCP_TOOLS_REFRESH_INITIAL_DELAY_MS = 1_000;

export const MCP_STDIO_ERROR_MESSAGE_MAX_CHARS = 512;

/**
 * 新连接的来由。默认是首次连接或显式重连，允许交互授权；
 * recovering：远程意外断连或内建 stdio 进程意外退出，保留目录，后台有限重试，不弹交互授权；
 * oauthTrigger：工具调用遇到授权错误，先交互授权（step-up 合并 scope），保留目录。
 */
export interface StartConnectionMode {
  recovering?: boolean;
  oauthTrigger?: InteractiveAuthorizationTrigger;
  /**
   * 保留了目录的记录（授权未完成就结束、来源 builtin 的 server 超过重启上限）的执行准入重连：
   * 保留目录，工具不离开模型视图。
   */
  retainTools?: boolean;
}
