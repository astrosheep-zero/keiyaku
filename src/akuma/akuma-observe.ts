import { isKeiyakuError } from "../errors.js";
import { readOrigin } from "../attribution/index.js";
import { boundedDiagnostic } from "../settings.js";
import { akumaNotBornError } from "./akuma-errors.js";
import { projectAkumaBirth } from "./caller.js";
import {
  createStatusFactReader,
  readLifeSnapshot,
  HeldAkumaLeash,
  heartExists,
  isHeartAbsent,
  life,
  lifeAt,
  probeLeash,
  readRetirementSnapshot,
  readRosterSnapshot,
  readStatusSnapshot,
  readSeal,
  type HeartSnapshot,
  type RosterWorkMode,
  type Soul,
  type TurnEndFact,
  type WaitFactDetail,
  type WaitFacts,
} from "./heart/index.js";
import { worldRootForAkumaPaths, type AkumaId, type AkumaPaths } from "./identity.js";
import {
  drivingBody,
  localClosure,
  type LeashProbe,
  type SurveillanceAudience,
  type TurnTiming,
} from "./heart/facts.js";
import { projectFact, type ActivityRow, type TimelineItem } from "./projection.js";
import { collapseCompactTimeline, compactTimelineItem } from "./timeline-text.js";
import { projectCurrentWork, summarizeFrontier } from "./status-projection.js";
import { World } from "../world.js";
import type { AkumaBoardRow, AkumaStatus } from "./akuma.js";

async function observeCoordinate<T extends Pick<HeartSnapshot, "soul" | "latestBody" | "latestKill">>(
  paths: AkumaPaths,
  expected: AkumaId,
  read: (paths: AkumaPaths, leash: LeashProbe) => Promise<T>,
) {
  const unborn = (seal: Awaited<ReturnType<typeof readSeal>> = null) =>
    ({
      kind: "unborn",
      id: expected,
      life: seal ? "stillborn" : "unborn",
      ...(seal ? { diagnostic: seal.evidence } : {}),
    }) as const;
  let snapshot: T | null;
  try {
    const claim = await HeldAkumaLeash.try(paths, "observe");
    try {
      snapshot = await read(paths, claim ? "free" : "held").catch((error: unknown) => {
        if (isHeartAbsent(error)) return null;
        throw error;
      });
      if (!snapshot?.soul) {
        if (!claim && (await probeLeash(paths)) === "held") return unborn();
        return unborn(await readSeal(paths));
      }
      if (claim) {
        if (snapshot.soul.id !== expected) throw new Error("Akuma soul does not match its coordinate");
        return { snapshot, soul: snapshot.soul, currentLife: observedLife(snapshot, "free") };
      }
    } finally {
      claim?.release();
    }
  } catch (error) {
    if (isHeartAbsent(error) && !(await heartExists(paths))) return unborn();
    throw error;
  }
  // A Body may have finished during the read. Once Soul was witnessed,
  // loss of custody during the protected recheck must fail the observation.
  return bornObservation(paths, expected, (leash) => read(paths, leash), snapshot);
}

export async function isCoordinateRunning(paths: AkumaPaths, expected: AkumaId): Promise<boolean> {
  let claim: Pick<HeldAkumaLeash, "release"> | null;
  try {
    claim = await HeldAkumaLeash.try(paths, "observe");
  } catch (error) {
    if (isHeartAbsent(error) && !(await heartExists(paths))) return false;
    throw error;
  }
  if (claim !== null) {
    claim.release();
    return false;
  }
  const snapshot = await readLifeSnapshot(paths).catch((error: unknown) => {
    if (isHeartAbsent(error)) return null;
    throw error;
  });
  if (!snapshot?.soul) return false;
  const observed = await bornObservation(paths, expected, () => readLifeSnapshot(paths), snapshot);
  return observed.currentLife === "running";
}

export async function readCoordinateLife(paths: AkumaPaths, expected: AkumaId) {
  const observed = await observeCoordinate(paths, expected, (target) => readLifeSnapshot(target));
  return "currentLife" in observed ? observed.currentLife : observed.life;
}

export async function rosterListRow(
  paths: AkumaPaths,
  expected: AkumaId,
  workMode: RosterWorkMode = "never",
): Promise<AkumaBoardRow> {
  const observed = await observeCoordinate(paths, expected, (paths, leash) =>
    readRosterSnapshot(paths, workMode === "running" && leash === "free" ? "never" : workMode),
  );
  if ("currentLife" in observed) {
    const lifeAtValue = lifeAt(
      observed.currentLife,
      observed.snapshot.latestBody,
      observed.snapshot.latestKill,
      observed.soul.createdAt,
    );
    const { lastActivityAt, pending, surveillants, work } = observed.snapshot;
    return {
      kind: "born",
      id: observed.soul.id,
      life: observed.currentLife,
      ...(lifeAtValue === null ? {} : { lifeAt: lifeAtValue }),
      ...(lastActivityAt === null ? {} : { lastActivityAt }),
      ...(pending === 0 ? {} : { pending }),
      ...(work === undefined ? {} : { work: rosterWork(observed, work) }),
      ...(surveillants.kind === "known"
        ? { surveillants: surveillants.owners }
        : { warnings: [`surveillance unavailable: ${surveillants.diagnostic}`] }),
    };
  }
  return observed;
}

async function bornObservation<T extends Pick<HeartSnapshot, "soul" | "latestBody" | "latestKill">>(
  paths: AkumaPaths,
  expected: AkumaId,
  read: (leash: LeashProbe) => Promise<T>,
  snapshot?: T,
  witness?: (snapshot: T) => void,
) {
  const fresh = async (leash: LeashProbe) => {
    try {
      return await read(leash);
    } catch (error) {
      if (isHeartAbsent(error)) throw akumaNotBornError(expected);
      throw error;
    }
  };
  const identify = (facts: T): Soul => {
    const soul = facts.soul;
    if (soul === null) throw akumaNotBornError(expected);
    if (soul.id !== expected) throw new Error("Akuma soul does not match its coordinate");
    // Exact retained evidence can outlive an unavailable fresh life judgment.
    witness?.(facts);
    return soul;
  };
  snapshot ??= await fresh("held");
  let soul = identify(snapshot);
  const claim = await HeldAkumaLeash.try(paths, "observe");
  try {
    if (claim !== null) {
      snapshot = await fresh("free");
      soul = identify(snapshot);
    }
    const currentLife = observedLife(snapshot, claim === null ? "held" : "free");
    return { snapshot, soul, currentLife };
  } finally {
    claim?.release();
  }
}

export async function readRetirementObservation(paths: AkumaPaths, id: AkumaId) {
  try {
    return await bornObservation(paths, id, async () => {
      const snapshot = await readRetirementSnapshot(paths);
      if (snapshot === null) throw akumaNotBornError(id);
      return snapshot;
    });
  } catch (error) {
    if (isKeiyakuError(error, "akuma-not-born")) return null;
    throw error;
  }
}

function observedLife(snapshot: Pick<HeartSnapshot, "latestBody" | "latestKill">, leash: LeashProbe) {
  return life({ leash, body: snapshot.latestBody, kill: snapshot.latestKill });
}

export type OutcomeObserver = (akumaId: AkumaId, historyIds: readonly string[]) => Promise<void>;
export async function observeOutcomeRows(
  id: AkumaId,
  rows: readonly ActivityRow[],
  observer?: OutcomeObserver,
): Promise<void> {
  const ids = rows.flatMap((row) => (row.kind === "outcome" ? [`turn/${row.turnSequence}`] : []));
  if (ids.length > 0) await observer?.(id, ids);
}
export async function observeStatusOutcome(status: AkumaStatus, observer?: OutcomeObserver): Promise<void> {
  if (status.outcome !== undefined) await observer?.(status.id, [status.outcome.turn]);
}

export type LiveStatusObservation = Readonly<{ status: AkumaStatus; rows: readonly TimelineItem[] }>;
export type WaitStatusObservation = WaitFacts & Readonly<{ id: AkumaId; life: AkumaStatus["life"] }>;

async function projectStatus(
  world: string,
  {
    latestBody: body,
    lastActivityAt,
    surveillants,
    soul,
  }: Pick<HeartSnapshot, "latestBody"> & {
    lastActivityAt: string | null;
    surveillants?: SurveillanceAudience;
    soul: Soul;
  },
  currentLife: AkumaStatus["life"],
  rows: readonly ActivityRow[],
  turnTiming: TurnTiming | undefined,
): Promise<AkumaStatus> {
  const closure = currentLife === "killed" ? localClosure(body) : undefined;
  const warnings: string[] = [];
  if (closure) warnings.push(closure, body?.hung?.diagnostic ?? "provider stop unconfirmed");
  if (surveillants?.kind === "unavailable") warnings.push(`surveillance unavailable: ${surveillants.diagnostic}`);
  const origin = await World.prove(world)
    .then((path) => readOrigin(path, soul.id))
    .catch((error: unknown) => {
      warnings.push(`attribution unavailable: ${boundedDiagnostic(error)}`);
      return null;
    });
  return {
    kind: "akuma",
    id: soul.id,
    birth: projectAkumaBirth(soul, origin?.caller),
    life: currentLife,
    cwd: soul.cwd,
    provider: soul.provider.name,
    ...(soul.options.model === undefined ? {} : { model: soul.options.model }),
    ...(surveillants?.kind === "known" ? { surveillants: surveillants.owners } : {}),
    ...(warnings.length ? { warnings } : {}),
    ...summarizeFrontier(rows, drivingBody(body, currentLife), turnTiming),
    ...(lastActivityAt === null ? {} : { lastActivityAt }),
  };
}

/** Operation-scoped read custody, with no cached fact or presentation fallback. */
export function createLiveStatusReader(paths: AkumaPaths, expected: AkumaId) {
  const reader = createStatusFactReader(paths);
  const world = worldRootForAkumaPaths(paths);
  return {
    clear: reader.clear,
    async tellOutcome(
      id: string,
      includeLive: boolean,
      signal?: AbortSignal,
      beforeRead?: () => void,
      witness?: (end: TurnEndFact) => void,
    ) {
      const observed = await bornObservation(
        paths,
        expected,
        () => {
          beforeRead?.();
          return reader.tellOutcome(id, includeLive, signal);
        },
        undefined,
        ({ end }) => {
          if (end !== undefined) witness?.(end);
        },
      );
      const { tell, live, refusal } = observed.snapshot;
      const exact = { tell, refusal, life: observed.currentLife };
      if (live === undefined) return { ...exact, live };
      return {
        ...exact,
        async live() {
          signal?.throwIfAborted();
          if ("error" in live) throw live.error;
          const rows = live.timeline.map(projectFact);
          const status = await projectStatus(
            world,
            { latestBody: observed.snapshot.latestBody, lastActivityAt: live.lastActivityAt, soul: observed.soul },
            exact.life,
            rows,
            live.turnTiming,
          );
          return {
            status,
            rows: collapseCompactTimeline(rows).map(
              (row) =>
                status.recent?.find(
                  (entry): entry is TimelineItem => entry.kind !== "gap" && entry.id === row.sequence,
                ) ?? compactTimelineItem(row),
            ),
          };
        },
      };
    },
    async wait(
      detail: WaitFactDetail,
      signal: AbortSignal | undefined,
      beforeRead: () => void,
      witness: (
        snapshot: Pick<WaitFacts, "outcome" | "reportFrontier" | "lastActivityAt" | "timelineFrontier">,
      ) => void,
    ): Promise<WaitStatusObservation> {
      const observed = await bornObservation<WaitFacts>(
        paths,
        expected,
        (leash) => {
          beforeRead();
          return reader.wait(detail, (value) => drivingBody(value.latestBody, observedLife(value, leash)), signal);
        },
        undefined,
        witness,
      );
      return { ...observed.snapshot, id: expected, life: observed.currentLife };
    },
  };
}

export async function bornStatus(paths: AkumaPaths, expected: AkumaId): Promise<AkumaStatus> {
  const world = worldRootForAkumaPaths(paths);
  const { snapshot, soul, currentLife } = await bornObservation(paths, expected, () => readStatusSnapshot(paths));
  return await projectStatus(
    world,
    { ...snapshot, soul },
    currentLife,
    snapshot.timeline.map(projectFact),
    snapshot.turnTiming,
  );
}

function rosterWork(
  {
    snapshot,
    currentLife,
  }: Readonly<{ snapshot: Pick<HeartSnapshot, "latestBody">; currentLife: AkumaStatus["life"] }>,
  work: NonNullable<Awaited<ReturnType<typeof readRosterSnapshot>>["work"]>,
): NonNullable<AkumaBoardRow["work"]> {
  if (work.kind === "unavailable") return work;
  try {
    return projectCurrentWork(
      work.timeline.map(projectFact),
      drivingBody(snapshot.latestBody, currentLife),
      work.turnTiming,
    );
  } catch (cause) {
    return { kind: "unavailable", cause };
  }
}

export type ExecutionProgress = "settled" | "advancing" | "stopped";
export function executionProgress(
  life: AkumaStatus["life"],
  pending: boolean,
  wake: "launching" | "settled" | "failed" = "settled",
): ExecutionProgress {
  if (wake === "launching" || life === "running") return "advancing";
  if (wake === "failed") return "stopped";
  if (life === "asleep") return pending ? "advancing" : "settled";
  return "stopped";
}
export function waitComplete(life: AkumaStatus["life"], pending: boolean): boolean {
  return executionProgress(life, pending) !== "advancing";
}

export type WaitReason = "completed" | "deadline";
