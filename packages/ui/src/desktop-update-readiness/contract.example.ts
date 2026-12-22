import { useDesktopUpdateBlocker } from "./index.js";

/** Register in the existing draft owner and let React handle disposal. */
export function useExampleFileBlocker(dirty: boolean, saving: boolean): void {
  useDesktopUpdateBlocker(() => dirty || saving);
}
