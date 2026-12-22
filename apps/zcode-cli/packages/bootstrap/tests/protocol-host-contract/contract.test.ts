import { sessionDataProtocolHost } from "../../src/zcode-protocol/session-residency-contract.js";
import { expect, it } from "vitest";
import { zcodeProtocolErrorCodes } from "@zcode/shared";
import {
  parseParams,
  ProtocolRequestError,
  requireSession,
} from "../../src/zcode-protocol/contract.js";

it("reports invalid protocol parameters using the established error code", () => {
  try {
    parseParams(
      {
        parse() {
          throw new Error("owned invalid fixture");
        },
      },
      {},
    );
    throw new Error("expected rejection");
  } catch (error) {
    expect(error).toBeInstanceOf(ProtocolRequestError);
    expect((error as ProtocolRequestError).code).toBe(-32602);
  }
});
it("keeps a missing runtime unavailable without inventing or creating a session", () => {
  const sessions = new Map<string, { owner: string }>();
  try {
    requireSession({ sessions, deps: {} }, "owned-missing-runtime");
    throw new Error("expected unavailable");
  } catch (error) {
    expect(error).toBeInstanceOf(ProtocolRequestError);
    expect((error as ProtocolRequestError).code).toBe(zcodeProtocolErrorCodes.sessionUnavailable);
  }
  expect(sessions.size).toBe(0);
});

it("checks live admission, queued commands and cold sessions without publishing deletion", async () => {
  const sessions = new Map([["active", {
    app: { runtime: { hasResidencyBlockingWork: () => false } },
  }]]);
  const creating = new Set(["creating"]);
  const requests = new Map([["reading", 1]]);
  const forgotten: string[] = [];
  let queued = true;
  const host = sessionDataProtocolHost({
    deps: {},
    sessions,
    sessionCreationIds: creating,
    sessionRequestCounts: requests,
    v4Interactions: { hasPendingForSession: () => false },
    v4Gateway: {
      hasResidencyBlockingCommands: () => queued,
      hasConversationSubscribers: () => false,
      forgetIndexedSession: (id: string) => forgotten.push(id),
    },
  } as unknown as Parameters<typeof sessionDataProtocolHost>[0]);

  expect(host.pending("creating")).toBe(true);
  expect(host.pending("reading")).toBe(true);
  creating.clear();
  requests.clear();
  expect(host.pending("creating")).toBe(false);
  expect(host.pending("reading")).toBe(false);
  expect(host.loaded("active")).toBe(true);
  expect(host.residency("active")).toBe("busy");
  queued = false;
  expect(host.residency("active")).toBe("idle");
  expect(host.residency("cold")).toBeNull();
  await host.release("cold");
  expect(forgotten).toEqual([]);
  host.forgetIndexed("cold");
  expect(forgotten).toEqual(["cold"]);
});
