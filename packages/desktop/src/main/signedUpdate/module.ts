export const signedUpdateModule = {
  id: "desktop-signed-update",
  requires: [],
  provides: ["signed-update"],
  publicEntrypoints: ["index.ts", "contract.ts"],
} as const;
