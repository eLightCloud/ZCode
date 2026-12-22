import {
  InstalledPluginList as PluginList,
  InstalledPluginEmptyState as EmptyState,
} from "@/settings/InstalledPluginManagement.js";
import {
  SettingsScopeDeviceProvider,
  SettingsScopeBlockedNotice,
  resolveSettingsScopeBlock,
  useSettingsScope,
} from "@/settings-scope/index.js";
import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "@/components/ui/toast.js";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs.js";
import type { CreateTaskRequest } from "@/app-shell/types.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { McpSettingsSection } from "@/settings/McpSettingsSection.js";
import { SkillsSection } from "@/settings/SkillsSection.js";
import { CommandsSection } from "@/settings/CommandsSection.js";
import { SettingsSearchInput } from "@/settings/SettingsSearchInput.js";
import { SettingsBreadcrumbReporter } from "@/settings/SettingsHeaderBreadcrumb.js";
import { useTabStore } from "@/store/TabStoreProvider.js";
import type { ConfigWorkspaceTarget } from "@/workspace-config-catalog/index.js";
import { PluginScopeMenu, getPluginWorkspaceKey } from "@/settings/PluginScopeMenu.js";

type PluginTabTarget = "plugins" | "mcps" | "skills" | "commands";
type PluginTab = Exclude<PluginTabTarget, "commands">;

function normalizePluginTab(tab: PluginTabTarget): PluginTab {
  return tab === "commands" ? "plugins" : tab;
}

function getPluginTabCountClass(tab: PluginTabTarget, selectedTab: PluginTabTarget): string {
  return tab === selectedTab
    ? "text-ui-sm text-foreground-subtle"
    : "text-ui-sm text-foreground-subtlest";
}

type PluginScope =
  | { kind: "user"; key: "user" }
  | { kind: "workspace"; key: string; tab: ConfigWorkspaceTarget };

interface PluginsSectionProps {
  onScopeChange?: (scopeKey: string) => void;
  onOpenUi?: React.ComponentProps<typeof PluginList>["onOpenUi"];
  isDesktop?: boolean;
  isMacDesktop?: boolean;
  isWindowsDesktop?: boolean;
  isWebRemoteControl?: boolean;
  initialTab?: PluginTabTarget;
  initialScopeKey?: string;
  mode?: "plugin" | "market" | "mcp" | "skill" | "command";
  workspacePath?: string | null;
  workspaceIdentity?: string;
  onCreateTask?: (request?: CreateTaskRequest) => void;
  onOpenPluginStore: (returnScopeKey?: string, intent?: "add-marketplace") => void;
  showMarketplaceBreadcrumb?: boolean;
}

function workspaceKey(tab: ConfigWorkspaceTarget): string {
  return getPluginWorkspaceKey(tab);
}

export function PluginsSection({
  onScopeChange,
  onOpenUi,
  isDesktop = false,
  isMacDesktop = false,
  isWindowsDesktop = false,
  isWebRemoteControl = false,
  initialTab = "plugins",
  initialScopeKey,
  mode = "plugin",
  workspacePath,
  workspaceIdentity,
  onCreateTask,
  onOpenPluginStore,
  showMarketplaceBreadcrumb = false,
}: PluginsSectionProps) {
  const { intl } = useZCodeIntl();
  const storeActiveWorkspacePath = useTabStore((state) => state.activeWorkspacePath);
  const storeActiveWorkspaceIdentity = useTabStore((state) => state.activeWorkspaceIdentity);
  const activeWorkspacePath = workspacePath ?? storeActiveWorkspacePath;
  const activeWorkspaceIdentity = workspaceIdentity ?? storeActiveWorkspaceIdentity ?? undefined;
  const handleScopeFallback = useCallback(() => {
    // 市场返回记录的是具体 workspace identity；目标已关闭或断连时，
    // 静默选中 User 会让用户误以为 Workspace 配置仍在展示，因此提示并显式切换。
    toast(intl.formatMessage({ id: "settings.plugin.scopeUnavailableFallback" }));
  }, [intl]);
  // Scope 状态唯一 owner：按设备分组、默认选中当前 workspace 所在设备的「用户」，
  // 远端「用户」经该设备的 source-settings attachment 读写，离线时 fail-closed。
  const scope = useSettingsScope({
    workspacePath: activeWorkspacePath,
    workspaceIdentity: activeWorkspaceIdentity,
    initialScopeKey,
    onFallback: handleScopeFallback,
  });
  const selectedScopeKey = scope.selectedScopeKey;
  useEffect(() => {
    onScopeChange?.(selectedScopeKey);
  }, [onScopeChange, selectedScopeKey]);
  // 分区与表单只看到选中设备的项目；设备内「用户」统一写作 "user"。
  const workspaceTabs = scope.deviceTargets;
  const localScopeKey = scope.toLocalScopeKey(selectedScopeKey);
  const userScope = scope.user;
  const userScopeTarget = userScope.status === "ready" ? userScope.target : null;
  const userScopeServices = userScope.status === "ready" ? userScope.unscopedServices : undefined;
  const userScopeAuthorityKey =
    userScope.status === "ready" ? userScope.cacheAuthorityKey : undefined;
  const fixedTab: PluginTabTarget | null =
    mode === "market"
      ? "plugins"
      : mode === "mcp"
        ? "mcps"
        : mode === "skill"
          ? "skills"
          : mode === "command"
            ? "commands"
            : null;
  const [interactiveTab, setInteractiveTab] = useState<PluginTab>(() =>
    normalizePluginTab(initialTab),
  );
  useEffect(() => setInteractiveTab(normalizePluginTab(initialTab)), [initialTab]);
  const selectedTab = fixedTab ?? interactiveTab;
  const [searchQueries, setSearchQueries] = useState<Record<PluginTabTarget, string>>({
    plugins: "",
    mcps: "",
    skills: "",
    commands: "",
  });
  const [capabilityCounts, setCapabilityCounts] = useState<Record<PluginTabTarget, number>>({
    plugins: 0,
    mcps: 0,
    skills: 0,
    commands: 0,
  });
  const [mcpEditorOpen, setMcpEditorOpen] = useState(false);
  const [skillDetailOpen, setSkillDetailOpen] = useState(false);
  const [mcpFormScopeKey, setMcpFormScopeKey] = useState<string | null>(null);
  const [pluginDetailOpen, setPluginDetailOpen] = useState(false);
  const [commandEditorOpen, setCommandEditorOpen] = useState(false);
  const [commandFormScopeKey, setCommandFormScopeKey] = useState<string | null>(null);
  const activeSearchQuery = searchQueries[selectedTab];
  const selectedScope: PluginScope = useMemo(() => {
    const resolution = scope.resolution;
    return resolution.status === "ready" && resolution.kind === "workspace"
      ? { kind: "workspace", key: resolution.key, tab: resolution.target }
      : { kind: "user", key: "user" };
  }, [scope.resolution]);
  // 插件商店作用于当前 workspace 的 Host；只有选中当前 workspace 所在设备的「用户」时提供入口，
  // 否则在商店里安装会写到另一台设备。
  const marketplaceAvailable = selectedScope.kind === "user" && scope.isActiveWorkspaceDevice;
  const openPluginStoreForSelectedScope = useCallback(
    (_returnScopeKey?: string, intent?: "add-marketplace") => {
      // Workspace 是已安装 Plugin 的配置视图，不提供 Marketplace 入口；市场只在 User
      // 视图中负责 package/cache 生命周期。
      if (!marketplaceAvailable) return;
      onOpenPluginStore("user", intent);
    },
    [marketplaceAvailable, onOpenPluginStore],
  );
  const target = selectedScope.kind === "workspace" ? selectedScope.tab : userScopeTarget;
  const effectiveMcpScopeKey = mcpEditorOpen && mcpFormScopeKey ? mcpFormScopeKey : localScopeKey;
  const effectiveMcpWorkspace = workspaceTabs.find(
    (tab) => workspaceKey(tab) === effectiveMcpScopeKey,
  );
  // 编辑器锁定的 Workspace 断连后，回退 preferredHost 会把保存请求发到
  // 另一个项目。失效当帧先移除写入目标，随后 effect 关闭编辑器，避免配置写错位置。
  const mcpEditorWorkspaceMissing = Boolean(
    mcpEditorOpen && mcpFormScopeKey && mcpFormScopeKey !== "user" && !effectiveMcpWorkspace,
  );
  const mcpTarget = mcpEditorWorkspaceMissing ? null : (effectiveMcpWorkspace ?? userScopeTarget);
  const effectiveCommandScopeKey =
    commandEditorOpen && commandFormScopeKey ? commandFormScopeKey : localScopeKey;
  const effectiveCommandWorkspace = workspaceTabs.find(
    (tab) => workspaceKey(tab) === effectiveCommandScopeKey,
  );
  const commandEditorWorkspaceMissing = Boolean(
    commandEditorOpen &&
    commandFormScopeKey &&
    commandFormScopeKey !== "user" &&
    !effectiveCommandWorkspace,
  );
  const commandTarget = commandEditorWorkspaceMissing
    ? null
    : (effectiveCommandWorkspace ?? userScopeTarget);

  useEffect(() => {
    if (!mcpEditorWorkspaceMissing) return;
    setMcpEditorOpen(false);
    setMcpFormScopeKey(null);
  }, [mcpEditorWorkspaceMissing]);

  useEffect(() => {
    if (!commandEditorWorkspaceMissing) return;
    setCommandEditorOpen(false);
    setCommandFormScopeKey(null);
  }, [commandEditorWorkspaceMissing]);

  const selectedTargetKey = target ? workspaceKey(target) : "";
  // 选中设备离线或 attachment 未就绪时不渲染任何列表：读写一律失败并提示，不显示旧快照。
  const scopeBlocked = resolveSettingsScopeBlock(scope, selectedScope.kind === "user");
  const blockedNotice = scopeBlocked ? (
    <SettingsScopeBlockedNotice state={scopeBlocked} device={scope.device} />
  ) : null;

  const updatePluginCount = useCallback(
    (count: number) => {
      setCapabilityCounts((current) =>
        current.plugins === count ? current : { ...current, plugins: count },
      );
    },
    [selectedScope.key, selectedTargetKey],
  );
  const updateMcpCount = useCallback(
    (count: number) => {
      setCapabilityCounts((current) =>
        current.mcps === count ? current : { ...current, mcps: count },
      );
    },
    [selectedScope.key, selectedTargetKey],
  );
  const updateSkillCount = useCallback(
    (count: number) => {
      setCapabilityCounts((current) =>
        current.skills === count ? current : { ...current, skills: count },
      );
    },
    [selectedScope.key, selectedTargetKey],
  );
  const updateCommandCount = useCallback(
    (count: number) => {
      setCapabilityCounts((current) =>
        current.commands === count ? current : { ...current, commands: count },
      );
    },
    [selectedScope.key, selectedTargetKey],
  );
  const handleMcpEditorOpenChange = useCallback((open: boolean) => {
    setMcpEditorOpen(open);
    if (!open) setMcpFormScopeKey(null);
  }, []);

  return (
    <SettingsScopeDeviceProvider
      device={scope.device}
      userAvailable={scope.user.status !== "unavailable"}
    >
      <div className="space-y-6">
        {mode === "plugin" &&
        showMarketplaceBreadcrumb &&
        !pluginDetailOpen &&
        !mcpEditorOpen &&
        !skillDetailOpen ? (
          <SettingsBreadcrumbReporter
            items={[
              {
                label: intl.formatMessage({
                  id: "settings.plugins.title",
                }),
              },
            ]}
            onSectionSelect={openPluginStoreForSelectedScope}
          />
        ) : null}
        <Tabs
          value={selectedTab}
          onValueChange={(value) => {
            if (mode === "plugin") {
              setInteractiveTab(normalizePluginTab(value as PluginTabTarget));
            }
          }}
        >
          {!mcpEditorOpen && !pluginDetailOpen && !commandEditorOpen ? (
            <div className="flex min-w-0 flex-wrap items-center gap-3">
              <div className="flex min-w-0 flex-wrap items-center gap-3">
                <PluginScopeMenu
                  align="start"
                  groups={scope.groups}
                  selectedScopeKey={selectedScopeKey}
                  selectedDevice={scope.device}
                  triggerTestId="plugin-settings-scope-trigger"
                  userOptionTestId="plugin-settings-scope-user-option"
                  workspaceOptionTestIdPrefix="plugin-settings-scope-option"
                  onScopeKeyChange={scope.setSelectedScopeKey}
                />
                <div className="hidden h-4 w-px bg-border sm:block" aria-hidden="true" />
                {mode === "plugin" ? (
                  <TabsList variant="line" className="h-7 max-w-full gap-1 overflow-x-auto p-0">
                    <TabsTrigger
                      value="plugins"
                      className="h-7 flex-none rounded-full px-3 hover:bg-hover data-active:!bg-selected data-active:hover:!bg-hover after:hidden"
                    >
                      {intl.formatMessage({
                        id: "settings.plugin.tab.plugins",
                      })}
                      <span className={getPluginTabCountClass("plugins", selectedTab)}>
                        {capabilityCounts.plugins}
                      </span>
                    </TabsTrigger>
                    <TabsTrigger
                      value="mcps"
                      className="h-7 flex-none rounded-full px-3 hover:bg-hover data-active:!bg-selected data-active:hover:!bg-hover after:hidden"
                    >
                      {intl.formatMessage({
                        id: "settings.plugin.tab.mcps",
                      })}
                      <span className={getPluginTabCountClass("mcps", selectedTab)}>
                        {capabilityCounts.mcps}
                      </span>
                    </TabsTrigger>
                    <TabsTrigger
                      value="skills"
                      className="h-7 flex-none rounded-full px-3 hover:bg-hover data-active:!bg-selected data-active:hover:!bg-hover after:hidden"
                    >
                      {intl.formatMessage({
                        id: "settings.plugin.tab.skills",
                      })}
                      <span className={getPluginTabCountClass("skills", selectedTab)}>
                        {capabilityCounts.skills}
                      </span>
                    </TabsTrigger>
                  </TabsList>
                ) : (
                  <div
                    data-independent-capability-count="true"
                    className="flex h-7 items-center gap-1 px-3 text-ui-base font-medium text-foreground"
                  >
                    <span>
                      {intl.formatMessage({
                        id:
                          mode === "market"
                            ? "settings.plugin.tab.plugins"
                            : mode === "mcp"
                              ? "settings.plugin.tab.mcps"
                              : mode === "skill"
                                ? "settings.plugin.tab.skills"
                                : "settings.plugin.tab.commands",
                      })}
                    </span>
                    <span className="text-ui-sm text-foreground-subtle">
                      {mode === "market"
                        ? capabilityCounts.plugins
                        : mode === "mcp"
                          ? capabilityCounts.mcps
                          : mode === "skill"
                            ? capabilityCounts.skills
                            : capabilityCounts.commands}
                    </span>
                  </div>
                )}
              </div>
              <SettingsSearchInput
                data-testid="plugin-settings-search"
                containerClassName="w-full sm:ml-auto sm:w-64"
                clearLabel={intl.formatMessage({ id: "settings.search.clear" })}
                value={activeSearchQuery}
                onClear={() => {
                  setSearchQueries((current) => ({
                    ...current,
                    [selectedTab]: "",
                  }));
                }}
                onChange={(event) => {
                  const value = event.target.value;
                  setSearchQueries((current) => ({
                    ...current,
                    [selectedTab]: value,
                  }));
                }}
                placeholder={intl.formatMessage({
                  id:
                    selectedTab === "plugins"
                      ? "settings.plugin.plugins.searchPlaceholder"
                      : selectedTab === "mcps"
                        ? "settings.mcp.searchPlaceholder"
                        : selectedTab === "skills"
                          ? "settings.skills.searchPlaceholder"
                          : "settings.commands.searchPlaceholder",
                })}
              />
            </div>
          ) : null}
          {mode === "plugin" || mode === "market" ? (
            <TabsContent
              forceMount
              value="plugins"
              className={
                pluginDetailOpen
                  ? "data-[state=inactive]:hidden"
                  : "mt-6 data-[state=inactive]:hidden"
              }
            >
              {blockedNotice ?? (
                <PluginList
                  inMarketplace={mode === "market"}
                  onOpenUi={onOpenUi}
                  target={target}
                  configScope={selectedScope.kind === "user" ? "user" : "workspace"}
                  isDesktop={isDesktop}
                  isMacDesktop={isMacDesktop}
                  isWindowsDesktop={isWindowsDesktop}
                  isWebRemoteControl={isWebRemoteControl}
                  searchQuery={searchQueries.plugins}
                  onAdd={marketplaceAvailable ? openPluginStoreForSelectedScope : undefined}
                  onCreateTask={onCreateTask}
                  onDetailOpenChange={setPluginDetailOpen}
                  onOpenPluginStore={openPluginStoreForSelectedScope}
                  showMarketplaceBreadcrumb={showMarketplaceBreadcrumb}
                  onVisibleCountChange={updatePluginCount}
                  dataSyncSourceServerId={scope.syncSourceServerId}
                  unscopedServices={selectedScope.kind === "user" ? userScopeServices : undefined}
                  cacheAuthorityKey={
                    selectedScope.kind === "user" ? userScopeAuthorityKey : undefined
                  }
                />
              )}
            </TabsContent>
          ) : null}
          {mode === "plugin" || mode === "mcp" ? (
            <TabsContent
              forceMount
              value="mcps"
              className={
                mcpEditorOpen ? "data-[state=inactive]:hidden" : "mt-6 data-[state=inactive]:hidden"
              }
            >
              {blockedNotice ??
                (mcpTarget ? (
                  <McpSettingsSection
                    workspacePath={mcpTarget.workspacePath}
                    workspaceIdentity={mcpTarget.workspaceIdentity}
                    remoteSessionId={mcpTarget.remoteSessionId}
                    remoteTarget={mcpTarget.remoteTarget}
                    isWebRemoteControl={isWebRemoteControl}
                    scopeFilter={effectiveMcpScopeKey === "user" ? "user" : "workspace"}
                    parentScopeKey={localScopeKey}
                    workspaceTabs={workspaceTabs}
                    searchQuery={searchQueries.mcps}
                    onVisibleCountChange={updateMcpCount}
                    onEditorOpenChange={handleMcpEditorOpenChange}
                    onFormScopeKeyChange={setMcpFormScopeKey}
                    onOpenPluginStore={
                      marketplaceAvailable ? openPluginStoreForSelectedScope : undefined
                    }
                    showMarketplaceBreadcrumb={showMarketplaceBreadcrumb}
                    dataSyncSourceServerId={
                      effectiveMcpScopeKey === "user" ? scope.syncSourceServerId : null
                    }
                    unscopedServices={
                      effectiveMcpScopeKey === "user" ? userScopeServices : undefined
                    }
                    cacheAuthorityKey={
                      effectiveMcpScopeKey === "user" ? userScopeAuthorityKey : undefined
                    }
                  />
                ) : (
                  <EmptyState
                    message={intl.formatMessage({
                      id: "settings.plugin.noWorkspace",
                    })}
                  />
                ))}
            </TabsContent>
          ) : null}
          {mode === "plugin" || mode === "skill" ? (
            <TabsContent forceMount value="skills" className="mt-6 data-[state=inactive]:hidden">
              {blockedNotice ??
                (target ? (
                  <SkillsSection
                    workspacePath={target.workspacePath}
                    workspaceIdentity={target.workspaceIdentity}
                    remoteSessionId={target.remoteSessionId}
                    remoteTarget={target.remoteTarget}
                    isWebRemoteControl={isWebRemoteControl}
                    scopeFilter={selectedScope.kind === "user" ? "user" : "workspace"}
                    searchQuery={searchQueries.skills}
                    onCreateTask={onCreateTask}
                    onDetailOpenChange={setSkillDetailOpen}
                    onOpenPluginStore={
                      marketplaceAvailable ? openPluginStoreForSelectedScope : undefined
                    }
                    showMarketplaceBreadcrumb={showMarketplaceBreadcrumb}
                    reportDetailBreadcrumb={mode === "plugin"}
                    onVisibleCountChange={updateSkillCount}
                    dataSyncSourceServerId={scope.syncSourceServerId}
                    unscopedServices={selectedScope.kind === "user" ? userScopeServices : undefined}
                    cacheAuthorityKey={
                      selectedScope.kind === "user" ? userScopeAuthorityKey : undefined
                    }
                  />
                ) : (
                  <EmptyState
                    message={intl.formatMessage({
                      id: "settings.plugin.noWorkspace",
                    })}
                  />
                ))}
            </TabsContent>
          ) : null}
          {mode === "command" ? (
            <TabsContent
              forceMount
              value="commands"
              className={
                commandEditorOpen
                  ? "data-[state=inactive]:hidden"
                  : "mt-6 data-[state=inactive]:hidden"
              }
            >
              {blockedNotice ??
                (commandTarget ? (
                  <CommandsSection
                    workspacePath={commandTarget.workspacePath}
                    workspaceIdentity={commandTarget.workspaceIdentity}
                    scopeFilter={effectiveCommandScopeKey === "user" ? "user" : "workspace"}
                    parentScopeKey={localScopeKey}
                    workspaceTabs={workspaceTabs}
                    searchQuery={searchQueries.commands}
                    onVisibleCountChange={updateCommandCount}
                    onEditorOpenChange={setCommandEditorOpen}
                    onFormScopeKeyChange={setCommandFormScopeKey}
                    unscopedServices={
                      effectiveCommandScopeKey === "user" ? userScopeServices : undefined
                    }
                    cacheAuthorityKey={
                      effectiveCommandScopeKey === "user" ? userScopeAuthorityKey : undefined
                    }
                  />
                ) : (
                  <EmptyState
                    message={intl.formatMessage({
                      id: "settings.plugin.noWorkspace",
                    })}
                  />
                ))}
            </TabsContent>
          ) : null}
        </Tabs>
      </div>
    </SettingsScopeDeviceProvider>
  );
}
