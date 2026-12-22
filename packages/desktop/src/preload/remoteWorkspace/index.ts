import {
  PlatformChannels,
  type RemoteTarget,
  type RemoteConnectionRuntimeLog,
  type RemoteSessionClosedEvent,
  type RemoteSessionReconnectedEvent,
} from "@zcode/shared";
import type { IpcRenderer } from "electron";
import type { BindRemoteWorkspaceSessionContextIpcResult } from "@zcode/shared";

export function createRemoteWorkspacePreload(ipcRenderer: IpcRenderer) {
  return {
    connectRemote: (
      options: RemoteTarget,
      requestId?: string,
      context?: {
        workspacePath?: string;
        workspaceIdentity?: string;
        connectTrigger?: import("@zcode/shared").RemoteWorkspaceConnectTrigger;
        confirmSourceServerInstall?: boolean;
      },
    ) =>
      ipcRenderer.invoke(PlatformChannels.ConnectRemote, {
        target: options,
        requestId,
        ...(context ? context : {}),
      }),
    requestSourceSettingsAttachment: (sourceServerId: string) =>
      ipcRenderer.invoke(PlatformChannels.RequestSourceSettingsAttachment, {
        sourceServerId,
      }),
    cancelPendingRemoteConnection: (requestId?: string): Promise<void> =>
      ipcRenderer.invoke(PlatformChannels.CancelPendingRemoteConnection, {
        requestId,
      }),
    bindRemoteWorkspaceSessionContext: (context: {
      remoteSessionId: string;
      workspacePath: string;
      workspaceIdentity?: string;
      workspacePurpose?: import("@zcode/shared").WorkspacePurpose;
    }): Promise<BindRemoteWorkspaceSessionContextIpcResult> =>
      ipcRenderer
        .invoke(PlatformChannels.BindRemoteWorkspaceSessionContext, context),
    onRemoteConnectionLog: (callback: (entry: RemoteConnectionRuntimeLog) => void) => {
      const handler = (_event: unknown, payload: unknown) =>
        callback(payload as RemoteConnectionRuntimeLog);
      ipcRenderer.on(PlatformChannels.RemoteConnectionLog, handler);
      return () => ipcRenderer.removeListener(PlatformChannels.RemoteConnectionLog, handler);
    },
    /** 订阅当前窗口内远程 session 关闭事件，返回 disposer */
    onRemoteSessionClosed: (callback: (event: RemoteSessionClosedEvent) => void) => {
      const handler = (_event: unknown, payload: unknown) =>
        callback(payload as RemoteSessionClosedEvent);
      ipcRenderer.on(PlatformChannels.RemoteSessionClosed, handler);
      return () => ipcRenderer.removeListener(PlatformChannels.RemoteSessionClosed, handler);
    },
    /** 订阅 Source 自动重连后的 logical session 换代事件。 */
    onRemoteSessionReconnected: (callback: (event: RemoteSessionReconnectedEvent) => void) => {
      const handler = (_event: unknown, payload: unknown) =>
        callback(payload as RemoteSessionReconnectedEvent);
      ipcRenderer.on(PlatformChannels.RemoteSessionReconnected, handler);
      return () => ipcRenderer.removeListener(PlatformChannels.RemoteSessionReconnected, handler);
    },
  };
}
