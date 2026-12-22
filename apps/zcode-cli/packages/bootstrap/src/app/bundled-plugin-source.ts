import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, resolve, sep, isAbsolute } from "node:path";
import { pathExists, readOfficialPluginBuildIdentity } from "./official-plugin-cache-fs.js";
import {
  OFFICIAL_PLUGIN_DEFINITIONS,
  type OfficialPluginDefinition,
} from "./official-plugin-definitions.js";
import { candidateBaseDirs } from "./official-plugin-runtime.js";

const SEA_PLUGIN_ASSET_PREFIX = "zcode-official-plugins/";

const SEA_PLUGIN_MANIFEST_ASSET_KEY = `${SEA_PLUGIN_ASSET_PREFIX}manifest.json`;

export const includedTopLevelPaths = new Set([
  ".mcp.json",
  ".zcode-plugin",
  "README.md",
  "LICENSE",
  // 官方内容插件新增 agents 后，filesystem seed 的顶层白名单未同步，目录被静默裁掉。
  "agents",
  "commands",
  "dist",
  "docs",
  "hooks",
  "output-styles",
  "package.json",
  // Browser skill 会从官方插件根目录动态导入 scripts/browser-client.mjs。
  // filesystem seed 若漏掉 scripts，Dev 会连接 node_repl 成功却在首次 Browser Use 时导入失败。
  "scripts",
  "skills",
  "templates",
]);

export interface OfficialPluginSeedFile {
  mode?: number;
  path: string;
  sha256?: string;
  sourcePath?: string;
}

export interface OfficialPluginSeedPluginSource {
  definition: OfficialPluginDefinition;
  /** SEA 持有完整清单；filesystem 先登记 manifest，只有复制时才枚举。 */
  files: OfficialPluginSeedFile[];
  hash?: string;
  /** definition 声明 buildIdentityPath 时读取的构建身份；同版本下它变化也要重建。 */
  buildIdentity?: string;
  missingSeedPaths: string[];
  rootPath?: string;
}

export interface OfficialPluginSeedSource {
  kind: "filesystem" | "sea";
  plugins: OfficialPluginSeedPluginSource[];
}

interface SeaOfficialPluginManifest {
  hash: string;
  plugins: Array<{
    files: OfficialPluginSeedFile[];
    marketplace: string;
    name: string;
    version: string;
  }>;
  version: 1;
}

type SeaModule = typeof import("node:sea");

export async function resolveSeedSource(
  signal: AbortSignal,
): Promise<OfficialPluginSeedSource | undefined> {
  const seaSource = resolveSeaSeedSource();
  if (seaSource) return seaSource;
  try {
    return await resolveFilesystemSeedSource(signal);
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? ""))
      throw Object.assign(new Error("Plugin seed source disappeared", { cause: error }), {
        code: "ZCODE_PLUGIN_SOURCES_CHANGED",
      });
    throw error;
  }
}

function resolveSeaSeedSource(): OfficialPluginSeedSource | undefined {
  const sea = getSeaModule();
  if (!sea?.isSea()) return undefined;

  const manifest = readSeaManifest(sea);
  if (!manifest) return undefined;
  const plugins = OFFICIAL_PLUGIN_DEFINITIONS.flatMap((definition) => {
    const plugin = manifest.plugins.find(
      (item) =>
        item.marketplace === "zcode-plugins-official" &&
        item.name === definition.name &&
        item.version === definition.version,
    );
    if (!plugin) return [];
    return [
      {
        definition,
        files: plugin.files,
        hash: hashSeedFiles(plugin.files),
        missingSeedPaths: findMissingOfficialPluginSeedPaths(definition, plugin.files),
      },
    ];
  });
  if (plugins.length === 0) return undefined;

  return {
    kind: "sea",
    plugins,
  };
}

async function resolveFilesystemSeedSource(
  signal: AbortSignal,
): Promise<OfficialPluginSeedSource | undefined> {
  const plugins: OfficialPluginSeedPluginSource[] = [];
  for (const definition of OFFICIAL_PLUGIN_DEFINITIONS) {
    signal.throwIfAborted();
    const rootPath = await resolveFilesystemPluginRoot(definition, signal);
    if (!rootPath) continue;
    // Desktop 每次重开都全量读源文件算 SHA 会放大慢 IO；资源更新改由发布版本负责。
    const missingSeedPaths: string[] = [];
    for (const path of definition.requiredSeedPaths ?? []) {
      signal.throwIfAborted();
      if (!(await pathExists(join(rootPath, ...path.split("/"))))) missingSeedPaths.push(path);
    }
    plugins.push({
      definition,
      files: [
        {
          path: ".zcode-plugin/plugin.json",
          sourcePath: join(rootPath, ".zcode-plugin", "plugin.json"),
        },
      ],
      buildIdentity: await readOfficialPluginBuildIdentity(rootPath, definition, signal),
      missingSeedPaths,
      rootPath,
    });
  }
  if (plugins.length === 0) return undefined;
  return {
    kind: "filesystem",
    plugins,
  };
}

export function findMissingOfficialPluginSeedPaths(
  definition: Pick<OfficialPluginDefinition, "requiredSeedPaths">,
  files: ReadonlyArray<{ path: string }>,
): string[] {
  const availablePaths = new Set(files.map((file) => file.path));
  return (definition.requiredSeedPaths ?? []).filter(
    (requiredPath) => !availablePaths.has(requiredPath),
  );
}

function getSeaModule(): SeaModule | undefined {
  const getBuiltinModule = process.getBuiltinModule as ((id: "node:sea") => SeaModule) | undefined;
  try {
    return getBuiltinModule?.("node:sea");
  } catch {
    return undefined;
  }
}

function readSeaManifest(sea: SeaModule): SeaOfficialPluginManifest | undefined {
  try {
    const raw = sea.getAsset(SEA_PLUGIN_MANIFEST_ASSET_KEY, "utf8");
    const manifest = JSON.parse(raw) as SeaOfficialPluginManifest;
    return manifest.version === 1 && Array.isArray(manifest.plugins) ? manifest : undefined;
  } catch {
    return undefined;
  }
}

async function resolveFilesystemPluginRoot(
  definition: OfficialPluginDefinition,
  signal: AbortSignal,
): Promise<string | undefined> {
  const configured = process.env["ZCODE_APPLICATION_PLUGIN_SOURCES"];
  if (configured) {
    const sources: unknown = JSON.parse(configured);
    if (!sources || typeof sources !== "object" || Array.isArray(sources))
      throw new Error("application.plugin_sources_invalid");
    const path = (sources as Record<string, unknown>)[definition.name];
    if (path !== undefined) {
      if (typeof path !== "string" || !isAbsolute(path))
        throw new Error("application.plugin_source_invalid");
      const manifest = JSON.parse(
        await readFile(join(path, ".zcode-plugin/plugin.json"), { encoding: "utf8", signal }),
      );
      if (manifest.name !== definition.name || manifest.version !== definition.version)
        throw new Error("application.plugin_source_identity_mismatch");
      return path;
    }
  }
  for (const baseDir of candidateBaseDirs()) {
    for (const relativePath of definition.rootCandidates) {
      signal.throwIfAborted();
      const rootPath = resolve(baseDir, relativePath);
      if (await pathExists(join(rootPath, ".zcode-plugin", "plugin.json"))) return rootPath;
    }
  }
  return undefined;
}

export async function readSeedFileBytes(
  source: OfficialPluginSeedSource,
  plugin: OfficialPluginSeedPluginSource,
  file: OfficialPluginSeedFile,
  signal?: AbortSignal,
): Promise<Buffer> {
  if (source.kind === "filesystem" && file.sourcePath)
    return await readFile(file.sourcePath, { signal });
  const sea = getSeaModule();
  if (!sea?.isSea()) throw new Error("SEA plugin asset is unavailable outside SEA runtime.");
  return Buffer.from(
    sea.getRawAsset(
      `${SEA_PLUGIN_ASSET_PREFIX}zcode-plugins-official/${plugin.definition.name}/${plugin.definition.version}/${file.path}`,
    ),
  );
}

export function modeForSeedFile(filePath: string, sourceMode?: number): number {
  if (sourceMode !== undefined && (sourceMode & 0o111) !== 0) return 0o755;

  const normalizedPath = filePath.split(sep).join("/");
  // official plugin seed 会重写缓存文件权限。部分插件通过 polyglot shell wrapper
  // 直接执行 hook 脚本，若落盘成 0644 会 permission denied。这里保留源码执行位，
  // 并对 SEA/旧 manifest 缺少 mode 的 hook 脚本兜底。
  if (/(?:^|\/)dist\/mcp\/server\.js$/i.test(normalizedPath)) return 0o755;
  if (/^hooks\//u.test(normalizedPath) && !/\.(json|md|txt)$/iu.test(normalizedPath)) {
    return 0o755;
  }

  return 0o644;
}

function hashSeedFiles(files: OfficialPluginSeedFile[]): string {
  return hashBytes(
    JSON.stringify(
      files.map((file) => [file.path, file.sha256, modeForSeedFile(file.path, file.mode)]),
    ),
  );
}

export function hashBytes(bytes: string | Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}
