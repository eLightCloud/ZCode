import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { AUTOMATION_DISPATCH_UNAVAILABLE } from "@zcode/shared";
import { createZCodeAgentService } from "../src/zcode-agent/zcodeAgentService.js";
import { setDataBaseDir } from "../src/paths.js";

it("dispatcher 缺失时 Run Now 不创建台账或占用 manual claim", async ({ onTestFinished }) => {
  const sandboxRoot = mkdtempSync(join(tmpdir(), "zcode-agent-service-run-now-"));
  onTestFinished(() => {
    setDataBaseDir(null);
    rmSync(sandboxRoot, { recursive: true, force: true });
  });
  setDataBaseDir(sandboxRoot);
  const workspacePath = "/workspace/run-now";
  const serviceWithoutDispatcher = createZCodeAgentService();
  onTestFinished(() => serviceWithoutDispatcher.disposeAllAndWait());
  expect(await serviceWithoutDispatcher.getAutomationCapabilities()).toEqual({
    manualDispatchAvailable: false,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  });
  const automation = await serviceWithoutDispatcher.createAutomation({
    workspacePath,
    title: "daily check",
    cronExpr: "0 9 * * *",
    prompt: "check logs",
    recurring: true,
  });

  await expect(
    serviceWithoutDispatcher.runAutomationNow({
      workspacePath,
      automationId: automation.automationId,
    }),
  ).rejects.toThrow(AUTOMATION_DISPATCH_UNAVAILABLE);
  await expect(
    serviceWithoutDispatcher.listAutomationRuns({
      workspacePath,
      automationId: automation.automationId,
    }),
  ).resolves.toEqual([]);

  const dispatch = vi.fn(async () => undefined);
  const serviceWithDispatcher = createZCodeAgentService({
    onAutomationManualRunRequested: dispatch,
  });
  onTestFinished(() => serviceWithDispatcher.disposeAllAndWait());
  expect((await serviceWithDispatcher.getAutomationCapabilities()).manualDispatchAvailable).toBe(
    true,
  );
  await expect(
    serviceWithDispatcher.runAutomationNow({
      workspacePath,
      automationId: automation.automationId,
    }),
  ).resolves.toEqual({ status: "queued" });
  expect(dispatch).toHaveBeenCalledTimes(1);
});
