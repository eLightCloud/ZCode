import { EventEmitter } from "node:events";
import { PlatformChannels } from "@zcode/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SignedUpdates } from "../src/main/signedUpdate/index.js";

const app = Object.assign(new EventEmitter(), { isPackaged: true, getVersion: () => "1.0.0" });
const updater = Object.assign(new EventEmitter(), {
  installerPath: "fixture",
  setFeedURL: vi.fn(),
  checkForUpdates: vi.fn(async () => {
    updater.emit("update-available", { version: "1.0.1" });
  }),
  downloadUpdate: vi.fn(async () => {
    updater.emit("update-downloaded", { version: "1.0.1", downloadedFile: "fixture" });
  }),
  quitAndInstall: vi.fn(),
});
const handle = vi.fn();
const showMessageBox = vi.fn();
vi.mock("../scripts/powershell-command.mjs", () => ({
  readWindowsAuthenticodeSignature: vi.fn(async () => ({ status: 0, subject: "CN=Test Publisher" })),
}));
vi.mock("electron", () => ({
  app,
  ipcMain: { on: vi.fn(), handle },
  dialog: { showMessageBox },
  BrowserWindow: { getAllWindows: () => [] },
  Menu: { getApplicationMenu: () => null },
}));
vi.mock("electron-updater", () => ({
  default: { autoUpdater: updater },
  Provider: class {},
  CancellationToken: class {
    cancelled = false;
    cancel() {
      this.cancelled = true;
    }
    dispose() {}
  },
}));
vi.mock("../src/main/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.clearAllMocks();
  app.removeAllListeners();
  updater.removeAllListeners();
});
afterEach(() => {
  vi.useRealTimers();
});

async function start(auto = true) {
  const module = await import("../src/main/autoUpdater.js");
  const release = Object.assign(vi.fn(), { stillReady: () => true });
  const signed = {
    attach: vi.fn(),
    reportFailure: vi.fn(),
    backoff: vi.fn(),
    size: 12345,
    generation: "staged",
    stage: vi.fn(),
    mayDownload: vi.fn(() => true),
    invalidate: vi.fn(),
    cancel: vi.fn(),
    prepare: vi.fn(async (generation: unknown) => {
      if (generation !== "staged") throw new Error("target-changed");
      return release;
    }),
  };
  const prepare = vi.fn(),
    openStatus = vi.fn();
  await module.initAutoUpdater({
    signedUpdates: signed as unknown as SignedUpdates,
    openStatus,
    onBeforeQuitAndInstall: prepare,
    deviceMid: "must-not-be-forwarded",
    settingService: {
      get: async () => ({
        autoDownloadAndInstallUpdates: auto,
        recentProjects: [],
        locale: "en-US" as const,
      }),
      update: vi.fn(),
    },
  });
  await vi.advanceTimersByTimeAsync(15001);
  const restart = handle.mock.calls.find(
    ([name]) => name === PlatformChannels.QuitAndInstallUpdate,
  )![1];
  return { module, prepare, signed, openStatus, restart };
}

it("waits for the selected generation and a fresh admission, including for menu activation", async () => {
  const { module, signed, openStatus, prepare, restart } = await start();
  expect(updater.setFeedURL.mock.calls[0]?.[0].deviceMid).toBeUndefined();
  expect(signed.stage).toHaveBeenCalledWith("1.0.1", "fixture", expect.any(Function));
  expect(module.getAutoUpdaterState()).toMatchObject({
    kind: "update-downloaded",
    generation: "staged",
  });
  const preventDefault = vi.fn();
  app.emit("before-quit", { preventDefault });
  expect(preventDefault).not.toHaveBeenCalled();
  module.checkForUpdateMenuClick({ isDestroyed: () => false } as Electron.BrowserWindow);
  expect(openStatus).toHaveBeenCalledOnce();
  await expect(restart({}, "stale")).rejects.toThrow();
  signed.prepare.mockRejectedValueOnce(new Error("busy"));
  await expect(restart({}, "staged")).rejects.toThrow();
  expect(prepare).not.toHaveBeenCalled();
  expect(updater.quitAndInstall).not.toHaveBeenCalled();
  const first = restart({}, "staged");
  const duplicate = restart({}, "staged");
  if (process.platform === "win32") {
    await expect(duplicate).rejects.toThrow("verification is already in progress");
  } else {
    await duplicate;
  }
  await first;
  expect(prepare).toHaveBeenCalledOnce();
  expect(updater.quitAndInstall).toHaveBeenCalledOnce();
});

it("respects manual download, ignores unrequested events and defers a withdrawn target", async () => {
  const { module, signed, restart, prepare } = await start(false);
  updater.emit("update-downloaded", { version: "1.0.1" });
  expect(module.getAutoUpdaterState()).toMatchObject({
    kind: "update-available",
    totalBytes: 12345,
  });
  expect(updater.downloadUpdate).not.toHaveBeenCalled();
  module.downloadAvailableUpdate();
  await vi.advanceTimersByTimeAsync(1);
  signed.prepare.mockRejectedValueOnce(new Error("unpublished"));
  await expect(restart({}, "staged")).rejects.toThrow();
  expect(signed.invalidate).toHaveBeenCalledOnce();
  expect(module.getAutoUpdaterState().kind).toBe("idle");
  expect(prepare).not.toHaveBeenCalled();
  expect(updater.quitAndInstall).not.toHaveBeenCalled();
});

it("times out a stalled transfer without cutting off a slow but advancing download", async () => {
  let finish = () => {};
  updater.downloadUpdate.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  const { module, signed } = await start();
  await vi.advanceTimersByTimeAsync(80000);
  updater.emit("download-progress", {
    transferred: 10,
    total: 100,
    percent: 10,
    bytesPerSecond: 1,
  });
  await vi.advanceTimersByTimeAsync(90000);
  expect(module.getAutoUpdaterState().kind).toBe("download-progress");
  await vi.advanceTimersByTimeAsync(30001);
  expect(signed.reportFailure).toHaveBeenCalledWith("download-stalled");
  expect(signed.backoff).toHaveBeenCalledWith("1.0.1");
  expect(module.getAutoUpdaterState().kind).toBe("update-available");
  finish();
  await vi.advanceTimersByTimeAsync(1);
  expect(signed.stage).not.toHaveBeenCalled();
});

it("keeps a cancelled package available for manual download without restarting it on poll", async () => {
  let finish = () => {};
  updater.downloadUpdate.mockImplementationOnce(async () => {
    updater.emit("download-progress", { percent: 50, bytesPerSecond: 1, total: 2, transferred: 1 });
    await new Promise<void>((resolve) => {
      finish = resolve;
    });
  });
  const { module, signed } = await start();
  expect(module.getAutoUpdaterState().kind).toBe("download-progress");
  signed.mayDownload.mockReturnValue(false);
  module.cancelDownloadingUpdate();
  finish();
  await vi.advanceTimersByTimeAsync(120001);
  expect(signed.cancel).toHaveBeenCalledWith("1.0.1");
  expect(updater.downloadUpdate).toHaveBeenCalledOnce();
  expect(module.getAutoUpdaterState().kind).toBe("update-available");
});
