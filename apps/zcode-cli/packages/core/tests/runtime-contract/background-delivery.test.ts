import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createRootTraceContext,
  createSessionId,
  createTurnId,
  SessionEventType,
  type QueryId,
} from "@zcode/contracts";
import { expect, it, vi } from "vitest";
import { InMemoryRuntimeTaskRegistry } from "../../src/runtime-task/registry.js";
import type { AgentRuntimeInternal } from "../../src/runtime/internal.js";
import { createTestAgentRuntime } from "../test-agent-runtime.js";
import { createTestSessionEventStore } from "../test-event-store.js";
import { createTestModelFactory } from "../test-runtime-model.js";

const source = "automation-synthetic:schedule:1";

function fixture(agent?: {
  outputRootDir: string;
  release: Promise<void>;
  alwaysBackground: boolean;
}) {
  const sessionId = createSessionId();
  const registry = new InMemoryRuntimeTaskRegistry();
  const eventStore = createTestSessionEventStore();
  const published: (string | undefined)[] = [];
  const actions: (() => void | Promise<void>)[] = [];
  let deliver = false;
  let launchAgent = agent !== undefined;
  const runtime = createTestAgentRuntime(
    sessionId,
    {
      modelStreaming: "off",
      mode: "yolo",
      ...(agent
        ? {
            workingDirectory: agent.outputRootDir,
            subagents: {
              outputRootDir: agent.outputRootDir,
              alwaysBackground: agent.alwaysBackground,
            },
          }
        : {}),
    },
    {
      runtimeTaskRegistry: registry,
      eventStore,
      modelFactory: createTestModelFactory({
        async generateText(request) {
          if (agent && !(request.tools ?? []).some((tool) => tool.name === "Agent")) {
            await agent.release;
            return { text: "child complete", finishReason: "stop", usage: {} };
          }
          if (launchAgent) {
            launchAgent = false;
            return {
              text: "",
              finishReason: "tool-calls",
              usage: {},
              toolCalls: [
                {
                  id: "launch-agent",
                  name: "Agent",
                  input: {
                    subagent_type: "Explore",
                    description: "Explore workspace",
                    prompt: "Report progress",
                    run_in_background: true,
                  },
                },
              ],
            };
          }
          await actions.shift()?.();
          if (!deliver) return { text: "done", finishReason: "stop", usage: {} };
          deliver = false;
          return {
            text: "",
            finishReason: "tool-calls",
            usage: {},
            toolCalls: [
              {
                id: randomUUID(),
                name: "DeliverFiles",
                input: { files: [{ path: "first.html" }, { path: "second.html" }] },
              },
            ],
          };
        },
      }),
      deliverableStore: {
        async publish(input) {
          published.push(input.producerContextRef);
          return {
            kind: "file",
            purpose: "final",
            id: randomUUID(),
            version: 1,
            sequence: published.length,
            workspaceKey: input.workspaceKey,
            sessionId,
            requestKey: input.requestKey,
            name: input.sourcePath,
            size: 0,
            sha256: "0".repeat(64),
            createdAt: new Date().toISOString(),
          };
        },
        list: async () => ({ entries: [], cursor: 0 }),
        read: async () => new Uint8Array(),
        close() {},
      },
    },
  );
  function launch(taskId: string, stale = false, parentSessionId = sessionId) {
    registry.register({
      taskId,
      agentId: taskId,
      agentType: "general-purpose",
      description: "background work",
      isBackgrounded: true,
      parentSessionId,
      parentToolCallId: randomUUID(),
      startedAt: new Date(),
      status: "running",
      type: "local_agent",
      turnId: stale ? createTurnId() : runtime.getActiveTurnInfo()?.turnId,
    });
    registry.update(taskId, (task) => ({ ...task, status: "completed" }));
  }
  function notify(taskId: string) {
    (runtime as unknown as AgentRuntimeInternal).enqueueBackgroundTaskNotification({
      taskId,
      originMeta: { backgroundSource: "subagent", title: "completed", workId: taskId },
      text: "<task-notification>completed</task-notification>",
      // 即使遥测声称来自原始任务，也不能据此给缺来源的通知补权。
      traceContext: createRootTraceContext({ queryId: source as QueryId }),
    });
  }
  async function idle() {
    await vi.waitFor(() => expect(runtime.hasActiveOrQueuedTurnWork()).toBe(false));
  }
  async function wake(...ids: string[]) {
    expect(
      runtime.acquireForegroundPromotionLease({
        leaseId: "batch",
        mode: "idle-only",
        promotedInputId: "reserved",
      }).kind,
    ).toBe("acquired");
    for (const id of ids) notify(id);
    runtime.releaseForegroundPromotionLease("batch");
    await idle();
  }
  function publish() {
    deliver = true;
  }
  return {
    runtime,
    eventStore,
    sessionId,
    registry,
    published,
    actions,
    launch,
    notify,
    wake,
    publish,
    idle,
  };
}

it.each([true, false])(
  "delivers both files after a real Agent completion (alwaysBackground=%s)",
  async (alwaysBackground) => {
    const outputRootDir = await mkdtemp(join(tmpdir(), "producer-agent-"));
    const gate = Promise.withResolvers<void>();
    const f = fixture({ outputRootDir, alwaysBackground, release: gate.promise });
    try {
      await f.runtime.executeTurn("start a background agent", undefined, {
        inputId: source,
        automationId: "automation-synthetic",
      });
      await f.idle();
      expect(f.runtime.hasRunningBackgroundTasks()).toBe(true);
      f.actions.push(f.publish);
      gate.resolve();
      await vi.waitFor(() => expect(f.published).toHaveLength(2), { timeout: 5000 });
      await f.idle();
      expect(f.published).toEqual([source, source]);
      const starts = (await f.eventStore.getEvents(f.sessionId)).filter(
        (e) => e.type === SessionEventType.TurnStarted,
      );
      expect(starts).toHaveLength(2);
      const tasks = Object.values(f.registry.all());
      expect(tasks).toHaveLength(1);
      expect(tasks[0]?.turnId).toBe(starts[0]?.turnId);
      expect(JSON.stringify(tasks[0])).not.toContain("producerContextRef");
      expect(starts[1]?.payload).toMatchObject({
        inputSource: "background_task",
        backgroundSource: "subagent",
        originMeta: { workId: tasks[0]?.taskId },
      });
      expect(starts[1]?.payload).not.toMatchObject({ inputId: source });
    } finally {
      gate.resolve();
      await f.runtime.close();
      await rm(outputRootDir, { recursive: true, force: true });
    }
  },
);

it("preserves the initiating input across successive subagent wakes and isolates later human turns", async () => {
  const f = fixture();
  try {
    f.actions.push(() => f.launch("first"));
    await f.runtime.executeTurn("start", undefined, { inputId: source });
    await f.runtime.executeTurn("other command", undefined, { inputId: "human" });
    await f.idle();
    f.actions.push(() => {
      f.launch("second");
      f.launch("third");
    });
    await f.wake("first");
    f.actions.push(f.publish);
    await f.wake("second", "third");
    expect(f.published).toEqual([source, source]);
    const wakes = (await f.eventStore.getEvents(f.sessionId))
      .filter((e) => e.type === SessionEventType.TurnStarted)
      .map((e) => e.payload as { inputSource?: string; inputId?: string })
      .filter((e) => e.inputSource === "background_task");
    expect(wakes).toHaveLength(2);
    expect(new Set(wakes.map((e) => e.inputId)).size).toBe(2);
    for (const wake of wakes) expect(wake.inputId).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-7/);
    f.actions.push(f.publish);
    await f.runtime.executeTurn("new delivery", undefined, { inputId: "next-human" });
    expect(f.published.slice(2)).toEqual(["next-human", "next-human"]);
  } finally {
    await f.runtime.close();
  }
});

it.each(["same", "other", "guide"])(
  "rechecks inherited delivery on an inline %s input",
  async (kind) => {
    const f = fixture();
    try {
      f.actions.push(() => {
        f.launch("first");
        f.launch("same");
      });
      await f.runtime.executeTurn("start", undefined, { inputId: source });
      f.actions.push(() => f.launch("other"));
      await f.runtime.executeTurn("other", undefined, { inputId: "other" });
      await f.idle();
      f.actions.push(async () => {
        f.publish();
        if (kind === "guide") {
          await f.runtime.steerTurn({
            expectedTurnId: f.runtime.getActiveTurnInfo()?.turnId,
            input: "human guide",
            inputId: "guide",
            delivery: "guide",
          });
        } else {
          f.notify(kind);
        }
      }, f.publish);
      await f.wake("first");
      const after = kind === "same" ? source : undefined;
      expect(f.published).toEqual([source, source, after, after]);
    } finally {
      await f.runtime.close();
    }
  },
);

it("rejects mixed, missing, stale, re-registered and cross-session origins", async () => {
  const f = fixture();
  try {
    f.actions.push(() => {
      f.launch("a");
      f.launch("stale", true);
      f.launch("foreign", false, createSessionId());
      f.launch("reused");
    });
    await f.runtime.executeTurn("start", undefined, { inputId: source });
    f.actions.push(() => f.launch("b"));
    await f.runtime.executeTurn("other", undefined, { inputId: "other" });
    await f.idle();
    const previous = f.registry.get("reused");
    if (!previous) throw new Error("missing registered task");
    f.registry.register(previous);
    const batches = [["a", "b"], ["a", "missing"], ["stale"], ["missing"], ["foreign"], ["reused"]];
    for (const ids of batches) {
      f.actions.push(f.publish);
      await f.wake(...ids);
    }
    expect(f.published).toEqual(Array(batches.length * 2).fill(undefined));
  } finally {
    await f.runtime.close();
  }
});
