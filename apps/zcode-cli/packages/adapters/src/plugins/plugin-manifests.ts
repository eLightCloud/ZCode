import { join } from "node:path";
import {
  type PluginConfig,
  type PluginDiagnostic,
  type PluginHookDetail,
  type PluginLoadOutcome,
  type PluginManifest,
  BUNDLED_PLUGIN_MARKETPLACE_ID as ZCODE_OFFICIAL_PLUGIN_MARKETPLACE,
} from "@zcode/contracts";
import {
  isNotFoundError,
  throwIfAborted,
  type PluginMaterialReader,
  rethrowPluginMaterialInterrupt,
} from "./helpers.js";
import { parsePluginManifest, pluginManifestName } from "./discovery/index.js";
import { loadBundledOfficialPluginRoots } from "./official-marketplace.js";
import type {
  LoadedPlugin,
  PluginAbortOptions,
  PluginCandidate,
  PluginComponents,
} from "./types.js";
import { builtinPluginStateIds } from "@zcode/shared";
export const ZCODE_MANIFEST_PATH = join(".zcode-plugin", "plugin.json");

export const CLAUDE_MANIFEST_PATH = join(".claude-plugin", "plugin.json");

export const CODEX_MANIFEST_PATH = join(".codex-plugin", "plugin.json");

export const DEFAULT_VERSION = "0.0.0";

export const FIRST_PLUGIN_PRIORITY = 1_000;

export const PRIORITY_STEP = 10;

export const PLUGIN_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/;

export const UNSUPPORTED_COMPONENT_KEYS = [
  "channels",
  "lspServers",
  "outputStyles",
  "settings",
] as const;

export async function scanOfficialCache(
  storageRoot: string,
  diagnostics: PluginDiagnostic[],
  materials: PluginMaterialReader,
  options?: PluginAbortOptions,
): Promise<string[]> {
  // 官方插件升级会保留旧版本缓存目录；若遍历全部目录再按插件 id
  // “先到先得”，旧版本会抢在 bundled marketplace 指向的当前版本前被加载。
  // bundled 分片是当前随应用发布资产的权威清单；存在时只加载其 cachePath。
  // 不能简单选择最高 semver，否则官方回滚版本时仍会错误加载旧缓存。
  try {
    await materials.observe(
      join(
        storageRoot,
        "marketplaces",
        ZCODE_OFFICIAL_PLUGIN_MARKETPLACE,
        "bundled-marketplace.json",
      ),
    );
  } catch (error) {
    rethrowPluginMaterialInterrupt(error);
  }
  const bundledRoots = await loadBundledOfficialPluginRoots(storageRoot);
  if (bundledRoots !== undefined) {
    throwIfAborted(options);
    return bundledRoots;
  }

  const cacheRoot = join(storageRoot, "cache", ZCODE_OFFICIAL_PLUGIN_MARKETPLACE);
  try {
    const roots: string[] = [];
    for (const pluginEntry of await materials.directory(cacheRoot)) {
      throwIfAborted(options);
      if (!pluginEntry.isDirectory()) continue;
      const pluginDir = join(cacheRoot, pluginEntry.name);
      for (const versionEntry of await materials.directory(pluginDir)) {
        if (versionEntry.isDirectory()) roots.push(join(pluginDir, versionEntry.name));
      }
    }
    return roots;
  } catch (error) {
    rethrowPluginMaterialInterrupt(error);
    if (isNotFoundError(error)) return [];
    diagnostics.push({
      code: "plugin_root_not_found",
      message: error instanceof Error ? error.message : `Failed to scan ${cacheRoot}`,
      path: cacheRoot,
      severity: "warning",
    });
    return [];
  }
}

export async function loadPlugin(
  candidate: PluginCandidate,
  diagnostics: PluginDiagnostic[],
  materials: PluginMaterialReader,
): Promise<LoadedPlugin | null> {
  if (!(await materials.directoryExists(candidate.rootPath))) {
    diagnostics.push({
      code: "plugin_root_not_found",
      message: `Plugin root does not exist: ${candidate.rootPath}`,
      path: candidate.rootPath,
      severity: "warning",
    });
    return null;
  }

  try {
    await materials.directory(candidate.rootPath);
  } catch (error) {
    // 列目录只是减少缺失入口探测；无枚举权限时仍允许按已知路径读取 manifest。
    rethrowPluginMaterialInterrupt(error);
  }
  const manifestPath = await findManifest(candidate.rootPath, materials);
  if (!manifestPath) {
    diagnostics.push({
      code: "plugin_manifest_not_found",
      message: `Plugin manifest not found: ${candidate.rootPath}`,
      path: candidate.rootPath,
      severity: "error",
    });
    return null;
  }

  const manifest = await readManifest(manifestPath, diagnostics, materials, candidate.marketplace);
  if (!manifest) return null;
  return {
    id: `${manifest.name}@${candidate.marketplace}`,
    manifest,
    manifestPath,
    materials,
    marketplace: candidate.marketplace,
    rootPath: candidate.rootPath,
    source: candidate.source,
  };
}

export async function findManifest(
  rootPath: string,
  materials: PluginMaterialReader,
): Promise<string | null> {
  const zcodePath = join(rootPath, ZCODE_MANIFEST_PATH);
  if (await materials.fileExists(zcodePath)) {
    return zcodePath;
  }

  // 兼容不同 manifest 目录约定，发现阶段按稳定优先级回退。
  const claudePath = join(rootPath, CLAUDE_MANIFEST_PATH);
  if (await materials.fileExists(claudePath)) {
    return claudePath;
  }
  const codexPath = join(rootPath, CODEX_MANIFEST_PATH);
  return (await materials.fileExists(codexPath)) ? codexPath : null;
}

export async function readManifest(
  path: string,
  diagnostics: PluginDiagnostic[],
  materials: PluginMaterialReader,
  marketplace: string,
): Promise<PluginManifest | null> {
  let parsed: unknown;
  try {
    parsed = await materials.json(path);
    // MCP 配置加载用同一解析函数，首载与热更新对同一 manifest 的取舍一致。
    return parsePluginManifest(parsed);
  } catch (error) {
    rethrowPluginMaterialInterrupt(error);
    const name = pluginManifestName(parsed);
    const pluginId = name === undefined ? undefined : `${name}@${marketplace}`;
    diagnostics.push({
      code: "plugin_manifest_invalid",
      ...(pluginId ? { pluginId } : {}),
      message: error instanceof Error ? error.message : `Invalid plugin manifest: ${path}`,
      path,
      severity: "error",
    });
    return null;
  }
}

export function emptyOutcome(): PluginLoadOutcome {
  return {
    commandRoots: [],
    diagnostics: [],
    hooks: {},
    mcpServers: {},
    plugins: [],
    skillRoots: [],
  };
}

export function emptyComponents(hookDetails: PluginHookDetail[] = []): PluginComponents {
  return {
    commandRoots: [],
    hooks: {},
    hookDetails,
    mcpServers: {},
    skillCount: 0,
    skillRoots: [],
  };
}

export function resolveEnabled(
  config: Pick<PluginConfig, "enabledPlugins">,
  id: string,
  defaultEnabled: boolean,
): boolean {
  return (
    builtinPluginStateIds(id)
      .map((key) => config.enabledPlugins[key])
      .find((value) => value !== undefined) ?? defaultEnabled
  );
}

/** 已重绑定的内置资产只按受控市场发现；兼容键只用于读取此前的用户决定。 */
export function isUnavailableBuiltin(
  loaded: Pick<LoadedPlugin, "id" | "source" | "marketplace">,
  suppressed: readonly string[],
): boolean {
  if (
    ZCODE_OFFICIAL_PLUGIN_MARKETPLACE !== "zcode-plugins-official" &&
    loaded.marketplace === "zcode-plugins-official"
  )
    return true;
  return (
    loaded.source === "official" &&
    builtinPluginStateIds(loaded.id).some((id) => suppressed.includes(id))
  );
}
