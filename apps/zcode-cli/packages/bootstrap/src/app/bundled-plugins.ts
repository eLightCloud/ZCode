import type {
  OfficialPluginPreparation,
  OfficialPluginPreparationInput as PreparationInput,
} from "../plugins-contracts.js";
export type { OfficialPluginPreparation } from "../plugins-contracts.js";
import { createPluginStartupBudget } from "../plugin-startup-budget/index.js";
import { setTimeout as delay } from "node:timers/promises";
import { chmod, mkdir, realpath, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  BUNDLED_PLUGIN_MARKETPLACE_ID as OFFICIAL_PLUGIN_MARKETPLACE,
  type Logger,
} from "@zcode/contracts";
import { ZCODE_CUA_OFFICIAL_PLUGIN_ID } from "@zcode/shared";
import {
  createOfficialPluginCacheRetryBudget,
  collectOfficialPluginSourceFiles,
  isTransientOfficialPluginCacheFsError,
  removeOfficialPluginCacheDirectory,
  readOfficialPluginFileFacts,
} from "./official-plugin-cache-fs.js";
import { type OfficialPluginDefinition } from "./official-plugin-definitions.js";
import {
  officialPluginHostPrefixArgs,
  writeOfficialPluginRuntimeManifest,
} from "./official-plugin-runtime.js";
import {
  isOfficialPluginSeedLockTimeoutError,
  withOfficialPluginSeedLock,
} from "./official-plugin-seed-lock.js";
import {
  SEED_MARKER_FILE,
  isSeedCurrent,
  isSeedUsable,
  findUsableOfficialPluginFallback,
  replaceSeedRoot,
  cleanupLegacySeedBackup,
  isNotFoundFsError,
  isCrossDeviceFsError,
  warnCacheDegraded,
  seedMarker,
  officialPluginCacheRoot,
} from "./bundled-plugin-cache.js";
import {
  includedTopLevelPaths,
  type OfficialPluginSeedFile,
  type OfficialPluginSeedSource,
  resolveSeedSource,
  readSeedFileBytes,
  modeForSeedFile,
  hashBytes,
} from "./bundled-plugin-source.js";
import {
  tryWriteOfficialPluginRuntimeManifest,
  writeOfficialMarketplace,
} from "./bundled-plugin-marketplace.js";

export { candidateBaseDirs, bundleBaseDirs } from "./official-plugin-runtime.js";
export { findMissingOfficialPluginSeedPaths } from "./bundled-plugin-source.js";

const SEED_LOCK_TOTAL_BUDGET_MS = 15_000;

const SOURCE_REBUILD_LIMIT = 3;

// admission 只提供资源互斥；成功描述由注入的进程 owner 持有，不放进会话或全局缓存。
const pendingSeeds = new Map<string, Promise<unknown>>();

export function createOfficialPluginPreparation(options?: {
  startupTimeoutMs: number;
  onDegraded?: () => void;
}): OfficialPluginPreparation {
  const completed = new Map<string, { signature: string; facts: string }>();
  const pending = new Set<Promise<OfficialPluginDefinition[]>>();
  const controller = new AbortController();
  let revision = 0;
  const startup = options
    ? createPluginStartupBudget({
        timeoutMs: options.startupTimeoutMs,
        onTimeout(reason) {
          revision += 1;
          completed.clear();
          controller.abort(reason);
          options.onDegraded?.();
        },
      })
    : undefined;
  return {
    signal: controller.signal,
    get startupDegraded() {
      return startup?.degraded ?? false;
    },
    async resolvePlugins(resolve) {
      return startup ? await startup.resolvePlugins(resolve) : await resolve();
    },
    prepare(input) {
      if (controller.signal.aborted) return Promise.reject(controller.signal.reason);
      const run = withSeedAdmission(input.storageRoot, async (key) => {
        let lockDeadlineAt: number | undefined;
        let lastSourceError: unknown;
        for (let attempt = 0; attempt < SOURCE_REBUILD_LIMIT; attempt += 1) {
          controller.signal.throwIfAborted();
          try {
            const startedRevision = revision;
            const source = await resolveSeedSource(controller.signal);
            controller.signal.throwIfAborted();
            if (!source) {
              completed.delete(key);
              return [];
            }
            const signature = preparationSignature(input.storageRoot, source);
            const paths = preparationPaths(input.storageRoot, source);
            const previous = completed.get(key);
            const facts = previous ? await readOfficialPluginFileFacts(paths) : undefined;
            const reusable =
              previous?.signature === signature && facts !== undefined && previous.facts === facts;
            completed.delete(key);
            lockDeadlineAt ??= Date.now() + SEED_LOCK_TOTAL_BUDGET_MS;
            const failedSeeds = reusable
              ? []
              : await prepareBundledOfficialPlugins(
                  input,
                  source,
                  controller.signal,
                  lockDeadlineAt,
                );
            controller.signal.throwIfAborted();
            // 命中时保留首次校验基准，避免把期间的外部改写误记为已准备成功。
            const preparedFacts = reusable ? facts : await readOfficialPluginFileFacts(paths);
            const current = await resolveSeedSource(controller.signal);
            controller.signal.throwIfAborted();
            // 必须在 admission 内复核；失效和持续外部改写不能让旧结果离开边界。
            if (
              startedRevision !== revision ||
              !current ||
              signature !== preparationSignature(input.storageRoot, current) ||
              preparedFacts !== (await readOfficialPluginFileFacts(paths))
            )
              continue;
            if (failedSeeds.length === 0 && preparedFacts !== undefined)
              completed.set(key, { signature, facts: preparedFacts });
            return failedSeeds;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ZCODE_PLUGIN_SOURCES_CHANGED")
              throw error;
            lastSourceError = error;
            continue;
          }
        }
        throw Object.assign(new Error("Plugin seed sources changed", { cause: lastSourceError }), {
          code: "ZCODE_PLUGIN_SOURCES_CHANGED",
        });
      });
      pending.add(run);
      void run.then(
        () => pending.delete(run),
        () => pending.delete(run),
      );
      return run;
    },
    invalidate() {
      revision += 1;
      completed.clear();
    },
    async dispose() {
      controller.abort();
      startup?.dispose(controller.signal.reason);
      completed.clear();
      await Promise.allSettled(pending);
    },
  };
}

async function withSeedAdmission<T>(
  storageRoot: string,
  operation: (key: string) => Promise<T>,
): Promise<T> {
  await mkdir(storageRoot, { recursive: true });
  const key = await realpath(storageRoot);
  const previous = pendingSeeds.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(() => operation(key));
  pendingSeeds.set(key, run);
  try {
    return await run;
  } finally {
    if (pendingSeeds.get(key) === run) pendingSeeds.delete(key);
  }
}

function preparationSignature(storageRoot: string, source: OfficialPluginSeedSource): string {
  return JSON.stringify([
    resolve(storageRoot),
    process.execPath,
    officialPluginHostPrefixArgs(),
    source.kind,
    source.plugins.map((plugin) => [
      plugin.definition.name,
      plugin.definition.version,
      plugin.rootPath,
      plugin.hash,
      plugin.buildIdentity,
      plugin.missingSeedPaths,
    ]),
  ]);
}

function preparationPaths(storageRoot: string, source: OfficialPluginSeedSource): string[] {
  return ["bundled-marketplace.json", "marketplace.json"]
    .map((name) => join(storageRoot, "marketplaces", OFFICIAL_PLUGIN_MARKETPLACE, name))
    .concat(
      source.plugins.flatMap((plugin) =>
        [
          SEED_MARKER_FILE,
          ".zcode-plugin/plugin.json",
          ...(plugin.definition.requiredSeedPaths ?? []),
        ].map((path) =>
          join(officialPluginCacheRoot(storageRoot, plugin.definition), ...path.split("/")),
        ),
      ),
    );
}

async function prepareBundledOfficialPlugins(
  input: PreparationInput,
  source: OfficialPluginSeedSource,
  signal?: AbortSignal,
  seedLockDeadlineAt = Date.now() + SEED_LOCK_TOTAL_BUDGET_MS,
): Promise<OfficialPluginDefinition[]> {
  signal?.throwIfAborted();
  // Catalog/cache 是内置插件的不可变产品资产；Runtime 是否加载由 discovery 的抑制态决定，
  // 不能在 seed 阶段删除或过滤，否则卸载后详情页无法读取组件，也无法恢复。
  await writeOfficialMarketplace(input.storageRoot, source);
  const retryBudget = createOfficialPluginCacheRetryBudget({ signal });
  // 等锁超时降级后循环会继续；若每个插件独立重置 15s 等待预算，成组遗留的
  // 锁会让启动同步冻结 N×15s。全部插件共享同一截止时间：无争用的锁仍瞬时获取（mkdir
  // 一次成功不查预算），预算耗尽后有争用的锁立即降级，seeding 总等待封顶 15s。
  const failedSeeds: OfficialPluginDefinition[] = [];
  for (const plugin of source.plugins) {
    signal?.throwIfAborted();
    const pluginId = `${plugin.definition.name}@${OFFICIAL_PLUGIN_MARKETPLACE}`;
    const targetRoot = officialPluginCacheRoot(input.storageRoot, plugin.definition);
    // 入口旁的插件拷贝可能与新定义错配（升级中的桌面包、旧 checkout 未构建 dist）。
    // 缺 requiredSeedPaths 时 seed 源解析曾直接抛错，一个残缺插件把全部插件连同会话恢复
    // 一起炸成 resumeFailed。残缺只作用于单插件：拒绝写缓存，按既有降级协议告警并回退到可用旧缓存。
    if (plugin.missingSeedPaths.length > 0) {
      warnCacheDegraded(input.logger, {
        error: Object.assign(
          new Error(
            `Bundled official plugin ${plugin.definition.name} is missing required seed assets: ${plugin.missingSeedPaths.join(", ")}`,
          ),
          { code: "ZCODE_PLUGIN_SEED_INCOMPLETE" },
        ),
        missingSeedPaths: plugin.missingSeedPaths,
        operation: "seed_plugin",
        pluginId,
        targetRoot,
      });
      failedSeeds.push(plugin.definition);
      continue;
    }
    try {
      await withOfficialPluginSeedLock(
        targetRoot,
        async () => {
          signal?.throwIfAborted();
          const manifestFile = plugin.files.find(
            (file) => file.path === ".zcode-plugin/plugin.json",
          );
          if (!manifestFile)
            throw new Error(`Bundled plugin manifest is missing: ${plugin.definition.name}`);
          const sourceManifestContents = (
            await readSeedFileBytes(source, plugin, manifestFile)
          ).toString("utf8");
          // 桌面会并发预热多个 workspace Agent；复制插件资源时，
          // 多进程会互删 target 并在 Windows rename 时触发 EPERM。拿锁后必须二次检查，
          // 让等待者直接复用首个进程已经提交的完整缓存。
          if (await isSeedCurrent(targetRoot, plugin)) {
            await cleanupLegacySeedBackup(targetRoot, retryBudget);
            const manifestWritten = await tryWriteOfficialPluginRuntimeManifest({
              sourceManifestContents,
              pluginName: plugin.definition.name,
              retryBudget,
              rootPath: targetRoot,
            });
            if (manifestWritten) return;
          }

          const temporaryRoot = `${targetRoot}.tmp-${process.pid}-${Date.now()}`;
          await removeOfficialPluginCacheDirectory(temporaryRoot, retryBudget);
          await mkdir(temporaryRoot, { recursive: true });

          try {
            const files: OfficialPluginSeedFile[] =
              source.kind === "filesystem" && plugin.rootPath
                ? await collectOfficialPluginSourceFiles(
                    plugin.rootPath,
                    new Set([
                      ...includedTopLevelPaths,
                      ...(plugin.definition.runtimeTopLevelPaths ?? []),
                    ]),
                    signal,
                  )
                : plugin.files;
            for (const file of files) {
              signal?.throwIfAborted();
              const bytes = await readSeedFileBytes(source, plugin, file, signal);
              signal?.throwIfAborted();
              if (source.kind === "sea" && hashBytes(bytes) !== file.sha256) {
                throw Object.assign(
                  new Error(
                    `Bundled plugin asset hash mismatch: ${plugin.definition.name}/${file.path}`,
                  ),
                  { code: "ZCODE_PLUGIN_SOURCES_CHANGED" },
                );
              }
              const outputPath = join(temporaryRoot, ...file.path.split("/"));
              await mkdir(dirname(outputPath), { recursive: true });
              signal?.throwIfAborted();
              await writeFile(outputPath, bytes, { signal });
              signal?.throwIfAborted();
              await chmod(outputPath, modeForSeedFile(file.path, file.mode));
            }

            signal?.throwIfAborted();
            // 延后枚举后，源入口可能在检查与复制之间消失；不能给残缺目录写成功 marker。
            if (!(await isSeedUsable(temporaryRoot, plugin.definition))) {
              throw Object.assign(new Error("Plugin seed source became incomplete"), {
                code: "ZCODE_PLUGIN_SOURCES_CHANGED",
              });
            }
            await writeFile(
              join(temporaryRoot, SEED_MARKER_FILE),
              JSON.stringify(seedMarker(source, plugin), null, 2),
            );
            signal?.throwIfAborted();
            await replaceSeedRoot(temporaryRoot, targetRoot, plugin, retryBudget);
            signal?.throwIfAborted();
            await writeOfficialPluginRuntimeManifest({
              sourceManifestContents,
              pluginName: plugin.definition.name,
              retryBudget,
              rootPath: targetRoot,
            });
          } catch (error) {
            try {
              // 预算超时也必须清理候选目录；业务 signal 已中止时仍要执行 rm 和有界重试。
              const cleanupBudget = { ...retryBudget, signal: undefined, sleep: delay };
              await removeOfficialPluginCacheDirectory(temporaryRoot, cleanupBudget);
            } catch {
              // 临时目录清理失败不能覆盖真正的 seed 错误；目录名唯一，不会污染后续加载。
            }
            throw error;
          }
        },
        { signal, timeoutMs: Math.max(0, seedLockDeadlineAt - Date.now()) },
      );
    } catch (error) {
      if (
        isTransientOfficialPluginCacheFsError(error) ||
        // seed lock 等待超时只说明同版本缓存锁被别的进程持有或遗留（Windows 上
        // 删不掉的遗留锁 + PID 复用会让接管长期不触发）。seeding 只是刷新缓存，超时必须
        // 走既有降级协议回退到可用缓存并告警，不能把会话恢复整体炸成 resumeFailed。
        isOfficialPluginSeedLockTimeoutError(error) ||
        // overlay 下层目录的 EXDEV 不会因重试消失（不进重试集合）。删除后替换仍失败时，
        // 这次只是没能刷新缓存，必须降级回退到可用缓存，不能让会话恢复整体 resumeFailed。
        isCrossDeviceFsError(error) ||
        // 多个 workspace app 会并发 seed 同一份官方插件缓存。当前进程
        // 写 runtime manifest 时，并发赢家可能已经原子替换整个 targetRoot，连同本进程
        // 的临时文件一起移走，rename 因此返回 ENOENT。只在新 target 已由 marker 证明
        // 完整时降级；目标缺失或仍旧时继续抛错，不能掩盖真实缓存损坏。
        (isNotFoundFsError(error) && (await isSeedCurrent(targetRoot, plugin)))
      ) {
        warnCacheDegraded(input.logger, {
          error,
          operation: "seed_plugin",
          pluginId,
          targetRoot,
        });
        failedSeeds.push(plugin.definition);
        continue;
      }
      throw error;
    }
  }
  return failedSeeds;
}

export async function resolveOfficialPluginRoots(input: {
  /** 旧调用方兼容参数；seed 与配置无关，抑制规则由 discovery 每次投影。 */
  env?: NodeJS.ProcessEnv;
  extraRoots?: string[];
  logger?: Logger;
  storageRoot: string;
  suppressedBuiltins?: ReadonlySet<string>;
  preparation?: OfficialPluginPreparation;
}): Promise<string[]> {
  const failedSeeds = await (input.preparation ?? createOfficialPluginPreparation()).prepare({
    logger: input.logger,
    storageRoot: input.storageRoot,
  });
  input.preparation?.signal.throwIfAborted();

  const fallbackRoots: string[] = [];
  for (const definition of failedSeeds) {
    // Android 0.1.0 可从工作区执行假工具；安全更新失败时不能重新激活旧缓存。
    if (definition.name === "android-emulator") continue;
    // CUA 的 frame contract 随 wrapper 与 producer 原子升级。加载旧版本
    // cache 会把旧 block 布局接到新 consumer 上；当前 cache 不可用时宁可不注册 CUA。
    if (`${definition.name}@${OFFICIAL_PLUGIN_MARKETPLACE}` === ZCODE_CUA_OFFICIAL_PLUGIN_ID) {
      continue;
    }
    const fallbackRoot = await findUsableOfficialPluginFallback(input.storageRoot, definition);
    if (fallbackRoot) fallbackRoots.push(fallbackRoot);
  }
  return [...new Set([...(input.extraRoots ?? []), ...fallbackRoots])];
}
