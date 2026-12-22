/** 既有协议集成合同：MCP Apps 只借用所需会话 / 事件出口，不取得 owner 的私有状态。 */
import type {
  ZCodeProtocolAgentServerContext,
  ZCodeProtocolAgentDependencies,
  ZCodeProtocolSessionRecord,
} from "./server-types.js";
export { ProtocolRequestError, parseParams, requireSession } from "./server-types.js";
export type { ZCodeProtocolAgentDependencies } from "./server-types.js";
export type McpUiSessionRecord = Pick<ZCodeProtocolSessionRecord, "app" | "traceContext">;
export interface McpUiProtocolHost {
  readonly sessions: ReadonlyMap<string, McpUiSessionRecord>;
  readonly sessionLifecycle?: Pick<
    NonNullable<ZCodeProtocolAgentServerContext["sessionLifecycle"]>,
    "isReady" | "ensureReady"
  >;
  readonly logger?: ZCodeProtocolAgentServerContext["logger"];
  readonly deps: Pick<ZCodeProtocolAgentDependencies, "sessionStore">;
  readonly v4Gateway?: Pick<NonNullable<ZCodeProtocolAgentServerContext["v4Gateway"]>, "ingest">;
}

export { createOfficialCommandAuthHeadersPort } from "./official-mcp-auth-port.js";
export type ProtocolRequestClient = ZCodeProtocolAgentServerContext["requestClient"];

// 各模块只获得自己的读面与动作。会话表的写权限和激活操作仍由协议宿主持有。
export interface InteractionRegistrationHost {
  readonly v4Interactions: Pick<ZCodeProtocolAgentServerContext["v4Interactions"], "register">;
}

export interface PluginDiscoveryHost extends InteractionRegistrationHost {
  readonly logger?: ZCodeProtocolAgentServerContext["logger"];
  readonly deps: Pick<
    ZCodeProtocolAgentDependencies,
    "sessionStore" | "pluginDiscovery" | "pluginPreparation"
  >;
}

export interface PluginMentionRecord {
  readonly app: Pick<
    ZCodeProtocolSessionRecord["app"],
    "getPluginReferenceCatalog" | "getMcpToolVisibility" | "callMcpToolForUi"
  >;
}
export interface PluginMentionHost extends Pick<
  McpUiProtocolHost,
  "sessionLifecycle" | "logger" | "deps"
> {
  readonly sessions: ReadonlyMap<string, PluginMentionRecord>;
}

export interface InputPredictionRecord extends Pick<
  ZCodeProtocolSessionRecord,
  "restoredModelSelection"
> {
  readonly app: Pick<ZCodeProtocolSessionRecord["app"], "generateWorkspaceText"> & {
    readonly runtime: Pick<
      ZCodeProtocolSessionRecord["app"]["runtime"],
      "getSessionModelSelection"
    >;
  };
}

export interface ContextCompositionHost extends Pick<
  ZCodeProtocolAgentServerContext,
  "contextCompositionTracker" | "notify"
> {
  readonly sessions: ReadonlyMap<
    string,
    Pick<ZCodeProtocolSessionRecord, "traceContext"> & {
      readonly app: {
        readonly runtime: Pick<
          ZCodeProtocolSessionRecord["app"]["runtime"],
          "getContextComposition"
        >;
      };
    }
  >;
}
