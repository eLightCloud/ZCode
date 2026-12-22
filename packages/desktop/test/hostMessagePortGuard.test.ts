import { describe, expect, it, vi } from "vitest";
import type { IServerChannel } from "@zcode/rpc";
import type { LocalRuntimeMaintenance } from "@zcode/shared";
import { createHostUpdateReadiness } from "../src/host/hostMessagePortGuard.js";

describe("host restart admission", () => {
  it("rejects missing services and unsettled calls and allows only the same operation to release", async () => {
    const gate = createHostUpdateReadiness(() => false, vi.fn());
    const operationId = crypto.randomUUID();
    expect(await gate.check({ action: "begin", operationId })).toBe(false);
    const maintenance = vi.fn<LocalRuntimeMaintenance>(async ({ operationId: id, action }) =>
      action === "cancel"
        ? { state: "released", operationId: null }
        : { state: "held", operationId: id },
    );
    gate.configure(maintenance);
    let channel!: IServerChannel;
    gate
      .protect({
        registerChannel(_, c) {
          channel = c;
        },
      })
      .registerChannel("file", { call: vi.fn().mockResolvedValue(true), listen: vi.fn() });
    const rpc = channel.call("desktop", "save");
    expect(await gate.check({ action: "begin", operationId })).toBe(false);
    await rpc;
    const begin = gate.check({ action: "begin", operationId });
    await expect(channel.call("desktop", "save")).rejects.toThrow();
    expect(await begin).toBe(true);
    expect(await gate.check({ action: "cancel", operationId: crypto.randomUUID() })).toBe(false);
    expect(gate.reserved()).toBe(true);
    expect(await gate.check({ action: "status", operationId })).toBe(true);
    expect(await gate.check({ action: "cancel", operationId })).toBe(true);
    expect(gate.reserved()).toBe(false);
    expect(await channel.call("desktop", "save")).toBe(true);
    expect(maintenance.mock.calls.every(([input]) => input.mode === "pause")).toBe(true);
  });

  it("does not accept a late begin after cancellation and detects later scheduler work", async () => {
    let busy = false;
    const gate = createHostUpdateReadiness(() => busy, vi.fn());
    const operationId = crypto.randomUUID();
    let finish!: () => void;
    gate.configure(async ({ action }) => {
      if (action === "cancel") return { state: "released", operationId: null };
      if (action === "begin")
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
      return { state: "held", operationId };
    });
    const begin = gate.check({ action: "begin", operationId });
    await gate.check({ action: "cancel", operationId });
    finish();
    expect(await begin).toBe(false);
    expect(gate.reserved()).toBe(false);
    const next = gate.check({ action: "begin", operationId });
    busy = true;
    finish();
    expect(await next).toBe(false);
    await gate.check({ action: "cancel", operationId });
    expect(gate.reserved()).toBe(false);
  });
});

describe("host transferred MessagePort rejection cleanup", () => {
  it("schema invalid 与 attach-too-early 都立即 close transferred port", async () => {
    const modulePromise = import("../src/host/hostMessagePortGuard.js");
    await expect(modulePromise).resolves.toBeDefined();
    const { parseHostIncomingMessageEvent, rejectUnavailableAttachedServicePort } =
      await modulePromise;

    const invalidPort = { close: vi.fn() };
    const secondInvalidPort = { close: vi.fn() };
    const invalid = parseHostIncomingMessageEvent({
      data: {
        type: "attach-service-port",
        attachmentId: "attachment-1",
        clientMode: "desktop-continuous",
        forged: true,
      },
      ports: [invalidPort, secondInvalidPort],
    });
    expect(invalid.success).toBe(false);
    expect(invalidPort.close).toHaveBeenCalledOnce();
    expect(secondInvalidPort.close).toHaveBeenCalledOnce();

    const earlyPort = { close: vi.fn() };
    expect(rejectUnavailableAttachedServicePort(earlyPort, false)).toBe(true);
    expect(earlyPort.close).toHaveBeenCalledOnce();

    const readyPort = { close: vi.fn() };
    expect(rejectUnavailableAttachedServicePort(readyPort, true)).toBe(false);
    expect(readyPort.close).not.toHaveBeenCalled();
  });

  it("application-locale-changed 只接受合法界面语言", async () => {
    const { parseHostIncomingMessageEvent } = await import("../src/host/hostMessagePortGuard.js");

    const valid = parseHostIncomingMessageEvent({
      data: { type: "application-locale-changed", locale: "zh-CN" },
      ports: [],
    });
    expect(valid.success && valid.data).toEqual({
      type: "application-locale-changed",
      locale: "zh-CN",
    });
    expect(
      parseHostIncomingMessageEvent({
        data: { type: "application-locale-changed", locale: "fr-FR" },
        ports: [],
      }).success,
    ).toBe(false);
  });
});
