import type { SupportedLocale } from "@zcode/contracts";

import { type Logger } from "@zcode/contracts";

import { isClosableSessionStore } from "./session-store.js";

import type {
  CreateSessionFacadeDeps,
  SessionFacade,
  SessionResourceCloseInput,
} from "./session-facade-contract.js";

export function createSessionCloseFacade(
  sessionState: {
    closePromise: Promise<void> | undefined;
    currentLocale: SupportedLocale;
    appProvidedToolNames: string[];
  },
  deps: CreateSessionFacadeDeps,
): Pick<SessionFacade, "close"> {
  return {
    close: async () => {
      // close 的结果必须代表真实完成；调用方等待超时不能让生命周期永久误判 faulted。
      // 先登记 Promise 再执行 shutdown 回调，保证同步重入也只关闭一次。
      sessionState.closePromise ??= Promise.resolve().then(async () => {
        // 关闭入口先阻止新调度并取消在飞 Memory Extraction，再等待取消链路收口。
        const errors: unknown[] = [];
        deps.runtime.beginShutdown();
        const owners: Array<[string, (() => Promise<void>) | undefined]> = [
          ["runtime_work", () => deps.runtime.closeOwnedWork()],
          ["dynamic_workflow", deps.closeDynamicWorkflowRuns],
          ["script_workflow", deps.closeScriptWorkflowRuns],
        ];
        // 所属工作实际收口后才释放依赖资源；进程退出预算由外层进程 owner 负责。
        const closed = await closeNamedResources(owners, deps.logger);
        for (const result of closed) if (result.status === "rejected") errors.push(result.reason);
        const closableSessionStore =
          deps.ownsSessionStore && isClosableSessionStore(deps.sessionStore)
            ? deps.sessionStore
            : undefined;
        try {
          await closeSessionResources({
            beginShutdown: () => deps.runtime.beginShutdown(),
            closeBrowserSession: () => deps.runtime.closeBrowserSession(),
            closeExecution:
              deps.ownsExecutionPort && deps.executionPort.close
                ? () => deps.executionPort.close?.()
                : undefined,
            closeMcp: deps.ownsMcpPort && deps.mcpPort ? () => deps.mcpPort?.close() : undefined,
            closeNodeReplBrowserBroker: deps.closeNodeReplBrowserBroker,
            closeSkillCatalog: deps.closeSkillCatalog,
            closeSessionStore: closableSessionStore
              ? () => closableSessionStore.close()
              : undefined,
            logger: deps.logger,
          });
        } catch (error) {
          errors.push(error);
        }
        if (errors.length)
          throw new AggregateError(
            errors,
            `Session shutdown failed: ${errors.map((error) => (error instanceof Error ? error.message : String(error))).join("; ")}`,
          );
      });
      return await sessionState.closePromise;
    },
  } satisfies Partial<SessionFacade>;
}

export async function closeSessionResources(input: SessionResourceCloseInput): Promise<void> {
  const errors: unknown[] = [];
  try {
    // 第一拍先关闭 runtime admission；后续 execution cancel 只能收口状态，不能再唤醒模型。
    input.beginShutdown();
  } catch (error) {
    errors.push(error);
    input.logger.warn("Failed to begin runtime shutdown", {
      error: error instanceof Error ? error.message : String(error),
      event: "session.shutdown_admission.failed",
    });
  }

  const resources: Array<[name: string, close: (() => Promise<void> | void) | undefined]> = [
    ["browser_session", input.closeBrowserSession],
    ["execution", input.closeExecution],
    ["mcp", input.closeMcp],
    ["node_repl_browser_broker", input.closeNodeReplBrowserBroker],
    ["skill_catalog", input.closeSkillCatalog],
  ];

  // 独立资源并行释放；外部超时不能让仍在收尾的借用者碰到已关闭的 store。
  const completion = (async () => {
    const results = await closeNamedResources(resources, input.logger);
    for (const result of results) if (result.status === "rejected") errors.push(result.reason);
    try {
      input.closeSessionStore?.();
    } catch (error) {
      errors.push(error);
    }
    if (errors.length)
      throw new AggregateError(
        errors,
        `Session resources could not be safely released: ${errors.map((error) => (error instanceof Error ? error.message : String(error))).join("; ")}`,
      );
  })();
  return completion;
}

/** 慢关闭只提供诊断；不能用超时结果替代资源的真实完成。 */
async function closeNamedResources(
  resources: Array<[string, (() => Promise<void> | void) | undefined]>,
  logger: Logger,
): Promise<PromiseSettledResult<void>[]> {
  const pending = new Set(resources.filter(([, close]) => close).map(([name]) => name));
  const slow = setTimeout(() => {
    if (pending.size)
      logger.warn("Session resources are still closing", {
        event: "session.resource_close.slow",
        pendingResources: [...pending],
        elapsedMs: 30_000,
      });
  }, 30_000);
  slow.unref();
  try {
    return await Promise.allSettled(
      resources.flatMap(([name, close]) =>
        close
          ? [
              Promise.resolve()
                .then(close)
                .catch((cause: unknown) => {
                  logger.warn("Session resource close failed", {
                    event: "session.resource_close.failed",
                    resource: name,
                    error: cause instanceof Error ? cause.message : String(cause),
                  });
                  throw new Error(
                    `${name}: ${cause instanceof Error ? cause.message : String(cause)}`,
                    { cause },
                  );
                })
                .finally(() => pending.delete(name)),
            ]
          : [],
      ),
    );
  } finally {
    clearTimeout(slow);
  }
}
