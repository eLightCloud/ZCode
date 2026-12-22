import { createContext, createElement, useContext, useLayoutEffect, useMemo } from "react";
import type { UpdateBlocker, UpdateReadinessProps } from "./contract.js";

const UpdateBlockers = createContext<Set<UpdateBlocker> | null>(null);

/** Editors retain ownership of drafts. Only the aggregate readiness bit crosses the preload. */
export function useDesktopUpdateBlocker(blocked: UpdateBlocker): void {
  const blockers = useContext(UpdateBlockers);
  useLayoutEffect(() => {
    if (!blockers) return;
    blockers.add(blocked);
    return () => {
      blockers.delete(blocked);
    };
  }, [blocked, blockers]);
}

export function DesktopUpdateReadinessProvider({ platform, children }: UpdateReadinessProps) {
  const blockers = useMemo(
    () => (platform.onUpdateReadinessCheck ? new Set<UpdateBlocker>() : null),
    [platform],
  );
  useLayoutEffect(() => {
    if (!blockers) return;
    return platform.onUpdateReadinessCheck?.(() => {
      if (blockers.size === 0) return false;
      for (const blocked of blockers) if (blocked() !== false) return false;
      return true;
    });
  }, [platform, blockers]);
  return createElement(UpdateBlockers.Provider, { value: blockers }, children);
}
