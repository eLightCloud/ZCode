import type { ReactNode } from "react";
import type { IPlatformService } from "@zcode/shared";

export interface UpdateReadinessProps {
  platform: Pick<IPlatformService, "onUpdateReadinessCheck">;
  children: ReactNode;
}

/** Read committed state and live refs synchronously. Only false permits the window to proceed. */
export type UpdateBlocker = () => boolean;
