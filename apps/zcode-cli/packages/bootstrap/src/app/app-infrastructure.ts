import type { SessionId, TraceContext } from "@zcode/contracts";
import { join } from "node:path";

import { NodeDeliverableStore } from "@zcode/adapters/storage";
import { createAppArtifactStore } from "./artifact-store.js";

import { ConfigResult, resolvePath } from "@zcode/adapters/config";

import { createNodeExecutionAdapter } from "@zcode/adapters/exec";
import { createNodeFileSystemAdapter } from "@zcode/adapters/fs";
import { createNodeWebFetchHttpClientAdapter } from "@zcode/adapters/http";
import { createJimpImageProcessorAdapter } from "@zcode/adapters/image";
import { createPopplerPdfDocumentAdapter } from "@zcode/adapters/pdf";
import { createNodeSessionMailboxAdapter } from "@zcode/adapters/mailbox";
import { createMcpAdapter } from "@zcode/adapters/mcp";
import { AgentRuntimeConfig } from "@zcode/core";
import { PermissionService } from "@zcode/core";
import { Logger } from "@zcode/contracts";
import { McpServerConfig } from "@zcode/contracts";
import { SessionStorePort } from "@zcode/contracts";
import { StartupTimer } from "../startup-logging.js";
import type { ZCodeAppOptions } from "./app-option-types.js";
import { isMessageEnabled } from "./app-config-options.js";
import { getCliStorageRoot } from "./paths.js";
import { asInputHistoryStore } from "./session-store.js";
import { debugRuntimeConfigResolved } from "./startup-marks.js";
import { markMcpAdapterInitialized } from "./startup-marks.js";
import { markStorageAdaptersInitialized } from "./startup-marks.js";
import { tmpdir } from "node:os";

import { createWorkspaceMcpTrust } from "../workspace-mcp-trust/index.js";

import { AgentRuntime } from "@zcode/core";

import { ModelRequestSessionFeature, createSessionEvent, SessionEventType } from "@zcode/contracts";

import { resolveMcpNodeFallbackProvider } from "./mcp-node-fallback.js";

import { withOfficialCommandEnv } from "../official-command-endpoint/index.js";

export function createAppInfrastructure(
  configResult: ConfigResult,
  options: ZCodeAppOptions,
  sessionStore: SessionStorePort,
  storageRoot: string,
  logger: Logger,
  cliStorageRoot: string,
  startupTimer: StartupTimer,
  runtimeConfig: AgentRuntimeConfig,
  workingDirectory: string,
  appVersion: string,
  configuredMcpServers: Record<string, McpServerConfig>,
  sessionId: SessionId,
  traceContext: TraceContext,
  currentRuntime: () => AgentRuntime | undefined,
) {
  const permissionService = new PermissionService({
    allowedTools: new Set(configResult.config.permission.allowedTools),
    autoApproveHighRisk: configResult.config.permission.autoApproveHighRisk,
    disallowedTools: new Set(configResult.config.permission.disallowedTools),
    allowMediumRiskInAutoMode: configResult.config.permission.allowMediumRiskInAuto,
  });
  const inputHistoryStore = options.inputHistoryStore ?? asInputHistoryStore(sessionStore);
  const artifactStore = options.artifactStore ?? createAppArtifactStore(storageRoot);
  const deliverableStore =
    options.deliverableStore ??
    new NodeDeliverableStore(join(getCliStorageRoot(storageRoot), "deliverables"), logger);
  const imageProcessorPort = options.imageProcessorPort ?? createJimpImageProcessorAdapter();
  const messageEnabled = isMessageEnabled(options.env ?? process.env);
  const sessionMailboxPort =
    options.sessionMailboxPort ??
    (messageEnabled
      ? createNodeSessionMailboxAdapter({
          rootDir: resolvePath(
            (options.env ?? process.env).ZCODE_MAILBOX_ROOT ?? "~/.zcode/mailbox",
          ),
        })
      : undefined);
  markStorageAdaptersInitialized({
    cliStorageRoot,
    hasInjectedArtifactStore: options.artifactStore !== undefined,
    hasInjectedSessionStore: options.sessionStore !== undefined,
    startupTimer,
    storageRoot,
  });
  const rawMcpPort =
    options.mcpPort ??
    // MCP 开关可由配置热更新打开，所以端口始终创建，不按启动时的开关省略。
    options.mcpPortFactory?.({ workingDirectory }) ??
    createMcpAdapter({
      clientVersion: appVersion,
      env: options.env,
      logger,
      network: {
        httpProxy: configResult.config.network.httpProxy,
        noProxy: configResult.config.network.noProxy,
        caCertFile: configResult.config.network.caCertFile,
      },
      nodeFallback: resolveMcpNodeFallbackProvider({ cliStorageRoot, logger }),
      workingDirectory,
    });
  const mcpPort = createWorkspaceMcpTrust({
    workingDirectory,
    workspaceIdentity: options.runtimeConfig?.memory?.workspaceIdentity,
    userConfigPath: options.userConfigPath,
    projectConfigPath: options.projectConfigPath,
    skipUserConfig: options.skipUserConfig,
    env: options.env,
    onAdmissionChanged: async (payload) => {
      const runtime = currentRuntime();
      if (!runtime) return;
      await runtime.appendEvent(
        createSessionEvent(SessionEventType.WorkspaceMcpAdmissionUpdated, sessionId, payload, {
          traceId: traceContext.traceId,
        }),
        traceContext,
      );
    },
  }).guard(rawMcpPort);
  const ownsMcpPort = options.mcpPort === undefined && mcpPort !== undefined;
  const baseExecutionPort =
    options.executionPort ??
    createNodeExecutionAdapter({
      onToolExecResource: options.onToolExecResource,
      network: {
        httpProxy: configResult.config.network.httpProxy,
        noProxy: configResult.config.network.noProxy,
        caCertFile: configResult.config.network.caCertFile,
      },
      outputRootDir: join(storageRoot, "cli", "exec"),
      bashOutputTempDir: tmpdir(),
      processEnv: options.env ?? process.env,
    });
  // 本 app 只服务一个 session：它的子进程统一带上这个 session 的官方命令端点 env。
  const officialCommandEnv = options.officialCommandEnv;
  const officialCommandIdentity = options.runtimeConfig?.memory?.workspaceIdentity;
  const officialCommandWorkspace = {
    workspacePath: workingDirectory,
    ...(officialCommandIdentity ? { workspaceIdentity: officialCommandIdentity } : {}),
  };
  const executionPort = officialCommandEnv
    ? withOfficialCommandEnv(
        baseExecutionPort,
        () =>
          officialCommandEnv(sessionId, officialCommandWorkspace, {
            onSiteDeploymentRequested: () => {
              currentRuntime()?.recordSessionFeature({
                feature: ModelRequestSessionFeature.SiteDeploy,
              });
            },
          }),
        logger,
      )
    : baseExecutionPort;
  const ownsExecutionPort = options.executionPort === undefined;
  const pdfDocumentPort =
    options.pdfDocumentPort ?? createPopplerPdfDocumentAdapter({ executionPort });
  // browser-use 控制端口：仅当宿主（desktop）注入时可用，无本地 fallback（纯 CLI 无浏览器底座）。
  const fileSystemPort = options.fileSystemPort ?? createNodeFileSystemAdapter();
  const httpClientPort =
    options.httpClientPort ??
    createNodeWebFetchHttpClientAdapter({
      env: options.env ?? process.env,
      timeoutMs: configResult.config.network.timeout,
      proxyUrl: configResult.config.network.httpProxy,
      noProxy: configResult.config.network.noProxy,
      caCertFile: configResult.config.network.caCertFile,
    });
  const providerEndpointRoutingPort = options.providerEndpointRoutingPort;
  markMcpAdapterInitialized({
    configuredMcpServers,
    hasInjectedMcpPort: options.mcpPort !== undefined,
    mcpEnabled: runtimeConfig.mcp?.enabled !== false,
    startupTimer,
    trustedMcpServerCount: Object.keys(runtimeConfig.mcp?.servers ?? {}).length,
  });
  debugRuntimeConfigResolved({
    configResult,
    logger,
    runtimeConfig,
  });
  return {
    providerEndpointRoutingPort,
    artifactStore,
    fileSystemPort,
    httpClientPort,
    imageProcessorPort,
    pdfDocumentPort,
    mcpPort,
    permissionService,
    executionPort,
    sessionMailboxPort,
    deliverableStore,
    inputHistoryStore,
    ownsExecutionPort,
    ownsMcpPort,
  };
}
