import {
  describeMarketplacePlugin,
  ensureDefaultPluginMarketplaces,
  ensureMarketplaceManifestAvailable,
  parseMarketplaceSourceInput,
  validateLocalPluginPath,
  validateMarketplacePlugin,
  validateMarketplaceSource,
  type DescribeMarketplacePluginResult,
} from "@zcode/adapters/plugins";
import { type PluginLoadOutcome } from "@zcode/contracts";
import { withPluginStorageLock } from "./lib/plugin-storage-lock.js";
import { pluginMutation, resolvePluginContext } from "./plugin-context.js";
import {
  type ValidateZCodePluginPathOptions,
  type ValidateZCodePluginOptions,
  type DescribeZCodePluginOptions,
} from "./plugins-contracts.js";
import { toPluginDiagnostic } from "./plugin-operation-diagnostics.js";

/** `zcode plugins validate <path>`：只读校验本地插件目录或 marketplace 目录。 */
export async function validateZCodePluginPath(
  options: ValidateZCodePluginPathOptions,
): Promise<PluginLoadOutcome["diagnostics"]> {
  const { pluginStorageRoot } = await resolvePluginContext(options);
  return (
    await validateLocalPluginPath({
      path: options.path,
      signal: options.abortSignal,
      storageRoot: pluginStorageRoot,
    })
  ).map(toPluginDiagnostic);
}

export const validateZCodePlugin = pluginMutation(validateZCodePluginLocked);

async function validateZCodePluginLocked(
  options: ValidateZCodePluginOptions,
): Promise<PluginLoadOutcome["diagnostics"]> {
  const { pluginStorageRoot } = await resolvePluginContext(options);
  await ensureDefaultPluginMarketplaces(pluginStorageRoot);
  if (options.source) {
    try {
      const source = await parseMarketplaceSourceInput(options.source);
      return (
        await validateMarketplaceSource({
          source,
          storageRoot: pluginStorageRoot,
        })
      ).map(toPluginDiagnostic);
    } catch (error) {
      return [
        {
          code: "plugin_marketplace_invalid",
          message: error instanceof Error ? error.message : String(error),
          severity: "error",
        },
      ];
    }
  }
  if (options.marketplace && options.pluginName) {
    try {
      await ensureMarketplaceManifestAvailable({
        marketplace: options.marketplace,
        storageRoot: pluginStorageRoot,
      });
    } catch (error) {
      return [
        {
          code: "plugin_marketplace_invalid",
          message: error instanceof Error ? error.message : String(error),
          pluginId: `${options.pluginName}@${options.marketplace}`,
          severity: "error",
        },
      ];
    }
    return (
      await validateMarketplacePlugin({
        marketplace: options.marketplace,
        name: options.pluginName,
        storageRoot: pluginStorageRoot,
      })
    ).map(toPluginDiagnostic);
  }
  return [];
}

export async function describeZCodePlugin(
  options: DescribeZCodePluginOptions,
): Promise<DescribeMarketplacePluginResult> {
  const { pluginStorageRoot } = await resolvePluginContext(options);
  // 默认市场登记由 ensureMarketplaceManifestAvailable 在写锁内完成；这里不再无锁写 known 列表。
  return await describeMarketplacePlugin({
    marketplace: options.marketplace,
    name: options.pluginName,
    source: options.source,
    storageRoot: pluginStorageRoot,
    withWriteLock: (write) =>
      withPluginStorageLock(
        pluginStorageRoot,
        write,
        options.pluginStorageLock,
        options.abortSignal,
      ),
  });
}
