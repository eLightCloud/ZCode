import { useCallback } from "react";
import type { ProviderConfigObject } from "@zcode/provider";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu.js";
import { useOptionalZCodeIntl } from "@/i18n/IntlProvider.js";
import { useApplicationSettings } from "@/root/ApplicationSettings.js";

export interface ModelSelectGroupItem {
  key: string;
  value: string;
  name: string;
  badgeLabel?: string;
  supportsVisionInput?: boolean;
  logo?: ProviderConfigObject["logo"];
}

export interface ModelSelectConnectionOption {
  key: string;
  label: string;
  badgeLabel?: string;
  value: string;
  providerId: string;
  familyId: string;
  mode: "oauth" | "apiKey";
  disabled?: boolean;
}

export interface ModelSelectGroup {
  key: string;
  label: string;
  labelBadge?: string;
  logo?: ProviderConfigObject["logo"];
  directItems?: boolean;
  selectedOptionKey?: string;
  connectionOptions?: ModelSelectConnectionOption[];
  items: ModelSelectGroupItem[];
}

export const MODEL_CONFIG_SELECT_BADGE_CLASS_NAME =
  "shrink-0 rounded-full bg-surface px-1 py-px text-ui-xs font-medium leading-normal text-foreground-subtle";

export function shouldShowModelProviderLevel(modelGroups: readonly ModelSelectGroup[]): boolean {
  return modelGroups.length > 0;
}

function isFamilyConnectionGroup(
  group: Pick<ModelSelectGroup, "connectionOptions" | "key" | "labelBadge">,
): boolean {
  return (
    group.key.startsWith("family:") ||
    Boolean(group.labelBadge?.trim()) ||
    (group.connectionOptions?.length ?? 0) > 0
  );
}

export function shouldRenderModelGroupSeparator(
  previousGroup: Pick<ModelSelectGroup, "connectionOptions" | "key" | "labelBadge"> | undefined,
  currentGroup: Pick<ModelSelectGroup, "connectionOptions" | "key" | "labelBadge">,
): boolean {
  if (!previousGroup) {
    return false;
  }
  return (
    isFamilyConnectionGroup(previousGroup) ||
    isFamilyConnectionGroup(currentGroup) ||
    previousGroup.key.startsWith("application-models:") ||
    currentGroup.key.startsWith("application-models:")
  );
}

export function isModelSelectGroupSelected(
  group: Pick<ModelSelectGroup, "items">,
  normalizedValue: string,
): boolean {
  return group.items.some((item) => item.value === normalizedValue);
}

/** 分区标题、空态和操作共用一份装配；组合菜单是 Popover，普通选择器沿用 DropdownMenu 的键盘语义。 */
export function useModelSelectGroupPresentation({
  isComposer,
  showManageModelsAction,
  handlePopoverOpenChange,
  onManageModels,
}: {
  isComposer: boolean;
  showManageModelsAction: boolean;
  handlePopoverOpenChange: (open: boolean) => void;
  onManageModels?: () => void;
}) {
  const applicationIntl = useOptionalZCodeIntl();
  const selectApplicationModelEntry = useApplicationSettings()?.selectModelEntry;
  const renderGroupLabel = useCallback(
    (group: ModelSelectGroup, options: { mutedLabel?: boolean } = {}) => (
      <span className="min-w-0 flex-1 items-center gap-1.5 text-left inline-flex">
        <span
          className={cn(
            "min-w-0 whitespace-normal break-words text-ui-base",
            options.mutedLabel && "text-foreground-subtle",
          )}
          title={group.label}
        >
          {group.key === "application-models:system"
            ? (applicationIntl?.intl.formatMessage({ id: "chat.toolbar.model.systemModels" }) ??
              "System models")
            : group.key === "application-models:personal"
              ? (applicationIntl?.intl.formatMessage({ id: "chat.toolbar.model.customModels" }) ??
                "Custom models")
              : group.label}
        </span>
        {group.labelBadge ? (
          <span className={MODEL_CONFIG_SELECT_BADGE_CLASS_NAME}>{group.labelBadge}</span>
        ) : null}
      </span>
    ),
    [applicationIntl],
  );

  const addCustomModelLabel =
    applicationIntl?.intl.formatMessage({ id: "chat.toolbar.model.addCustom" }) ??
    "Add custom model";
  const openCustomModelSettings = useCallback(() => {
    // 添加入口应准确打开原生自定义 Tab，不能受上次企业 / 系统 Tab 影响。
    selectApplicationModelEntry?.(null);
    handlePopoverOpenChange(false);
    onManageModels?.();
  }, [selectApplicationModelEntry, handlePopoverOpenChange, onManageModels]);

  const renderGroupFooter = useCallback(
    (group: ModelSelectGroup) => (
      <>
        {group.key.startsWith("application-models:") && group.items.length === 0 ? (
          <div className="px-2 py-1 text-ui-sm text-foreground-subtle" role="status">
            {group.key === "application-models:personal"
              ? (applicationIntl?.intl.formatMessage({
                  id: "chat.toolbar.model.customEmpty",
                }) ?? "No custom models yet")
              : (applicationIntl?.intl.formatMessage({
                  id: "chat.toolbar.model.systemEmpty",
                }) ?? "No system models available")}
          </div>
        ) : null}
        {group.key === "application-models:personal" && showManageModelsAction && onManageModels ? (
          isComposer ? (
            <Button
              type="button"
              variant="ghost"
              className="w-full min-h-8 justify-start gap-2 px-2"
              data-model-footer-action="add-custom-model"
              onClick={openCustomModelSettings}
            >
              {addCustomModelLabel}
            </Button>
          ) : (
            <DropdownMenuItem
              className="min-h-8 gap-2 px-2 text-ui-base"
              data-model-footer-action="add-custom-model"
              onSelect={openCustomModelSettings}
            >
              {addCustomModelLabel}
            </DropdownMenuItem>
          )
        ) : null}
      </>
    ),
    [
      applicationIntl,
      showManageModelsAction,
      onManageModels,
      isComposer,
      openCustomModelSettings,
      addCustomModelLabel,
    ],
  );

  return { renderGroupLabel, renderGroupFooter };
}
