import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Emitter } from "@zcode/rpc";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ZCodeSessionStateSnapshot, ZCodeTaskMeta } from "@zcode/shared";
import { ServiceCollection } from "../src/collection.js";
import { IModelSelectionService } from "../src/model-provider/providerFacadeServices.js";
import { AutomationRepo } from "../src/session/automationRepo.js";
import {
  createAutomationDispatcher,
  type AutomationDispatchRequest,
} from "../src/session/automationDispatcher.js";
import { startAutomationScheduler } from "../src/session/automationScheduler.js";
import { IZCodeTaskService } from "../src/session/zcodeTaskService.js";
import type { TaskIndexRepo } from "../src/session/taskIndexRepo.js";
import type { IZCodeAgentService, ZCodeAgentServiceEvent } from "../src/zcode-agent/zcodeAgent.js";
import type { ZCodeTaskIndexSyncer } from "../src/zcode-agent/zcodeTaskIndexSyncer.js";
import { createZCodeTaskServiceAdapter } from "../src/zcode-agent/zcodeTaskServiceAdapter.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture(
  warm: boolean,
  clientMode: "desktop-continuous" | "web-remote-replayable",
  refresh = true,
  nextRunAt = Date.now() + 3600000,
) {
  const directory = await mkdtemp(join(tmpdir(), "automation-refresh-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "tasks-index.sqlite");
  const repo = new AutomationRepo(databasePath);
  cleanups.push(() => repo.close());
  const selection = { providerId: "test", modelId: "test", options: { reasoningLevel: "high" } };
  const taskId = "session_automation_refresh";
  const snapshot: ZCodeSessionStateSnapshot = {
    protocol: { name: "ZCode Protocol", version: 1 },
    session: {
      sessionId: taskId,
      workspace: { workspacePath: directory, workspaceKey: directory },
      sessionKind: "interactive",
      title: "Existing task",
      mode: "build",
      status: "idle",
      model: selection,
      createdAt: 10,
      updatedAt: 20,
    },
    settings: {
      model: {
        current: selection,
        available: [{ ref: selection, label: "Test", contextWindow: 128000 }],
        lastUsed: selection,
      },
      thoughtLevel: {
        enabled: true,
        current: "high",
        available: [{ value: "high", label: "High" }],
      },
      mode: { current: "build" },
    },
    projection: {
      sessionId: taskId,
      status: "idle",
      mode: "build",
      turnCount: 0,
      totalTokenCount: 0,
      contextUsed: 0,
      contextWindow: 128000,
      pendingPermissions: [],
      activeToolCalls: [],
      backgroundJobs: [],
    },
    runtime: { eventSeq: 0, stateRevision: 1, pendingRequestIds: [] },
    messages: [],
  };
  let meta: ZCodeTaskMeta = {
    taskId,
    workspacePath: directory,
    title: "Existing task",
    provider: "glm",
    status: "idle",
    createdAt: 10,
    updatedAt: 20,
    model: "test/test",
    thoughtLevel: "high",
  };
  let resident = warm;
  let mcpPending = false;
  let genuinelyBusy = false;
  const events = new Emitter<ZCodeAgentServiceEvent>();
  // RPC port reproduces the resident owner's busy contract without contacting a model/MCP.
  const resume = vi.fn<IZCodeAgentService["resumeSession"]>(async (params) => {
    if (params.refreshConfiguration && resident && (mcpPending || genuinelyBusy)) {
      throw new Error("Session configuration refresh busy");
    }
    if (!resident || params.refreshConfiguration) {
      resident = true;
      mcpPending = true;
    }
    return snapshot;
  });
  const send = vi.fn<IZCodeAgentService["sendPrompt"]>(async () => snapshot);
  const create = vi.fn<IZCodeAgentService["createSession"]>(async ({ sessionId }) => {
    if (sessionId) {
      snapshot.session.sessionId = sessionId;
      snapshot.projection.sessionId = sessionId;
    }
    return snapshot;
  });
  const command = vi.fn<IZCodeAgentService["sendConversationCommandV4"]>(async (params) => ({
    commandId: params.envelope.commandId,
    status: "accepted",
    revisionAtDecision: 1,
  }));
  const agent = {
    createSession: create,
    resumeSession: resume,
    sendPrompt: send,
    sendConversationCommandV4: command,
    onDynamicSessionEvent: () => events.event,
    disposeAll: vi.fn(),
  } as unknown as IZCodeAgentService;
  const index = {
    close: vi.fn(),
    getTaskMeta: async () => meta,
    updateTaskPresentation: async (params: { presentation: Partial<ZCodeTaskMeta> }) => {
      meta = { ...meta, ...params.presentation };
      return meta;
    },
  } as unknown as TaskIndexRepo;
  const syncer = {
    emitWorkspaceTaskListChanged: vi.fn(),
    getWorkspaceEmitter: () => new Emitter(),
    ensureSessionSubscription: vi.fn(),
    syncSnapshotAndBroadcast: async (state: ZCodeSessionStateSnapshot) => {
      meta = { ...meta, taskId: state.session.sessionId };
      return meta;
    },
    onWorkspaceTaskListChanged: () => new Emitter().event,
    onSessionTerminalEvent: () => ({ dispose: vi.fn() }),
    onSessionReadyEvent: () => ({ dispose: vi.fn() }),
    disposeAll: vi.fn(),
  } as unknown as ZCodeTaskIndexSyncer;
  const service = createZCodeTaskServiceAdapter({
    zcodeAgentService: agent,
    taskIndexRepo: index,
    taskIndexSyncer: syncer,
  });
  cleanups.push(() => service.disposeAll());
  const services = new ServiceCollection()
    .register(IZCodeTaskService, service)
    .register(IModelSelectionService, {
      getView: async () => ({ effectiveSelection: selection, preferredSelection: selection }),
    } as unknown as IModelSelectionService);
  const automation = await repo.create(
    {
      title: "Synthetic refresh regression",
      cronExpr: "0 9 * * *",
      prompt: "Reply CHECK_OK only",
      recurring: true,
      workspacePath: directory,
      modelSelection: selection,
    },
    { nextRunAt },
  );
  const dispatcher = createAutomationDispatcher({
    repo,
    resolveServices: () => services,
    clientMode,
    logWarn: vi.fn(),
    beforeAutomationInput: async () => (refresh ? { refreshConfiguration: true } : undefined),
  });
  cleanups.push(() => dispatcher.dispose());
  async function claimUnbound(trigger: "manual" | "schedule"): Promise<AutomationDispatchRequest> {
    if (trigger === "manual") {
      const claim = await repo.runNow(automation.automationId, { now: Date.now() });
      if (!claim) throw new Error("Manual claim failed");
      return { ...claim.automation, runId: claim.run.runId };
    }
    const requests: AutomationDispatchRequest[] = [];
    const scheduler = startAutomationScheduler({
      databasePath,
      offPeakEnabled: false,
      postMessage(message) {
        if (message.type === "cron-dispatch-request") requests.push(message);
      },
    });
    cleanups.push(() => scheduler.dispose());
    await scheduler.ready;
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    return requests[0];
  }
  async function dispatch(manual = false) {
    const now = Date.now();
    const runId = `${automation.automationId}:${manual ? "manual:" : ""}${now}`;
    await repo.upsertRunClaimed({
      runId,
      automationId: automation.automationId,
      workspaceKey: directory,
      scheduledAt: manual ? null : now,
      trigger: manual ? "manual" : "schedule",
    });
    return dispatcher.dispatch({
      automationId: automation.automationId,
      runId,
      workspacePath: directory,
      prompt: "Reply CHECK_OK only",
      modelSelection: selection,
      mode: "yolo",
      targetTaskId: taskId,
    });
  }
  return {
    create,
    resume,
    send,
    command,
    dispatch,
    claimUnbound,
    dispatcher,
    repo,
    service,
    taskId,
    directory,
    finishMcp: () => {
      mcpPending = false;
    },
    busy: () => {
      genuinelyBusy = true;
    },
  };
}

describe("automation session refresh request lifetime", () => {
  it.each(["manual", "schedule"] as const)(
    "creates and sends once with the reserved session and run IDs for an unbound %s run",
    async (trigger) => {
      const f = await fixture(false, "web-remote-replayable", false, Date.now());
      const request = await f.claimUnbound(trigger);
      expect(request.targetTaskId).toBeUndefined();
      // 新预留 ID 尚未落库，带工作区恢复必须明确返回该 ID 不存在，才能原样建会话。
      f.resume.mockImplementationOnce(async ({ sessionId }) => {
        throw new Error(`Session not found: ${sessionId}`);
      });
      const result = await f.dispatcher.dispatch(request);
      const run = await f.repo.getRun(request.runId);
      expect(run).toMatchObject({ trigger, sessionId: expect.stringMatching(/^session_/) });
      const sessionId = run!.sessionId;
      const target = { workspacePath: f.directory, sessionId };
      expect(f.resume).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(target));
      expect(f.create).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ ...target, persistence: "deferred" }),
      );
      expect(result).toEqual({ taskId: sessionId, sessionId });
      expect(f.command.mock.calls.map(([params]) => params)).toMatchObject([
        {
          workspacePath: f.directory,
          envelope: { type: "sendText", sessionId, commandId: request.runId },
        },
      ]);
    },
  );

  it("does not create or send for an unbound run when workspace ownership is rejected", async () => {
    const f = await fixture(false, "web-remote-replayable", false);
    const request = await f.claimUnbound("manual");
    f.resume.mockRejectedValueOnce(new Error("project.session-lineage-invalid"));
    await expect(f.dispatcher.dispatch(request)).rejects.toThrow("project.session-lineage-invalid");
    expect(f.create).not.toHaveBeenCalled();
    expect(f.command).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });

  it.each(["desktop-continuous", "web-remote-replayable"] as const)(
    "restores a reserved hot session instead of creating another on %s",
    async (mode) => {
      const f = await fixture(true, mode, false);
      expect(
        await f.service.createTask({
          sessionId: f.taskId,
          workspacePath: f.directory,
          model: "test/test",
          thoughtLevel: "high",
        }),
      ).toMatchObject({ taskId: f.taskId });
      expect(f.resume).toHaveBeenCalledOnce();
      expect(f.create).not.toHaveBeenCalled();
    },
  );

  it("materializes only the exact missing reserved identity and reuses it after a lost reply", async () => {
    const f = await fixture(false, "web-remote-replayable", false);
    f.resume.mockRejectedValueOnce(new Error(`Session not found: ${f.taskId}`));
    f.create.mockRejectedValueOnce(new Error("lost create reply"));
    const args = {
      sessionId: f.taskId,
      workspacePath: f.directory,
      model: "test/test",
      thoughtLevel: "high",
      automationId: "synthetic",
    };
    await expect(f.service.createTask(args)).rejects.toThrow("lost create reply");
    expect(f.create).toHaveBeenCalledWith(expect.objectContaining({ sessionId: f.taskId }));
    await expect(f.service.createTask(args)).resolves.toMatchObject({ taskId: f.taskId });
    expect(f.create).toHaveBeenCalledOnce();
  });

  it.each(["Session configuration refresh busy", "request timeout", "Session not found: other"])(
    "does not create on ambiguous resume failure: %s",
    async (reason) => {
      const f = await fixture(false, "web-remote-replayable", false);
      f.resume.mockRejectedValueOnce(new Error(reason));
      await expect(
        f.service.createTask({
          sessionId: f.taskId,
          workspacePath: f.directory,
          model: "test/test",
          thoughtLevel: "high",
        }),
      ).rejects.toThrow(reason);
      expect(f.create).not.toHaveBeenCalled();
    },
  );

  it("keeps ordinary creation off the reserved-session recovery path", async () => {
    const f = await fixture(false, "desktop-continuous", false);
    await f.service.createTask({ workspacePath: f.directory, model: "test/test" });
    expect(f.resume).not.toHaveBeenCalled();
    expect(f.create).toHaveBeenCalledOnce();
    expect(f.create.mock.calls[0][0].sessionId).toBeUndefined();
  });

  it("refreshes a recovered reserved session only for an actual external configuration change", async () => {
    const f = await fixture(false, "web-remote-replayable", false);
    await f.service.createTask({
      sessionId: f.taskId,
      workspacePath: f.directory,
      model: "test/test",
      refreshConfiguration: true,
    });
    expect(f.resume).toHaveBeenCalledWith(expect.objectContaining({ refreshConfiguration: true }));
    expect(f.create).not.toHaveBeenCalled();
  });

  it.each(["desktop-continuous", "web-remote-replayable"] as const)(
    "does not refresh ordinary automation on %s, even when resident refresh is busy",
    async (mode) => {
      const f = await fixture(true, mode, false);
      f.busy();
      await f.dispatch();
      await f.dispatch(true);
      expect(f.resume.mock.calls.every(([p]) => p.refreshConfiguration === undefined)).toBe(true);
      expect(f.command.mock.calls.filter(([p]) => p.envelope.type === "sendText")).toHaveLength(2);
    },
  );
  it.each([
    [false, "desktop-continuous"],
    [true, "desktop-continuous"],
    [false, "web-remote-replayable"],
    [true, "web-remote-replayable"],
  ] as const)(
    "dispatches warm=%s on %s while MCP startup is still pending",
    async (warm, clientMode) => {
      const f = await fixture(warm, clientMode);
      await expect(f.dispatch()).resolves.toEqual({ taskId: f.taskId, sessionId: f.taskId });
      expect(f.resume.mock.calls.map(([p]) => p.refreshConfiguration)).toEqual([true, undefined]);
      expect(f.command.mock.calls.map(([p]) => p.envelope.type)).toEqual([
        "switchModelConfig",
        "switchModelConfig",
        "switchCollaborationMode",
        "sendText",
      ]);
      f.finishMcp();
      await f.dispatch(true);
      expect(f.resume.mock.calls.map(([p]) => p.refreshConfiguration)).toEqual([
        true,
        undefined,
        true,
        undefined,
      ]);
    },
  );

  it("keeps real busy refusal before model configuration and input", async () => {
    const f = await fixture(true, "web-remote-replayable");
    f.busy();
    await expect(f.dispatch()).rejects.toThrow();
    expect(f.command).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });
});
