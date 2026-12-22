import type { SignedUpdateConfig } from "./contract.js";

export function exampleConfiguration(publicKey: string): SignedUpdateConfig {
  return {
    product: "example",
    origin: "https://example.invalid",
    path: "/releases/electron",
    publicKeys: { primary: publicKey },
  };
}
