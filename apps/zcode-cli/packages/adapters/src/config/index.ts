// 配置的稳定公开入口；存储实现不反向导入此装配 barrel。
// Re-export adapters and factory
export {
  loadFileConfig,
  getDefaultConfigPath,
  hasDefaultConfigFile,
  resolvePath,
  updatePluginEnabledInFileConfig,
  enablePluginsByDefaultInFileConfig,
  removePluginEnabledFromFileConfig,
  updatePluginOptionsInFileConfig,
  readPluginOptionsFromFileConfig,
  removePluginFromFileConfig,
  addSuppressedBuiltinInFileConfig,
  removeSuppressedBuiltinInFileConfig,
  updateUiLocaleInFileConfig,
  type PluginEnabledPatchResult,
  type PluginOptionsPatchResult,
  type PluginRemovePatchResult,
  type SuppressedBuiltinPatchResult,
  type UiLocalePatchResult,
} from "./file-config.adapter.js";
export { parseEnvConfig, getToolConcurrencyConfig } from "./env-config.adapter.js";
export { ZCodeConfigFileSchema, type ZCodeConfigFile } from "./schema.js";
export { mergeConfigs, createPrioritizedConfig, getScopePriority } from "./config-merger.js";
export {
  classifyLocalSessionDirectory,
  createConfig,
  createConfigWithPluginMigrations,
  resolveManagedWorktreeRoots,
  resolveWorkspaceHookTrustIdentityForWorkspace,
  resolveWorkspaceStorageDir,
  resolveZCodeDataBaseDir,
  type ConfigFactoryOptions,
  type ConfigResult,
  type LocalSessionDirectoryRelation,
} from "./config-factory.js";
export {
  PLUGIN_SECRETS_FILE_NAME,
  resolvePluginSecretsPath,
  resolvePluginSecretOverrides,
  createEmptyPluginSecretsFile,
  getPluginSecretsForScope,
  normalizePluginConfigPathForComparison,
  readPluginSecretsFile,
  removePluginSecrets,
  setPluginSecrets,
  updatePluginSecretsFile,
  type PluginConfigScope,
  type PluginOptionLayer,
  type PluginSecretValue,
  type PluginSecretValues,
  type PluginSecretsFile,
  type PluginSecretsReadResult,
  type PluginSecretsScope,
} from "./plugin-secrets.adapter.js";
export { ConfigPortImpl, createConfigPort } from "./config-port.js";

export {
  getProjectConfigBaseDir,
  normalizeProjectConfig,
  normalizeProjectMcpServer,
} from "./project-config.adapter.js";
export { parseConfigFileToRuntimePatchWithDiagnostics } from "./schema.js";
