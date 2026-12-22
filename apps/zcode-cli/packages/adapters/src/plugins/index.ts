import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  type CustomCommandRoot,
  type HookEventName,
  type HookMatcherConfig,
  type PluginDiagnostic,
  type PluginDiscoverRequest,
  type PluginHookDetail,
  type PluginLoadOutcome,
  type PluginUiSurfaceDefinition,
  type PluginMetadata,
  type PluginPort,
  type SkillRoot,
  ZCODE_INLINE_PLUGIN_MARKETPLACE,
  BUNDLED_PLUGIN_MARKETPLACE_ID as ZCODE_OFFICIAL_PLUGIN_MARKETPLACE,
} from "@zcode/contracts";
import {
  sanitizePluginId,
  throwIfAborted,
  PluginMaterialCache,
  type PluginMaterialReader,
  pluginSourcesChanged,
  isPluginMaterialChange,
  rethrowPluginMaterialInterrupt,
  waitForPluginQuery,
} from "./helpers.js";
import { loadPluginMcpServerDefinitions, resolvePluginMcpServers } from "./mcp.js";
import { parsePluginUiSurfaces } from "./ui-surfaces.js";
import { resolveCommandRoots, resolveComponentRoots } from "./plugin-component-roots.js";
import {
  countSkillFiles,
  warnEmptyDeclaredSkillRoots,
  enumeratePluginComponents,
} from "./plugin-components.js";
import {
  listInstalledPluginRecordsAsync,
  normalizeAuthorValue,
  resolveInstalledPluginRootAsync,
} from "./marketplace.js";
import type {
  LoadedPlugin,
  PluginAbortOptions,
  PluginCandidate,
  PluginComponents,
} from "./types.js";
import { isUnavailableBuiltin } from "./plugin-manifests.js";
import {
  FIRST_PLUGIN_PRIORITY,
  PRIORITY_STEP,
  UNSUPPORTED_COMPONENT_KEYS,
  emptyComponents,
  emptyOutcome,
  loadPlugin,
  resolveEnabled,
  scanOfficialCache,
} from "./plugin-manifests.js";
import { canRunPluginHooks, inspectPluginHooks, mergeHookEvents } from "./plugin-hooks.js";
import * as workspacePlugins from "./workspace-plugin-declaration/index.js";

export {
  addMarketplace,
  applyClaudePluginIcons,
  describeMarketplacePlugin,
  enrichCachedClaudeMarketplaceIcons,
  ensureDefaultPluginMarketplaces,
  ensureMarketplaceManifestAvailable,
  getPluginDataDir,
  installMarketplacePlugin,
  listInstalledPluginRecords,
  loadKnownMarketplacesSync,
  loadMarketplaceManifestSync,
  normalizeAuthorValue,
  parseEntryExtensionSummary,
  parseEntryStoreListing,
  parsePluginIconSources,
  parseMarketplaceSourceInput,
  readPluginSourceIdentityPin,
  readPluginSourceSha,
  removeMarketplace,
  uninstallMarketplacePlugin,
  updateMarketplace,
  validateMarketplacePlugin,
  validateLocalPluginPath,
  validateMarketplaceSource,
  type DescribeMarketplacePluginResult,
  type InstalledPluginRecord,
  type KnownMarketplaceRecord,
  type MarketplaceSource,
  type PluginComponentGroup,
  type PluginComponentItem,
  type PluginComponentKind,
  type PluginExtensionSummary,
  type PluginManifestDisplayMetadata,
  type PluginMarketplaceEntry,
  type PluginMarketplaceManifest,
} from "./marketplace.js";

export {
  writeBundledOfficialMarketplacePartition,
  writeCdnOfficialMarketplacePartition,
} from "./official-marketplace.js";

export { getPluginSourceDiagnosticCode } from "./source-errors.js";

export {
  inspectWorkspacePluginRoot,
  workspacePluginRootKey,
} from "./workspace-plugin-declaration/index.js";

export {
  comparePluginUpdate,
  comparePluginVersions,
  type PluginUpdateStatus,
} from "./version-compare.js";

export interface NodePluginAdapterOptions {
  storageRoot: string;
}

export class NodePluginAdapter implements PluginPort {
  private readonly materials = new PluginMaterialCache();
  invalidate(): void {
    this.materials.invalidate();
  }
  dispose(): void {
    this.materials.dispose();
  }

  async discoverPlugins(
    request: PluginDiscoverRequest,
    options?: PluginAbortOptions,
  ): Promise<PluginLoadOutcome> {
    const signal = options?.signal
      ? AbortSignal.any([options.signal, this.materials.signal])
      : this.materials.signal;
    return waitForPluginQuery(this.discoverCurrent(request, options), signal);
  }

  private async discoverCurrent(
    request: PluginDiscoverRequest,
    options?: PluginAbortOptions,
  ): Promise<PluginLoadOutcome> {
    for (let attempt = 0; attempt < PLUGIN_DISCOVERY_REBUILD_LIMIT; attempt += 1) {
      this.materials.signal.throwIfAborted();
      throwIfAborted(options);
      const scope = JSON.stringify([
        resolve(request.workingDirectory),
        request.workspaceIdentity?.trim() || resolve(request.workingDirectory),
        request.remoteSessionId?.trim() ?? "",
        resolve(request.storageRoot || this.options.storageRoot),
      ]);
      const materials = this.materials.reader(scope);
      try {
        const outcome = await this.loadDiscovery(request, options, materials);
        throwIfAborted(options);
        if (await materials.validate()) return outcome;
      } catch (error) {
        if (!isPluginMaterialChange(error)) throw error;
      }
    }
    throw pluginSourcesChanged();
  }

  constructor(private readonly options: NodePluginAdapterOptions) {}

  private async loadDiscovery(
    request: PluginDiscoverRequest,
    options: PluginAbortOptions | undefined,
    materials: PluginMaterialReader,
  ): Promise<PluginLoadOutcome> {
    if (!request.config.enabled) return emptyOutcome();

    const diagnostics: PluginDiagnostic[] = [];
    const dataRoot = join(request.storageRoot || this.options.storageRoot, "data");
    const candidates = await this.resolveCandidates(request, diagnostics, materials, options);
    const commandRoots: CustomCommandRoot[] = [];
    const hooks: PluginLoadOutcome["hooks"] = {};
    const mcpServers: PluginLoadOutcome["mcpServers"] = {};
    const plugins: PluginMetadata[] = [];
    const seen = new Set<string>();
    const skillRoots: SkillRoot[] = [];
    let priority = FIRST_PLUGIN_PRIORITY;

    for (const candidate of candidates) {
      throwIfAborted(options);
      const loaded = await loadPlugin(candidate, diagnostics, materials);
      // 只按清单身份判断停用；残存旧缓存或过时的会话配置不能重新启用内置插件。
      if (!loaded || isUnavailableBuiltin(loaded, request.config.suppressedBuiltins)) continue;
      if (seen.has(loaded.id)) {
        diagnostics.push({
          code: "plugin_duplicate_id",
          message: `Duplicate plugin ignored: ${loaded.id}`,
          path: loaded.rootPath,
          pluginId: loaded.id,
          severity: "warning",
        });
        continue;
      }
      seen.add(loaded.id);
      // 单个插件的组件准备失败只移除该插件。修复前异常会中断整个启动加载，一个坏插件让会话创建失败。
      try {
        warnUnsupportedComponents(loaded, diagnostics);

        // candidate.defaultEnabled 在 candidate 构造时无法访问 plugin id,
        // 这里再叠加 bootstrap 提供的 "默认开" 名单 (按 `<name>@<marketplace>` 匹配)。
        const candidateDefaultEnabled =
          candidate.defaultEnabled ||
          (request.officialPluginsEnabledByDefault?.has(loaded.id) ?? false);
        // 待信任的项目插件强制停用：不解析 Hook、MCP、技能、命令，停用插件也不会加载 Agent。
        const workspaceTrust = await workspacePlugins.trustOf(request, candidate, loaded);
        const enabled =
          workspaceTrust?.state !== "pending" &&
          resolveEnabled(request.config, loaded.id, candidateDefaultEnabled);
        const dataPath = join(dataRoot, sanitizePluginId(loaded.id));
        // 只从启用后解析出的 component.mcpServers 生成 mcpServerNames，
        // 未启用插件的内置 MCP 就会在管理页完全不可见。这里先读取声明名给 UI 只读展示，
        // 实际 runtime 注入仍只使用 enabled 分支解析出的 component.mcpServers。
        const mcpServerDefinitions = await loadPluginMcpServerDefinitions({ diagnostics, loaded });
        const hooksRunnable = canRunPluginHooks(loaded);
        const hookInspection = await inspectPluginHooks({
          dataPath,
          diagnostics,
          loaded,
          runnable: hooksRunnable,
        });
        const component = enabled
          ? await resolveEnabledComponents({
              dataPath,
              diagnostics,
              env: request.env ?? {},
              hookEvents: hooksRunnable ? hookInspection.events : {},
              hookDetails: hookInspection.details,
              loaded,
              mcpServerDefinitions,
              options: request.config.options[loaded.id] ?? {},
              priority,
              workingDirectory: request.workingDirectory,
            })
          : emptyComponents(hookInspection.details);
        const declaredMcpServerNames = Object.keys(mcpServerDefinitions);
        const metadata = await createPluginMetadata(
          loaded,
          component,
          dataPath,
          enabled,
          declaredMcpServerNames,
          request.config.options[loaded.id] ?? {},
          // 插件 UI 面板入口（A5）：与启用态无关地解析，禁用插件的入口由 listUiSurfaces 过滤。
          parsePluginUiSurfaces({ loaded, declaredMcpServerNames, diagnostics }),
        );
        // 全部解析成功后才合入共享结果，失败的插件不留下部分组件。
        priority += PRIORITY_STEP;
        Object.assign(mcpServers, component.mcpServers);
        mergeHookEvents(hooks, component.hooks);
        skillRoots.push(...component.skillRoots);
        commandRoots.push(...component.commandRoots);
        plugins.push(workspaceTrust ? { ...metadata, workspaceTrust } : metadata);
      } catch (error) {
        // 材料变化与取消要交给外层重建或结束本次发现，不能记成单个插件失败。
        rethrowPluginMaterialInterrupt(error);
        diagnostics.push({
          code: "plugin_load_failed",
          message: error instanceof Error ? error.message : String(error),
          path: loaded.rootPath,
          pluginId: loaded.id,
          severity: "error",
        });
      }
    }

    return {
      commandRoots,
      diagnostics,
      hooks,
      mcpServers,
      plugins,
      skillRoots,
    };
  }

  private async resolveCandidates(
    request: PluginDiscoverRequest,
    diagnostics: PluginDiagnostic[],
    materials: PluginMaterialReader,
    options?: PluginAbortOptions,
  ): Promise<PluginCandidate[]> {
    const candidates: PluginCandidate[] = [];
    for (const rootPath of request.config.dirs) {
      candidates.push({
        defaultEnabled: true,
        marketplace: ZCODE_INLINE_PLUGIN_MARKETPLACE,
        rootPath: resolve(rootPath),
        source: "inline",
      });
    }
    candidates.push(...workspacePlugins.candidatesOf(request.workspacePlugins, candidates));
    for (const rootPath of request.officialPluginRoots ?? []) {
      candidates.push({
        defaultEnabled: false,
        marketplace: ZCODE_OFFICIAL_PLUGIN_MARKETPLACE,
        rootPath: resolve(rootPath),
        source: "official",
      });
    }
    candidates.push(
      ...(await scanOfficialCache(request.storageRoot, diagnostics, materials, options)).map(
        (rootPath) => ({
          defaultEnabled: false,
          marketplace: ZCODE_OFFICIAL_PLUGIN_MARKETPLACE,
          rootPath,
          source: "official" as const,
        }),
      ),
    );
    for (const name of [
      "installed_plugins.json",
      ".installed_plugins.json.backup",
      ".installed_plugins.json.transaction.json",
    ]) {
      try {
        await materials.observe(join(request.storageRoot, name));
      } catch (error) {
        rethrowPluginMaterialInterrupt(error);
      }
    }
    for (const installed of await listInstalledPluginRecordsAsync(request.storageRoot)) {
      candidates.push({
        defaultEnabled: false,
        marketplace: installed.marketplace,
        rootPath: await resolveInstalledPluginRootAsync(request.storageRoot, installed),
        source: "cache",
      });
    }
    return candidates;
  }
}

export function createNodePluginAdapter(options: NodePluginAdapterOptions): NodePluginAdapter {
  return new NodePluginAdapter(options);
}

async function createPluginMetadata(
  loaded: LoadedPlugin,
  component: PluginComponents,
  dataPath: string,
  enabled: boolean,
  declaredMcpServerNames: string[],
  configuredOptions: Record<string, string | number | boolean>,
  uiSurfaces: PluginUiSurfaceDefinition[],
): Promise<PluginMetadata> {
  // manifest 的 author/homepage 作为详情页信息区的回退来源（商店 listing 优先）。
  const author = normalizeAuthorValue(loaded.manifest.author);
  const homepage =
    typeof loaded.manifest.homepage === "string" && loaded.manifest.homepage.trim().length > 0
      ? loaded.manifest.homepage
      : undefined;
  return {
    ...(author?.name ? { author: author.name } : {}),
    ...(author?.url ? { authorUrl: author.url } : {}),
    ...(homepage ? { homepage } : {}),
    commandRootCount: component.commandRoots.length,
    // 详情 UI 过去靠 plugin.skillCount（权威计数）+ 一条 UI 侧 join（按 pluginName 过滤
    // skillsService 结果）拿名称，二者数据源分离。停用插件走 emptyComponents() 使 skillCount=0、
    // 且 UI join 对停用插件不产出名称（skillsService 里 `if (!enabled) continue`），导致：停用时
    // 整个技能分组消失、启用时只有数量没有名称。这里改为对插件根目录做权威枚举（与启用态无关），
    // 直接把名称+描述随 list 下发，UI 不再需要脆弱的 join。
    components: await enumeratePluginComponents(loaded.rootPath, loaded.manifest, { loaded }),
    configuredOptions: { ...configuredOptions },
    dataPath,
    declaredMcpServerNames,
    description: loaded.manifest.description,
    enabled,
    id: loaded.id,
    manifestPath: loaded.manifestPath,
    marketplace: loaded.marketplace,
    mcpServerNames: Object.keys(component.mcpServers),
    name: loaded.manifest.name,
    hookDetails: component.hookDetails,
    rootPath: loaded.rootPath,
    skillCount: component.skillCount,
    skillRootCount: component.skillRoots.length,
    source: loaded.source,
    ...(uiSurfaces.length > 0 ? { uiSurfaces } : {}),
    userConfig: loaded.manifest.userConfig,
    version: loaded.manifest.version,
    ...(typeof loaded.manifest.entrySkill === "string"
      ? { entrySkill: loaded.manifest.entrySkill }
      : {}),
  };
}

async function resolveEnabledComponents(input: {
  dataPath: string;
  diagnostics: PluginDiagnostic[];
  env: Record<string, string | undefined>;
  hookDetails: PluginHookDetail[];
  hookEvents: Partial<Record<HookEventName, HookMatcherConfig[]>>;
  loaded: LoadedPlugin;
  mcpServerDefinitions: Record<string, unknown>;
  options: Record<string, string | number | boolean>;
  priority: number;
  workingDirectory: string;
}): Promise<PluginComponents> {
  await mkdir(input.dataPath, { recursive: true });

  const skillRoots = await resolvePluginSkillRoots(input, input.priority);
  return {
    commandRoots: await resolveCommandRoots(input, input.priority + 1),
    hooks: input.hookEvents,
    hookDetails: input.hookDetails,
    mcpServers: resolvePluginMcpServers({
      ...input,
      definitions: input.mcpServerDefinitions,
    }),
    // 插件页要展示真实技能数量。之前只统计 skills root 数，
    // document-skills 这种一个 root 下有多个 SKILL.md 的插件会被显示成 1。
    skillCount: await countSkillFiles(skillRoots, input.loaded.materials),
    skillRoots,
  };
}

function warnUnsupportedComponents(loaded: LoadedPlugin, diagnostics: PluginDiagnostic[]): void {
  for (const key of UNSUPPORTED_COMPONENT_KEYS) {
    if (key in loaded.manifest) {
      diagnostics.push({
        code: "plugin_unsupported_component",
        message: `Plugin component is diagnostic-only in this ZCode runtime: ${key}`,
        path: loaded.manifestPath,
        pluginId: loaded.id,
        severity: "warning",
      });
    }
  }
}

/** 插件 skill 根的优先级区间；实时 skill 目录按与启动发现相同的候选顺序分配。 */
export const PLUGIN_SKILL_ROOT_PRIORITY = { first: FIRST_PLUGIN_PRIORITY, step: PRIORITY_STEP };

const PLUGIN_DISCOVERY_REBUILD_LIMIT = 3;

export async function discoverNodePlugins(
  request: PluginDiscoverRequest,
  options?: PluginAbortOptions,
): Promise<PluginLoadOutcome> {
  const adapter = createNodePluginAdapter({ storageRoot: request.storageRoot });
  try {
    return await adapter.discoverPlugins(request, options);
  } finally {
    adapter.dispose();
  }
}

/** 启动发现与实时 skill 目录共用的插件 skill 根解析：显式声明与默认 `skills/` 规则只有这一份。 */
export async function resolvePluginSkillRoots(
  input: { diagnostics: PluginDiagnostic[]; loaded: LoadedPlugin },
  priority: number,
): Promise<SkillRoot[]> {
  await warnEmptyDeclaredSkillRoots(input);
  return await resolveComponentRoots("skills", input, priority);
}

export { isUnavailableBuiltin, resolveEnabled } from "./plugin-manifests.js";
export { installedPluginPath, normalizeInstalledPluginsState } from "./marketplace-storage.js";
export {
  bundledOfficialMarketplacePath,
  parseBundledOfficialPluginRoots,
} from "./official-marketplace.js";
export { readAtomicTarget } from "./atomic-directory.js";
export { normalizeMcpServersShape, pluginMcpSources, resolvePluginMcpServers } from "./mcp.js";
export { sanitizePluginId } from "./helpers.js";
