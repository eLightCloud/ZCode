import { setTimeout as delay } from "node:timers/promises";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  BUNDLED_PLUGIN_MARKETPLACE_ID as OFFICIAL_PLUGIN_MARKETPLACE,
  type Logger,
} from "@zcode/contracts";
import {
  getOfficialPluginCacheRetryAttempts,
  type OfficialPluginCacheRetryBudget,
  removeOfficialPluginCacheDirectory,
  renameOfficialPluginCachePath,
  pathExists,
} from "./official-plugin-cache-fs.js";
import { type OfficialPluginDefinition } from "./official-plugin-definitions.js";
import {
  type OfficialPluginSeedPluginSource,
  type OfficialPluginSeedSource,
} from "./bundled-plugin-source.js";

export const SEED_MARKER_FILE = ".zcode-plugin-seed.json";

export async function isSeedCurrent(
  targetRoot: string,
  plugin: OfficialPluginSeedPluginSource,
): Promise<boolean> {
  const markerPath = join(targetRoot, SEED_MARKER_FILE);
  if (!(await pathExists(markerPath))) return false;
  try {
    const marker = JSON.parse(await readFile(markerPath, "utf8")) as ReturnType<typeof seedMarker>;
    return (
      // filesystem 以发布版本为准，兼容旧 marker 的 hash；SEA 继续验证内嵌资源摘要。
      (plugin.hash === undefined || marker.hash === plugin.hash) &&
      marker.pluginVersion === plugin.definition.version &&
      // 修复原因：node-repl-host 的 server.js 内嵌每条 CI 流水线不同的 CUA Helper build id，
      // 版本号却不变；只比版本会让桌面升级后继续用旧 build id，新 Helper 被拒绝安装。
      marker.buildIdentity === plugin.buildIdentity &&
      (await isSeedUsable(targetRoot, plugin.definition))
    );
  } catch {
    return false;
  }
}

/**
 * 旧版本缓存只要插件清单和运行所需文件完整，就可以继续服务当前会话。
 * marker hash 不匹配只表示需要升级，不能把一个可用的旧缓存当成启动失败。
 */
export async function isSeedUsable(
  targetRoot: string,
  definition: OfficialPluginDefinition,
): Promise<boolean> {
  try {
    const manifest = JSON.parse(
      await readFile(join(targetRoot, ".zcode-plugin", "plugin.json"), "utf8"),
    ) as { name?: unknown };
    if (manifest.name !== definition.name) return false;
  } catch {
    return false;
  }

  for (const requiredPath of definition.requiredSeedPaths ?? []) {
    if (!(await pathExists(join(targetRoot, ...requiredPath.split("/"))))) return false;
  }
  return true;
}

export async function findUsableOfficialPluginFallback(
  storageRoot: string,
  definition: OfficialPluginDefinition,
): Promise<string | undefined> {
  const targetRoot = officialPluginCacheRoot(storageRoot, definition);
  if (await isSeedUsable(targetRoot, definition)) return undefined;

  let entries;
  try {
    entries = await readdir(dirname(targetRoot), { withFileTypes: true });
  } catch (error) {
    if (isNotFoundFsError(error)) return undefined;
    throw error;
  }

  const candidates = entries
    .filter(
      (entry) =>
        entry.isDirectory() &&
        entry.name !== definition.version &&
        !entry.name.includes(".backup") &&
        // 锁目录（含 .seed-lock.stale-*）与版本目录同级；超时降级后锁必然在场，
        // 不能依赖 isSeedUsable 的内容检查兜底，按名字直接排除。
        !entry.name.includes(".seed-lock") &&
        !entry.name.includes(".tmp-"),
    )
    .sort((left, right) =>
      right.name.localeCompare(left.name, undefined, { numeric: true, sensitivity: "base" }),
    )
    .map((entry) => join(dirname(targetRoot), entry.name));
  for (const rootPath of candidates) {
    if (await isSeedUsable(rootPath, definition)) return rootPath;
  }
  return undefined;
}

export async function replaceSeedRoot(
  temporaryRoot: string,
  targetRoot: string,
  plugin: OfficialPluginSeedPluginSource,
  retryBudget: OfficialPluginCacheRetryBudget,
): Promise<void> {
  retryBudget.signal?.throwIfAborted();
  // 已移走旧目录后必须完成替换或回滚；超时调用方已降级，不能中止半个事务。
  retryBudget = { ...retryBudget, signal: undefined, sleep: delay };
  const backupRoot = createSeedBackupRoot(targetRoot);
  let movedTargetToBackup = false;
  await mkdir(dirname(targetRoot), { recursive: true });
  if (await pathExists(targetRoot)) {
    try {
      await renameOfficialPluginCachePath(targetRoot, backupRoot, retryBudget);
      movedTargetToBackup = true;
    } catch (error) {
      if (isCrossDeviceFsError(error)) {
        // Bug 原因：容器镜像若已带有插件缓存，旧 target 位于 overlayfs 下层；未启用
        // redirect_dir 时内核拒绝 rename 下层目录，同一父目录内也返回 EXDEV。旧逻辑把它
        // 当作致命错误上抛，每次启动/会话恢复都失败。下层目录只能删除不能改名，因此在
        // seed lock 内改为「先删 target 再 promote temp」；这条路径没有 backup 可回滚，
        // promote 失败时由降级协议回退到可用旧版本。先删 marker：删除中途退出时，
        // 残缺目录不会带着成功 marker 被下次启动当成完整缓存。
        await removeOfficialPluginCacheDirectory(join(targetRoot, SEED_MARKER_FILE), retryBudget);
        await removeOfficialPluginCacheDirectory(targetRoot, retryBudget);
      } else if (!isNotFoundFsError(error)) {
        // 官方插件缓存由桌面窗口、协议与 CLI 入口共享。existsSync 之后，
        // 另一个进程可能先移走 target；此处只收敛这个 TOCTOU 的 ENOENT，随后继续
        // promote 或由 isSeedCurrent 识别并发赢家，其他缺失错误仍保持原有 fatal 语义。
        throw error;
      }
    }
  }

  try {
    await renameOfficialPluginCachePath(temporaryRoot, targetRoot, retryBudget);
  } catch (error) {
    if (await isSeedCurrent(targetRoot, plugin)) {
      await removeOfficialPluginCacheDirectory(temporaryRoot, retryBudget);
      if (movedTargetToBackup) {
        await removeOfficialPluginCacheDirectory(backupRoot, retryBudget);
      }
      await cleanupLegacySeedBackup(targetRoot, retryBudget);
      return;
    }
    if (movedTargetToBackup && !(await pathExists(targetRoot)) && (await pathExists(backupRoot))) {
      await renameOfficialPluginCachePath(backupRoot, targetRoot, retryBudget);
    }
    throw error;
  }

  if (movedTargetToBackup) {
    await removeOfficialPluginCacheDirectory(backupRoot, retryBudget);
  }
  await cleanupLegacySeedBackup(targetRoot, retryBudget);
}

export async function cleanupLegacySeedBackup(
  targetRoot: string,
  retryBudget: OfficialPluginCacheRetryBudget,
): Promise<void> {
  const backupRoot = `${targetRoot}.backup`;
  if (!(await pathExists(backupRoot))) return;

  // 旧版固定 backup 没有事务归属，target 暂时缺失时可能属于另一个仍在
  // promote 的进程，不能把它恢复回去。仅在当前 seed 已确认可用后清理这个遗留目录。
  await removeOfficialPluginCacheDirectory(backupRoot, retryBudget);
}

function createSeedBackupRoot(targetRoot: string): string {
  // 固定 backup 会被并发启动进程共同当作 rollback 点；每次替换使用唯一目录，
  // catch 分支只恢复自己移动出的 target，避免一个进程窃取另一个进程的事务状态。
  return `${targetRoot}.backup-${process.pid}-${Date.now()}`;
}

export function isNotFoundFsError(error: unknown): error is NodeJS.ErrnoException {
  return (
    typeof error === "object" &&
    error !== null &&
    String((error as NodeJS.ErrnoException).code) === "ENOENT"
  );
}

export function isCrossDeviceFsError(error: unknown): error is NodeJS.ErrnoException {
  return (
    typeof error === "object" &&
    error !== null &&
    String((error as NodeJS.ErrnoException).code) === "EXDEV"
  );
}

export function warnCacheDegraded(
  logger: Logger | undefined,
  input: {
    error: NodeJS.ErrnoException;
    missingSeedPaths?: readonly string[];
    operation: "remove_suppressed_plugin" | "seed_plugin";
    pluginId: string;
    targetRoot: string;
  },
): void {
  logger?.warn("Official plugin cache operation degraded", {
    attempts: getOfficialPluginCacheRetryAttempts(input.error),
    degraded: true,
    errorCode: input.error.code,
    ...(input.missingSeedPaths ? { missingSeedPaths: input.missingSeedPaths } : {}),
    module: "bootstrap.official_plugin_cache",
    operation: input.operation,
    pluginId: input.pluginId,
    targetRoot: input.targetRoot,
  });
}

export function seedMarker(
  source: OfficialPluginSeedSource,
  plugin: OfficialPluginSeedPluginSource,
) {
  return {
    hash: plugin.hash,
    ...(plugin.buildIdentity === undefined ? {} : { buildIdentity: plugin.buildIdentity }),
    marketplace: OFFICIAL_PLUGIN_MARKETPLACE,
    plugin: plugin.definition.name,
    pluginVersion: plugin.definition.version,
    source: source.kind,
    version: 1,
  };
}

export function officialPluginCacheRoot(
  storageRoot: string,
  definition: OfficialPluginDefinition,
): string {
  return join(
    storageRoot,
    "cache",
    OFFICIAL_PLUGIN_MARKETPLACE,
    definition.name,
    definition.version,
  );
}
