/** Declares the existing source-management projection dependency. */
export const projectSidebarModule = {
  id: "project-sidebar",
  requires: [
    "resource-manager",
    "services",
    "shared",
    "ui",
    "conversation-workspace-target",
    "web-remote-control-ui",
    "remote-connection-flow",
    "source-server-management-view",
    "data-sync",
    "managed-worktree-ui",
    // 分组会话行复用同一张悬停卡片（docs/ui/task-row-hover-details.md）。
    "task-row-hover",
    // 主导航挂 nav.primary 插槽组件（docs/plugins/extension-host.md §16.4）。
    "extension-slots",
  ],
  provides: ["project-sidebar"],
  publicEntrypoints: [
    "packages/ui/src/project-sidebar/index.tsx",
    "packages/ui/src/project-sidebar/contract.ts",
    "packages/ui/src/project-sidebar/remote-project-connection.ts",
    "packages/ui/src/project-sidebar/useSavedWorkflowProjectOptions.ts",
    "packages/ui/src/project-sidebar/RemoteProjectMenu.tsx",
    "packages/ui/src/project-sidebar/WorkspaceDragOverlay.tsx",
    "packages/ui/src/project-sidebar/useRemoteProjectConnectionPresentation.ts",
    "packages/ui/src/project-sidebar/OfflineRemoteProjectRows.tsx",
    "packages/ui/src/project-sidebar/RemoteConversationDisconnected.tsx",
  ],
} as const;
