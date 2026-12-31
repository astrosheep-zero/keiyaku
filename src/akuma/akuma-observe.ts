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
  readSeal,
  type HeartSnapshot,
  type Soul,
  type TimelineFact,
  type TurnEndFact,
  type WaitFactDetail,
  type WaitFacts,
} from "./heart/index.js";
import { pathsForAkumaId, worldRootForAkumaPaths, type AkumaId, type AkumaPaths } from "./identity.js";
import {
  drivingBody,
  localClosure,
  type LeashProbe,
  type SurveillanceAudience,
  type TurnTiming,
} from "./heart/facts.js";
import { projectFact, type ActivityRow, type TimelineItem } from "./projection.js";
import { collapseCompactTimeline, compactTimelineItem } from "./timeline-text.js";
import { projectCurrentWork, summarizeFrontier, type CurrentWork } from "./status-projection.js";
import { resolveProviderExecution } from "./providers/index.js";
import { abortableDelay } from "./abort.js";
import { World, type WorldRoot } from "../world.js";
import type { AkumaBoardRow, AkumaStatus } from "./akuma.js";

async function observeCoordinate<T extends Pick<HeartSnapshot, "soul" | "latestBody" | "latestKill">>(
  paths: AkumaPaths,
  expected: AkumaId,
  read: (paths: AkumaPaths) => Promise<T>,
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
      snapshot = await read(paths).catch((error: unknown) => {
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
  return bornObservation(paths, expected, () => read(paths), snapshot);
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
  const observed = await observeCoordinate(paths, expected, readLifeSnapshot);
  return "currentLife" in observed ? observed.currentLife : observed.life;
}

export async function rosterListRow(paths: AkumaPaths, expected: AkumaId, includeWork = false): Promise<AkumaBoardRow> {
  const observed = await observeCoordinate(paths, expected, (paths) => readRosterSnapshot(paths, includeWork));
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

function statusProjector(world: string) {
  return async function projectStatus(
    snapshot: Pick<HeartSnapshot, "latestSession" | "latestBody"> & {
      lastActivityAt: string | null;
      surveillants?: SurveillanceAudience;
    },
    soul: Soul,
    currentLife: AkumaStatus["life"],
    rows: readonly ActivityRow[],
    turnTiming: TurnTiming | undefined,
  ): Promise<AkumaStatus> {
    const resumeUnsupported =
      currentLife === "stranded" &&
      snapshot.latestSession?.provider === soul.provider.name &&
      (await resolveProviderExecution(soul.provider)).adapter.resume === undefined;
    const body = snapshot.latestBody;
    const closure = currentLife === "killed" ? localClosure(body) : undefined;
    const warnings = resumeUnsupported ? ["resume-unsupported"] : [];
    if (closure) warnings.push(closure, body?.hung?.diagnostic ?? "provider stop unconfirmed");
    const { surveillants } = snapshot;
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
      ...(snapshot.lastActivityAt === null ? {} : { lastActivityAt: snapshot.lastActivityAt }),
    };
  };
}

function liveObservation(status: AkumaStatus, rows: readonly ActivityRow[]): LiveStatusObservation {
  return {
    status,
    rows: collapseCompactTimeline(rows).map(
      (row) => status.recent?.find(({ id }) => id === row.sequence) ?? compactTimelineItem(row),
    ),
  };
}

/** Operation-scoped read custody, with no cached fact or presentation fallback. */
export function createLiveStatusReader(paths: AkumaPaths, expected: AkumaId) {
  const reader = createStatusFactReader(paths);
  const projectStatus = statusProjector(worldRootForAkumaPaths(paths));
  const readStatus = async (signal?: AbortSignal) => {
    try {
      const { snapshot, soul, currentLife } = await bornObservation(paths, expected, () => reader.read(signal));
      const rows = snapshot.timeline.map(projectFact);
      return { status: await projectStatus(snapshot, soul, currentLife, rows, snapshot.turnTiming), rows };
    } catch (error) {
      reader.clear();
      throw error;
    }
  };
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
      const { tell, live } = observed.snapshot;
      const exact = { tell, life: observed.currentLife };
      if (live === undefined) return { ...exact, live };
      return {
        ...exact,
        async live() {
          signal?.throwIfAborted();
          if ("error" in live) throw live.error;
          const rows = live.timeline.map(projectFact);
          return liveObservation(
            await projectStatus(observed.snapshot, observed.soul, exact.life, rows, live.turnTiming),
            rows,
          );
        },
      };
    },
    async wait(
      detail: WaitFactDetail,
      signal: AbortSignal | undefined,
      beforeRead: () => void,
      witness: (snapshot: Pick<WaitFacts, "outcome" | "reportFrontier" | "lastActivityAt">) => void,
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
    async status(): Promise<AkumaStatus> {
      return (await readStatus()).status;
    },
    async read(signal?: AbortSignal): Promise<LiveStatusObservation> {
      const { status, rows } = await readStatus(signal);
      return liveObservation(status, rows);
    },
  };
}

export async function bornStatus(paths: AkumaPaths, expected: AkumaId): Promise<AkumaStatus> {
  const reader = createLiveStatusReader(paths, expected);
  try {
    return await reader.status();
  } finally {
    reader.clear();
  }
}
export async function readLiveStatus(
  worldPath: WorldRoot,
  id: AkumaId,
  signal?: AbortSignal,
): Promise<LiveStatusObservation> {
  const reader = createLiveStatusReader(pathsForAkumaId(worldPath, id), id);
  try {
    return await reader.read(signal);
  } finally {
    reader.clear();
  }
}

function currentWork(
  { timeline, turnTiming }: Readonly<{ timeline: readonly TimelineFact[]; turnTiming: TurnTiming | undefined }>,
  body: HeartSnapshot["latestBody"],
  life: AkumaStatus["life"],
): CurrentWork {
  return projectCurrentWork(timeline.map(projectFact), drivingBody(body, life), turnTiming);
}

function rosterWork(
  { snapshot, currentLife }: Readonly<{ snapshot: Pick<HeartSnapshot, "latestBody">; currentLife: AkumaStatus["life"] }>,
  work: NonNullable<Awaited<ReturnType<typeof readRosterSnapshot>>["work"]>,
): NonNullable<AkumaBoardRow["work"]> {
  if (work.kind === "unavailable") return work;
  try {
    return currentWork(work, snapshot.latestBody, currentLife);
  } catch (cause) {
    return { kind: "unavailable", cause };
  }
}

/** Bounded native current work without status/detail or provider capability. */
export async function readAkumaWork(worldPath: WorldRoot, id: AkumaId): Promise<CurrentWork> {
  const paths = pathsForAkumaId(worldPath, id);
  const reader = createStatusFactReader(paths);
  try {
    const { snapshot, currentLife } = await bornObservation(paths, id, () => reader.read(undefined, false));
    return currentWork(snapshot, snapshot.latestBody, currentLife);
  } finally {
    reader.clear();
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
export function defaultWaitComplete(status: AkumaStatus): boolean {
  return waitComplete(status.life, status.pending !== undefined);
}

export type WaitReason = "completed" | "deadline";
export const OBSERVATION_POLL_MS = 100;

export async function waitForObservation<T>(
  input: Readonly<{
    timeoutMs?: number;
    remaining?: () => number;
    signal?: AbortSignal;
    observe(): Promise<T>;
    complete(value: T): boolean;
  }>,
): Promise<Readonly<{ reason: WaitReason; value: T }>> {
  const deadline = input.timeoutMs === undefined ? Infinity : performance.now() + input.timeoutMs;
  const remaining = input.remaining ?? (() => deadline - performance.now());
  for (;;) {
    input.signal?.throwIfAborted();
    const value = await input.observe();
    input.signal?.throwIfAborted();
    if (input.complete(value)) return { reason: "completed", value };
    if (remaining() <= 0) return { reason: "deadline", value };
    await abortableDelay(Math.min(OBSERVATION_POLL_MS, Math.max(0, remaining())), input.signal);
  }
}
