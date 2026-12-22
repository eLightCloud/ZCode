import { randomUUID } from "node:crypto";
import { HostMessageTypes, PlatformChannels } from "@zcode/shared";
import type { MessagePortMain, UtilityProcess } from "electron";
import type { DesktopReadinessOptions, UpdateReservation } from "./contract.js";

const RESERVATION_TIMEOUT_MS = 5_000;
let configuration: DesktopReadinessOptions | undefined;
let owner: string | undefined;

export function configureUpdateReadiness(options: DesktopReadinessOptions): void {
  if (owner) throw new Error("Desktop update reservation is active");
  configuration = options;
}

export function isUpdateReadinessReserved(): boolean {
  return owner !== undefined;
}

function refusal(): Error {
  return new Error("Desktop update readiness unconfirmed");
}

/** A dedicated port authenticates the participant and isolates delayed replies from later probes. */
function probe(
  options: DesktopReadinessOptions,
  signal: AbortSignal,
  send: (reply: MessagePortMain) => void,
): Promise<void> {
  if (signal.aborted) return Promise.reject(refusal());
  const { port1, port2 } = options.createChannel();
  return new Promise<void>((resolve, reject) => {
    const finish = (ready: boolean) => {
      signal.removeEventListener("abort", abort);
      port1.removeAllListeners();
      port1.close();
      if (ready) resolve();
      else reject(refusal());
    };
    const abort = () => finish(false);
    signal.addEventListener("abort", abort, { once: true });
    port1.once("message", ({ data }) => finish(data === true));
    port1.once("close", abort);
    port1.start();
    try {
      send(port2);
    } catch {
      port2.close();
      abort();
    }
  });
}

export async function reserveUpdateReadiness(): Promise<UpdateReservation> {
  const options = configuration;
  if (!options || owner) throw refusal();
  const operationId = randomUUID();
  owner = operationId;
  const startedAt = performance.now();
  const abort = new AbortController();
  const timeout = setTimeout(() => abort.abort(), RESERVATION_TIMEOUT_MS);
  const contacted = new Set<UtilityProcess>();
  const locked = new Set<Electron.BrowserWindow>();
  const release = () => {
    if (owner !== operationId) return;
    abort.abort();
    for (const host of contacted) {
      try {
        host.postMessage({ type: HostMessageTypes.UpdateReadiness, operationId, action: "cancel" });
      } catch {
        options.log("update.readiness.cancel_unconfirmed", operationId);
      }
    }
    for (const win of locked) {
      try {
        if (!win.isDestroyed()) win.setEnabled(true);
      } catch {
        options.log("update.readiness.window_restore_failed", operationId);
      }
    }
    owner = undefined;
    options.log("update.readiness.released", operationId);
  };
  try {
    const { windows, hosts } = options.participants();
    if (options.busy() || !windows.length || windows.length !== hosts.size) throw refusal();
    const entries = windows.map((win) => {
      if (win.isDestroyed() || !win.isEnabled()) throw refusal();
      const contents = win.webContents;
      const host = hosts.get(contents.id);
      if (!host?.pid || contents.isLoadingMainFrame() || contents.isCrashed()) throw refusal();
      return { win, host, pid: host.pid, contents, frame: contents.mainFrame };
    });
    const stillReady = () => {
      try {
        if (
          owner !== operationId ||
          options.busy() ||
          abort.signal.aborted ||
          performance.now() - startedAt >= RESERVATION_TIMEOUT_MS
        )
          return false;
        const current = options.participants();
        return (
          current.windows.length === entries.length &&
          current.hosts.size === entries.length &&
          entries.every(
            ({ win, host, pid, contents, frame }) =>
              current.windows.includes(win) &&
              !win.isDestroyed() &&
              !win.isEnabled() &&
              win.webContents === contents &&
              contents.mainFrame === frame &&
              !contents.isCrashed() &&
              !contents.isLoadingMainFrame() &&
              current.hosts.get(contents.id) === host &&
              host.pid === pid,
          )
        );
      } catch {
        return false;
      }
    };

    for (const { win } of entries) {
      locked.add(win);
      win.setEnabled(false);
    }
    const checkWindows = () =>
      Promise.all(
        entries.map(({ contents }) =>
          probe(options, abort.signal, (port) =>
            contents.postMessage(PlatformChannels.UpdateReadiness, operationId, [port]),
          ),
        ),
      );
    const checkHosts = (action: "begin" | "status") =>
      Promise.all(
        [...new Set(entries.map(({ host }) => host))].map((host) =>
          probe(options, abort.signal, (port) => {
            contacted.add(host);
            host.postMessage({ type: HostMessageTypes.UpdateReadiness, operationId, action }, [
              port,
            ]);
          }),
        ),
      );
    await checkWindows();
    if (!stillReady()) throw refusal();
    await checkHosts("begin");
    await Promise.all([checkHosts("status"), checkWindows()]);
    if (!stillReady()) throw refusal();
    options.log("update.readiness.held", operationId);
    return Object.assign(release, { stillReady });
  } catch (error) {
    options.log(
      abort.signal.aborted ? "update.readiness.timeout" : "update.readiness.blocked",
      operationId,
    );
    release();
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}
