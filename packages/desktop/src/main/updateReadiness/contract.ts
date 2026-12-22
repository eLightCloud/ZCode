import type { BrowserWindow, MessageChannelMain, UtilityProcess } from "electron";

export interface DesktopReadinessParticipants {
  windows: readonly BrowserWindow[];
  hosts: ReadonlyMap<number, UtilityProcess>;
}

export interface DesktopReadinessOptions {
  participants(): DesktopReadinessParticipants;
  busy(): boolean;
  createChannel(): MessageChannelMain;
  log(event: string, operationId: string): void;
}

/** Release is idempotent. Check validity synchronously immediately before irreversible quit. */
export type UpdateReservation = (() => void) & { stillReady(): boolean };

export interface DesktopUpdateReadinessContract {
  /** Configure once during app startup, before accepting any install attempts. */
  configureUpdateReadiness(options: DesktopReadinessOptions): void;
  /** Local dispatch and window creation must consult this before starting new work. */
  isUpdateReadinessReserved(): boolean;
  /** Reject on any failure. Success holds every participant until release or native quit. */
  reserveUpdateReadiness(): Promise<UpdateReservation>;
}
