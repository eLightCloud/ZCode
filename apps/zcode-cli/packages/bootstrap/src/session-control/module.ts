export const appSessionControlClientModule = {
  id: "cli-session-control-bootstrap",
  layer: "adapters",
  requires: [
    "session-control",
    "app-control-protocol",
    "shared",
    "zcode-cli",
    "cli-session-control-tools",
    "cli-protocol-host",
  ],
  publicEntrypoints: ["contract.ts", "index.ts"],
} as const;
