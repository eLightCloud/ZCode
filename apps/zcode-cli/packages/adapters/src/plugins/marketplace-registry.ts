import { rm } from "node:fs/promises";
import { isOfficialMarketplaceId, ZCODE_OFFICIAL_PLUGIN_MARKETPLACE } from "@zcode/contracts";
import { appendPluginSourceCleanupError, cleanupPluginSourceBestEffort } from "./helpers.js";
import { writeCdnOfficialMarketplacePartition } from "./official-marketplace.js";
import type { AtomicDirectoryActivation } from "./atomic-directory.js";
import {
  getPluginSourceDiagnosticCode,
  PluginSourceMaterializationError,
} from "./source-errors.js";
import { effectiveDefaultMarketplaces } from "./application-managed-defaults.js";
import type {
  KnownMarketplaceActivation,
  KnownMarketplaceRecord,
  LoadMarketplaceResult,
  MarketplaceSource,
} from "./marketplace-contracts.js";
import {
  loadApplicationDefaultsSync,
  loadKnownMarketplacesSync,
  persistMarketplaceRefreshFailure,
  upsertKnownMarketplace,
  writeKnownMarketplaces,
} from "./marketplace-storage.js";
import {
  defaultMarketplaceSourceFromString,
  loadMarketplaceFromSource,
  stageMarketplaceDirectoryPlugins,
  stageMarketplaceManifest,
} from "./marketplace-loading.js";
import {
  createMarketplaceOperationSignalScope,
  throwIfPluginOperationAborted,
} from "./marketplace-operation-signal.js";
import {
  loadMarketplaceManifestSync,
  parseRequiredMarketplaceManifest,
} from "./marketplace-manifest.js";
import { CLAUDE_OFFICIAL_MARKETPLACE } from "./marketplace-constants.js";
import { applyClaudePluginIcons, loadClaudePluginIconSources } from "./marketplace-icons.js";
import { toValidationDiagnostic } from "./marketplace-plugin-validation.js";
export async function ensureDefaultPluginMarketplaces(
  storageRoot: string,
): Promise<KnownMarketplaceRecord[]> {
  const known = loadKnownMarketplacesSync(storageRoot);
  const existingIds = new Set(known.map((record) => record.id));
  const now = new Date().toISOString();
  // 受信应用托管的默认集合整体替换内置 seed；被替换的内置来源不再自动补回。
  const managed = loadApplicationDefaultsSync(storageRoot);
  const missing = effectiveDefaultMarketplaces(managed)
    .filter((marketplace) => !existingIds.has(marketplace.id))
    .map(
      (marketplace): KnownMarketplaceRecord => ({
        id: marketplace.id,
        source: defaultMarketplaceSourceFromString(marketplace.source),
        name: marketplace.name,
        description: marketplace.description,
        addedAt: now,
        ...(marketplace.lastUpdated ? { lastUpdated: marketplace.lastUpdated } : {}),
        pluginCount: marketplace.pluginCount,
      }),
    );
  if (missing.length === 0) return known;
  const next = [...known, ...missing];
  // 热查询不持锁，首次登记也必须发布完整一代，不能让读者看见半份 JSON。
  await writeKnownMarketplaces(storageRoot, next);
  return next;
}

export async function ensureMarketplaceManifestAvailable(input: {
  marketplace: string;
  pluginName?: string;
  signal?: AbortSignal;
  storageRoot: string;
}): Promise<KnownMarketplaceRecord | null> {
  throwIfPluginOperationAborted(input.signal);
  await ensureDefaultPluginMarketplaces(input.storageRoot);
  const manifest = loadMarketplaceManifestSync(input.storageRoot, input.marketplace);
  // 内置分片也会生成目录文件；安装前须确认目标条目存在，否则按已登记来源补齐目录。
  if (
    manifest &&
    (input.pluginName === undefined ||
      manifest.plugins.some((entry) => entry.name === input.pluginName))
  ) {
    return (
      loadKnownMarketplacesSync(input.storageRoot).find(
        (record) => record.id === input.marketplace,
      ) ?? null
    );
  }
  const record = loadKnownMarketplacesSync(input.storageRoot).find(
    (item) => item.id === input.marketplace,
  );
  if (!record) return null;
  // 受信任的内部懒加载：用 known record 的规范 source 拉取，并以 record.id 作为 trustedId，
  // 使官方 id 只能由本来就是该官方 id 的记录刷新得到。
  return await addMarketplace({
    signal: input.signal,
    source: record.source,
    storageRoot: input.storageRoot,
    trustedId: record.id,
  });
}

export async function addMarketplace(input: {
  expectedId?: string;
  signal?: AbortSignal;
  source: MarketplaceSource;
  storageRoot: string;
  // 受信任的内部刷新传入正在刷新的 known record 规范 id。守卫只在 manifest 声明了官方 id
  // 且该 id 不等于本次刷新的 trustedId 时拒绝，避免来源在刷新过程中被改名冒用：
  //   - 用户侧新增（trustedId 缺失）声明官方 id → 拒绝；
  //   - 非官方市场日后把 manifest 改名成官方 id，刷新时 trustedId 不匹配 → 拒绝；
  // 非官方 manifest 名不受此约束，保持既有行为。
  trustedId?: string;
}): Promise<KnownMarketplaceRecord> {
  // persist:false 先只解析 manifest，不落盘——否则 marketplace 目录激活会用
  // 不可信 manifest.name 作为 target，先 rm 掉本地官方目录再 cp，等守卫抛错时
  // 官方 manifest 已被污染；守卫通过后才持久化。
  throwIfPluginOperationAborted(input.signal);
  const operationScope = createMarketplaceOperationSignalScope(input.trustedId, input.signal);
  const operationSignal = operationScope.signal;
  let loaded: LoadMarketplaceResult | undefined;
  let knownMarketplaceActivation: KnownMarketplaceActivation | undefined;
  let marketplaceActivation: AtomicDirectoryActivation | undefined;
  try {
    // Claude 官方目录与图标映射并行获取；图标只是展示增强，失败时会回退本地缓存或空映射。
    const iconSourcesPromise =
      input.trustedId === CLAUDE_OFFICIAL_MARKETPLACE
        ? loadClaudePluginIconSources(input.storageRoot, operationSignal)
        : null;
    loaded = await loadMarketplaceFromSource(input.source, input.storageRoot, {
      persist: false,
      signal: operationSignal,
    });
    throwIfPluginOperationAborted(operationSignal);
    if (isOfficialMarketplaceId(loaded.manifest.name) && loaded.manifest.name !== input.trustedId) {
      throw new Error(
        `Cannot add a marketplace named "${loaded.manifest.name}": that id is reserved for the official marketplace.`,
      );
    }
    if (input.expectedId && loaded.manifest.name !== input.expectedId) {
      throw new Error(
        `Marketplace declaration id mismatch: expected ${input.expectedId}, received ${loaded.manifest.name}`,
      );
    }
    if (
      input.trustedId === ZCODE_OFFICIAL_PLUGIN_MARKETPLACE &&
      loaded.manifest.name !== ZCODE_OFFICIAL_PLUGIN_MARKETPLACE
    ) {
      throw new Error(
        `Official marketplace source must provide ${ZCODE_OFFICIAL_PLUGIN_MARKETPLACE}, received ${loaded.manifest.name}`,
      );
    }
    const iconSources = iconSourcesPromise ? await iconSourcesPromise : new Map<string, string>();
    const enrichedRaw =
      loaded.manifest.name === CLAUDE_OFFICIAL_MARKETPLACE
        ? applyClaudePluginIcons(loaded.manifest.raw, iconSources)
        : loaded.manifest.raw;
    const enrichedManifest = parseRequiredMarketplaceManifest(enrichedRaw);
    const persistedManifest =
      loaded.manifest.name === ZCODE_OFFICIAL_PLUGIN_MARKETPLACE
        ? parseRequiredMarketplaceManifest(
            await writeCdnOfficialMarketplacePartition({
              manifest: loaded.manifest.raw,
              storageRoot: input.storageRoot,
            }),
          )
        : enrichedManifest;
    // 修复原因：旧流程先删 marketplace target 再复制 source，刷新失败会丢失最后成功快照。
    // source tree 与规范 manifest 在同一 staging 目录准备完毕后一次 rename 激活。
    if (loaded.sourceRoot) {
      marketplaceActivation = await stageMarketplaceDirectoryPlugins(
        loaded.sourceRoot,
        input.storageRoot,
        loaded.manifest.name,
        persistedManifest.raw,
        operationSignal,
      );
    } else if (loaded.manifest.name !== ZCODE_OFFICIAL_PLUGIN_MARKETPLACE) {
      marketplaceActivation = await stageMarketplaceManifest(
        input.storageRoot,
        loaded.manifest.name,
        enrichedRaw,
        operationSignal,
      );
    }
    throwIfPluginOperationAborted(operationSignal);
    const now = new Date().toISOString();
    const record: KnownMarketplaceRecord = {
      id: loaded.manifest.name,
      source: input.source,
      name: loaded.manifest.name,
      ...(loaded.manifest.description ? { description: loaded.manifest.description } : {}),
      addedAt: now,
      lastUpdated: now,
      pluginCount: persistedManifest.plugins.length,
      ...(marketplaceActivation ? { cacheTransactionId: marketplaceActivation.transactionId } : {}),
    };
    knownMarketplaceActivation = await upsertKnownMarketplace(input.storageRoot, record);
    if (marketplaceActivation) {
      throwIfPluginOperationAborted(operationSignal);
    }
    // authority state 已落盘且 deadline 检查通过后才进入不可取消的提交尾声；
    // 先解除 timer，再清理 backup/marker，避免清理耗时把已提交事务反判成超时。
    operationScope.cleanup();
    await marketplaceActivation?.finalize();
    knownMarketplaceActivation.finalize();
    return record;
  } catch (error) {
    let rollbackError: unknown;
    try {
      await knownMarketplaceActivation?.rollback();
    } catch (currentRollbackError) {
      rollbackError = currentRollbackError;
    }
    try {
      if (rollbackError === undefined) {
        await marketplaceActivation?.rollback();
      } else {
        // authority 无法恢复时保留其指向的新 manifest，避免再次制造跨代状态。
        await marketplaceActivation?.finalize();
      }
    } catch (currentRollbackError) {
      rollbackError =
        rollbackError === undefined
          ? currentRollbackError
          : appendPluginSourceCleanupError(currentRollbackError, rollbackError);
    }
    const operationError = operationScope.timedOut
      ? (() => {
          const sourceDiagnosticCode = getPluginSourceDiagnosticCode(error);
          return sourceDiagnosticCode
            ? new PluginSourceMaterializationError(
                sourceDiagnosticCode,
                operationScope.timeoutError.message,
              )
            : operationScope.timeoutError;
        })()
      : error;
    throw appendPluginSourceCleanupError(operationError, rollbackError);
  } finally {
    await cleanupPluginSourceBestEffort(loaded?.cleanup);
    operationScope.cleanup();
  }
}

export async function updateMarketplace(input: {
  marketplace?: string;
  signal?: AbortSignal;
  storageRoot: string;
}): Promise<KnownMarketplaceRecord[]> {
  await ensureDefaultPluginMarketplaces(input.storageRoot);
  const known = loadKnownMarketplacesSync(input.storageRoot);
  const selected = input.marketplace
    ? known.filter((record) => record.id === input.marketplace)
    : known;
  if (input.marketplace && selected.length === 0) {
    throw new Error(`Marketplace not found: ${input.marketplace}`);
  }
  const updated: KnownMarketplaceRecord[] = [];
  for (const record of selected) {
    throwIfPluginOperationAborted(input.signal);

    // 受信任的刷新会重新拉取已知 marketplace 自带的 source；record.id 作为 trustedId，
    // 使官方 id 只能由原本就是该 id 的记录刷新得到。
    try {
      updated.push(
        await addMarketplace({
          signal: input.signal,
          source: record.source,
          storageRoot: input.storageRoot,
          trustedId: record.id,
        }),
      );
    } catch (error) {
      // 取消是当前 operation 的控制流，不是 Marketplace 健康状态；不得把 AbortError
      // 持久化成 refresh failure，避免后续普通商店页面误报官方源故障。
      if (input.signal?.aborted) throw error;
      const diagnostic = toValidationDiagnostic(error, record.id);
      await persistMarketplaceRefreshFailure(input.storageRoot, record.id, {
        code: diagnostic.code,
        failedAt: new Date().toISOString(),
        message: diagnostic.message,
      });
    }
  }
  return updated;
}

export async function removeMarketplace(input: {
  marketplace: string;
  storageRoot: string;
}): Promise<void> {
  const known = loadKnownMarketplacesSync(input.storageRoot).filter(
    (record) => record.id !== input.marketplace,
  );
  await writeKnownMarketplaces(input.storageRoot, known);
}
