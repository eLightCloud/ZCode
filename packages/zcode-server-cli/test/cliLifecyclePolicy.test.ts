




import { describe, expect, it, vi } from "vitest";

import { APPLY_UPDATE_TIMEOUT_MS, daemonStartupMode, isRegisteredServiceEntry, SERVER_SERVICE_ARGS, serviceRegistrationEnabled, shouldRegisterService } from "../src/cli.js";
import {
  CONTROL_CLOSE_TIMEOUT_MS,
  CORE_KILL_TIMEOUT_MS,
  CORE_READY_TIMEOUT_MS,
  CORE_STOP_GRACE_TIMEOUT_MS,
  SERVER_STOP_WAIT_TIMEOUT_MS,
} from "../src/contracts.js";






describe("Lifecycle timeouts and service registration policy", () => {
  it("budgets apply-update timeout for the complete bounded rollback path", () => {
    // 旧 Core 停止、新 Core ready、新 Core 回滚停止、旧 Core ready、旧 Core ready 超时后的再次停止。
    expect(APPLY_UPDATE_TIMEOUT_MS).toBeGreaterThan(
      3 * (CORE_STOP_GRACE_TIMEOUT_MS + CORE_KILL_TIMEOUT_MS) + 2 * CORE_READY_TIMEOUT_MS,
    );
  });

  it("budgets stop waiters for the complete Supervisor stop path", () => {
    expect(CORE_KILL_TIMEOUT_MS).toBeGreaterThanOrEqual(10_000);
    expect(SERVER_STOP_WAIT_TIMEOUT_MS).toBeGreaterThan(
      CORE_STOP_GRACE_TIMEOUT_MS + CORE_KILL_TIMEOUT_MS + CONTROL_CLOSE_TIMEOUT_MS,
    );
  });

  it("honors the explicit service-registration opt-out", () => {
    vi.stubEnv("ZCODE_SERVER_SKIP_SERVICE_REGISTRATION", "1");
    try {
      expect(serviceRegistrationEnabled()).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps OS service registration in the outer daemon invocation", () => {
    expect(SERVER_SERVICE_ARGS).toEqual(["serve", "--supervisor"]);
    expect(isRegisteredServiceEntry(SERVER_SERVICE_ARGS.slice(1))).toBe(false);
    expect(isRegisteredServiceEntry(["--supervisor", "--service-entry"])).toBe(true);
    expect(daemonStartupMode({ ZCODE_SERVER_SKIP_SERVICE_REGISTRATION: "1" })).toBe("fallback");
    expect(daemonStartupMode({})).toBe("service");
    expect(shouldRegisterService(true, false)).toBe(true);
    expect(shouldRegisterService(true, true)).toBe(false);
    expect(shouldRegisterService(false, true)).toBe(false);
  });
});
