import { EventEmitter } from "node:events";
import type { BrowserWindow, MessageChannelMain, MessagePortMain, UtilityProcess } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopUpdateReadinessContract } from "./contract.js";
import * as desktop from "./index.js";

const api: DesktopUpdateReadinessContract = desktop;

function fixture() {
  const windows: BrowserWindow[] = [];
  const hosts = new Map<number, UtilityProcess>();
  const replies = [true, true];
  const hostReady = [true, true];
  const enabled = [true, true];
  const actions: string[] = [];
  let busy = false;
  for (const id of [0, 1]) {
    const webContents = {
      id,
      mainFrame: {},
      isLoadingMainFrame: () => false,
      isCrashed: () => false,
      postMessage: (_: string, _operationId: string, [port]: MessagePortMain[]) => {
        if (replies[id] !== undefined) port?.postMessage(replies[id]);
      },
    };
    windows.push({
      isDestroyed: () => false,
      webContents,
      isEnabled: () => enabled[id],
      setEnabled: (value: boolean) => {
        enabled[id] = value;
      },
    } as unknown as BrowserWindow);
    hosts.set(id, {
      pid: id + 10,
      postMessage: ({ action }: { action: string }, ports: MessagePortMain[] = []) => {
        actions.push(id + ":" + action);
        ports[0]?.postMessage(hostReady[id]);
      },
    } as unknown as UtilityProcess);
  }
  api.configureUpdateReadiness({
    participants: () => ({ windows, hosts }),
    busy: () => busy,
    log: vi.fn(),
    createChannel() {
      const port1 = Object.assign(new EventEmitter(), { close: vi.fn(), start: vi.fn() });
      const port2 = {
        postMessage(data: unknown) {
          queueMicrotask(() => port1.emit("message", { data }));
        },
        close: vi.fn(),
      };
      return { port1, port2 } as unknown as MessageChannelMain;
    },
  });
  return {
    windows,
    hosts,
    enabled,
    actions,
    replies,
    hostReady,
    setBusy: () => {
      busy = true;
    },
  };
}

afterEach(() => vi.useRealTimers());

describe("desktop restart admission", () => {
  it("closes admission synchronously and validates the same participants again before quit", async () => {
    const f = fixture();
    const first = api.reserveUpdateReadiness();
    expect(api.isUpdateReadinessReserved()).toBe(true);
    expect(f.enabled).toEqual([false, false]);
    await expect(api.reserveUpdateReadiness()).rejects.toThrow();
    const release = await first;
    expect(f.actions).toEqual(["0:begin", "1:begin", "0:status", "1:status"]);
    expect(release.stillReady()).toBe(true);
    f.hosts.set(1, { pid: 11 } as UtilityProcess);
    expect(release.stillReady()).toBe(false);
    release();
    release();
    expect(f.actions.slice(4)).toEqual(["0:cancel", "1:cancel"]);
    expect(f.enabled).toEqual([true, true]);
    expect(release.stillReady()).toBe(false);
    expect(api.isUpdateReadinessReserved()).toBe(false);
  });

  it("rejects renderer drafts before entering runtime maintenance", async () => {
    const f = fixture();
    f.replies[1] = false;
    await expect(api.reserveUpdateReadiness()).rejects.toThrow();
    expect(f.actions).toEqual([]);
    expect(f.enabled).toEqual([true, true]);
  });

  it("cancels every contacted Host even when one refuses or is still acquiring", async () => {
    const f = fixture();
    f.hostReady[0] = false;
    await expect(api.reserveUpdateReadiness()).rejects.toThrow();
    expect(f.actions).toEqual(["0:begin", "1:begin", "0:cancel", "1:cancel"]);
    expect(f.enabled).toEqual([true, true]);
    expect(api.isUpdateReadinessReserved()).toBe(false);
  });

  it("does not accept missing hosts, a busy scheduler, or an unresponsive renderer", async () => {
    const missing = fixture();
    missing.hosts.delete(0);
    await expect(api.reserveUpdateReadiness()).rejects.toThrow();
    fixture().setBusy();
    await expect(api.reserveUpdateReadiness()).rejects.toThrow();
    vi.useFakeTimers();
    const f = fixture();
    f.replies.pop();
    const blocked = expect(api.reserveUpdateReadiness()).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(10_000);
    await blocked;
    expect(f.enabled).toEqual([true, true]);
    expect(api.isUpdateReadinessReserved()).toBe(false);
  });

  it("expires on ordinary quit or a changed window frame and ignores stale releases", async () => {
    const f = fixture();
    const release = await api.reserveUpdateReadiness();
    release();
    const next = await api.reserveUpdateReadiness();
    release();
    expect(next.stillReady()).toBe(true);
    Object.assign(f.windows[0]!.webContents, { mainFrame: {} });
    expect(next.stillReady()).toBe(false);
    next();
    const last = await api.reserveUpdateReadiness();
    f.setBusy();
    expect(last.stillReady()).toBe(false);
    last();
  });

  it("cannot authorize a late handoff and never reopens admission during native quit", async () => {
    vi.useFakeTimers();
    const f = fixture();
    const release = await api.reserveUpdateReadiness();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(release.stillReady()).toBe(false);
    expect(api.isUpdateReadinessReserved()).toBe(true);
    expect(f.enabled).toEqual([false, false]);
    release();
    expect(f.enabled).toEqual([true, true]);
  });
});
