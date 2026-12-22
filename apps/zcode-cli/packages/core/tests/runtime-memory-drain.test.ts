import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentRuntime } from "../src/runtime/agent-runtime.js";

afterEach(() => vi.useRealTimers());

describe("runtime Memory Extraction drain", () => {
  it("waits past the normal deadline when an explicit null disables the drain timeout", async () => {
    vi.useFakeTimers();
    const completion = Promise.withResolvers<void>();
    let finished = false;
    const draining = AgentRuntime.prototype.drainMemoryExtractions
      .call({ memoryExtractionScheduler: { drain: () => completion.promise } } as never, null)
      .then(() => {
        finished = true;
      });

    await vi.advanceTimersByTimeAsync(120_000);
    expect(finished).toBe(false);
    completion.resolve();
    await draining;
    expect(finished).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects at the default deadline without reporting unfinished extraction as drained", async () => {
    vi.useFakeTimers();
    let settled = false;
    const draining = AgentRuntime.prototype.drainMemoryExtractions
      .call({ memoryExtractionScheduler: { drain: () => new Promise<void>(() => {}) } } as never)
      .finally(() => {
        settled = true;
      });
    const rejected = expect(draining).rejects.toThrow(/^Memory extraction drain timed out$/);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await rejected;
    expect(settled).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("returns immediately when there is no scheduled work", async () => {
    await expect(
      AgentRuntime.prototype.drainMemoryExtractions.call({} as never, null),
    ).resolves.toBeUndefined();
  });

  it.each([
    [{ enabled: true, cliStorageRoot: "/storage", use: true }, true],
    [{ enabled: false, cliStorageRoot: "/storage", use: true }, false],
    [{ enabled: true, cliStorageRoot: "/storage", use: false }, false],
  ] as const)("reports effective Memory enablement for preflight", (memory, expected) => {
    expect(
      AgentRuntime.prototype.isProjectMemoryEnabled.call({
        config: { memory },
        workspaceRoot: "/workspace",
      } as never),
    ).toBe(expected);
  });
});
