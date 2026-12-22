export const agentPluginDiscoveryModule = {
  id: "agent-plugin-discovery",
  requires: [
    "shared",
    "zcode-cli",
    "plugin-install-interaction",
    "cli-adapters",
    "cli-app-assembly",
    "cli-plugin-management",
    "cli-tool-runtime",
    "cli-protocol-host",
    "cli-execution-contracts",
  ],
  provides: ["agent-plugin-discovery"],
  publicEntrypoints: ["contract.ts", "subscription.ts"],
} as const;
