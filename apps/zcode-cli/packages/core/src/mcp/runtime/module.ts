export const mcpRuntimeModule = {
  id: "mcp-runtime",
  requires: [
    "zcode-cli",
    "shared",
    "plugin-discovery",
    "live-config-watch",
    "plugin-host-queries",
    "cli-adapters",
    "cli-app-assembly",
    "cli-plugin-management",
    "cli-tool-runtime",
  ],
  provides: ["mcp-runtime"],
  publicEntrypoints: ["contract.ts", "session.ts"],
} as const;
