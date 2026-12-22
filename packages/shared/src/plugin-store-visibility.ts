import { BUNDLED_PLUGIN_MARKETPLACE_ID, builtinPluginStateIds } from "./builtinPluginIdentity.js";
import { ZCODE_OFFICIAL_PLUGIN_MARKETPLACE_ID } from "./plugin-marketplaces.js";

const RETIRED_STORE_PLUGIN_IDS = builtinPluginStateIds(`restore-legacy-sessions@${ZCODE_OFFICIAL_PLUGIN_MARKETPLACE_ID}`);
/** 商店与 Agent 发现共用退役规则，避免隐藏入口后又从对话推荐恢复曝光。 */
export function isPluginStoreVisible(pluginId: string): boolean {
  return !RETIRED_STORE_PLUGIN_IDS.includes(pluginId);
}
const NODE_REPL_HOST_PLUGIN_IDS = builtinPluginStateIds(`node-repl-host@${ZCODE_OFFICIAL_PLUGIN_MARKETPLACE_ID}`);
export function isUserFacingPlugin(pluginId: string): boolean {
  return !NODE_REPL_HOST_PLUGIN_IDS.includes(pluginId);
}
export function isDiscoverableOfficialPlugin(pluginId: string): boolean {
  return (
    /^[A-Za-z0-9][A-Za-z0-9._-]*@[a-z0-9][a-z0-9-]*$/u.test(pluginId) &&
    pluginId.endsWith("@" + BUNDLED_PLUGIN_MARKETPLACE_ID) &&
    isUserFacingPlugin(pluginId) &&
    isPluginStoreVisible(pluginId)
  );
}
