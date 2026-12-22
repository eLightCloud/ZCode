import { describe, expect, it, vi } from "vitest";
import {
  createOfficialCommandEndpoint,
  OFFICIAL_COMMAND_ROUTES,
  withOfficialCommandEnv,
  type CliOfficialCommandEndpointContract,
} from "../../src/official-command-endpoint/index.js";
import { cliOfficialCommandEndpointModule } from "../../src/official-command-endpoint/module.js";

describe("cli-official-command-endpoint contract", () => {
  it("declares its module manifest", () => {
    expect(cliOfficialCommandEndpointModule.id).toBe("cli-official-command-endpoint");
  });

  it("is implemented by the public entrypoint", () => {
    const contract: CliOfficialCommandEndpointContract = {
      createOfficialCommandEndpoint,
      withOfficialCommandEnv,
    };
    expect(typeof contract.createOfficialCommandEndpoint).toBe("function");
  });

  it("only lends identity to the Sites API", () => {
    expect(OFFICIAL_COMMAND_ROUTES).toEqual([{ prefix: "/api/v1/sites", pluginId: "zcode-site" }]);
  });

  it("does not issue an endpoint or lend identity when the bundled marketplace is rebound", async () => {
    vi.resetModules();
    vi.doMock("@zcode/contracts", async (importOriginal) => ({
      ...(await importOriginal<typeof import("@zcode/contracts")>()),
      BUNDLED_PLUGIN_MARKETPLACE_ID: "application-market",
    }));
    try {
      const { OFFICIAL_COMMAND_ROUTES, createOfficialCommandEndpoint } =
        await import("../../src/official-command-endpoint/index.js");
      expect(OFFICIAL_COMMAND_ROUTES).toEqual([]);
      const resolveHeaders = vi.fn();
      const fetch = vi.fn();
      const endpoint = createOfficialCommandEndpoint({
        resolveHeaders,
        resolveZCodeApiOrigin: () => "https://example.invalid",
        fetch,
      });
      try {
        expect(await endpoint.envForSession("owned-session", { workspacePath: "/owned" })).toEqual(
          {},
        );
        expect(resolveHeaders).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
      } finally {
        await endpoint.close();
      }
    } finally {
      vi.doUnmock("@zcode/contracts");
      vi.resetModules();
    }
  });
});
