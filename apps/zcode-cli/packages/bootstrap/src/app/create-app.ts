import { AgentRuntime } from "@zcode/core";
import { buildPluginReferenceCatalog } from "@zcode/core";
import type { ResumeSessionResult } from "@zcode/core";
import type { TraceContext } from "@zcode/contracts";
import { createModelAdapter } from "../model-factory.js";
import { scheduleStartupLogRetentionCleanup } from "../log-retention.js";
import type { PrepareUserExecutionBoundary } from "./app-option-types.js";
import type { ResumeOptions } from "./app-option-types.js";
import type { ZCodeApp } from "./types.js";
import type { ZCodeAppOptions } from "./app-option-types.js";
import { projectIdFromDirectory } from "./paths.js";
import { asLocalSettingStore } from "./session-store.js";
import { openStartupSessionStore } from "./session-store.js";
import { readProjectPermissionMode } from "./session-store.js";
import { createPluginFacadeForApp } from "./plugin-facade.js";
import { resolveAppRuntimeConfig } from "./runtime-config.js";
import { createScriptWorkflowBridge } from "./script-workflow-methods.js";
import { getWorkflowConcurrencyGovernor } from "./workflow-concurrency-governor.js";
import { createDynamicWorkflowSnippetService } from "./dynamic-workflow-snippet-service.js";
import { createModelCatalogPort } from "./model-catalog-port.js";

import { createRuntimeAiSdkModelExecutionConfig } from "../model-config.js";
import { ApiProviderModelRuntime } from "./provider-registry-model-runtime.js";
import { completeAppStartup } from "./startup-marks.js";
import { markRuntimeConstructed } from "./startup-marks.js";
import { resolveAppStartupSources } from "./app-startup-sources.js";
import { createAppHookSecurity } from "./app-hook-security-assembly.js";
import { createAppInfrastructure } from "./app-infrastructure.js";
import { createAppResumeBoundary } from "./app-resume-boundary.js";
import { createAppWorkflowRuntime } from "./app-workflow-assembly.js";
import { createAppAgentRuntime } from "./app-agent-assembly.js";
import { createAppFacades } from "./app-facade-assembly.js";
import { createAppHookReviewFacade } from "./app-hook-review-facade.js";
import { createAppAttachmentFacade } from "./app-attachment-facade.js";
import { createAppWorkflowJournalFacade } from "./app-workflow-journal-facade.js";
import { createAppStartupContext } from "./app-startup-context.js";
import { configureAppBrowserResources } from "./app-browser-resources.js";
import { CliDefaultSelection } from "./cli-default-selection.js";

import { createAppMcpConfigurationSource } from "./dynamic-mcp-config.js";
import { createAppSkillPort } from "./dynamic-skill-catalog.js";

import {
  createCliSessionControlRuntime,
  type CliSessionControlRuntime,
} from "../cli-session-control/index.js";
import type { SessionControlBinding } from "@zcode/core/session-control";
import { resolve } from "node:path";

import { resolveWorkspaceHookTrustIdentityForWorkspace } from "@zcode/adapters/config";

import { type SessionId } from "@zcode/contracts";

import { getSubagentOutputRootDir } from "./paths.js";

import { OFFICIAL_VISUALIZE_PLUGIN_ID } from "./official-plugin-definitions.js";

import { runtimeConfigLogContext } from "./runtime-config.js";

export async function createZCodeApp(options: ZCodeAppOptions): Promise<ZCodeApp> {
  if (!options?.providerRegistry) {
    throw new Error("createZCodeApp requires a Provider Registry");
  }
  const {
    workspaceHookTrustIdentity,
    configResult,
    traceContext,
    logger,
    workingDirectory,
    startupTimer,
    appVersion,
    sessionId,
    modelLogger,
    modelTelemetry,
    loggerFactory,
  } = await createAppStartupContext(options);
  let browserResources: ReturnType<typeof configureAppBrowserResources> | undefined;
  let providerModelRuntime: ApiProviderModelRuntime | undefined;
  let standaloneSessionControl: CliSessionControlRuntime | undefined;
  let mcpConfigurationSource:
    | Awaited<ReturnType<typeof createAppMcpConfigurationSource>>
    | undefined;
  let skillCatalogPending: ReturnType<typeof createAppSkillPort> | undefined;
  try {
    const {
      cliStorageRoot,
      pluginOutcome,
      builtInMcpServers,
      pluginRuntimeFeatures,
      zcodeSubagentProfileOutcome,
      subagentProfiles,
      storageRoot,
      modelIoDir,
      pluginTemplates,
      bundledSkillRoots,
    } = await resolveAppStartupSources(
      configResult,
      options,
      traceContext,
      logger,
      workingDirectory,
      startupTimer,
    );
    const ownsSessionStore = options.sessionStore === undefined;
    const sessionStore =
      options.sessionStore ?? (await openStartupSessionStore(configResult, startupTimer));
    // 独立 CLI/TUI 同样登记持有关系，其他 App 进程不能把未加载误判为全局空闲。
    if (ownsSessionStore) await sessionStore.registerSessionRuntime?.(sessionId);
    let sessionControl = options.sessionControl;
    let standaloneRootProvenance: "new-independent-root" | "unverified-history" =
      "unverified-history";
    if (options.standaloneSessionControl) {
      if (
        sessionControl ||
        options.runtimeConfig?.parentSessionId ||
        options.runtimeConfig?.workspaceIdentity
      ) {
        throw new Error("Standalone session control requires an independent local CLI root");
      }
      // borrowed 只说明 app.close 的责任；新建根已有唯一启动 owner，应保留 rename/send 能力。
      // resume 或复用历史 ID 不证明独立来源，不能因当前进程拿到 runtime 就把历史升级为可写目标。
      if (options.resume !== true && !(await sessionStore.getSession(sessionId))) {
        standaloneRootProvenance = "new-independent-root";
      }
      const workspace = { kind: "cli" as const, workspacePath: workingDirectory };
      const bindRoot = (rootId: SessionId): SessionControlBinding => ({
        kind: "cli",
        control: standaloneSessionControl!.control,
        context: () => ({
          callerId: rootId,
          rootSession: { ...workspace, sessionId: rootId },
          allowedScopes: [workspace],
          // 独立 CLI 的读取不要求 owner：list/read 可访问本机 CLI 会话库，写操作仍只看 allowedScopes。
          readAnyLocalSession: true,
        }),
      });
      standaloneSessionControl = createCliSessionControlRuntime({
        workspace,
        sessionStore,
        createRootApp: async (request) => {
          // 新根只借用基础设施和独立 CLI 配置，不展开 actor 的 runtimeConfig、yolo 或审批结果。
          const target = await createZCodeApp({
            sessionId: request.sessionId,
            resume: request.resume,
            traceContext: request.traceContext,
            sessionStore,
            sessionControl: bindRoot(request.sessionId),
            // Bug 根因：后台根原先不传交互端口，Core 退回拒绝 broker，需要审批的工具被直接拒绝、
            // 用户看不到询问。改为共用启动方的同一个询问通道（TUI 审批队列 / headless 拒绝）；
            // 只共用通道，不共用批准结果，权限模式仍固定 build。
            permissionBroker: options.permissionBroker,
            providerRegistry: options.providerRegistry,
            configuredDefaultModelSelection: options.configuredDefaultModelSelection,
            providerEndpointRoutingPort: options.providerEndpointRoutingPort,
            providerRuntimeHeadersPort: options.providerRuntimeHeadersPort,
            readReplyLanguage: options.readReplyLanguage,
            modelAdapter: options.modelAdapter,
            env: options.env,
            skipUserConfig: options.skipUserConfig,
            userConfigPath: options.userConfigPath,
            version: options.version,
            runtimeConfig: {
              workingDirectory: request.cwd,
              taskType: request.resume ? "fork" : "interactive",
              mode: "build",
            },
          });
          if (request.model) {
            try {
              await target.setModel(request.model);
            } catch (error) {
              await target.close?.();
              throw error;
            }
          }
          return target;
        },
      });
      sessionControl = bindRoot(sessionId);
    }
    const localSettingStore = asLocalSettingStore(sessionStore);
    // 受管 worktree 会话的项目身份（权限 project_id、项目记忆）映射回源仓库路径，与 Hook Trust
    // 继承同一 resolver（docs/git/worktree.md §6.6.3）。远程 workspace 相同（§3.13）：它的 Trust
    // identity 是不透明身份而不是目录，所以单独按工作目录解析（CLI 运行在仓库所在的机器上）；
    // 映射失败时 resolver 已退回工作目录。远程的项目记忆按 identity 派生，本来就与项目共用。
    const sourceDirectory = options.runtimeConfig?.memory?.workspaceIdentity?.trim()
      ? await resolveWorkspaceHookTrustIdentityForWorkspace({
          workspacePath: workingDirectory,
          ...(options.env ? { env: options.env } : {}),
        })
      : workspaceHookTrustIdentity;
    const projectDirectory = sourceDirectory !== workingDirectory ? sourceDirectory : undefined;
    const projectID = projectIdFromDirectory(projectDirectory ?? workingDirectory);
    const persistedMode = options.runtimeConfig?.mode
      ? undefined
      : readProjectPermissionMode(localSettingStore, projectID);
    const browserControlPort = options.browserControlPort;
    // 与 MCP 配置源并发获取：两者各自读盘，互不等待。注入 skillPort（测试）时不建实时目录。
    skillCatalogPending =
      configResult.config.features.skill && configResult.config.skills.enabled && !options.skillPort
        ? createAppSkillPort({
            options,
            configResult,
            pluginOutcome,
            bundledSkillRoots,
            cliStorageRoot,
            workingDirectory,
            logger,
          })
        : undefined;
    // 先挂上处理，MCP 获取失败时 skill 目录的拒绝不成为未处理的 rejection。
    skillCatalogPending?.catch(() => undefined);
    browserResources = configureAppBrowserResources(
      options,
      pluginRuntimeFeatures.browserUse === true,
      logger,
    );
    mcpConfigurationSource = await createAppMcpConfigurationSource({
      options,
      configResult,
      runtimeFeatures: pluginRuntimeFeatures,
      pluginOutcome,
      builtInMcpServers,
      cliStorageRoot,
      workingDirectory,
      logger,
      getNodeReplBrowserBroker: browserResources.get,
    });
    const catalogSkillPort = await skillCatalogPending;
    const configuredMcpServers =
      mcpConfigurationSource?.getSnapshot().servers ?? options.runtimeConfig?.mcp?.servers ?? {};
    const { runtimeConfig, untrustedProjectMcpServers } = resolveAppRuntimeConfig({
      cliStorageRoot,
      configResult,
      options,
      persistedMode,
      pluginHooks: pluginOutcome.hooks,
      mcpConfiguration: mcpConfigurationSource?.getSnapshot() ??
        options.runtimeConfig?.mcp ?? { enabled: false, servers: {} },
      pluginRuntimeFeatures,
      builtInSubagentModelSelectionOverrides:
        zcodeSubagentProfileOutcome.builtInModelSelectionOverrides,
      builtInSubagentModelInheritParent: zcodeSubagentProfileOutcome.builtInModelInheritParent,
      subagentOutputRootDir: getSubagentOutputRootDir(cliStorageRoot),
      subagentProfiles,
      storageRoot,
      workingDirectory,
      workspaceIdentity: options.runtimeConfig?.memory?.workspaceIdentity,
    });
    // 过去仅凭宿主目录注入 Gen UI 上下文，插件关闭后仍污染模型请求；复用已解析的插件启用态。
    if (
      !pluginOutcome.plugins.some(
        (plugin) => plugin.id === OFFICIAL_VISUALIZE_PLUGIN_ID && plugin.enabled,
      )
    ) {
      runtimeConfig.genUiOutputRoot = undefined;
    }
    if (projectDirectory) runtimeConfig.projectDirectory = projectDirectory;
    // 协议入口给出会话所属 workspace 的 key（受管 worktree 会话 = 项目）；MCP 工具调用与官方 MCP
    // 授权头以它为身份，不按工作目录重算（docs/git/worktree.md §9.3）。
    if (options.workspaceKey) runtimeConfig.workspaceKey = options.workspaceKey;
    startupTimer.mark("ZCode runtime configuration resolved", {
      context: runtimeConfigLogContext(runtimeConfig, workingDirectory),
      event: "bootstrap.app.startup.runtime_config.completed",
      stage: "resolve_runtime_config",
    });
    // Plugin 对话引用：身份 catalog 在 App（Session runtime）
    // 创建时冻结一次。冷恢复会重建 App，天然拿到新 catalog；已有 Session 不热加载新 Plugin。
    const pluginReferenceCatalog = buildPluginReferenceCatalog(pluginOutcome.plugins);
    runtimeConfig.pluginReferenceCatalog = pluginReferenceCatalog;
    let runtime: AgentRuntime | undefined;
    const cliDefaultSelection =
      options.modelSelectionMode === "cli-default"
        ? new CliDefaultSelection(runtimeConfig.modelSelection)
        : undefined;
    const getRuntime = (): AgentRuntime => {
      if (!runtime) throw new Error("ZCode runtime is not initialized yet.");
      return runtime;
    };
    const workspaceHookRuntimeSecurity = createAppHookSecurity(
      appVersion,
      logger,
      options,
      configResult,
      runtimeConfig,
      sessionId,
      workingDirectory,
      getRuntime,
      traceContext,
    );
    const {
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
    } = createAppInfrastructure(
      configResult,
      options,
      sessionStore,
      storageRoot,
      logger,
      cliStorageRoot,
      startupTimer,
      runtimeConfig,
      workingDirectory,
      appVersion,
      configuredMcpServers,
      sessionId,
      traceContext,
      () => runtime,
    );
    const {
      prepareUserExecutionBoundary,
      prepareResume,
      resumeFromStore,
    }: {
      prepareUserExecutionBoundary: PrepareUserExecutionBoundary;
      prepareResume: (
        submitTraceContext?: TraceContext,
        abortSignal?: AbortSignal,
      ) => Promise<void>;
      resumeFromStore: (resumeOptions?: ResumeOptions) => Promise<ResumeSessionResult>;
    } = createAppResumeBoundary(
      options,
      getRuntime,
      sessionStore,
      sessionId,
      logger,
      traceContext,
      cliDefaultSelection,
    );

    const modelExecutionConfig = createRuntimeAiSdkModelExecutionConfig(options.env, {
      appVersion,
      endpointRoutingPort: providerEndpointRoutingPort,
      network: configResult.config.network,
      sourceTitle: options.sourceTitle,
    });
    const modelAdapter =
      options.modelAdapter ??
      createModelAdapter({
        env: options.env,
        logger: modelLogger,
        modelIoDir,
        modelIoFullRetentionEnabled: options.modelIoFullRetentionEnabled,
        executionConfig: modelExecutionConfig,
        statusSink: modelTelemetry.statusSink,
        streamIdleTimeoutMs: configResult.config.modelStream.idleTimeoutMs,
      });
    if (options.modelAdapter && modelTelemetry.statusSink) {
      modelAdapter.addStatusSink(modelTelemetry.statusSink);
    }
    // 进程级并发治理器：run service 拿它的窄端口给
    // driver（每个 actor runtime 一个请求级准入端口）；主 runtime 挂它的 observer（下面 deps）——
    // 不排队、不看冷却，但计入在飞并喂信号。进程级单例——配额本就在账号上，不按会话分。
    // 不再经 adapter 级 addStatusSink 喂信号：同一事件只能沿 ticket 喂一次。
    const workflowConcurrencyGovernor = getWorkflowConcurrencyGovernor();
    modelAdapter.setModelIoFullRetentionEnabled(options.modelIoFullRetentionEnabled ?? false);
    providerModelRuntime = new ApiProviderModelRuntime({
      registry: options.providerRegistry,
      modelAdapter,
    });
    providerModelRuntime.start();
    // model factory 提前到三条 workflow child 装配线之前构造：script workflow bridge、dwf actor
    // runtime 与 expert workflow facade 都**共享**父会话这一份 factory——Registry 视图更新后
    // 新建的 Model 才看得到，child 不各自冻结一份。
    const modelFactory = providerModelRuntime.modelFactory;
    const scriptWorkflowFacade = createScriptWorkflowBridge({
      agentTelemetry: modelTelemetry.agentExecution,
      appOptions: options,
      appVersion,
      artifactStore,
      configResult,
      fileSystemPort,
      httpClientPort,
      imageProcessorPort,
      pdfDocumentPort,
      logger,
      modelFactory,
      permissionService,
      pluginSkillRoots: pluginOutcome.skillRoots,
      prepareUserExecutionBoundary,
      getRuntime,
      runtimeConfig,
      sessionId,
      sessionStore,
      storageRoot,
      traceContext,
      workingDirectory,
    });

    // workflow run service：CreateWorkflow 的确认窗 Allow 之后真启动引擎的那一侧。
    // journal 窄化失败（store 不带 dwf_* 表）时**不构造**服务——端口保持 undefined，
    // CreateWorkflow 因此回到占位诊断路径。这是一个记了日志的可见降级，而不是一条
    // 会静默丢掉持久化的运行路径（详见 dynamic-workflow-run-service.ts 的文件头）。
    const { dynamicWorkflowJournal, dynamicWorkflowRunPort } = createAppWorkflowRuntime(
      sessionStore,
      logger,
      workflowConcurrencyGovernor,
      getRuntime,
      modelTelemetry,
      options,
      appVersion,
      artifactStore,
      configResult,
      fileSystemPort,
      httpClientPort,
      imageProcessorPort,
      mcpPort,
      modelFactory,
      permissionService,
      pluginOutcome,
      runtimeConfig,
      sessionId,
      storageRoot,
      workingDirectory,
      browserControlPort,
      traceContext,
      executionPort,
    );
    // dwf snippet service：EvalWorkflowSnippet 的执行面。刻意**不**依赖 dwf journal——
    // snippet 完全瞬态（内存 journal），不该被 run service 的 durability 前提连坐；
    // 所以即使 run 端口因 journal 缺席而不构造，实验通道仍然可用。
    const dynamicWorkflowSnippetPort = createDynamicWorkflowSnippetService({
      executionPort,
      fileSystemPort,
      logger,
    });
    // 模型目录：工具层把用户说的模型名解析成 workflow run 的子代理选型（model-catalog-port.ts）。
    const modelCatalogPort = createModelCatalogPort({
      registry: options.providerRegistry,
      currentSelection: () => getRuntime().getSessionModelSelection(),
    });
    runtime = createAppAgentRuntime(
      runtime,
      sessionId,
      runtimeConfig,
      options,
      logger,
      pluginOutcome,
      pluginTemplates,
      modelTelemetry,
      workflowConcurrencyGovernor,
      sessionStore,
      sessionMailboxPort,
      executionPort,
      workspaceHookRuntimeSecurity,
      browserControlPort,
      fileSystemPort,
      httpClientPort,
      imageProcessorPort,
      pdfDocumentPort,
      artifactStore,
      deliverableStore,
      configResult,
      workingDirectory,
      cliStorageRoot,
      startupTimer,
      mcpConfigurationSource,
      catalogSkillPort,
      sessionControl,
      mcpPort,
      modelFactory,
      modelIoDir,
      permissionService,
      scriptWorkflowFacade,
      dynamicWorkflowRunPort,
      dynamicWorkflowSnippetPort,
      modelCatalogPort,
      appVersion,
      traceContext,
    );
    markRuntimeConstructed({
      hasInjectedModelAdapter: options.modelAdapter !== undefined,
      sessionId,
      startupTimer,
    });
    completeAppStartup({
      sessionId,
      startupTimer,
      workingDirectory,
    });
    scheduleStartupLogRetentionCleanup(loggerFactory, logger);
    const { sessionFacade, workflowFacade, inputFacade } = createAppFacades(
      artifactStore,
      runtimeConfig,
      workingDirectory,
      runtime,
      traceContext,
      options,
      executionPort,
      logger,
      sessionId,
      inputHistoryStore,
      prepareUserExecutionBoundary,
      modelTelemetry,
      appVersion,
      cliStorageRoot,
      configResult,
      imageProcessorPort,
      pdfDocumentPort,
      mcpPort,
      modelFactory,
      permissionService,
      sessionStore,
      storageRoot,
      dynamicWorkflowRunPort,
      configuredMcpServers,
      localSettingStore,
      loggerFactory,
      ownsExecutionPort,
      ownsMcpPort,
      browserResources.close,
      ownsSessionStore,
      prepareResume,
      projectID,
      untrustedProjectMcpServers,
      dynamicWorkflowJournal,
      mcpConfigurationSource,
      catalogSkillPort,
      scriptWorkflowFacade,
      cliDefaultSelection,
    );

    const closeSession = sessionFacade.close;
    const app: ZCodeApp = {
      sessionId,
      traceId: traceContext.traceId,
      runtime,
      ...createAppHookReviewFacade(workspaceHookRuntimeSecurity),
      reloadWorkspaceMcpTrust: () =>
        mcpPort?.refreshWorkspaceTrustAdmission?.() ?? Promise.resolve(),
      setModelIoFullRetentionEnabled: (enabled) =>
        modelAdapter.setModelIoFullRetentionEnabled(enabled),
      readToolResultArtifact: (uri) =>
        artifactStore.readToolResultArtifact({ uri, trace: traceContext }),
      ...createAppAttachmentFacade(
        artifactStore,
        sessionId,
        traceContext,
        sessionStore,
        fileSystemPort,
      ),
      ...sessionFacade,
      close: async () => {
        try {
          // 先关闭 manager 准入并等后台根中断落盘，再让发起会话关闭其拥有的共享存储。
          try {
            await standaloneSessionControl?.close();
          } finally {
            await closeSession?.();
          }
        } finally {
          try {
            try {
              if (!options.deliverableStore) deliverableStore.close();
            } finally {
              providerModelRuntime?.dispose();
            }
          } finally {
            try {
              await modelTelemetry.shutdown();
            } catch (error) {
              // 遥测失败不表示 session 仍占用运行资源，也不能覆盖真正的关闭错误。
              logger.warn("Session telemetry shutdown failed", {
                event: "session.telemetry_shutdown.failed",
                error: error instanceof Error ? error.message : String(error),
              });
            }
          }
        }
      },
      ...workflowFacade,
      ...scriptWorkflowFacade,
      ...createAppWorkflowJournalFacade(
        dynamicWorkflowRunPort,
        getRuntime,
        traceContext,
        prepareUserExecutionBoundary,
      ),
      ...createPluginFacadeForApp({ configResult, options, workingDirectory }),
      getPluginReferenceCatalog: () => pluginReferenceCatalog,
      getSkillCatalog: async () => {
        // Skill 目录属于 context 初始化结果。冷恢复必须先恢复 Session 边界，再读取
        // 新 runtime 的快照，不能绕开 resume 后用旧工作目录独立扫描。
        await prepareUserExecutionBoundary({ traceContext });
        return await getRuntime().getSkillCatalog(traceContext);
      },
      resume: resumeFromStore,
      ...inputFacade,
    };
    standaloneSessionControl?.attachRoot(app, standaloneRootProvenance);
    return app;
  } catch (error) {
    await standaloneSessionControl?.close();
    mcpConfigurationSource?.close();
    // 启动失败时 runtime 不会关闭端口；等获取完成后释放目录引用。
    void skillCatalogPending?.then(
      (port) => port.close(),
      () => undefined,
    );
    providerModelRuntime?.dispose();
    void modelTelemetry.shutdown().catch(() => undefined);
    void browserResources?.close();
    startupTimer.fail("ZCode app startup failed", error, {
      context: { sessionId, workingDirectory },
      event: "bootstrap.app.startup.failed",
      stage: "total",
    });
    throw error;
  }
}
