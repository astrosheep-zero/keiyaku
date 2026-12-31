import type { WorldRoot } from "../world.js";
import { akumaNotBornError, akumaObservationError } from "./akuma-errors.js";
import { readSoul } from "./heart/index.js";
import { pathsForAkumaId, type AkumaId } from "./identity.js";

/** Addressing must distinguish absence from unreadable or mismatched custody. */
export async function requireBornAkuma(worldPath: WorldRoot, id: AkumaId): Promise<void> {
  const soul = await readSoul(pathsForAkumaId(worldPath, id)).catch((error: unknown) => {
    throw akumaObservationError(id, error instanceof Error ? error.message : String(error));
  });
  if (soul === null) throw akumaNotBornError(id);
  if (soul.id !== id) throw akumaObservationError(id, "Akuma soul does not match its coordinate");
}
