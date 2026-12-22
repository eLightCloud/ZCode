import { createNodeReplBrowserBroker } from "./node-repl-browser-broker.js";
import type { NodeReplBrowserBroker } from "./browser-broker-port.js";
import type { Logger } from "@zcode/contracts";
import type { ZCodeAppOptions } from "./app-option-types.js";

/** The MCP source acquires the broker lazily. Only an app-owned broker is closed here. */
export function configureAppBrowserResources(
  options: ZCodeAppOptions,
  enabled: boolean,
  logger: Logger,
) {
  let owned: NodeReplBrowserBroker | undefined;
  return {
    get() {
      if (!enabled || !options.browserControlPort) return undefined;
      return (
        options.nodeReplBrowserBroker ??
        (owned ??= createNodeReplBrowserBroker({
          browserControlPort: options.browserControlPort,
          logger,
          platform: options.platform,
        }))
      );
    },
    async close() {
      await owned?.close();
    },
  };
}
