import { randomUUID } from "node:crypto";
import { mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { CoreMaintenance, readMaintenanceOperation } from "../src/server-core/maintenance.js";
import type { CoreHttpServer } from "../src/server-core/http.js";
import type { LocalRuntimeMaintenance } from "@zcode/shared";

// Windows 的目录句柄不能按 POSIX 语义 fsync，Supervisor 在控制入口拒绝持久维护。
// 下列状态机回归只在 Windows 替代目录同步，保留真实文件刷盘、原子替换、重读和删除。
// POSIX 上两次同步都走真实句柄；各阶段的错误注入不得改变生产端的失败语义。
const flush = vi.hoisted(() => {
  const sync = (perform: () => Promise<void>) => perform();
  return { file: vi.fn(sync), directory: vi.fn(sync) };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    rename: vi.fn(fs.rename),
    async open(...args: Parameters<typeof fs.open>) {
      const handle = await fs.open(...args);
      const sync = handle.sync.bind(handle);
      const boundary = (await handle.stat()).isDirectory() ? flush.directory : flush.file;
      vi.spyOn(handle, "sync").mockImplementation(() => boundary(sync));
      return handle;
    },
  };
});

afterEach(() => {
  flush.file.mockReset();
  flush.directory.mockReset();
  vi.mocked(rename).mockReset();
});

async function fixture(run: (path: string) => Promise<void>) {
  if (process.platform === "win32") flush.directory.mockResolvedValue(undefined);
  const folder = await mkdtemp(join(tmpdir(), "zcode-maintenance-"));
  try {
    await run(join(folder, "operation.json"));
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

it("maintenance state machine retains admission and the marker until exact release", async () =>
  fixture(async (path) => {
    const operationId = randomUUID();
    const http = {
      tryBeginIdleShutdown: vi.fn(() => true),
      resumeAfterMaintenance: vi.fn(),
    } as unknown as CoreHttpServer;
    const lifecycle: LocalRuntimeMaintenance = async (input) => ({
      state: input.action === "cancel" ? "released" : "held",
      operationId: input.action === "cancel" ? null : input.operationId,
    });
    const owner = new CoreMaintenance(path, http, lifecycle, () => false, null);
    expect(await owner.handle({ action: "begin", operationId })).toEqual({
      state: "held",
      operationId,
    });
    expect(await readMaintenanceOperation(path)).toBe(operationId);
    expect(flush.file).toHaveBeenCalledBefore(vi.mocked(rename));
    expect(rename).toHaveBeenCalledWith(expect.stringMatching(/\.tmp$/), path);
    expect(vi.mocked(rename)).toHaveBeenCalledBefore(flush.directory);
    expect(http.tryBeginIdleShutdown).toHaveBeenCalledOnce();
    expect(await owner.handle({ action: "cancel", operationId: randomUUID() })).toMatchObject({
      state: "blocked",
      reasonCode: "operation_conflict",
    });
    expect(http.resumeAfterMaintenance).not.toHaveBeenCalled();
    // A restarted Core uses initiallyPaused and cannot silently discard the durable operation.
    const restarted = new CoreMaintenance(
      path,
      http,
      lifecycle,
      () => false,
      await readMaintenanceOperation(path),
    );
    expect((await restarted.handle({ action: "begin", operationId })).state).toBe("held");
    expect(http.tryBeginIdleShutdown).toHaveBeenCalledOnce();
    expect(await restarted.handle({ action: "cancel", operationId })).toEqual({
      operationId: null,
      state: "released",
    });
    expect(await readMaintenanceOperation(path)).toBeNull();
    expect(flush.file).toHaveBeenCalledTimes(2);
    expect(flush.directory).toHaveBeenCalledTimes(3);
    expect(http.resumeAfterMaintenance).toHaveBeenCalledOnce();
  }));

it.each(["file", "rename", "directory"] as const)(
  "maintenance state machine never acknowledges a failed %s persistence step",
  async (step) =>
    fixture(async (path) => {
      const operationId = randomUUID();
      const http = {
        tryBeginIdleShutdown: vi.fn(() => true),
        resumeAfterMaintenance: vi.fn(),
      } as unknown as CoreHttpServer;
      const lifecycle = vi.fn<LocalRuntimeMaintenance>(async (input) =>
        input.action === "cancel"
          ? { state: "released", operationId: null }
          : { state: "held", operationId: input.operationId },
      );
      const owner = new CoreMaintenance(path, http, lifecycle, () => false, null);
      const error = new Error("injected persistence failure");
      if (step === "rename") vi.mocked(rename).mockRejectedValueOnce(error);
      else flush[step].mockRejectedValueOnce(error);
      await expect(owner.handle({ action: "begin", operationId })).rejects.toBe(error);
      expect(lifecycle).not.toHaveBeenCalled();
      expect(await readMaintenanceOperation(path)).toBe(step === "directory" ? operationId : null);
      expect((await owner.handle({ action: "begin", operationId })).state).toBe("held");
      // 删除后的目录同步也可能失败。重试只允许原操作，不能提前重开 HTTP。
      flush.directory.mockRejectedValueOnce(error);
      await expect(owner.handle({ action: "cancel", operationId })).rejects.toBe(error);
      expect(await owner.handle({ action: "cancel", operationId: randomUUID() })).toMatchObject({
        state: "blocked",
        reasonCode: "operation_conflict",
      });
      expect(http.resumeAfterMaintenance).not.toHaveBeenCalled();
      expect((await owner.handle({ action: "cancel", operationId })).state).toBe("released");
      expect(http.resumeAfterMaintenance).toHaveBeenCalledOnce();
    }),
);

it("busy or automation never pauses HTTP or invokes the runtime owner", async () =>
  fixture(async (path) => {
    const http = {
      tryBeginIdleShutdown: vi.fn(() => true),
      resumeAfterMaintenance: vi.fn(),
    } as unknown as CoreHttpServer;
    const lifecycle = vi.fn<LocalRuntimeMaintenance>();
    const owner = new CoreMaintenance(path, http, lifecycle, () => true, null);
    expect(await owner.handle({ action: "begin", operationId: randomUUID() })).toMatchObject({
      state: "blocked",
      reasonCode: "native_activity",
    });
    expect(http.tryBeginIdleShutdown).not.toHaveBeenCalled();
    expect(lifecycle).not.toHaveBeenCalled();
    expect(await readMaintenanceOperation(path)).toBeNull();
  }));

it("maintenance state machine keeps unknown runtime retirement fenced on cancel", async () =>
  fixture(async (path) => {
    const operationId = randomUUID();
    const http = {
      tryBeginIdleShutdown: vi.fn(() => true),
      resumeAfterMaintenance: vi.fn(),
    } as unknown as CoreHttpServer;
    const lifecycle: LocalRuntimeMaintenance = async () => ({
      state: "blocked",
      operationId,
      reasonCode: "unconfirmed",
    });
    const owner = new CoreMaintenance(path, http, lifecycle, () => false, null);
    expect((await owner.handle({ action: "begin", operationId })).state).toBe("blocked");
    expect((await owner.handle({ action: "cancel", operationId })).state).toBe("blocked");
    expect(await readMaintenanceOperation(path)).toBe(operationId);
    expect(http.resumeAfterMaintenance).not.toHaveBeenCalled();
  }));

it.each(["native_activity", "unconfirmed"] as const)(
  "idle stop preserves %s owner facts",
  async (reasonCode) =>
    fixture(async (path) => {
      const http = {
        tryBeginIdleShutdown: vi.fn(() => true),
        resumeAfterMaintenance: vi.fn(),
      } as unknown as CoreHttpServer;
      const lifecycle = vi.fn<LocalRuntimeMaintenance>(async (input) =>
        input.action === "cancel" && reasonCode === "native_activity"
          ? { state: "released", operationId: null }
          : { state: "blocked", operationId: input.operationId, reasonCode },
      );
      const owner = new CoreMaintenance(path, http, lifecycle, () => false, null);
      expect(await owner.prepareIdleStop()).toBe(false);
      expect(lifecycle.mock.calls.map(([input]) => input.action)).toEqual(["begin", "cancel"]);
      expect(lifecycle.mock.calls[0]![0].operationId).toBe(lifecycle.mock.calls[1]![0].operationId);
      expect(http.resumeAfterMaintenance).toHaveBeenCalledTimes(
        reasonCode === "native_activity" ? 1 : 0,
      );
      expect(await readMaintenanceOperation(path)).toBeNull();
    }),
);

it("idle stop retains the owner barrier through shutdown without a restart marker", async () =>
  fixture(async (path) => {
    const http = {
      tryBeginIdleShutdown: vi.fn(() => true),
      resumeAfterMaintenance: vi.fn(),
    } as unknown as CoreHttpServer;
    const lifecycle = vi.fn<LocalRuntimeMaintenance>(async (input) => ({
      state: "held",
      operationId: input.operationId,
    }));
    const owner = new CoreMaintenance(path, http, lifecycle, () => false, null);
    expect(await owner.prepareIdleStop()).toBe(true);
    expect(lifecycle.mock.calls.map(([input]) => input.action)).toEqual(["begin"]);
    expect(http.resumeAfterMaintenance).not.toHaveBeenCalled();
    expect(await readMaintenanceOperation(path)).toBeNull();
  }));

it("idle stop with known activity does not close admission", async () =>
  fixture(async (path) => {
    const http = {
      tryBeginIdleShutdown: vi.fn(),
      resumeAfterMaintenance: vi.fn(),
    } as unknown as CoreHttpServer;
    const lifecycle = vi.fn<LocalRuntimeMaintenance>();
    const owner = new CoreMaintenance(path, http, lifecycle, () => true, null);
    expect(await owner.prepareIdleStop()).toBe(false);
    expect(http.tryBeginIdleShutdown).not.toHaveBeenCalled();
    expect(lifecycle).not.toHaveBeenCalled();
  }));
