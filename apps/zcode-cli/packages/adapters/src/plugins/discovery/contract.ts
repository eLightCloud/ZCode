import type { Dirent } from "node:fs";
import type { PluginManifest, PluginSource } from "@zcode/contracts";
export type { PluginManifest } from "@zcode/contracts";

export type PluginPathState =
  | { fingerprint: string; kind: "file" | "directory" | "other" }
  | { fingerprint: string; kind: "missing"; code: "ENOENT" | "ENOTDIR" };

export interface PluginMaterialReader {
  parsed<T>(
    path: string,
    kind: "json" | "frontmatter" | "text",
    parse: (contents: string) => T,
  ): Promise<T>;
  json(path: string): Promise<unknown>;
  text(path: string): Promise<string>;
  directory(path: string): Promise<Dirent[]>;
  /** 插件技能入口：自身有技能时停止，否则扫描一层集合。 */
  skillFiles(path: string, followSymbolicLinks?: boolean): Promise<string[]>;
  fileExists(path: string): Promise<boolean>;
  directoryExists(path: string): Promise<boolean>;
  missing(path: string): Promise<boolean>;
  observe(path: string): Promise<PluginPathState["kind"]>;
  validate(): Promise<boolean>;
}

export interface PluginCandidate {
  defaultEnabled: boolean;
  marketplace: string;
  rootPath: string;
  source: PluginSource;
  /** 项目 `plugins.dirs` 候选：发现时按声明摘要与信任记录准入。 */
  workspace?: boolean;
}

export interface LoadedPlugin {
  materials?: PluginMaterialReader;
  id: string;
  manifest: PluginManifest;
  manifestPath: string;
  marketplace: string;
  rootPath: string;
  source: PluginSource;
}
