import { writeBundledOfficialMarketplacePartition } from "@zcode/adapters";
import { BUNDLED_PLUGIN_MARKETPLACE_ID as OFFICIAL_PLUGIN_MARKETPLACE } from "@zcode/contracts";
import {
  isTransientOfficialPluginCacheFsError,
  type OfficialPluginCacheRetryBudget,
} from "./official-plugin-cache-fs.js";
import { writeOfficialPluginRuntimeManifest } from "./official-plugin-runtime.js";
import {
  type OfficialPluginSeedPluginSource,
  type OfficialPluginSeedSource,
  readSeedFileBytes,
} from "./bundled-plugin-source.js";
import { officialPluginCacheRoot } from "./bundled-plugin-cache.js";

export async function tryWriteOfficialPluginRuntimeManifest(input: {
  sourceManifestContents: string;
  pluginName: string;
  retryBudget: OfficialPluginCacheRetryBudget;
  rootPath: string;
}): Promise<boolean> {
  try {
    await writeOfficialPluginRuntimeManifest(input);
    return true;
  } catch (error) {
    if (isTransientOfficialPluginCacheFsError(error)) throw error;
    return false;
  }
}

export async function writeOfficialMarketplace(
  storageRoot: string,
  source: OfficialPluginSeedSource,
): Promise<void> {
  await writeBundledOfficialMarketplacePartition({
    manifest: {
      name: OFFICIAL_PLUGIN_MARKETPLACE,
      plugins: await Promise.all(
        source.plugins.map(async (plugin) => {
          // 商店信息（listing）与描述随目录条目下发：键名与 CDN 目录 schema 一致，
          // 由 adapter 的同一套 parseEntryStoreListing 解析，UI 才能给内置插件渲染
          // 显示名/分类/作者/示例提示词。描述取自插件包内 plugin.json（单一事实源）。
          const description = await readSeedPluginDescription(source, plugin);
          return {
            cachePath: officialPluginCacheRoot(storageRoot, plugin.definition),
            // 未安装/已卸载时商店读目录条目的 componentTypes 判断「UI 插件」；缺失会掉进分类分组。
            ...(plugin.definition.componentTypes
              ? { componentTypes: [...plugin.definition.componentTypes] }
              : {}),
            ...(description ? { description } : {}),
            name: plugin.definition.name,
            source: source.kind,
            version: plugin.definition.version,
            ...(plugin.definition.listing ?? {}),
          };
        }),
      ),
      version: 1,
    },
    storageRoot,
  });
}

/** 从 seed 文件集中读插件 plugin.json 的 description；读取/解析失败按 undefined 降级。 */
async function readSeedPluginDescription(
  source: OfficialPluginSeedSource,
  plugin: OfficialPluginSeedPluginSource,
): Promise<string | undefined> {
  const manifestFile = plugin.files.find((file) => file.path === ".zcode-plugin/plugin.json");
  if (!manifestFile) return undefined;
  try {
    const parsed = JSON.parse(
      (await readSeedFileBytes(source, plugin, manifestFile)).toString("utf8"),
    ) as {
      description?: unknown;
    };
    return typeof parsed.description === "string" && parsed.description.trim().length > 0
      ? parsed.description
      : undefined;
  } catch {
    return undefined;
  }
}
