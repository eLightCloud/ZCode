import {
  zcodePluginsConfigureParamsSchema,
  zcodePluginsDescribeParamsSchema,
  zcodePluginsInstallParamsSchema,
  zcodePluginsListParamsSchema,
  zcodePluginsMarketplaceAddParamsSchema,
  zcodePluginsMarketplaceRemoveParamsSchema,
  zcodePluginsMarketplaceUpdateParamsSchema,
  zcodePluginsOverviewParamsSchema,
  zcodePluginsResetConfigParamsSchema,
  zcodePluginsRestoreBuiltinParamsSchema,
  zcodePluginsSetEnabledParamsSchema,
  zcodePluginsWorkspaceTrustParamsSchema,
  zcodePluginsUninstallParamsSchema,
  zcodePluginsUpdateParamsSchema,
  zcodePluginsValidateParamsSchema,
  type ZCodeInstalledPluginSummary,
  type ZCodePluginComponentGroup,
  type ZCodePluginDiagnostic,
  type ZCodePluginsConfigureResult,
  type ZCodePluginsDescribeResult,
  type ZCodePluginsInstallResult,
  type ZCodePluginsListResult,
  type ZCodePluginsMarketplaceMutationResult,
  type ZCodePluginsOverviewResult,
  type ZCodePluginsRestoreBuiltinResult,
  type ZCodePluginsSetEnabledResult,
  type ZCodePluginsUninstallResult,
  type ZCodePluginsValidateResult,
  type ZCodePluginsWorkspaceTrustResult,
  isUserFacingPlugin,
} from "@zcode/shared";

import {
  addZCodePluginMarketplace,
  configureZCodePlugin,
  describeZCodePlugin,
  enrichCachedClaudeMarketplaceIconsForOverview,
  getZCodePluginsOverview,
  installZCodeMarketplacePlugin,
  removeZCodePluginMarketplace,
  resolveZCodePluginConfigWithSecrets,
  resetZCodePluginConfig,
  resolveZCodePlugins,
  restoreBuiltinPlugin as restoreBuiltinPluginCore,
  setZCodePluginEnabled,
  uninstallZCodeMarketplacePlugin,
  updateZCodePluginMarketplace,
  validateZCodePlugin,
  validateZCodePluginPath,
} from "../plugins.js";

import { listInstalledPluginRecords } from "@zcode/adapters/plugins";
import { setWorkspacePluginTrust } from "../workspace-plugin-trust/index.js";

import { withPluginStorageLock } from "../lib/plugin-storage-lock.js";

import { parseParams, type ZCodeProtocolAgentServerContext } from "./server-types.js";

import {
  createMissingConfiguredPluginInfos,
  createPluginConfigView,
  resolvePluginStorageRoot,
  toAvailablePluginSummary,
  toInstalledPluginSummary,
  toMarketplaceSummary,
  toPluginDiagnostic,
  toPluginInfo,
  withExtensionSummary,
} from "./plugin-projection.js";

export { normalizePluginRootForComparison } from "./plugin-projection.js";

export async function listPlugins(
  context: ZCodeProtocolAgentServerContext,
  rawParams: unknown,
): Promise<ZCodePluginsListResult> {
  const params = parseParams(zcodePluginsListParamsSchema, rawParams);
  context.deps?.pluginPreparation?.signal.throwIfAborted();
  // optionSources 要包含已迁进私有文件的敏感键（值仍过滤），否则设置页的 scope 标记与
  // 「清除」按钮会在迁移后消失；所以投影用叠加私有文件后的配置视图。
  const configResult = await resolveZCodePluginConfigWithSecrets({
    configResult: await createPluginConfigView(
      context,
      params.workspace.workspacePath,
      params.configScope,
    ),
    workingDirectory: params.workspace.workspacePath,
  });
  const outcome = await resolveZCodePlugins({
    pluginPreparation: context.deps?.pluginPreparation,
    pluginDiscovery: context.deps?.pluginDiscovery,
    workspaceIdentity: params.workspace.workspaceIdentity,
    remoteSessionId: params.workspace.remoteSessionId,
    configResult,
    logger: context.logger,
    workingDirectory: params.workspace.workspacePath,
  });
  // 启动 fallback 只表示能力暂不可用；管理查询不能把它投影成磁盘缺包。
  context.deps?.pluginPreparation?.signal.throwIfAborted();
  const plugins = outcome.plugins.map((plugin) => toPluginInfo(plugin, configResult));
  return {
    plugins: [
      ...plugins,
      ...createMissingConfiguredPluginInfos(
        configResult,
        new Set(plugins.map((plugin) => plugin.id)),
      ),
    ].filter((plugin) => isUserFacingPlugin(plugin.id)),
    diagnostics: outcome.diagnostics.map(toPluginDiagnostic),
  };
}

export async function setPluginEnabled(
  context: ZCodeProtocolAgentServerContext,
  rawParams: unknown,
  abortSignal?: AbortSignal,
): Promise<ZCodePluginsSetEnabledResult> {
  const params = parseParams(zcodePluginsSetEnabledParamsSchema, rawParams);
  abortSignal?.throwIfAborted();
  const result = await setZCodePluginEnabled({
    abortSignal,
    pluginPreparation: context.deps?.pluginPreparation,
    pluginDiscovery: context.deps?.pluginDiscovery,
    workspaceIdentity: params.workspace.workspaceIdentity,
    remoteSessionId: params.workspace.remoteSessionId,
    enabled: params.enabled,
    logger: context.logger,
    plugin: params.pluginId,
    scope: params.scope,
    workingDirectory: params.workspace.workspacePath,
  });
  // 启用配置写入当前不可回滚；若取消在 IO 期间到达，只阻断后续响应和 UI 写入。
  abortSignal?.throwIfAborted();
  return {
    plugin: {
      ...toPluginInfo(result.plugin),
      enabledSource: params.scope ?? "user",
    },
    enabled: result.enabled,
  };
}

/** 设置页「项目」视图里信任一个项目目录插件；只写用户域记录，对之后新建的会话生效。 */
export async function setPluginWorkspaceTrust(
  context: ZCodeProtocolAgentServerContext,
  rawParams: unknown,
): Promise<ZCodePluginsWorkspaceTrustResult> {
  const params = parseParams(zcodePluginsWorkspaceTrustParamsSchema, rawParams);
  const result = await setWorkspacePluginTrust({
    workingDirectory: params.workspace.workspacePath,
    workspaceIdentity: params.workspace.workspaceIdentity,
    env: context.deps?.env,
    pluginRoot: params.pluginRoot,
    declarationDigest: params.declarationDigest,
    trusted: params.trusted,
  });
  context.logger?.info("Workspace plugin trust decided", {
    pluginRoot: params.pluginRoot,
    trusted: params.trusted,
    accepted: result.accepted,
    ...(result.reasonCode ? { reasonCode: result.reasonCode } : {}),
  });
  return result;
}

export async function getPluginsOverview(
  context: ZCodeProtocolAgentServerContext,
  rawParams: unknown,
): Promise<ZCodePluginsOverviewResult> {
  const params = parseParams(zcodePluginsOverviewParamsSchema, rawParams);
  context.deps?.pluginPreparation?.signal.throwIfAborted();
  enrichCachedClaudeMarketplaceIconsForOverview({
    logger: context.logger,
    workingDirectory: params.workspace.workspacePath,
  });
  const overview = await getZCodePluginsOverview({
    pluginPreparation: context.deps?.pluginPreparation,
    pluginDiscovery: context.deps?.pluginDiscovery,
    workspaceIdentity: params.workspace.workspaceIdentity,
    remoteSessionId: params.workspace.remoteSessionId,
    configResult: await createPluginConfigView(
      context,
      params.workspace.workspacePath,
      params.configScope,
    ),
    logger: context.logger,
    workingDirectory: params.workspace.workspacePath,
  });
  // 查询途中预算到期也走既有失败通道，避免用空发现结果覆盖已安装状态。
  context.deps?.pluginPreparation?.signal.throwIfAborted();
  // 扩展摘要只在被要求时放进 listing：listing 与结果都是 strict，比 CLI 旧的 services 解析到新键会让
  // 整个商店打不开（docs/plugins/plugin-publishing.md §4.3）。能这样要的 services 已先读过能力位。
  const withSummary = params.includeExtensionSummary === true;
  return {
    marketplaces: overview.marketplaces.map(toMarketplaceSummary),
    availablePlugins: overview.availablePlugins
      .filter((plugin) => isUserFacingPlugin(plugin.id))
      .map((plugin) => toAvailablePluginSummary(withExtensionSummary(plugin, withSummary))),
    installedPlugins: overview.installedPlugins
      .filter((plugin) => isUserFacingPlugin(plugin.id))
      .map((plugin) => toInstalledPluginSummary(withExtensionSummary(plugin, withSummary))),
    restorableBuiltins: overview.restorableBuiltins
      .filter((plugin) => isUserFacingPlugin(plugin.id))
      .map(toAvailablePluginSummary),
    diagnostics: overview.diagnostics.map(toPluginDiagnostic),
    capability: { supported: true },
  };
}

export async function addPluginMarketplace(
  context: ZCodeProtocolAgentServerContext,
  rawParams: unknown,
  abortSignal?: AbortSignal,
): Promise<ZCodePluginsMarketplaceMutationResult> {
  const params = parseParams(zcodePluginsMarketplaceAddParamsSchema, rawParams);
  const marketplace = await addZCodePluginMarketplace({
    abortSignal,
    dryRun: params.dryRun,
    expectedId: params.expectedId,
    logger: context.logger,
    source: params.source,
    workingDirectory: params.workspace.workspacePath,
  });
  return { marketplace: toMarketplaceSummary(marketplace), diagnostics: [] };
}

export async function removePluginMarketplace(
  context: ZCodeProtocolAgentServerContext,
  rawParams: unknown,
): Promise<ZCodePluginsMarketplaceMutationResult> {
  const params = parseParams(zcodePluginsMarketplaceRemoveParamsSchema, rawParams);
  await removeZCodePluginMarketplace({
    logger: context.logger,
    marketplace: params.marketplace,
    workingDirectory: params.workspace.workspacePath,
  });
  return { diagnostics: [] };
}

export async function updatePluginMarketplace(
  context: ZCodeProtocolAgentServerContext,
  rawParams: unknown,
  abortSignal?: AbortSignal,
): Promise<ZCodePluginsMarketplaceMutationResult> {
  const params = parseParams(zcodePluginsMarketplaceUpdateParamsSchema, rawParams);
  const result = await updateZCodePluginMarketplace({
    abortSignal,
    logger: context.logger,
    marketplace: params.marketplace,
    workingDirectory: params.workspace.workspacePath,
  });
  return {
    marketplaces: result.marketplaces.map(toMarketplaceSummary),
    diagnostics: result.diagnostics.map(toPluginDiagnostic),
  };
}

export async function installPlugin(
  context: ZCodeProtocolAgentServerContext,
  rawParams: unknown,
  abortSignal?: AbortSignal,
): Promise<ZCodePluginsInstallResult> {
  const params = parseParams(zcodePluginsInstallParamsSchema, rawParams);
  const result = await installZCodeMarketplacePlugin({
    pluginPreparation: context.deps?.pluginPreparation,
    pluginDiscovery: context.deps?.pluginDiscovery,
    workspaceIdentity: params.workspace.workspaceIdentity,
    remoteSessionId: params.workspace.remoteSessionId,
    abortSignal,
    dryRun: params.dryRun,
    logger: context.logger,
    marketplace: params.marketplace,
    pluginName: params.pluginName,
    scope: params.scope,
    workingDirectory: params.workspace.workspacePath,
  });
  return {
    dependencyClosure: result.dependencyClosure,
    installedPlugins: result.installedPlugins.map(toInstalledPluginSummary),
    diagnostics: result.diagnostics.map(toPluginDiagnostic),
  };
}

export async function uninstallPlugin(
  context: ZCodeProtocolAgentServerContext,
  rawParams: unknown,
): Promise<ZCodePluginsUninstallResult> {
  const params = parseParams(zcodePluginsUninstallParamsSchema, rawParams);
  const removed = await uninstallZCodeMarketplacePlugin({
    pluginPreparation: context.deps?.pluginPreparation,
    pluginDiscovery: context.deps?.pluginDiscovery,
    workspaceIdentity: params.workspace.workspaceIdentity,
    remoteSessionId: params.workspace.remoteSessionId,
    logger: context.logger,
    marketplace: params.marketplace,
    pluginId: params.pluginId,
    pluginName: params.pluginName,
    removeCache: params.removeCache,
    workingDirectory: params.workspace.workspacePath,
  });
  return {
    ...(removed ? { removedPlugin: toInstalledPluginSummary(removed) } : {}),
    diagnostics: [],
  };
}

export async function updatePlugin(
  context: ZCodeProtocolAgentServerContext,
  rawParams: unknown,
): Promise<ZCodePluginsInstallResult> {
  const params = parseParams(zcodePluginsUpdateParamsSchema, rawParams);
  const pluginStorageRoot = resolvePluginStorageRoot(params.workspace.workspacePath);
  // 在同一把写锁内选择待更新记录，避免把等锁期间卸载的插件重新装回去。
  return withPluginStorageLock(pluginStorageRoot, async (lock) => {
    const installed = listInstalledPluginRecords(pluginStorageRoot).filter((record) => {
      if (params.pluginId) return record.id === params.pluginId;
      if (params.marketplace) return record.marketplace === params.marketplace;
      return true;
    });
    const installedPlugins: ZCodeInstalledPluginSummary[] = [];
    const dependencyClosure: string[] = [];
    // 聚合每条记录重装产生的诊断：installZCodeMarketplacePlugin 失败时不抛错，而是返回
    // CLI 形态的 PluginDiagnostic（见其错误分支的 toMarketplaceInstallDiagnostic），
    // 这里逐条经协议侧 toPluginDiagnostic 投影成 ZCodePluginDiagnostic 回传，
    // 让失败的重装显式暴露，而不是静默"成功"。
    const diagnostics: ZCodePluginDiagnostic[] = [];
    for (const record of installed) {
      const result = await installZCodeMarketplacePlugin({
        pluginStorageRoot: lock.root,
        pluginStorageLock: lock,
        pluginPreparation: context.deps?.pluginPreparation,
        pluginDiscovery: context.deps?.pluginDiscovery,
        workspaceIdentity: params.workspace.workspaceIdentity,
        remoteSessionId: params.workspace.remoteSessionId,
        logger: context.logger,
        marketplace: record.marketplace,
        pluginName: record.name,
        scope: record.scope,
        workingDirectory: params.workspace.workspacePath,
      });
      installedPlugins.push(...result.installedPlugins.map(toInstalledPluginSummary));
      dependencyClosure.push(...result.dependencyClosure);
      diagnostics.push(...result.diagnostics.map(toPluginDiagnostic));
    }
    return { dependencyClosure, installedPlugins, diagnostics };
  });
}

// 恢复一个被抑制（"卸载"）的内置插件：清除 suppressedBuiltins 标记并立即重新 seed。
// bootstrap 侧的同名函数被别名为 restoreBuiltinPluginCore，避免与本协议处理器重名。
export async function restoreBuiltinPlugin(
  context: ZCodeProtocolAgentServerContext,
  rawParams: unknown,
): Promise<ZCodePluginsRestoreBuiltinResult> {
  const params = parseParams(zcodePluginsRestoreBuiltinParamsSchema, rawParams);
  await restoreBuiltinPluginCore({
    pluginPreparation: context.deps?.pluginPreparation,
    pluginDiscovery: context.deps?.pluginDiscovery,
    workspaceIdentity: params.workspace.workspaceIdentity,
    remoteSessionId: params.workspace.remoteSessionId,
    logger: context.logger,
    pluginId: params.pluginId,
    workingDirectory: params.workspace.workspacePath,
  });
  return { pluginId: params.pluginId, diagnostics: [] };
}

export async function configurePlugin(
  context: ZCodeProtocolAgentServerContext,
  rawParams: unknown,
): Promise<ZCodePluginsConfigureResult> {
  const params = parseParams(zcodePluginsConfigureParamsSchema, rawParams);
  await configureZCodePlugin({
    pluginPreparation: context.deps?.pluginPreparation,
    pluginDiscovery: context.deps?.pluginDiscovery,
    workspaceIdentity: params.workspace.workspaceIdentity,
    remoteSessionId: params.workspace.remoteSessionId,
    clearOptionKeys: params.clearOptionKeys,
    dryRun: params.dryRun,
    logger: context.logger,
    options: params.options,
    pluginId: params.pluginId,
    scope: params.scope,
    workingDirectory: params.workspace.workspacePath,
  });
  return { pluginId: params.pluginId, diagnostics: [] };
}

export async function resetPluginConfig(
  context: ZCodeProtocolAgentServerContext,
  rawParams: unknown,
): Promise<ZCodePluginsConfigureResult> {
  const params = parseParams(zcodePluginsResetConfigParamsSchema, rawParams);
  await resetZCodePluginConfig({
    logger: context.logger,
    pluginId: params.pluginId,
    scope: params.scope,
    workingDirectory: params.workspace.workspacePath,
  });
  return { pluginId: params.pluginId, diagnostics: [] };
}

export async function validatePlugin(
  context: ZCodeProtocolAgentServerContext,
  rawParams: unknown,
): Promise<ZCodePluginsValidateResult> {
  const params = parseParams(zcodePluginsValidateParamsSchema, rawParams);
  // 插件目录不是市场 source；建设接合复用原生只读路径校验，避免误报缺市场清单。
  const diagnostics = params.path
    ? await validateZCodePluginPath({
        logger: context.logger,
        path: params.path,
        workingDirectory: params.workspace.workspacePath,
      })
    : await validateZCodePlugin({
        logger: context.logger,
        marketplace: params.marketplace,
        pluginName: params.pluginName,
        source: params.source,
        workingDirectory: params.workspace.workspacePath,
      });
  return {
    ok: diagnostics.every((diagnostic) => diagnostic.severity !== "error"),
    diagnostics: diagnostics.map(toPluginDiagnostic),
    compatibility: {
      runnable: ["skills", "commands", "hooks", "mcpServers", "userConfig"],
      diagnosticOnly: ["agents", "lspServers", "outputStyles", "channels", "settings"],
      unsupported: ["mcpb", "dxt", "npm", "hostPattern", "pathPattern"],
    },
  };
}

export async function describePlugin(
  context: ZCodeProtocolAgentServerContext,
  rawParams: unknown,
): Promise<ZCodePluginsDescribeResult> {
  const params = parseParams(zcodePluginsDescribeParamsSchema, rawParams);
  // 已安装目录、已缓存 manifest 与临时 source 解析都不持锁；只有懒加载 manifest 写入进锁。
  const result = await describeZCodePlugin({
    logger: context.logger,
    marketplace: params.marketplace,
    pluginName: params.pluginName,
    source: params.source,
    workingDirectory: params.workspace.workspacePath,
  });
  const components: ZCodePluginComponentGroup[] = result.components.map((group) => ({
    kind: group.kind,
    items: group.items.map((item) => ({
      name: item.name,
      ...(item.description ? { description: item.description } : {}),
    })),
  }));
  const diagnostics = result.diagnostics.map(toPluginDiagnostic);
  if (params.source === "marketplace") {
    context.logger?.info("Plugin source inspection completed", {
      event: "plugin.source.inspected",
      pluginId: `${params.pluginName}@${params.marketplace}`,
      outcome: diagnostics.some((item) => item.severity === "error") ? "failed" : "succeeded",
    });
  }
  return {
    components,
    ...(diagnostics.length > 0 ? { diagnostics } : {}),
    ...(result.metadata ? { metadata: result.metadata } : {}),
  };
}
