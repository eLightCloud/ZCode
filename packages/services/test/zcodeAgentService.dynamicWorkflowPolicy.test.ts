import { expect, it, vi } from "vitest";
import { zcodeProtocolMethods, createDynamicWorkflowClientConfig } from "@zcode/shared";
import { offPeakSelectionView } from "./fixtures/offPeakSelection.js";

const WORKSPACE_PATH = "/workspace/app";

class MockProcessManagerBase {
  isSharedRuntime() {
    return false;
  }
  onRuntimeLifecycle() {
    return { dispose() {} };
  }
  onRuntimeRestarted() {
    return { dispose() {} };
  }
  markReady() {}
}

function sessionSnapshot(sessionId: string) {
  return {
    session: { sessionId, traceId: undefined },
    messages: [],
    settings: { model: { current: undefined } },
  };
}

async function setup() {
  const request = vi.fn(async (method: string, _requestParams?: unknown) => {
    if (method === zcodeProtocolMethods.runtimeCapabilities) return {};
    if (method === zcodeProtocolMethods.sessionResume) {
      return sessionSnapshot("session-resumed");
    }
    throw new Error(`Unexpected method ${method}`);
  });
  const getClient = vi.fn(async () => ({
    request,
    transportKind: "stdio" as const,
    onNotification: () => ({ dispose() {} }),
    onRequest: () => ({ dispose() {} }),
    onClose: () => ({ dispose() {} }),
  }));
  vi.resetModules();
  vi.doMock("../src/zcode-agent/zcodeAgentProcessManager.js", () => ({
    ZCodeAgentProcessManager: class extends MockProcessManagerBase {
      getClient = getClient;
      disposeAll() {}
    },
  }));
  const { createZCodeAgentService } = await import("../src/zcode-agent/zcodeAgentService.js");
  const service = createZCodeAgentService({
    modelSelectionReadinessSource: { getView: async () => offPeakSelectionView() },
    resolveDynamicWorkflowClientConfig: async () =>
      createDynamicWorkflowClientConfig("disabled", "default"),
  });
  return { service, request };
}

function paramsOf(request: ReturnType<typeof vi.fn>, method: string) {
  return request.mock.calls.filter(([called]) => called === method).map(([, value]) => value);
}

it("显式配置刷新透传到恢复协议，普通恢复不请求刷新", async () => {
  const { service, request } = await setup();
  try {
    await service.resumeSession({ workspacePath: WORKSPACE_PATH, sessionId: "s-ordinary" });
    await service.resumeSession({
      workspacePath: WORKSPACE_PATH,
      sessionId: "s-refresh",
      refreshConfiguration: true,
    });
    const requests = paramsOf(request, zcodeProtocolMethods.sessionResume);
    expect(requests[0]).not.toHaveProperty("refreshConfiguration");
    expect(requests[1]).toMatchObject({ sessionId: "s-refresh", refreshConfiguration: true });
  } finally {
    service.disposeAll();
  }
});
