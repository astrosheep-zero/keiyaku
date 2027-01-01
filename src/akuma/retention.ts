import { lstat } from "node:fs/promises";
import type { KnownAkuma } from "./akuma.js";
import { readRetirementObservation } from "./akuma-observe.js";
import { removeAkumaCustody } from "./custody.js";
import { HeldAkumaLeash, life, lifeAt, readRetirementSnapshot } from "./heart/index.js";
import type { AkumaLife } from "./heart/facts.js";

/** The one default age after which an inactive Akuma entry may be retired. */
export const AKUMA_RETENTION_MAX_IDLE_MS = 15 * 24 * 60 * 60 * 1_000;

/** The retention owner's one clock reading; the sweep itself never reads ambient time. */
export function retentionNow(): number {
  return new Date().getTime();
}

export type AkumaRetentionReceipt = "retired" | "retained" | "busy";

/** A cross-authority custody decision that may hold its locks across the effect. */
export type AkumaRetirementCustody = (
  retire: (beforeRemoval?: () => Promise<void>) => Promise<boolean>,
) => Promise<AkumaRetentionReceipt>;

/**
 * The later durable life or activity instant, or null when either present
 * timestamp cannot be read. A missing timestamp contributes nothing; a
 * malformed one means this observation cannot prove age.
 */
export function latestRetentionActivity(lifeAtValue: string | null, lastActivityAt: string | null): number | null {
  const instants = [lifeAtValue, lastActivityAt].flatMap((value) => (value === null ? [] : [Date.parse(value)]));
  if (instants.some((instant) => !Number.isFinite(instant))) return null;
  return instants.length === 0 ? null : Math.max(...instants);
}

/** The strict age cutoff shared by candidate reading and final revalidation. */
function isStale(now: number, activityAt: number | null): boolean {
  return activityAt !== null && now - activityAt > AKUMA_RETENTION_MAX_IDLE_MS;
}

/**
 * A cheap metadata bound, never semantic proof. Only a Heart whose last
 * filesystem write is already older than the retention age reaches a Heart
 * open; unreadable metadata stays conservative and skips the candidate.
 */
export async function retentionCandidateBound(paths: KnownAkuma["paths"], now: number): Promise<boolean> {
  const read = async (path: string): Promise<number> => {
    try {
      const value = await lstat(path);
      return value.isFile() ? value.mtimeMs : Number.POSITIVE_INFINITY;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? 0 : Number.POSITIVE_INFINITY;
    }
  };
  const bound = Math.max(await read(paths.heart), await read(`${paths.heart}-wal`));
  if (!Number.isFinite(bound)) return false;
  return bound < now - AKUMA_RETENTION_MAX_IDLE_MS;
}

/**
 * One born, readable, stopped entry whose durable activity is strictly older
 * than the default retention age. Unborn, stillborn, running, pending-input,
 * malformed, and missing-age entries never become candidates.
 */
export async function readRetentionCandidate(entry: KnownAkuma, now: number): Promise<KnownAkuma | null> {
  const observed = await readRetirementObservation(entry.paths, entry.id);
  if (observed === null) return null;
  return isStale(now, inactiveAgeAnchor(observed.snapshot, observed.currentLife)) ? entry : null;
}

function inactiveAgeAnchor(
  snapshot: NonNullable<Awaited<ReturnType<typeof readRetirementSnapshot>>>,
  currentLife: AkumaLife,
): number | null {
  const { soul, latestBody, latestKill, retirementActivityAt } = snapshot;
  if (soul === null || snapshot.hasPendingTell || currentLife === "running") return null;
  return latestRetentionActivity(lifeAt(currentLife, latestBody, latestKill, soul.createdAt), retirementActivityAt);
}

/**
 * Revalidate one candidate under exclusive stopped custody and remove its
 * recognized custody. The caller's custody action runs while the leash is
 * held and may hold Alias or Dispatch publication custody across the `retire`
 * action, so a concurrent wake, alias move, or new Dispatch cannot interleave
 * between the final judgment and removal. `retire` re-reads Heart before any
 * retirement effects, then runs the caller's prerequisite before removing bytes.
 * Tell admission has no shared custody here: a pending Tell observed by that
 * final read is preserved, but an admission immediately after it is a
 * documented best-effort boundary, not an atomic guarantee. A busy leash,
 * changed Heart, admitted pending input, or refused judgment leaves the entry
 * intact.
 */
export async function retireInactiveAkuma(
  input: Readonly<{
    entry: KnownAkuma;
    now: number;
    retireUnderCustody: AkumaRetirementCustody;
  }>,
): Promise<AkumaRetentionReceipt> {
  const leash = await HeldAkumaLeash.try(input.entry.paths);
  if (leash === null) return "busy";
  try {
    const eligible = async (): Promise<boolean> => {
      const snapshot = await readRetirementSnapshot(input.entry.paths);
      if (snapshot?.soul?.id !== input.entry.id || snapshot.latestBody?.end === undefined || snapshot.latestBody.hung)
        return false;
      const currentLife = life({ leash: "free", body: snapshot.latestBody, kill: snapshot.latestKill });
      return isStale(input.now, inactiveAgeAnchor(snapshot, currentLife));
    };
    if (!(await eligible())) return "retained";
    return await input.retireUnderCustody(async (beforeRemoval) => {
      if (!(await eligible())) return false;
      if (beforeRemoval) await beforeRemoval();
      await removeAkumaCustody(input.entry);
      return true;
    });
  } finally {
    leash.release();
  }
}
