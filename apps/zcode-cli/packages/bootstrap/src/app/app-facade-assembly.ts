import type { CatalogSkillPort } from "@zcode/adapters/skills/catalog";
import { CliDefaultSelection } from "./cli-default-selection.js";
import type { RuntimeModelFactory } from "./provider-registry-model-runtime.js";
import { ConfigResult } from "@zcode/adapters/config";
import { AgentRuntime } from "@zcode/core";
import { AgentRuntimeConfig } from "@zcode/core";
import { PermissionService } from "@zcode/core";
import { ModelTelemetryBootstrap } from "@zcode/telemetry";
import { ExecutionPort } from "@zcode/contracts";
import { ImageProcessorPort } from "@zcode/contracts";
import { InputHistoryStorePort } from "@zcode/contracts";
import { LocalSettingStorePort } from "@zcode/contracts";
import { Logger } from "@zcode/contracts";
import { LoggerFactory } from "@zcode/contracts";
import { McpPort } from "@zcode/contracts";
import { McpServerConfig } from "@zcode/contracts";
import { PdfDocumentPort } from "@zcode/contracts";
import { ProjectId } from "@zcode/contracts";
import { SessionId } from "@zcode/contracts";
import { SessionStorePort } from "@zcode/contracts";
import { ToolArtifactStorePort } from "@zcode/contracts";
import type { TraceContext } from "@zcode/contracts";
import type { PrepareUserExecutionBoundary } from "./app-option-types.js";
import type { ZCodeAppOptions } from "./app-option-types.js";
import { resolveEffectiveLocale } from "./app-config-options.js";
import { createWorkflowFacade } from "./workflow-facade.js";
import { createInputFacade } from "./input-facade.js";
import { createSessionFacade } from "./session-facade.js";
import { createDynamicWorkflowRunService } from "./dynamic-workflow-run-service.js";

import { resolveZCodeCustomCommandPrompt } from "../custom-command-prompt.js";
import { resolveZCodeBuiltinPromptCommandInvocation } from "../builtin-prompt-command.js";
import { BUILTIN_WORKFLOW_COMMAND_NAME } from "../builtin-workflow-command.js";

import { createAppMcpConfigurationSource } from "./dynamic-mcp-config.js";

import { ModelRequestSessionFeature } from "@zcode/contracts";

import { createScriptWorkflowBridge } from "./script-workflow-methods.js";

import { startWorkflowQuotaAutoResume } from "./dynamic-workflow-quota-resume.js";

export function createAppFacades(
  artifactStore: ToolArtifactStorePort,
  runtimeConfig: AgentRuntimeConfig,
  workingDirectory: string,
  runtime: AgentRuntime,
  traceContext: TraceContext,
  options: ZCodeAppOptions,
  executionPort: ExecutionPort,
  logger: Logger,
  sessionId: SessionId,
  inputHistoryStore: InputHistoryStorePort | undefined,
  prepareUserExecutionBoundary: PrepareUserExecutionBoundary,
  modelTelemetry: ModelTelemetryBootstrap,
  appVersion: string,
  cliStorageRoot: string,
  configResult: ConfigResult,
  imageProcessorPort: ImageProcessorPort,
  pdfDocumentPort: PdfDocumentPort,
  mcpPort: McpPort | undefined,
  modelFactory: RuntimeModelFactory,
  permissionService: PermissionService,
  sessionStore: SessionStorePort,
  storageRoot: string,
  dynamicWorkflowRunPort: ReturnType<typeof createDynamicWorkflowRunService> | undefined,
  configuredMcpServers: Record<string, McpServerConfig>,
  localSettingStore: LocalSettingStorePort | undefined,
  loggerFactory: LoggerFactory,
  ownsExecutionPort: boolean,
  ownsMcpPort: boolean,
  closeNodeReplBrowserBroker: () => Promise<void>,
  ownsSessionStore: boolean,
  prepareResume: (submitTraceContext?: TraceContext, abortSignal?: AbortSignal) => Promise<void>,
  projectID: ProjectId,
  untrustedProjectMcpServers: Set<string>,
  dynamicWorkflowJournal: ReturnType<
    typeof import("./dynamic-workflow-run-service.js").resolveDynamicWorkflowJournalStore
  >,
  mcpConfigurationSource: Awaited<ReturnType<typeof createAppMcpConfigurationSource>>,
  catalogSkillPort: CatalogSkillPort | undefined,
  scriptWorkflowFacade: ReturnType<typeof createScriptWorkflowBridge>,
  cliDefaultSelection?: CliDefaultSelection,
) {
  const inputFacade = createInputFacade({
    cliDefaultSelection,
    artifactStore,
    customCommandPromptResolver: async (text, resolverOptions) => {
      const builtin = resolveZCodeBuiltinPromptCommandInvocation(text, {
        // 动态工作流灰度关闭时内置 `/workflow` 不得展开（DWG-03）。目录侧已经把它从 `/` 面板
        // 剔除，但用户仍可手打命令名，两条路径必须给出同一个结论。独立 CLI 的 TUI 与 headless
        // 按 --workflow-mode 显式取值；缺席（进程内嵌入方）不设门禁，见 runtimeConfig 字段注释。
        dynamicWorkflowEnabled: runtimeConfig.dynamicWorkflowEnabled,
        workingDirectory,
      });
      if (builtin !== undefined) {
        if (builtin.name === BUILTIN_WORKFLOW_COMMAND_NAME) {
          // `/workflow` 的展开处就是 onDemand 会话的激活点（launch.md「On demand: activation」）：
          // 它先于 executeTurn，本轮首个模型请求就带着十个工具。alwaysOn / 已激活会话里是 no-op。
          // 问的是 runtime 而不是闭包里的 runtimeConfig——构造时 config 被拷贝，闭包看不到翻转。
          await runtime?.activateDynamicWorkflowTools({
            source: "command",
            traceContext: resolverOptions?.traceContext ?? traceContext,
          });
          // 同一展开点打会话能力标签（docs/design/v2/model/session-features-header.md）；
          // 灰度关闭时命令不展开、不进入本分支，所以不打。
          runtime?.recordSessionFeature({
            feature: ModelRequestSessionFeature.WorkflowCmd,
            traceContext: resolverOptions?.traceContext ?? traceContext,
          });
        }
        return builtin.prompt;
      }
      return await resolveZCodeCustomCommandPrompt(text, {
        additionalDirectories: options.additionalDirectories,
        env: options.env,
        logger,
        projectConfigPath: options.projectConfigPath,
        skipUserConfig: options.skipUserConfig,
        userConfigPath: options.userConfigPath,
        workingDirectory,
      });
    },
    inputHistoryStore,
    logger,
    prepareUserExecutionBoundary,
    runtime,
    sessionId,
    traceContext,
  });
  const workflowFacade = createWorkflowFacade({
    agentTelemetry: modelTelemetry.agentExecution,
    appOptions: options,
    appVersion,
    artifactStore,
    cliStorageRoot,
    configResult,
    eventSink: options.eventSink,
    imageProcessorPort,
    pdfDocumentPort,
    logger,
    modelFactory,
    permissionService,
    prepareUserExecutionBoundary,
    runtime,
    runtimeConfig,
    sessionId,
    sessionStore,
    storageRoot,
    traceContext,
    workingDirectory,
  });
  // 额度停止的 run 到点自动续跑（dynamic-workflow-quota-resume.ts）。续跑与 UI 的「恢复」同一条路
  // （port.resume → 重臂追踪：终态通知、后台任务条目、常驻护栏），外加统一执行边界：冷启动补做时
  // 会话可能还没从存储恢复。
  const quotaAutoResume =
    dynamicWorkflowRunPort === undefined ||
    dynamicWorkflowJournal === undefined ||
    typeof dynamicWorkflowRunPort.resume !== "function"
      ? undefined
      : startWorkflowQuotaAutoResume({
          journal: dynamicWorkflowJournal,
          logger,
          parentSessionId: sessionId,
          resume: async (runId) => {
            await prepareUserExecutionBoundary({ traceContext });
            const result = await dynamicWorkflowRunPort.resume!(runId);
            if (result.ok) {
              await runtime.trackResumedDynamicWorkflowRun({
                runId: result.runId,
                ...(result.toolCallId === undefined ? {} : { toolCallId: result.toolCallId }),
                traceContext,
              });
            }
            return result;
          },
          subscribeRunSettled: (listener) => dynamicWorkflowRunPort.subscribeRunSettled(listener),
        });
  const sessionFacade = createSessionFacade({
    closeScriptWorkflowRuns: () => scriptWorkflowFacade.closeScriptWorkflowRuns(),
    cliDefaultSelection,
    // App 关闭时停下本会话拥有的 dwf run：
    // 引擎活在本 App 的闭包里，关掉 App 而不停它，journal 行会停在 running 等下一次孤儿收敛。
    ...(dynamicWorkflowRunPort === undefined
      ? {}
      : {
          closeDynamicWorkflowRuns: () => {
            // 先停自动续跑：关闭中的 service 拒绝 resume，到点的定时器不该再去撞它。
            quotaAutoResume?.dispose();
            return dynamicWorkflowRunPort.close();
          },
        }),
    configResult,
    getConfiguredMcpServers: () =>
      mcpConfigurationSource?.getSnapshot().servers ?? configuredMcpServers,
    ...(options.configuredDefaultModelSelection
      ? {
          configuredDefaultModelSelection: options.configuredDefaultModelSelection,
        }
      : {}),
    executionPort,
    localSettingStore,
    logger,
    loggerFactory,
    mcpPort,
    ownsExecutionPort,
    ownsMcpPort,
    closeNodeReplBrowserBroker: async () => {
      await closeNodeReplBrowserBroker();
    },
    closeSkillCatalog: () => catalogSkillPort?.close(),
    ownsSessionStore,
    prepareUserExecutionBoundary,
    prepareResume,
    projectID,
    providerRegistry: options.providerRegistry,
    resolveUiLocale: (locale) => resolveEffectiveLocale(locale, options),
    runtime,
    sessionId,
    sessionStore,
    traceContext,
    untrustedProjectMcpServers,
    workingDirectory,
  });
  return { sessionFacade, workflowFacade, inputFacade };
}
