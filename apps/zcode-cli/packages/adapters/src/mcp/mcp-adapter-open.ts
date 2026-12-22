import {
  Client,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  SseError,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import type { McpConnectOptions, McpServerConfig, McpServerStatus } from "@zcode/contracts";
import { ZCODE_OFFICIAL_MCP_AUTH_TYPE, type McpServerFailureKind } from "@zcode/shared";
import { buildMcpAppsClientCapabilities } from "@zcode/shared/mcp-apps";
import { resolve } from "node:path";
import { normalizeMcpToolDescriptor } from "./descriptor.js";
import {
  classifyInteractiveAuthorizationTrigger,
  type InteractiveAuthorizationTrigger,
} from "./oauth-errors.js";
import { classifyTransportError } from "./transport-errors.js";
import { withTimeout } from "./timeout.js";
import type {
  CreateMcpAdapterOptions,
  McpClient,
  McpTransport,
  McpServerRecord,
} from "./mcp-adapter-contract.js";
import {
  isProtocolNegotiationFailure,
  formatVersionNegotiationMode,
  resolveVersionNegotiation,
  resolveAuthorizationCodeOAuthConfig,
  getStdioTransportPid,
  getStdioTransportExitInfo,
  isStdioTransportProcessAlive,
} from "./mcp-adapter-protocol.js";
import type { NodeMcpAdapterContext } from "./mcp-adapter-context.js";
export function waitForSharedConnection(
  this: NodeMcpAdapterContext,
  name: string,
  record: McpServerRecord,
  options: McpConnectOptions,
): Promise<McpServerStatus> {
  const connecting = record.connecting;
  if (!connecting) return Promise.resolve(record.status);
  if (options.oauthAuthorizationTimeoutMs === undefined && !options.signal) {
    return connecting;
  }

  // 共享任务的失败保留原样；只有本 caller 的等待取消/超时转换成状态返回。
  const outcome = connecting.then(
    (status) => ({ status }),
    (error: unknown) => ({ error }),
  );
  return withTimeout(
    outcome,
    options.oauthAuthorizationTimeoutMs,
    "MCP connection wait timed out",
    options.signal,
  )
    .catch(() => ({ status: this.records.get(name)?.status ?? record.status }))
    .then((result) => {
      if ("error" in result) throw result.error;
      return result.status;
    });
}

export async function openServerConnection(
  this: NodeMcpAdapterContext,
  input: {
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
  },
): Promise<McpServerStatus> {
  const {
    config,
    generation,
    name,
    interactive,
    oauthAuthorizationAttempted = false,
    oauthAuthorizationTimeoutMs,
    abortController,
    timeoutMs,
    workingDirectory,
  } = input;
  const signal = abortController.signal;
  const startedAt = Date.now();
  if (input.oauthTrigger && config.type !== "stdio") {
    const oauthConfig = resolveAuthorizationCodeOAuthConfig(config);
    if (oauthConfig)
      return this.authorizeThenConnect(input, config, oauthConfig, input.oauthTrigger, startedAt);
  }
  let client: McpClient | undefined;
  let connectDurationMs: number | undefined;
  let getRecentStderr: (() => string | undefined) | undefined;
  let listToolsDurationMs: number | undefined;
  let transport: McpTransport | undefined;
  let failureKind: McpServerFailureKind =
    config.type === "stdio" ? "process_start_failed" : "network_unreachable";

  try {
    // 根因（MR !3089 评审 CR-02）：首次 stdio 连接要先准备 node fallback（文件 IO），原先在
    // createTransport 里裸等，不受连接超时与取消约束；IO 卡住时连接会一直停在 connecting。
    const nodeFallback =
      config.type === "stdio" && this.nodeFallback
        ? await withTimeout(
            this.nodeFallback.resolve(),
            timeoutMs,
            `MCP server ${name} node fallback preparation timed out after ${timeoutMs}ms`,
            signal,
          )
        : undefined;
    const transportBundle = await this.createTransport(
      config,
      name,
      generation,
      oauthAuthorizationTimeoutMs,
      workingDirectory,
      signal,
      nodeFallback,
    );
    transport = transportBundle.transport;
    getRecentStderr = this.attachStdioLogging(name, transport);
    client = new Client(
      {
        name: this.clientName,
        version: this.clientVersion,
      },
      {
        versionNegotiation: resolveVersionNegotiation(config, timeoutMs),
        capabilities: {
          // MCP Apps 规范：宿主经 `extensions["io.modelcontextprotocol/ui"]` 宣告能渲染的 UI mimeType，
          // 官方 SDK 的 server 据此决定是否下发 ui 资源（getUiCapability）。
          ...buildMcpAppsClientCapabilities(),
          // 只宣告 form 模式（url 模式不做）；server 据此选择 elicitation 形态。
          ...(this.elicitation ? { elicitation: { form: {} } } : {}),
        },
      },
    );
    this.installElicitationHandler(client, name);
    this.installNotificationHandlers(client, name);
    this.updateCurrentRecord(name, generation, {
      client,
      transport,
    });

    let mcpTransportPid: number | undefined;
    let mcpProcessIdentity:
      | ReturnType<NonNullable<CreateMcpAdapterOptions["telemetry"]>["recordProcessStarted"]>
      | undefined;
    // stdio MCP 子进程死亡（如 node_repl 被 REPL cell 的异步错误击穿）不能完全
    // 静默——不记日志、状态停留在 connected，后续调用只会抛裸的 "Not connected"。
    // 挂 onclose 把意外断连显式化；主动关闭路径会先清掉 onclose（见 closeClientAndTransport）。
    client.onclose = () => {
      if (!this.invalidateConnection(name, generation, client!)) return;
      const recentStderr = getRecentStderr?.();
      const processExit = getStdioTransportExitInfo(transport);
      this.logger?.warn("MCP server connection lost", {
        ...this.connectionContext,
        event: "mcp.server.connection_lost",
        mcpServerName: name,
        ...(mcpTransportPid != null ? { mcpTransportPid } : {}),
        ...(mcpProcessIdentity ?? {}),
        ...(processExit
          ? { exitCode: processExit.exitCode, signal: processExit.signal ?? undefined }
          : {}),
        status: "failed",
        transport: config.type,
        ...(recentStderr ? { stderr: recentStderr } : {}),
      });
      if (
        config.type === "stdio" &&
        this.connectionContext &&
        (processExit || !isStdioTransportProcessAlive(transport))
      ) {
        this.telemetry?.recordProcessCrashed({
          connectionId: this.connectionContext.mcpConnectionId,
          exitCode: processExit?.exitCode ?? null,
          signal: processExit?.signal ?? null,
        });
      }
    };
    if (config.type === "sse" || config.type === "http") {
      // SDK 不为 SSE 断流或 HTTP 会话过期派发 onclose，统一交给连接恢复 owner。
      // 修复前任何带 session 的 404 都重建连接；只实现 POST 的有状态 server 对 GET 返回 404，
      // 连接会在 discovery 期间被反复判死。GET 打开事件流失败现在只记日志。
      client.onerror = (error) => {
        if (config.type === "sse") {
          if (error instanceof SseError) this.invalidateConnection(name, generation, client!);
          return;
        }
        if (!(transport instanceof StreamableHTTPClientTransport)) return;
        const kind = classifyTransportError(error, { sessionId: transport.sessionId });
        if (kind === "session_expired") this.invalidateConnection(name, generation, client!);
        else if (kind === "stream_open_failed")
          this.logger?.debug("MCP server event stream unavailable", {
            event: "mcp.server.event_stream_unavailable",
            mcpServerName: name,
            httpStatus: error instanceof SdkHttpError ? error.status : undefined,
          });
      };
    }

    const connectStartedAt = Date.now();
    await withTimeout(
      client.connect(transport),
      timeoutMs,
      `MCP server ${name} connection timed out after ${timeoutMs}ms`,
      signal,
    );
    connectDurationMs = Date.now() - connectStartedAt;

    failureKind = "tool_list_failed";
    const listToolsStartedAt = Date.now();
    const listed = await withTimeout(
      client.listTools(),
      timeoutMs,
      `MCP server ${name} tool listing timed out after ${timeoutMs}ms`,
      signal,
    );
    listToolsDurationMs = Date.now() - listToolsStartedAt;
    const tools = listed.tools.map((tool) =>
      normalizeMcpToolDescriptor(
        name,
        tool,
        config.timeoutMs,
        // 只有 http 形态置位。这个标记的用途是**信任结果里的结构化标识**
        // （额度耗尽 / 无套餐），因此判据必须是"结果由谁产出"：
        //   - http：结果来自 ZCode 后端。fetch wrapper 对每次请求校验 origin；登录态只在
        //     tools/call 解析，缺失时由同一可信后端返回结构化 coding_plan_required；
        //   - stdio：结果由插件进程自己产出，可以任意伪造 `{"error_code":"quota_exceeded"}`，
        //     从而在用户输入框上方弹出"额度用完 / 请开通 Coding Plan"的误导提示。
        // 原判据是 `type !== "sse"`，把 stdio 一起放了进来，等于这道门槛在 stdio 上为零。
        // 注意这不是在挡凭证外泄（那由 origin 校验负责），而是在挡**结果伪造**。
        config.type === "http" && config.auth?.type === ZCODE_OFFICIAL_MCP_AUTH_TYPE,
        config.alwaysLoad,
      ),
    );
    const negotiatedProtocolEra = client.getProtocolEra();
    const negotiatedProtocolVersion = client.getNegotiatedProtocolVersion();
    const status = this.createStatus(config, "connected", {
      protocolEra: negotiatedProtocolEra,
      toolCount: tools.length,
    });
    if (!this.isCurrentConnection(name, generation)) {
      await this.closeClientAndTransport(name, client, transport);
      return this.records.get(name)?.status ?? status;
    }
    const record = this.records.get(name)!;
    if (!this.commitConnected(name, record, client, tools, status))
      throw new SdkError(SdkErrorCode.ConnectionClosed, "Connection closed");
    this.connectionDiagnosticByServer.delete(name);
    // discovery 期间的通知只标脏；ready 后由生产侧续接，消费快照不负责补拉。
    void this.refreshTools(name);
    mcpTransportPid = getStdioTransportPid(transport);
    mcpProcessIdentity =
      mcpTransportPid != null && this.connectionContext
        ? this.telemetry?.recordProcessStarted({
            connectionId: this.connectionContext.mcpConnectionId,
            pid: mcpTransportPid,
          })
        : undefined;
    // 此前连接日志只记录 transport，auto 协商后无法判断实际走 modern 还是 legacy。
    // 同时记录配置策略和 SDK 握手结果，避免把 `auto` 误当成最终协议版本。
    // 连接池上下文和 stdio transport PID 过去未进入同一事件，无法关联 session、
    // workspace、协议版本和真实子进程；stdio PID 只代表最终会话 transport，不代表 probe child。
    this.logger?.info("MCP server connected", {
      ...this.connectionContext,
      connectDurationMs,
      durationMs: Date.now() - startedAt,
      event: "mcp.server.connected",
      listToolsDurationMs,
      mcpClientName: this.clientName,
      mcpClientVersion: this.clientVersion,
      mcpProtocolEra: negotiatedProtocolEra ?? "unknown",
      mcpProtocolVersion: negotiatedProtocolVersion ?? "unknown",
      mcpServerName: name,
      ...(mcpProcessIdentity ?? {}),
      ...(mcpTransportPid != null ? { mcpTransportPid } : {}),
      mcpVersionNegotiationMode: formatVersionNegotiationMode(config),
      status: "completed",
      toolCount: tools.length,
      transport: config.type,
    });
    return status;
  } catch (error) {
    // 过去这里等的是旧 provider 自己开的 listener，且用 session 的 15 秒预算做
    // 硬关闭——15 秒是 caller 的等待预算，不是授权事务的寿命。现在按错误类型判定是否需要
    // 交互授权，并把授权交给 Phase 2 独立事务（独立锁、fresh DCR、300 秒事务 TTL）。
    const trigger = oauthAuthorizationAttempted
      ? undefined
      : classifyInteractiveAuthorizationTrigger(error);
    const authorizationCodeOAuthConfig =
      trigger && config.type !== "stdio" ? resolveAuthorizationCodeOAuthConfig(config) : undefined;
    if (trigger && authorizationCodeOAuthConfig && !interactive) {
      // 恢复期不打开授权页面：修复前 5 次恢复各自发起一次交互授权。结果对模型表现为 needs-auth，
      // 由用户在设置页显式重连或下一次工具调用时授权。
      return this.failConnection({
        client,
        config,
        connectDurationMs,
        error,
        failureKind: "oauth_authorization_failed",
        generation,
        getRecentStderr,
        listToolsDurationMs,
        name,
        startedAt,
        transport,
      });
    }
    if (trigger && authorizationCodeOAuthConfig && config.type !== "stdio") {
      // negotiation 失败时 SDK 已关闭 transport，不可复用；Phase 2 也不需要 transport。
      await this.closeClientAndTransport(name, client, transport);
      const outcome = await this.runInteractiveOAuthAuthorization({
        config,
        generation,
        name,
        oauthConfig: authorizationCodeOAuthConfig,
        serverUrl: config.url,
        signal,
        trigger,
      });
      if (outcome.status === "authorized" || outcome.status === "already-authorized") {
        return await this.openServerConnection({
          ...input,
          oauthAuthorizationAttempted: true,
        });
      }
      // client/transport 已在进入 Phase 2 前关闭，这里不再传入；failureKind 沿用
      // 诊断分类，让设置页把"授权没完成"与网络/进程类失败区分开。
      return this.failConnection({
        config,
        connectDurationMs,
        error:
          outcome.status === "pending"
            ? new Error(
                `MCP server ${name} OAuth authorization is still in progress; complete it in the browser and reconnect`,
              )
            : outcome.error,
        failureKind: "oauth_authorization_failed",
        generation,
        getRecentStderr,
        listToolsDurationMs,
        name,
        startedAt,
      });
    }
    // `protocol_negotiation_failed` 枚举与 UI 文案在 shared/i18n 里早已存在，但 adapter
    // 侧一直没有产出方——auto/pin 模式下 SDK 的 server/discover probe 硬失败（典型：飞书项目
    // MCP 对未知方法回 HTTP 200 + id:null 的非标 JSON-RPC error，body 过不了
    // JSONRPCMessageSchema）会一路落到默认 failureKind "network_unreachable"，设置页因此
    // 显示误导性的"网络不可达"。这里按结构化错误类型（SdkErrorCode / isInstance）识别 SDK
    // 协商失败并产出正确分类，不依赖错误文本；withTimeout 不包装错误（timeout.ts 只透传
    // reject），cause 链仅作防御性兜底。
    const negotiationFailureKind = isProtocolNegotiationFailure(error)
      ? ("protocol_negotiation_failed" as const)
      : undefined;
    return this.failConnection({
      client,
      config,
      connectDurationMs,
      error,
      generation,
      getRecentStderr,
      listToolsDurationMs,
      name,
      startedAt,
      transport,
      failureKind: negotiationFailureKind ?? failureKind,
    });
  }
}
