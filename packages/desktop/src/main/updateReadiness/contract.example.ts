import type { DesktopUpdateReadinessContract } from "./contract.js";

export async function exampleDesktopUpdateReadiness(
  readiness: DesktopUpdateReadinessContract,
  persistHandoff: () => Promise<void>,
  quit: () => void,
): Promise<void> {
  const release = await readiness.reserveUpdateReadiness();
  try {
    await persistHandoff();
    if (!release.stillReady()) throw new Error("Update reservation expired");
    quit();
  } catch (error) {
    release();
    throw error;
  }
}
