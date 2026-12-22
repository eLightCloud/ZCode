import {
  SessionEventType,
  SEARCH_PLUGINS_TOOL_NAME,
  SUGGEST_PLUGIN_INSTALL_TOOL_NAME,
  SearchPluginsOutputSchema,
  SuggestPluginInstallOutputSchema,
  type SessionEvent,
  type ToolCallScheduledPayload,
  type ToolCallResultPayload,
  type ToolCallErrorPayload,
} from "@zcode/contracts";
import {
  conversationTelemetryFactSchema,
  type ConversationTelemetryFact,
} from "@zcode/shared/zcode-protocol-v4";

// ============================================================
// Agent 插件推荐链路的业务埋点事实
// ============================================================
// SearchPlugins 终态、确认卡片发布/应答、用户确认后的 SuggestPluginInstall 终态 → `plugin.discovery`。
// 只取可聚合维度，不带查询词、推荐理由或工具输出正文；桌面 Host 据此单点上报。

const MAX_TRACKED_PLUGIN_CALLS = 500;
const CANCELLED_ERROR_TYPES = new Set(["cancelled", "tool_cancelled", "turn_cancelled"]);

interface TrackedCall {
  toolName: string;
  pluginId?: string;
  action?: "install" | "enable";
  installDecidedAt?: number;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export class PluginDiscoveryFactNormalizer {
  private readonly calls = new Map<string, TrackedCall>();

  normalize(sessionId: string, event: SessionEvent): ConversationTelemetryFact | null {
    const occurredAt =
      event.timestamp instanceof Date ? event.timestamp.getTime() : Number(event.timestamp);
    const base = {
      version: 1 as const,
      eventId: String(event.id),
      eventSeq: Math.max(0, Math.floor(event.sequenceNumber)),
      occurredAt: Number.isFinite(occurredAt) && occurredAt >= 0 ? occurredAt : 0,
      sessionId,
      ...(event.turnId ? { turnId: String(event.turnId) } : {}),
      kind: "plugin.discovery" as const,
    };
    const payload = event.payload as Record<string, unknown>;
    const key = `${sessionId}\0${String(payload.toolCallId ?? "")}`;

    switch (event.type) {
      case SessionEventType.ToolCallScheduled: {
        const { toolName } = event.payload as ToolCallScheduledPayload;
        if (toolName !== SEARCH_PLUGINS_TOOL_NAME && toolName !== SUGGEST_PLUGIN_INSTALL_TOOL_NAME)
          return null;
        this.calls.set(key, { toolName });
        if (this.calls.size > MAX_TRACKED_PLUGIN_CALLS)
          this.calls.delete(this.calls.keys().next().value!);
        return null;
      }
      case SessionEventType.PluginInstallRequested: {
        const request = payload.request as {
          pluginId: string;
          action: "install" | "enable";
          toolCallId: string;
        };
        const call = this.calls.get(`${sessionId}\0${request.toolCallId}`);
        if (call) Object.assign(call, { pluginId: request.pluginId, action: request.action });
        return conversationTelemetryFactSchema.parse({
          ...base,
          phase: "card_shown",
          pluginId: request.pluginId,
          action: request.action,
        });
      }
      case SessionEventType.PluginInstallResolved: {
        const decision = payload.decision as "install" | "skip" | "cancel";
        const call = this.calls.get(key);
        if (call && decision === "install") call.installDecidedAt = base.occurredAt;
        return conversationTelemetryFactSchema.parse({
          ...base,
          phase: "card_resolved",
          pluginId: payload.pluginId,
          decision,
        });
      }
      case SessionEventType.ToolCallResult:
      case SessionEventType.ToolCallError: {
        const call = this.calls.get(key);
        if (!call) return null;
        this.calls.delete(key);
        const result =
          event.type === SessionEventType.ToolCallResult
            ? (event.payload as ToolCallResultPayload).result
            : undefined;
        const error = result?.error ?? (event.payload as ToolCallErrorPayload).error;
        const failed = !result || result.success === false;
        if (call.toolName === SEARCH_PLUGINS_TOOL_NAME) {
          const output = failed
            ? undefined
            : SearchPluginsOutputSchema.safeParse(parseJson(result.content));
          return conversationTelemetryFactSchema.parse({
            ...base,
            phase: "searched",
            result: failed ? "failure" : "success",
            ...(output?.success ? { resultCount: output.data.plugins.length } : {}),
          });
        }
        // 只有用户在卡片上确认安装后，工具终态才代表一次安装/启用操作。
        if (call.installDecidedAt === undefined || !call.pluginId || !call.action) return null;
        const status = failed
          ? undefined
          : SuggestPluginInstallOutputSchema.safeParse(parseJson(result.content)).data?.status;
        return conversationTelemetryFactSchema.parse({
          ...base,
          phase: "install_settled",
          pluginId: call.pluginId,
          action: call.action,
          result: failed
            ? error && CANCELLED_ERROR_TYPES.has(error.type)
              ? "cancelled"
              : "failure"
            : status === "installed" || status === "enabled"
              ? "success"
              : status === "alreadyAvailable"
                ? "noop"
                : "failure",
          durationMs: Math.max(0, Math.round(base.occurredAt - call.installDecidedAt)),
        });
      }
      default:
        return null;
    }
  }
}
