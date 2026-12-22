/**
 * cli-runtime 模块清单（architecture-governance managed 模块）。
 * 层：app。修改 requires 时同步更新 architecture-policy.yaml（检查器会校验两者一致）。
 */
export const cliRuntimeModule = {
  id: "cli-runtime",
  requires: [
    "cli-agent-history",
    "cli-hooks",
    "cli-permission",
    "cli-tool-runtime",
    "gen-ui-service",
    "mcp-apps-protocol",
    "shared",
    "zcode-cli",
    "cli-session-control-tools",
    "cli-session-fork-commit",
    "context-composition",
    "conversation-quote-context",
    "gen-ui-protocol",
    "mcp-runtime",
    "provider-tool-rounds",
    "remote-input-prediction",
    "session-features",
    "skill-live-catalog",
    "tool-discovery",
  ],
  provides: ["cli-runtime"],
  publicEntrypoints: ["../runtime.ts", "contract.ts"],
} as const;
