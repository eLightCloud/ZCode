import { ZCODE_VERSION } from "@zcode/shared";
import { validateUninstallTarget } from "./paths.js";
import { unregisterInstalledService } from "./serviceInstallation.js";
import { readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DataRootLock, type DataRootLockInspection } from "./lock.js";
import type { ServerLayout } from "./paths.js";

export async function acquireUninstallLock(
  layout: ServerLayout,
): Promise<Pick<DataRootLock, "release">> {
  const lock = new DataRootLock(layout.lockFile);
  const inspection = await lock.inspect();
  if (inspection.state === "active") {
    throw new Error(`Cannot uninstall while Server lock is held by pid ${inspection.pid}`);
  }
  if (inspection.state === "invalid" || inspection.state === "unreadable") {
    throw new Error(`Cannot acquire uninstall lock (${describeLockInspection(inspection)})`);
  }
  await lock.acquire();
  const writer = new DataRootLock(join(layout.runDir, "core.lock"));
  try {
    // Supervisor 已死不代表旧 Core 已排空；卸载也必须取得实际 writer 的互斥。
    await writer.acquire();
  } catch (error) {
    await lock.release();
    throw error;
  }
  return {
    release: async () => {
      try {
        await writer.release();
      } finally {
        await lock.release();
      }
    },
  };
}

export async function removeRunContentsExceptLock(layout: ServerLayout): Promise<void> {
  const entries = await readdir(layout.runDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    // The guards still hold transactions here. Removing a rollback journal may corrupt a
    // live lock on POSIX and fails with EBUSY on Windows. SQLite owns its sidecars.
    if (entry.name === "server.lock" || /^(?:server|core|update)\.lock\.sqlite(?:-(?:journal|shm|wal))?$/u.test(entry.name)) continue;
    await rm(join(layout.runDir, entry.name), { recursive: true, force: true });
  }
}

export function describeLockInspection(inspection: DataRootLockInspection): string {
  if (inspection.state === "active") return `active pid ${inspection.pid}`;
  if (inspection.state === "stale") return `stale pid ${inspection.pid}`;
  if (inspection.state === "unreadable") return "lock file is unreadable";
  return `lock state is ${inspection.state}`;
}

export async function uninstallRuntimeAssets(
  layout: ServerLayout,
  ownership: Awaited<ReturnType<typeof import("./installationOwnership.js").validateServerInstallOwnership>>,
): Promise<string[]> {
  await unregisterInstalledService(layout);
  const uninstallLock = await acquireUninstallLock(layout);
  // 根因：删除 install.json 会在数据仍保留时生成新设备身份，App 因此归档原连接并拆出新设备。
  // 正式卸载只移除运行资产；身份随用户数据保留，卸载状态仍由 uninstalled.json 保护。
  const uninstallEntries = [
    "releases",
    "run",
    "cache",
    "bin",
    "service",
    "current.json",
    "pending.json",
    "downgrade.json",
    "uninstalled.json",
    "update-transaction.json",
    "node",
    "zcode-server.cjs",
    "agents",
    "build",
    "tools",
  ] as const;
  try {
    for (const entry of uninstallEntries) {
      const target = validateUninstallTarget(
        ownership.canonicalServerRoot,
        join(ownership.canonicalServerRoot, entry),
      );
      if (!target.ok || !target.canonicalPath) {
        throw new Error(`Unsafe uninstall target: ${target.reason ?? "unknown"}`);
      }
      if (entry === "run") {
        await removeRunContentsExceptLock(layout);
      } else {
        await rm(target.canonicalPath, { recursive: true, force: true });
      }
    }
    const preservedPaths = (await readdir(ownership.canonicalServerRoot))
      .filter((entry) => entry !== "run")
      .sort();
    // server root 允许用户显式指定，不能递归删除未知内容。卸载只清理上面的
    // ZCode allowlist，并把保留项写入结果供用户审计。先落盘 marker，再释放 lock，
    // 让并发 Supervisor 在删除 run 目录的最后窗口也会 fail-closed。
    await writeFile(
      layout.uninstalledFile,
      `${JSON.stringify({ uninstalled: true, uninstalledAt: Date.now(), version: ZCODE_VERSION, preservedPaths }, null, 2)}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
    await uninstallLock.release();
    // 固定内核 guard 不删除；否则并发启动者可打开另一 inode 绕过互斥。
    return preservedPaths;
  } catch (error: unknown) {
    await uninstallLock.release().catch(() => undefined);
    throw error;
  }
}
