import type { AppSessionControl, AppSessionTrustedContext } from "@zcode/session-control/contracts";
import type { ProtocolRequestClient } from "../zcode-protocol/contract.js";

export interface AppSessionControlBindingOptions {
  requestClient: ProtocolRequestClient;
  sessionId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  sourceServerId?: string;
}
export interface AppSessionControlBinding {
  kind: "app";
  control: AppSessionControl;
  /** 模型工具是会话类调用方：上下文总带根会话。 */
  context(): AppSessionTrustedContext;
}
