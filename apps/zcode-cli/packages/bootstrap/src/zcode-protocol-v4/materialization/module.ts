export const conversationMaterializationModule = {
  id: "cli-conversation-materialization",
  requires: ["shared", "zcode-cli", "cli-protocol-host"],
  provides: ["cli-conversation-materialization"],
  publicEntrypoints: ["index.ts", "contract.ts"],
} as const;
