export { ZCODE_CUA_CANONICAL_MODEL_PREFIX } from "./mcp-tool-schema.js";
import {
  resolveMcpToolVisibility,
  SessionEventType,
  type McpPort,
  type McpToolDescriptor,
  type McpToolDefinition,
  type ModelToolSideEffectScope,
  type PermissionCapabilityGroup,
  type RiskLevel,
  type SessionEvent,
  type ToolCallProgressPayload,
} from "@zcode/contracts";
import {
  ZCODE_CUA_OFFICIAL_MCP_NAMESPACE_NAME as ZCODE_CUA_OFFICIAL_MCP_SERVER_NAME,
  conversationEffectSchema,
} from "@zcode/shared";
import { OFFICIAL_CUA_FRAME_MODEL_CONTENT_PROTECTION } from "@zcode/zcode-cua/frame-contract";
import { randomUUID } from "node:crypto";
import type { ToolRegistry } from "../tool/registry.js";
import { createToolRuleNameSet } from "../tool/tool-visibility.js";
import type { ToolEntry } from "../tool/types.js";
import { normalizeMcpToolResultForModel } from "./image-normalization.js";
import { toMcpToolName, toModelVisibleMcpNamePart } from "./name.js";
import { reconcileBranchEffects } from "./branch-effects.js";
import {
  McpToolOutputJsonSchema,
  ZCODE_CUA_CANONICAL_MODEL_PREFIX,
  createModelFacingMcpInputSchema,
  officialCuaProviderSpellingAliases,
} from "./mcp-tool-schema.js";
import {
  formatMcpToolResult,
  isZCodeCuaGetAppState,
  toMcpRuntimeArguments,
} from "./mcp-tool-content.js";
// MCP tool bridge - projects MCP descriptors into core tool entries

export { McpToolOutputJsonSchema } from "./mcp-tool-schema.js";

export { formatMcpToolResult } from "./mcp-tool-content.js";

export {
  MCP_APP_PROVIDED_TOOL_ENTRY_TIMEOUT_MS,
  createMcpAppProvidedToolEntry,
  type McpAppProvidedToolDefinition,
  type McpAppProvidedToolExecutor,
} from "./app-tools.js";

export {
  toMcpToolName,
  MCP_TOOL_NAME_PREFIX,
  isMcpToolName,
  toModelVisibleMcpNamePart,
} from "./name.js";

export {
  HOST_NODE_REPL_IMAGE_MAX_DIMENSION,
  MCP_IMAGE_INLINE_BASE64_BYTES,
  MCP_IMAGE_INLINE_RAW_BYTES,
} from "./image-normalization.js";

const MCP_TOOL_TIMEOUT_MS = 30_000;

const OFFICIAL_CUA_PERMISSION_CAPABILITY_GROUP = "official_cua" satisfies PermissionCapabilityGroup;

export interface RegisterMcpToolsOptions {
  allowedTools?: readonly string[];
  disallowedTools?: readonly string[];
  /**
   * 由 runtime 使用不可伪造的 product authority 凭据验明的官方 CUA server。
   * 名称本身不构成信任；省略时 fail-closed，所有 MCP 都按普通工具处理，
   * 不投影官方 CUA 规范名，也不挂载 provider 拼写别名。
   */
  officialCuaServerNames?: ReadonlySet<string>;
  /** advertisement cache 命中时，执行前解析当前 session 的 live descriptor。 */
  resolveLiveDescriptor?: (
    descriptor: McpToolDefinition,
    signal?: AbortSignal,
  ) => Promise<McpToolResolution | undefined>;
  /**
   * namespaced server 名 → 插件稳定 id，来自 session 冻结的 PluginReferenceCatalog。
   * 只用于 display.ui 的归属投影；缺失时该 server 的工具不投影 UI。
   */
  pluginIdByServerName?: ReadonlyMap<string, string>;
}

export function registerMcpTools(
  registry: ToolRegistry,
  mcpPort: McpPort,
  descriptors: readonly McpToolDefinition[],
  options: RegisterMcpToolsOptions = {},
): string[] {
  const registered: string[] = [];
  for (const { name, descriptor, officialCuaAuthorityVerified } of selectMcpTools(
    descriptors,
    options,
  )) {
    registry.register(
      createMcpToolEntry(
        name,
        descriptor,
        mcpPort,
        officialCuaAuthorityVerified,
        { pluginId: options.pluginIdByServerName?.get(descriptor.serverName) },
        options.resolveLiveDescriptor,
      ),
    );
    registered.push(name);
  }
  return registered;
}

function toRegisteredMcpToolName(
  descriptor: McpToolDefinition,
  officialCuaAuthorityVerified: boolean,
): string {
  if (
    officialCuaAuthorityVerified &&
    descriptor.serverName === ZCODE_CUA_OFFICIAL_MCP_SERVER_NAME
  ) {
    // adapter 会把官方插件 serverName 命名空间化，descriptor.name 因而是
    // mcp__plugin_zcode-cua_computer-use__*；直接沿用它会让 provider 约定的 computer-use
    // 工具永远不存在。可信门成立后仅投影模型可见名称，handler 仍用 descriptor 的原路由。
    return `${ZCODE_CUA_CANONICAL_MODEL_PREFIX}${toModelVisibleMcpNamePart(descriptor.toolName)}`;
  }
  return toMcpToolName(descriptor);
}

export function createMcpToolEntry(
  name: string,
  descriptor: McpToolDefinition,
  mcpPort: McpPort,
  officialCuaAuthorityVerified: boolean,
  presentation: { pluginId?: string } = {},
  resolveLiveDescriptor?: RegisterMcpToolsOptions["resolveLiveDescriptor"],
  target?: ResolvedMcpTool,
): ToolEntry {
  const readOnly = descriptor.annotations?.readOnlyHint === true;
  // 缓存未携带执行注解，必须按可能破坏性调度，不能把未知当成 false。
  const destructive =
    descriptor.catalogOnly === true || descriptor.annotations?.destructiveHint === true;
  // 插件 UI：visibility 不含 "model" 的工具只供 UI 回调（mcp/uiCallTool），
  // 仍进 registry 以复用元数据，但不进 provider contracts（registry.toContracts 已过滤 providerVisible=false）。
  // 修复：之前只看 ui.visibility，没有 resourceUri 的 app-only 数据工具会被当成模型可见。
  const providerVisible = resolveMcpToolVisibility(descriptor).includes("model");
  const isHostNodeReplExecution =
    descriptor.serverName === "node_repl" && descriptor.toolName === "js";
  const isCuaAppObservation = isZCodeCuaGetAppState(descriptor);
  // 宿主 node_repl 的 js 能执行本机 Node 代码，不能沿用普通未知 MCP 的 medium/network
  // 默认值；否则权限 UI 会把文件/进程级能力错误描述成普通网络调用。
  const sideEffectScope: ModelToolSideEffectScope = isHostNodeReplExecution ? "system" : "network";
  const riskLevel: RiskLevel = isHostNodeReplExecution
    ? "high"
    : destructive
      ? "high"
      : readOnly
        ? "low"
        : "medium";
  const needsApproval = true;
  const timeoutMs = descriptor.timeoutMs ?? MCP_TOOL_TIMEOUT_MS;
  const resultBudget = officialCuaAuthorityVerified
    ? {
        // 图片 block 的 base64 不计入模型文本预算，但树文本仍可能超过普通 MCP 的
        // 50 KiB。这里给官方 CUA 足够的有界文本空间，避免通用截断把结构化
        // image/image_ref 退化成纯字符串或改变相邻顺序。
        maxInlineBytes: 256 * 1024,
        maxModelBytes: 256 * 1024,
        strategy: "truncate" as const,
        preview: { direction: "head" as const },
      }
    : isHostNodeReplExecution
      ? {
          maxInlineBytes: 1_000_000,
          maxModelBytes: 64 * 1024,
          strategy: "artifact" as const,
          preview: { direction: "tail" as const, maxBytes: 64 * 1024 },
          artifact: { enabled: true, retention: "session" as const },
        }
      : {
          maxInlineBytes: 100_000,
          maxModelBytes: 50_000,
          strategy: "truncate" as const,
          preview: { direction: "head" as const },
        };

  const entry: ToolEntry = {
    // 因精确查找直接返回 Tool not found。只在不可伪造的官方 authority 门成立且内部
    // serverName 仍是官方 namespaced 名时挂单向别名；provider 继续只看规范名称。
    aliases: officialCuaProviderSpellingAliases(name, descriptor, officialCuaAuthorityVerified),
    capability: `MCP tool exposed by ${descriptor.serverName}: ${descriptor.toolName}`,
    // 项目级 CUA 授权只能复用不可伪造的 official authority gate。
    // server/tool 名可以被第三方仿冒，因此绝不能用名称 wildcard 表达这一权限。
    ...(officialCuaAuthorityVerified
      ? {
          permissionCapabilityGroup: OFFICIAL_CUA_PERMISSION_CAPABILITY_GROUP,
          // 最终栅格和紧随其后的 image_ref 共同定义模型唯一可用的像素坐标系。
          // modelContentProtection 是唯一 Host authority；通用 resultBudget / hook
          // 投影据此不能截断、丢弃或重排这组块，避免并行 boolean 漂移。
          modelContentProtection: OFFICIAL_CUA_FRAME_MODEL_CONTENT_PROTECTION,
        }
      : {}),
    inputSchema: createModelFacingMcpInputSchema(descriptor, isCuaAppObservation),
    outputSchema: McpToolOutputJsonSchema,
    metadata: {
      shouldDefer: true,
      alwaysLoad: descriptor.alwaysLoad,
      searchHint: descriptor.searchHint,
      concurrentSafe: readOnly || descriptor.annotations?.idempotentHint === true,
      destructive,
      // 必须把 MCP tool 的 description 透传到 metadata，让 registry 把它带进模型输入，
      // 否则模型侧只看到 name + inputSchema，调用 MCP 工具时缺乏判断依据。
      description: descriptor.description,
      name,
      mcpPresentation: {
        readOnly,
        serverName: descriptor.serverName,
        toolName: descriptor.toolName,
        ...(descriptor.description ? { description: descriptor.description } : {}),
        // 只有官方 MCP 的结果才允许携带被客户端信任的结构化标识（额度耗尽 / 无套餐）。
        ...(descriptor.official ? { official: true } : {}),
        ...(presentation.pluginId ? { pluginId: presentation.pluginId } : {}),
        ...(descriptor.ui ? { ui: descriptor.ui } : {}),
      },
      needsApproval,
      ...(providerVisible ? {} : { providerVisible: false }),
      readOnly,
      riskLevel,
      sideEffectScope,
      timeoutMs,
    },
    permission: {
      permission: "mcp",
      reason: `MCP tool ${descriptor.serverName}/${descriptor.toolName} executes through an external server`,
      riskLevel,
      sideEffectScope,
      needsApproval,
      patternSources: ["toolName", "input", "network"],
      denyPriority: "beforeAsk",
    },
    resultBudget,
    timeout: {
      defaultMs: timeoutMs,
      allowCallOverride: false,
    },
    cancellation: {
      supported: true,
      cleanup: "bestEffort",
      userVisibleMessage: `MCP tool ${name} was cancelled`,
    },
    trace: {
      required: true,
      propagateToAdapters: true,
      recordInput: "summary",
      recordOutput: "summary",
    },
    handler: async (input, context) => {
      // 权限/hook 可异步等待；准入之后配置被替换、连接不可用或工具已下线时不能继承这次授权。
      if (descriptor.catalogOnly) throw new Error(`MCP tool is unavailable: ${name}`);
      const unavailable = target?.checkTarget();
      if (unavailable) throw unavailableToolError(name, unavailable);
      const startedAt = Date.now();
      const original = await reconcileBranchEffects({
        descriptor,
        readOnly,
        port: mcpPort,
        context,
        timeoutMs,
        arguments: toMcpRuntimeArguments(input, isCuaAppObservation),
      });
      if (original) return original;
      const result = await mcpPort
        .callTool(
          {
            serverName: descriptor.serverName,
            toolName: descriptor.toolName,
            arguments: toMcpRuntimeArguments(input, isCuaAppObservation),
            trace: {
              traceId: context.traceId,
              spanId: context.spanId,
              parentSpanId: context.parentSpanId,
              sessionId: context.sessionId,
              turnId: context.turnId,
            },
            runtimeScope: context.runtimeScope ?? "main",
            workspacePath: context.workingDirectory,
            ...(context.remoteSessionId ? { remoteSessionId: context.remoteSessionId } : {}),
            ...(context.workspaceIdentity?.trim()
              ? { workspaceIdentity: context.workspaceIdentity.trim() }
              : {}),
            // 修复原因：本地会话曾一律用工作目录当 key；受管 worktree 会话的工作目录是 worktree，
            // Host 按 key 隔离的 MCP 找不到所属项目。会话 key 由协议入口给出（docs/git/worktree.md §9.3）。
            workspaceKey:
              context.workspaceKey ??
              (context.workspaceIdentity?.trim() || context.workingDirectory),
            ...(context.turnId ? { turnId: context.turnId } : {}),
            clientMode: context.clientMode ?? "desktop-continuous",
            deliveryKind: context.deliveryKind ?? "desktop-continuous",
          },
          {
            signal: context.abortSignal,
            timeoutMs,
            // MCP 进度通知（A8）→ ToolCallProgress：与 Bash 输出进度同一事件，UI 走已有工具行进度路径。
            ...(context.emitEvent
              ? {
                  onProgress: (progress: {
                    progress: number;
                    total?: number;
                    message?: string;
                  }) => {
                    void context.emitEvent?.(
                      createMcpProgressEvent(context, name, startedAt, progress),
                    );
                  },
                }
              : {}),
          },
        )
        .catch((error: unknown) => {
          // 修复原因：调用期 401 由 adapter 发起授权，链接发布后以原始错误结束这次调用；原始错误
          // 不告诉模型需要用户授权。此时 server 已是 needs-auth，改用与执行准入相同的固定文本。
          // 用户取消不改写；其他失败（含恢复耗尽）仍返回原始错误。
          const authorization = context.abortSignal?.aborted
            ? undefined
            : target?.authorizationReason();
          if (authorization) throw unavailableToolError(name, authorization);
          throw error;
        });
      // MCP server 会返回大 base64 图片；resultBudget 只看到图片占位文本，
      // 必须在 handler 阶段保存副本并替换模型可见内容，避免 provider 请求体被打爆。
      return normalizeMcpToolResultForModel({
        compressOversizedImages: isHostNodeReplExecution,
        context,
        descriptor,
        preserveOfficialCuaFrames: officialCuaAuthorityVerified,
        result,
        toolName: name,
      });
    },
    formatModelContent: (output) => formatMcpToolResult(output),
  };
  if (resolveLiveDescriptor) {
    entry.resolveForExecution = async ({ signal }) => {
      const resolved = await resolveLiveDescriptor(descriptor, signal);
      if (resolved && "unavailableReason" in resolved)
        return {
          status: "unavailable",
          message: unavailableToolMessage(name, resolved.unavailableReason),
        };
      const liveDescriptor = resolved?.descriptor;
      // live 名称必须走同一套官方 CUA 投影规则，否则缓存命中的 CUA 工具在执行时会被误判为不可用。
      if (
        !liveDescriptor ||
        toRegisteredMcpToolName(liveDescriptor, officialCuaAuthorityVerified) !== name
      ) {
        return {
          status: "unavailable",
          message: unavailableToolMessage(name),
        };
      }
      const liveEntry = createMcpToolEntry(
        name,
        liveDescriptor,
        mcpPort,
        officialCuaAuthorityVerified,
        presentation,
        undefined,
        resolved,
      );
      // 调度（提前执行、并发分组、可见性）按注册时定义做出；live 定义更严格时，
      // 本次不调用 handler，也不在旧并发组内重试，下一次请求会拿到新定义。
      const stricter = findStricterLiveConstraint(entry, liveEntry);
      if (stricter) {
        return {
          status: "unavailable",
          message: `MCP tool ${name} now has a stricter live ${stricter} constraint than its registered definition; it was not called. Call it again in the next request.`,
        };
      }
      return { status: "ready", entry: liveEntry };
    };
  }
  return entry;
}

function createMcpProgressEvent(
  context: Parameters<ToolEntry["handler"]>[1],
  toolName: string,
  startedAt: number,
  progress: { progress: number; total?: number; message?: string },
): SessionEvent {
  const payload: ToolCallProgressPayload = {
    toolCallId: context.toolCallId as ToolCallProgressPayload["toolCallId"],
    toolName,
    elapsedMs: Math.max(0, Date.now() - startedAt),
    progress: progress.progress,
    ...(progress.total !== undefined ? { total: progress.total } : {}),
    ...(progress.message !== undefined ? { message: progress.message } : {}),
  };
  return {
    id: randomUUID() as SessionEvent["id"],
    sessionId: context.sessionId,
    turnId: context.turnId,
    type: SessionEventType.ToolCallProgress,
    timestamp: new Date(),
    traceId: context.traceId,
    sequenceNumber: 0,
    payload,
  };
}

export interface ResolvedMcpTool {
  descriptor: McpToolDescriptor;
  /** 权限或 hook 等待之后复查目标；返回不可用原因，仍可调用时返回 undefined。 */
  checkTarget(): string | undefined;
  /** 调用失败后复查：server 正等待或需要用户授权时返回固定原因，否则返回 undefined。 */
  authorizationReason(): string | undefined;
}

export type McpToolResolution = ResolvedMcpTool | { unavailableReason: string };

/** 执行准入与 handler 共用的不可用文本；不带原因时只报工具名。 */
function unavailableToolMessage(name: string, reason?: string): string {
  return `MCP tool is unavailable in the current session: ${name}${reason ? `. ${reason}` : ""}`;
}

function unavailableToolError(name: string, reason: string): Error {
  return new Error(unavailableToolMessage(name, reason));
}

/** 执行注册和实时搜索共用名称、别名及权限准入；搜索不创建执行 handler。 */
export function* selectMcpTools(
  descriptors: readonly McpToolDefinition[],
  options: RegisterMcpToolsOptions = {},
) {
  const allowed = options.allowedTools ? new Set(options.allowedTools) : undefined;
  const disallowed = createToolRuleNameSet(options.disallowedTools);
  for (const descriptor of descriptors) {
    const officialCuaAuthorityVerified =
      options.officialCuaServerNames?.has(descriptor.serverName) === true;
    const descriptorName = toMcpToolName(descriptor);
    const name = toRegisteredMcpToolName(descriptor, officialCuaAuthorityVerified);
    // 新旧名称任一命中 deny 即拒绝，任一命中 allow 即接受，不能在搜索时放宽。
    if (allowed && !allowed.has(name) && !allowed.has(descriptorName)) continue;
    if (disallowed?.has(name) || disallowed?.has(descriptorName)) continue;
    yield {
      name,
      descriptor,
      officialCuaAuthorityVerified,
      aliases: officialCuaProviderSpellingAliases(name, descriptor, officialCuaAuthorityVerified),
    };
  }
}

function findStricterLiveConstraint(registered: ToolEntry, live: ToolEntry): string | undefined {
  if (registered.metadata.readOnly && !live.metadata.readOnly) return "readOnly";
  if (registered.metadata.concurrentSafe && !live.metadata.concurrentSafe) return "concurrency";
  if (!registered.metadata.destructive && live.metadata.destructive) return "destructive";
  if (registered.metadata.providerVisible !== false && live.metadata.providerVisible === false) {
    return "visibility";
  }
  return undefined;
}
