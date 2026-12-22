import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { includedTopLevelPaths, resolveSeedSource } from "../src/app/bundled-plugin-source.js";
import { collectOfficialPluginSourceFiles } from "../src/app/official-plugin-cache-fs.js";
import { OFFICIAL_PLUGIN_DEFINITIONS } from "../src/app/official-plugin-definitions.js";

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const creator = OFFICIAL_PLUGIN_DEFINITIONS.find((item) => item.name === "plugin-creator")!;
function source(name = creator.name, version = creator.version) {
  const root = mkdtempSync(join(tmpdir(), "application-plugin-"));
  roots.push(root);
  mkdirSync(join(root, ".zcode-plugin"));
  mkdirSync(join(root, "skills", "plugin-creator"), { recursive: true });
  writeFileSync(join(root, ".zcode-plugin/plugin.json"), JSON.stringify({ name, version }));
  writeFileSync(
    join(root, "skills/plugin-creator/SKILL.md"),
    "synthetic application-owned creator",
  );
  return root;
}
it("uses the application source bytes with the original trusted installation identity", async () => {
  const root = source();
  vi.stubEnv("ZCODE_APPLICATION_PLUGIN_SOURCES", JSON.stringify({ "plugin-creator": root }));
  const seed = await resolveSeedSource(new AbortController().signal);
  expect(seed?.plugins.find(({ definition }) => definition.name === creator.name)?.rootPath).toBe(
    root,
  );
  expect(
    (await collectOfficialPluginSourceFiles(root, includedTopLevelPaths)).some(
      (file) => file.path === "skills/plugin-creator/SKILL.md",
    ),
  ).toBe(true);
});
it("rejects missing, relative, malformed and mismatched explicit sources without upstream fallback", async () => {
  for (const value of [
    "[]",
    "null",
    "bad json",
    JSON.stringify({ "plugin-creator": "relative" }),
    JSON.stringify({ "plugin-creator": join(source(), "absent") }),
    JSON.stringify({ "plugin-creator": source("impostor") }),
    JSON.stringify({ "plugin-creator": source(creator.name, "999.0.0") }),
  ]) {
    vi.stubEnv("ZCODE_APPLICATION_PLUGIN_SOURCES", value);
    await expect(resolveSeedSource(new AbortController().signal)).rejects.toThrow();
  }
});

it("excludes official cloud publishing from application seeds and defaults", async () => {
  vi.resetModules();
  vi.doMock("@zcode/contracts", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@zcode/contracts")>()),
    BUNDLED_PLUGIN_MARKETPLACE_ID: "application-market",
  }));
  try {
    const { OFFICIAL_PLUGIN_DEFINITIONS, DEFAULT_ENABLED_OFFICIAL_PLUGIN_IDS } =
      await import("../src/app/official-plugin-definitions.js");
    expect(OFFICIAL_PLUGIN_DEFINITIONS.map(({ name }) => name)).not.toContain("zcode-site");
    expect(DEFAULT_ENABLED_OFFICIAL_PLUGIN_IDS.has("zcode-site@application-market")).toBe(false);
    expect(
      [...DEFAULT_ENABLED_OFFICIAL_PLUGIN_IDS].every((id) => id.endsWith("@application-market")),
    ).toBe(true);
  } finally {
    vi.doUnmock("@zcode/contracts");
    vi.resetModules();
  }
});
