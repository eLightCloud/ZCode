import { join } from "node:path";
import type {
  CustomCommandRoot,
  HookPluginContext,
  PluginDiagnostic,
  SkillRoot,
} from "@zcode/contracts";
import { directoryExistsAsync, parsePathList, resolveInside, directoryExists } from "./helpers.js";
import { createHookPluginContext } from "./hook-sources.js";
import { materializeCommandMetadataRoot } from "./plugin-components.js";
import type { LoadedPlugin } from "./types.js";
export async function resolveCommandRoots(
  input: { dataPath: string; diagnostics: PluginDiagnostic[]; loaded: LoadedPlugin },
  priority: number,
): Promise<CustomCommandRoot[]> {
  const roots = await resolveComponentRoots<CustomCommandRoot>(
    "commands",
    input,
    priority,
    createHookPluginContext(input.loaded, input.dataPath),
  );
  const generatedRoot = await materializeCommandMetadataRoot(input, priority + 1);
  if (generatedRoot) roots.push(generatedRoot);
  return roots;
}

export async function resolveComponentRoots<T extends CustomCommandRoot | SkillRoot>(
  key: "commands" | "skills",
  input: { diagnostics: PluginDiagnostic[]; loaded: LoadedPlugin },
  priority: number,
  plugin?: HookPluginContext,
): Promise<T[]> {
  const paths = parsePathList(input.loaded.manifest[key]);
  const defaultPath = join(input.loaded.rootPath, key);
  // skills 的显式声明是完整入口清单，不能再补扫未声明的默认目录。
  if (
    (key !== "skills" || input.loaded.manifest.skills === undefined) &&
    (await (input.loaded.materials?.directoryExists(defaultPath) ??
      directoryExistsAsync(defaultPath)))
  ) {
    paths.unshift(key);
  }
  const roots: T[] = [];
  const seenPaths = new Set<string>();
  for (const rawPath of paths) {
    const path = resolveInside(input.loaded.rootPath, rawPath);
    if (!path) {
      input.diagnostics.push({
        code: "plugin_component_path_invalid",
        message: `Plugin ${key} path escapes plugin root: ${rawPath}`,
        path: input.loaded.manifestPath,
        pluginId: input.loaded.id,
        severity: "error",
      });
      continue;
    }
    if (seenPaths.has(path)) continue;
    seenPaths.add(path);
    roots.push({
      path,
      ...(plugin ? { plugin } : {}),
      ...(key === "skills" ? { pluginId: input.loaded.id } : {}),
      priority,
      scope: input.loaded.source === "official" ? "system" : "user",
      source: "plugin",
    } as T);
  }
  return roots;
}
