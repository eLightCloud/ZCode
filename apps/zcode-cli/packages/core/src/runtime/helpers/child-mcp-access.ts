import type { McpPort } from "@zcode/contracts";
import type { McpSession } from "../../mcp/runtime/session.js";
import { createBorrowedSubagentMcpAccess } from "../../subagent/borrowed-mcp-port.js";

/** child 创建时等待范围内仍在连接的 server 的上限。 */
const MCP_CHILD_SERVER_WAIT_MS = 30_000;

/** A child borrows only the live, connected portion of the parent session. */
export async function borrowChildMcpAccess(
  port: McpPort | undefined,
  session: McpSession | undefined,
  scopedServerNames?: readonly string[],
  deniedServerNames?: ReadonlySet<string>,
  options: { waitFor?: readonly string[] } = {},
) {
  const waitFor = options.waitFor ?? scopedServerNames;
  if (port && waitFor?.length) {
    const snapshot = port.getToolSnapshot();
    await Promise.all(
      waitFor
        .filter((name) => snapshot[name]?.status.status === "connecting")
        .map((name) => port.waitForServer?.(name, { timeoutMs: MCP_CHILD_SERVER_WAIT_MS })),
    );
  }
  const view = session?.read();
  if (!port || !view || view.configuration.enabled === false)
    return {
      config: { enabled: false },
      deps: { mcpPort: undefined },
      snapshot: undefined,
      parentSnapshot: undefined,
    };
  const parentSnapshot = {
    statuses: Object.fromEntries(
      Object.entries(view.servers).map(([name, row]) => [name, row.status]),
    ),
    tools: view.tools.filter((tool) => !tool.catalogOnly),
  };
  const borrowed = createBorrowedSubagentMcpAccess(
    port,
    parentSnapshot,
    scopedServerNames,
    deniedServerNames,
  );
  return {
    config: {
      ...view.configuration,
      // 未提供配置表示借用外部端口；转成空 map 会误撤销其已有目录。
      servers:
        view.configuration.servers === undefined
          ? undefined
          : Object.fromEntries(
              Object.entries(view.configuration.servers).filter(
                ([name]) => borrowed.snapshot.statuses[name]?.status === "connected",
              ),
            ),
    },
    // 借用端口自带标记，child runtime 据此跳过配置订阅与连接生命周期。
    deps: { mcpPort: borrowed.port },
    snapshot: borrowed.snapshot,
    parentSnapshot,
  };
}
