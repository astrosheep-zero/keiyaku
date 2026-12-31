import { basename } from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { z } from "zod";
import { akumaIdFromDirectoryName, parsePublicHistoryId, type AkumaPaths } from "../identity.js";
import { decodeRuntimeModel } from "../provider-recipe.js";
import {
  BodyControlledError,
  HeartUnbornError,
  decodeAgentEvent,
  decodeSessionRow,
  decodeTurnRow,
  drivingBody,
  encodeSessionCoordinate,
  heartCorruptionError,
  insertSessionFact,
  insertSoulFact,
  life,
  localClosure,
  parseHeartJson,
  reportFactSchema,
  setSoulModel,
  soulFact,
  turnColumns,
  type AbnormalBodyEnd,
  type AgentEvent,
  type BodyEnd,
  type BodyFact,
  type ForkPoint,
  type HeartSnapshot,
  type InterruptCompletion,
  type KillFact,
  type LeashProbe,
  type PauseFact,
  type ReportAdmission,
  type ReportFact,
  type ResumeCoordinate,
  type SealFact,
  type SessionFact,
  type SessionRow,
  type Soul,
  type StopFact,
  type SurveillanceAudience,
  type TellDeliveryInput,
  type TellFact,
  type TellReceiptInput,
  type TurnEndFact,
  type ObservedTurnEnd,
  type TurnFact,
  type TurnRow,
  type TurnStartFact,
  type TurnTiming,
} from "./facts.js";
import {
  ACTIVITY_LIMIT,
  activityFactSlice,
  exactTimelineFact,
  currentTurnFacts,
  lastActivityAt,
  lastRetirementActivityAt,
  observeTurnTiming,
  pendingTellSql,
  pruneActivityFacts,
  selectTellFacts,
  statusFacts,
  timelineFrontier,
  waitReportFrontier,
  type TimelineFact,
  type ActivityFactSlice,
} from "./timeline.js";
import {
  createHeartReader,
  insertSealFact,
  isHeartAbsent,
  probeLeash,
  readSealFromLeash,
  sealFact,
  tryLeash,
  withHeartTransaction,
  withReadOnlyHeart,
} from "./storage.js";
export {
  HeartAbsentError,
  classifyHeartSchema,
  checkpointHeartBestEffort,
  initializeHeart,
  isHeartAbsent,
  probeLeash,
} from "./storage.js";
export { createTimelineReader, STREAM_WINDOW } from "./timeline.js";
export type { LostTurn, TimelineFact } from "./timeline.js";
export { BodyControlledError, life, lifeAt } from "./facts.js";
export type {
  AbnormalBodyEnd,
  AkumaLife,
  AkumaOrigin,
  BodyEnd,
  BodyFact,
  InterruptCompletion,
  PauseFact,
  HeartSnapshot,
  KillEvidence,
  ObservedTurnEnd,
  SessionFact,
  Soul,
  TellFact,
  TurnEndFact,
  TurnOutcome,
} from "./facts.js";
export type { ResumeCoordinate } from "../coordinate.js";

export async function readInterruptCompletion(
  paths: AkumaPaths,
  expected: PauseFact,
  signal?: AbortSignal,
): Promise<Extract<InterruptCompletion, { kind: "completed" | "unavailable" }>> {
  const result = await withReadOnlyHeart(paths, (heart) => judgeInterruptBarrier(heart, expected, false), signal);
  return result.kind === "clear" ? { kind: "unavailable", evidence: "untidy" } : result;
}

async function readOrAbsent<T>(
  paths: AkumaPaths,
  read: (heart: DatabaseSync) => T,
  absent: T,
  signal?: AbortSignal,
): Promise<T> {
  try {
    return await withReadOnlyHeart(paths, read, signal);
  } catch (error) {
    if (isHeartAbsent(error)) return absent;
    throw error;
  }
}

export function readHeartSoul(paths: AkumaPaths, signal?: AbortSignal): Promise<Soul | null> {
  return withReadOnlyHeart(paths, soulFact, signal);
}

export function readSoul(paths: AkumaPaths, signal?: AbortSignal): Promise<Soul | null> {
  return readOrAbsent(paths, soulFact, null, signal);
}

export function readLatestBody(paths: AkumaPaths, signal?: AbortSignal): Promise<BodyFact | null> {
  return withReadOnlyHeart(paths, latestBodyFact, signal);
}

export function readHasPendingTell(paths: AkumaPaths, signal?: AbortSignal): Promise<boolean> {
  return withReadOnlyHeart(paths, hasPendingTell, signal);
}

export function readPause(paths: AkumaPaths, signal?: AbortSignal): Promise<PauseFact | null> {
  return withReadOnlyHeart(paths, pauseFact, signal);
}

/** Read the current model and resume promise from the same snapshot. */
export function readResumeSnapshot(paths: AkumaPaths, signal?: AbortSignal) {
  return withReadOnlyHeart(
    paths,
    (heart) => ({ soul: soulFact(heart), latestSession: latestSessionFact(heart) }),
    signal,
  );
}

export function heartExists(paths: AkumaPaths): Promise<boolean> {
  return readOrAbsent(paths, () => true, false);
}

export async function readSeal(paths: AkumaPaths): Promise<SealFact | null> {
  try {
    return await readSealFromLeash(paths);
  } catch (error) {
    if (isHeartAbsent(error)) return null;
    throw error;
  }
}

export async function recordSession(paths: AkumaPaths, input: Omit<SessionFact, "sequence">): Promise<SessionFact> {
  return await withHeartTransaction(paths, (heart) => ({ sequence: insertSessionFact(heart, input), ...input }));
}

export async function appendActivity(
  paths: AkumaPaths,
  input: Readonly<{ turnSequence: number; event: AgentEvent; at: string }>,
): Promise<number> {
  return await withHeartTransaction(paths, (heart) => {
    const sequence = insertActivityFact(heart, input);
    pruneActivityFacts(heart, ACTIVITY_LIMIT);
    return sequence;
  });
}

export type CurrentModelUpdate = "recorded" | "unchanged" | "not-current-body";

/**
 * Admit one runtime-model observation from the Body that is actually running.
 * The model is the one mutable member of an otherwise frozen recipe, so only
 * the exact latest Running Body may move it: evidence that arrives after that
 * Body settled, or from a superseded Body, is refused rather than applied.
 */
export async function recordCurrentModel(
  paths: AkumaPaths,
  input: Readonly<{ bodySequence: number; model: string | undefined }>,
): Promise<CurrentModelUpdate> {
  const model = decodeRuntimeModel(input.model);
  return await withHeartTransaction(paths, (heart) => {
    const body = latestBodyFact(heart);
    if (body === null || body.sequence !== input.bodySequence || body.end !== undefined || body.hung !== undefined) {
      return "not-current-body";
    }
    return setSoulModel(heart, model) ? "recorded" : "unchanged";
  });
}

export function activitySlice(paths: AkumaPaths): Promise<ActivityFactSlice> {
  return withReadOnlyHeart(paths, activityFactSlice);
}

export function readExactHistoryFact(paths: AkumaPaths, selector: Parameters<typeof exactTimelineFact>[1]) {
  return withReadOnlyHeart(paths, (heart) => exactTimelineFact(heart, selector));
}

export type WaitFactDetail = Readonly<{
  reportAfter: number | null | undefined;
  includeTail: boolean;
  includeTiming: boolean;
}>;

/** One observation owns read custody; every read decodes its current transaction. */
export function createStatusFactReader(paths: AkumaPaths) {
  const reader = createHeartReader(paths);
  return {
    wait: (
      { reportAfter, includeTail, includeTiming }: WaitFactDetail,
      driving: (snapshot: WaitLifeFacts) => number | undefined,
      signal?: AbortSignal,
    ): Promise<WaitFacts> =>
      reader.read((heart) => {
        const snapshot = waitLifeFacts(heart);
        const reportFrontier = reportAfter === undefined ? undefined : waitReportFrontier(heart, reportAfter);
        const outcome = latestTurnEndFact(heart);
        const body = driving(snapshot);
        const turn = body === undefined ? null : latestTurnFactForBody(heart, body);
        const open = turn?.end === undefined ? (turn ?? undefined) : undefined;
        let turnTiming: TurnTiming | undefined;
        let activity: readonly TimelineFact[] | undefined;
        let activityDiagnostic: string | undefined;
        if (open !== undefined) {
          try {
            if (includeTiming) {
              turnTiming = { startedAt: open.startedAt };
              turnTiming = observeTurnTiming(heart, open);
            }
            if (includeTail) activity = currentTurnFacts(heart, open.sequence);
          } catch (error) {
            activityDiagnostic = error instanceof Error ? error.message : String(error);
          }
        }
        return {
          ...snapshot,
          reportFrontier,
          timelineFrontier: timelineFrontier(heart),
          outcome,
          openTurn: open?.sequence,
          turnTiming,
          activity,
          activityDiagnostic,
        };
      }, signal),
    tellOutcome: (id: string, includeLive: boolean, signal?: AbortSignal) =>
      reader.read((heart) => {
        const tell = tellFact(heart, id);
        // A retry cannot replace this exact admission's first retained terminal.
        const end = terminalTurnForTell(heart, id);
        const snapshot = { ...lifecycle(heart), tell, end };
        if (!includeLive) return { ...snapshot, live: undefined };
        try {
          return { ...snapshot, live: { ...statusFacts(heart), lastActivityAt: lastActivityAt(heart) } };
        } catch (error) {
          // The exact end remains observable even when optional detail cannot be read.
          return { ...snapshot, live: { error } };
        }
      }, signal),
    clear: reader.clear,
  };
}

export function readStatusSnapshot(paths: AkumaPaths) {
  return withReadOnlyHeart(paths, (heart) => ({
    ...lifecycle(heart),
    lastActivityAt: lastActivityAt(heart),
    surveillants: observeSurveillance(heart),
    ...statusFacts(heart),
  }));
}

type WaitLifeFacts = Pick<HeartSnapshot, "soul" | "latestBody" | "latestKill"> &
  Readonly<{ hasPendingTell: boolean; lastActivityAt: string | null }>;

export type WaitReportFrontier = ReturnType<typeof waitReportFrontier>;

export type WaitFacts = WaitLifeFacts &
  Readonly<{
    reportFrontier: WaitReportFrontier;
    timelineFrontier: number;
    outcome: TurnEndFact | undefined;
    openTurn: number | undefined;
    turnTiming: TurnTiming | undefined;
    activity: readonly TimelineFact[] | undefined;
    activityDiagnostic: string | undefined;
  }>;

function lifecycle(heart: DatabaseSync, id?: Soul["id"]) {
  return {
    soul: id === undefined ? soulFact(heart) : soulAt(heart, id),
    latestBody: latestBodyFact(heart),
    latestKill: latestKillFact(heart),
  };
}

function waitLifeFacts(heart: DatabaseSync): WaitLifeFacts {
  return {
    ...lifecycle(heart),
    hasPendingTell: hasPendingTell(heart),
    lastActivityAt: lastActivityAt(heart),
  };
}

/** Lifecycle probes do not load narration, Tell bodies, or delivery histories. */
export function readLifeSnapshot(paths: AkumaPaths, id?: Soul["id"]) {
  return withReadOnlyHeart(paths, (heart) => lifecycle(heart, id));
}

export type InterruptTellAdmission =
  | Readonly<{
      kind: "not-born";
    }>
  | Readonly<{ kind: "unavailable"; evidence: "hung" | "untidy" }>
  | Readonly<{
      kind: "recorded";
      tell: TellFact;
      barrier?: PauseFact;
    }>;

type TellAdmission = Readonly<{ kind: "not-born" }> | Readonly<{ kind: "recorded"; tell: TellFact }>;

type TellInput = Omit<TellFact, "sequence" | "state" | "deliveries" | "binding">;

function soulAt(heart: DatabaseSync, id: Soul["id"]): Soul | null {
  const soul = soulFact(heart);
  if (soul !== null && soul.id !== id) throw heartCorruptionError("Akuma soul does not match its coordinate");
  return soul;
}

type NewTellStop = Readonly<{ cause: unknown }>;
type TellAdmissionOptions = Readonly<{ signal?: AbortSignal; newTellStop?: NewTellStop }>;

function assertSameTell(tell: TellInput, existing: TellFact, interrupt: boolean): void {
  if (
    existing.body !== tell.body ||
    existing.initiator !== tell.initiator ||
    (!interrupt && existing.recordedAt !== tell.recordedAt)
  )
    throw new Error(`tell ${tell.id} reused different input`);
}

export function recordTell(
  paths: AkumaPaths,
  tell: TellInput,
  options: TellAdmissionOptions & Readonly<{ interrupt: true }>,
): Promise<InterruptTellAdmission>;
export function recordTell(
  paths: AkumaPaths,
  tell: TellInput,
  options?: TellAdmissionOptions & Readonly<{ interrupt?: false }>,
): Promise<TellAdmission>;
export async function recordTell(
  paths: AkumaPaths,
  tell: TellInput,
  options: TellAdmissionOptions & Readonly<{ interrupt?: boolean }> = {},
): Promise<InterruptTellAdmission> {
  const interrupt = options.interrupt === true;
  return await withHeartTransaction(
    paths,
    (heart) => {
      if (soulAt(heart, akumaIdFromDirectoryName(basename(paths.directory)).id) === null) return { kind: "not-born" };
      const existing = tellFact(heart, tell.id);
      if (existing === null && options.newTellStop !== undefined) throw options.newTellStop.cause;
      const body = interrupt ? latestBodyFact(heart) : null;
      const pause = interrupt ? pauseFact(heart) : null;
      if (existing !== null) {
        assertSameTell(tell, existing, interrupt);
        return body !== null && pause !== null && isTellProtectedByPause(heart, tell.id, body.sequence)
          ? { kind: "recorded", tell: existing, barrier: pause }
          : { kind: "recorded", tell: existing };
      }
      if (!interrupt) return recordPendingTell(heart, tell);
      if (body?.hung !== undefined) return { kind: "unavailable", evidence: "hung" };
      if (body === null || (pause !== null && pause.bodySequence !== body.sequence))
        return { kind: "unavailable", evidence: "untidy" };
      const admitted = recordPendingTell(heart, tell);
      const barrier = pause ?? insertInterruptBarrier(heart, body.sequence, tell.id, tell.recordedAt);
      return { ...admitted, barrier };
    },
    options.signal,
  );
}

export async function readSurveillants(paths: AkumaPaths, id: Soul["id"]) {
  try {
    return await withReadOnlyHeart(paths, (heart) => {
      if (soulAt(heart, id) === null) throw new HeartUnbornError(id);
      return observeSurveillance(heart);
    });
  } catch (error) {
    if (isHeartAbsent(error)) throw new HeartUnbornError(id);
    throw error;
  }
}

export async function recordSurveillance(
  paths: AkumaPaths,
  id: Soul["id"],
  owner: string,
  off: boolean,
  signal?: AbortSignal,
): Promise<"recorded" | "unchanged"> {
  try {
    return await withHeartTransaction(
      paths,
      (heart) => {
        if (soulAt(heart, id) === null) throw new HeartUnbornError(id);
        if (!changeSurveillanceFact(heart, owner, off)) return "unchanged";
        pruneActivityFacts(heart, ACTIVITY_LIMIT);
        return "recorded";
      },
      signal,
    );
  } catch (error) {
    if (isHeartAbsent(error)) throw new HeartUnbornError(id);
    throw error;
  }
}

function currentTurn(heart: DatabaseSync, leash: LeashProbe) {
  const body = latestBodyFact(heart);
  const sequence = drivingBody(body, life({ leash, body, kill: latestKillFact(heart) }));
  if (sequence === undefined) return undefined;
  const turn = latestTurnFactForBody(heart, sequence);
  return turn?.end === undefined ? turn : undefined;
}

export async function recordReport(
  paths: AkumaPaths,
  input: Readonly<{ text: string; at: string }>,
  signal?: AbortSignal,
): Promise<ReportAdmission> {
  try {
    const seat = await probeLeash(paths);
    return await withHeartTransaction(
      paths,
      (heart): ReportAdmission => {
        if (soulFact(heart) === null) return { kind: "refused", reason: "not-born" };
        const turn = currentTurn(heart, seat);
        if (!turn) return { kind: "refused", reason: "not-executing" };
        const report = insertReportFact(heart, {
          ...input,
          bodySequence: turn.bodySequence,
          turnSequence: turn.sequence,
        });
        const audience = observeSurveillance(heart);
        if (audience.kind === "known") pruneActivityFacts(heart, ACTIVITY_LIMIT);
        return { kind: "recorded", report, audience };
      },
      signal,
    );
  } catch (error) {
    if (isHeartAbsent(error)) return { kind: "refused", reason: "not-born" };
    throw error;
  }
}

export async function readTell(paths: AkumaPaths, id: string): Promise<TellFact | null> {
  return await withReadOnlyHeart(paths, (heart) => tellFact(heart, id));
}

/** The receipt judge observes only retained witnesses of this exact admitted input. */
export async function readTellAction(paths: AkumaPaths, id: string, signal?: AbortSignal) {
  return await withReadOnlyHeart(
    paths,
    (heart) => {
      const tell = tellFact(heart, id);
      if (tell === null) throw new Error(`Recorded Tell ${id} is missing from Heart`);
      if (tellWasUndelivered(heart, id)) return { kind: "undelivered" } as const;
      const delivery = tell.deliveries[0];
      if (delivery !== undefined) {
        const turn = turnFact(heart, delivery.turnSequence);
        if (turn === null || bodyFact(heart, turn.bodySequence) === null)
          throw heartCorruptionError(`Akuma Tell ${id} delivery has no owning Turn and Body`);
        return { kind: delivery.route, turnSequence: turn.sequence } as const;
      }
      const body = latestBodyFact(heart);
      if (body?.hung !== undefined) return { kind: "hung", diagnostic: body.hung.diagnostic } as const;
      const pause = pauseFact(heart);
      if (pause !== null && pause.bodySequence !== body?.sequence) return { kind: "untidy" } as const;
      if (tell.binding !== undefined) {
        const bound = turnFact(heart, tell.binding.turnSequence);
        if (bound?.bodySequence === body?.sequence && bound?.end?.outcome.kind === "failed")
          return { kind: "submission-failed", diagnostic: bound.end.outcome.diagnostic } as const;
      }
      const control = pause !== null ? "interrupt" : stopFact(heart) !== null ? "stop" : null;
      return { kind: "pending", body, control } as const;
    },
    signal,
  );
}

export async function recordTellDeliveries(paths: AkumaPaths, inputs: readonly TellDeliveryInput[]): Promise<void> {
  await withHeartTransaction(paths, (heart) => {
    let changed = false;
    for (const input of inputs) {
      requireTell(heart, input.tellId);
      const turn = turnFact(heart, input.turnSequence);
      if (turn === null) throw new Error(`unknown Akuma Turn ${input.turnSequence}`);
      if (isTellProtectedByPause(heart, input.tellId, turn.bodySequence)) throw new BodyControlledError();
      changed = insertTellDeliveryFact(heart, input) || changed;
    }
    if (changed) pruneActivityFacts(heart, ACTIVITY_LIMIT, true);
  });
}

export async function recordTellReceipt(paths: AkumaPaths, input: TellReceiptInput): Promise<void> {
  await withHeartTransaction(paths, (heart) => {
    const tellIds =
      input.evidence === "exact" ? [input.tellId] : tellIdsForFence(heart, input.turnSequence, input.fence);
    if (tellIds.length === 0) throw new Error("tell receipt has no delivery mapping");
    const pause = pauseFact(heart);
    const write = tellTerminalWriter(heart, input.kind, input.receivedAt, input.evidence === "exact");
    let changed = false;
    for (const tellId of tellIds) {
      requireTell(heart, tellId);
      if (pause !== null && isTellProtectedByPause(heart, tellId, pause.bodySequence)) throw new BodyControlledError();
      changed = write(tellId) || changed;
    }
    if (changed) pruneActivityFacts(heart, ACTIVITY_LIMIT, true);
  });
}

export async function readStopEvidence(paths: AkumaPaths, sequence: number, signal: AbortSignal) {
  return await withReadOnlyHeart(
    paths,
    (heart) => {
      const latest = latestBodyFact(heart);
      const body = latest?.sequence === sequence ? latest : null;
      if (killFactForBody(heart, sequence) !== null) {
        const stopped = body ?? bodyFact(heart, sequence);
        return { body, outcome: localClosure(stopped) ?? "killed" } as const;
      }
      if (body?.hung !== undefined) return { body, outcome: "hung" } as const;
      return { body, outcome: body === null ? "unavailable" : undefined } as const;
    },
    signal,
  );
}

export async function requestStop(
  paths: AkumaPaths,
  at: string,
  signal?: AbortSignal,
  owner?: string,
): Promise<
  | Readonly<{ kind: "requested"; body: BodyFact; newlyRequested: boolean }>
  | Readonly<{ kind: "witnessed"; body: BodyFact }>
  | Readonly<{ kind: "already-killed" | "already-stopped" | "hung" | "unavailable"; body: BodyFact | null }>
> {
  const seat = await HeldAkumaLeash.try(paths, "observe");
  try {
    return await withHeartTransaction(
      paths,
      (heart) => {
        const id = akumaIdFromDirectoryName(basename(paths.directory)).id;
        if (soulAt(heart, id) === null) throw new HeartUnbornError(id);
        const body = latestBodyFact(heart);
        if (body === null) return { kind: seat === null ? "unavailable" : "already-stopped", body };
        if (latestKillFact(heart)?.bodySequence === body.sequence) return { kind: "already-killed", body };
        if (body.end === "exited" && !body.hung) return { kind: "already-stopped", body };
        if (seat !== null) {
          insertKillFact(heart, body.sequence, at);
          if (stopFact(heart)?.bodySequence === body.sequence) deleteControl(heart, "stop");
          return { kind: "witnessed", body };
        }
        if (body.hung !== undefined) return { kind: "hung", body };
        const existing = stopFact(heart);
        if (existing === null) insertStopControl(heart, body.sequence, at, owner);
        else if (existing.bodySequence !== body.sequence) throw new Error("Akuma stop target is not the latest Body");
        return { kind: "requested", body, newlyRequested: existing === null };
      },
      signal,
    );
  } finally {
    seat?.release();
  }
}

export async function breakBody(
  paths: AkumaPaths,
  input: Readonly<{ sequence: number; end: Exclude<BodyEnd, "exited">; at: string }>,
): Promise<AbnormalBodyEnd | undefined> {
  return await withHeartTransaction(paths, (heart) => endBodyFact(heart, input));
}

/** The owning Body calls this only after proving its provider custody retired. */
export async function cancelBodyTurns(
  paths: AkumaPaths,
  input: Readonly<{ bodySequence: number; at: string }>,
): Promise<readonly ObservedTurnEnd[]> {
  return await withHeartTransaction(paths, (heart) => {
    const body = latestBodyFact(heart);
    if (
      body?.sequence !== input.bodySequence ||
      body.hung !== undefined ||
      (body.end !== undefined && body.end !== "put-down")
    )
      throw new Error(`Akuma Body ${input.bodySequence} cannot settle controlled cancellation`);
    const pause = pauseFact(heart);
    const stop = stopFact(heart);
    const controllers = [
      ...(pause?.bodySequence === input.bodySequence && pause.frontierTellId !== undefined
        ? [tellFact(heart, pause.frontierTellId)?.initiator]
        : []),
      ...(stop?.bodySequence === input.bodySequence && stop.owner !== undefined ? [stop.owner] : []),
    ].filter((owner) => owner !== undefined);
    const canceled = openTurnsForBody(heart, input.bodySequence).map((turnSequence) =>
      admitTurnEnd(heart, { turnSequence, outcome: { kind: "canceled" }, completedAt: input.at }, controllers),
    );
    endBodyFact(heart, { sequence: input.bodySequence, end: "put-down", at: input.at });
    pruneAfterTurnEnds(heart, canceled);
    return canceled;
  });
}

export async function beginTurn(
  paths: AkumaPaths,
  input: Readonly<{ bodySequence: number; startedAt: string; initiator?: string }>,
): Promise<TurnStartFact> {
  return await withHeartTransaction(paths, (heart) => {
    if (pauseFact(heart)?.bodySequence === input.bodySequence) throw new BodyControlledError();
    if (stopFact(heart)?.bodySequence === input.bodySequence) throw new BodyControlledError();
    const sequence = Number(heart.prepare("INSERT INTO timeline(kind) VALUES ('turn-start')").run().lastInsertRowid);
    heart
      .prepare("INSERT INTO turns(sequence, body_sequence, started_at, initiator) VALUES (?, ?, ?, ?)")
      .run(sequence, input.bodySequence, input.startedAt, input.initiator ?? null);
    pruneActivityFacts(heart, ACTIVITY_LIMIT);
    const { bodySequence, startedAt, initiator } = input;
    return { kind: "turn-start", sequence, bodySequence, startedAt, ...(initiator === undefined ? {} : { initiator }) };
  });
}

export async function bindTellsToTurn(
  paths: AkumaPaths,
  input: Readonly<{ turnSequence: number; tellIds: readonly string[]; boundAt: string }>,
): Promise<void> {
  await withHeartTransaction(paths, (heart) => {
    const turn = turnFact(heart, input.turnSequence);
    if (turn === null) throw new Error(`Akuma Turn ${input.turnSequence} is missing`);
    for (const tellId of input.tellIds) {
      requireTell(heart, tellId);
      if (isTellProtectedByPause(heart, tellId, turn.bodySequence)) throw new BodyControlledError();
      insertTellBindingFact(heart, { tellId, turnSequence: input.turnSequence, boundAt: input.boundAt });
    }
  });
}

export async function readOpenBoundTurns(paths: AkumaPaths, bodySequence: number): Promise<readonly number[]> {
  return await withReadOnlyHeart(paths, (heart) => openBoundTurns(heart, bodySequence));
}

export async function failOpenBoundTurns(
  paths: AkumaPaths,
  input: Readonly<{ bodySequence: number; diagnostic: string; completedAt: string }>,
): Promise<readonly ObservedTurnEnd[]> {
  return await withHeartTransaction(paths, (heart) => {
    const failed = openBoundTurns(heart, input.bodySequence).map((turnSequence) =>
      admitTurnEnd(heart, {
        turnSequence,
        outcome: { kind: "failed", diagnostic: input.diagnostic },
        completedAt: input.completedAt,
      }),
    );
    pruneAfterTurnEnds(heart, failed);
    return failed;
  });
}

export async function readTurn(paths: AkumaPaths, sequence: number): Promise<TurnFact | null> {
  return await withReadOnlyHeart(paths, (heart) => turnFact(heart, sequence));
}

export async function readLatestTurnForBody(paths: AkumaPaths, bodySequence: number): Promise<TurnFact | null> {
  return await withReadOnlyHeart(paths, (heart) => latestTurnFactForBody(heart, bodySequence));
}

type TurnEndInput = Omit<TurnEndFact, "kind" | "sequence">;

function pruneAfterTurnEnds(heart: DatabaseSync, terminals: readonly ObservedTurnEnd[]): void {
  // Maintenance also consults surveillance. Do not let unreadable optional
  // audience evidence re-enter the native admission as a maintenance failure.
  if (terminals.length > 0 && terminals.every(({ audience }) => audience.kind === "known"))
    pruneActivityFacts(heart, ACTIVITY_LIMIT, true);
}

export async function endTurn(paths: AkumaPaths, input: TurnEndInput): Promise<ObservedTurnEnd> {
  return await withHeartTransaction(paths, (heart) => {
    const terminal = admitTurnEnd(heart, input);
    pruneAfterTurnEnds(heart, [terminal]);
    return terminal;
  });
}

export async function finishBodyIfIdle(
  paths: AkumaPaths,
  input: Readonly<{ sequence: number; at: string }>,
): Promise<Readonly<{ kind: "controlled" | "finished" } | { kind: "pending"; tells: readonly string[] }>> {
  return await withHeartTransaction(paths, (heart) => {
    if (stopFact(heart)?.bodySequence === input.sequence || pauseFact(heart)?.bodySequence === input.sequence) {
      return { kind: "controlled" };
    }
    const tells = heart
      .prepare(`SELECT id FROM tells WHERE ${pendingTellSql} ORDER BY sequence`)
      .all()
      .map(({ id }) => id as string);
    if (tells.length > 0) return { kind: "pending", tells };
    heart
      .prepare("UPDATE bodies SET end = 'exited', ended_at = ? WHERE sequence = ? AND end IS NULL")
      .run(input.at, input.sequence);
    return { kind: "finished" };
  });
}

export type BodyControlSnapshot = Pick<HeartSnapshot, "soul" | "pending" | "stop" | "pause">;

export function createBodyHeartReader(paths: AkumaPaths) {
  const reader = createHeartReader(paths);
  return {
    clear: reader.clear,
    async read(): Promise<BodyControlSnapshot> {
      try {
        return await reader.read((heart) => ({
          soul: soulFact(heart),
          pending: pendingTellFacts(heart),
          stop: stopFact(heart),
          pause: pauseFact(heart),
        }));
      } catch (error) {
        if (isHeartAbsent(error)) return { soul: null, pending: [], stop: null, pause: null };
        throw error;
      }
    },
  };
}

export function readRosterSnapshot(paths: AkumaPaths, includeWork = false) {
  return withReadOnlyHeart(paths, (heart) => {
    const roster = {
      ...lifecycle(heart),
      lastActivityAt: lastActivityAt(heart),
      pending: pendingTellCount(heart),
      surveillants: observeSurveillance(heart),
    };
    if (!includeWork || roster.soul === null) return { ...roster, work: undefined };
    try {
      return { ...roster, work: { kind: "read" as const, ...statusFacts(heart) } };
    } catch (cause) {
      return { ...roster, work: { kind: "unavailable" as const, cause } };
    }
  });
}

export function readRetirementSnapshot(paths: AkumaPaths) {
  return readOrAbsent(
    paths,
    (heart) => ({
      ...lifecycle(heart),
      hasPendingTell: hasPendingTell(heart),
      retirementActivityAt: lastRetirementActivityAt(heart),
    }),
    null,
  );
}

export async function readHeart(paths: AkumaPaths, signal?: AbortSignal): Promise<HeartSnapshot> {
  return readOrAbsent(
    paths,
    (heart) => ({
      ...lifecycle(heart),
      latestSession: latestSessionFact(heart),
      pending: pendingTellFacts(heart),
      stop: stopFact(heart),
      pause: pauseFact(heart),
    }),
    {
      soul: null,
      latestBody: null,
      latestSession: null,
      pending: [],
      latestKill: null,
      stop: null,
      pause: null,
    },
    signal,
  );
}

/** Read the addressed actor's Soul and open Turn initiator in one strict observation. */
export async function readActorObservation(paths: AkumaPaths, id: Soul["id"]) {
  try {
    const seat = await probeLeash(paths);
    return await withReadOnlyHeart(paths, (heart) => {
      const soul = soulAt(heart, id);
      if (soul === null) return null;
      return { soul, initiator: currentTurn(heart, seat)?.initiator };
    });
  } catch (error) {
    if (isHeartAbsent(error)) return null;
    throw error;
  }
}

export async function readLastAnsweredTurn(paths: AkumaPaths): Promise<TurnFact | null> {
  return await withReadOnlyHeart(paths, lastAnsweredTurnFact);
}

export async function readForkPoint(paths: AkumaPaths, historyId: string): Promise<ForkPoint | null> {
  const turnSequence = parsePublicHistoryId(historyId);
  if (turnSequence === null) return null;
  try {
    return await withReadOnlyHeart(paths, (heart) => {
      const turn = selectTurn(heart, "WHERE outcome = 'answered' AND sequence = ?", turnSequence);
      const outcome = turn?.end?.outcome;
      if (outcome?.kind !== "answered" || outcome.historyId === undefined) return null;
      const recipe = sessionFactForCoordinate(heart, outcome.session);
      if (recipe === null) throw new Error(`Akuma fork point ${historyId} has no session recipe`);
      // The source's current model is the admitted child selection. The session
      // row's obsolete copy is dropped, and an absent current model stays absent.
      const current = soulFact(heart)?.options.model;
      return {
        historyId: outcome.historyId,
        session: outcome.session,
        provider: recipe.provider,
        cwd: recipe.cwd,
        options: { ...recipe.options, ...(current === undefined ? {} : { model: current }) },
      };
    });
  } catch (error) {
    if (isHeartAbsent(error)) return null;
    throw error;
  }
}

export class HeldAkumaLeash {
  private closed = false;
  private bodySequence: number | undefined;

  private constructor(private readonly database: DatabaseSync) {}

  static async try(paths: AkumaPaths, mode: "observe"): Promise<Pick<HeldAkumaLeash, "release"> | null>;
  static async try(paths: AkumaPaths): Promise<HeldAkumaLeash | null>;
  static async try(paths: AkumaPaths, mode?: "observe"): Promise<HeldAkumaLeash | null> {
    const database = await tryLeash(paths, mode);
    return database === null ? null : new HeldAkumaLeash(database);
  }

  async birth(
    paths: AkumaPaths,
    soul: Soul,
    session?: Omit<SessionFact, "sequence">,
    owner?: string,
  ): Promise<"born" | "already-born" | "sealed"> {
    if (sealFact(this.database) !== null) return "sealed";
    return await withHeartTransaction(paths, (heart) => {
      if (soulFact(heart) !== null) return "already-born";
      insertSoulFact(heart, soul);
      if (session !== undefined) insertSessionFact(heart, session);
      changeSurveillanceFact(heart, owner, false, soul.createdAt);
      return "born";
    });
  }

  async sealIfUnborn(paths: AkumaPaths, input: Readonly<{ evidence: string; at: string }>): Promise<"born" | "sealed"> {
    if (sealFact(this.database) !== null) return "sealed";
    if ((await withReadOnlyHeart(paths, soulFact)) !== null) return "born";
    insertSealFact(this.database, input);
    this.database.exec("COMMIT");
    this.closed = true;
    this.database.close();
    return "sealed";
  }

  readSeal(): SealFact | null {
    return sealFact(this.database);
  }

  async completeInterruptBarrier(
    paths: AkumaPaths,
    expected?: PauseFact,
    signal?: AbortSignal,
  ): Promise<InterruptCompletion> {
    if (this.closed) throw new Error("Akuma interrupt completion requires a held leash");
    return await withHeartTransaction(paths, (heart) => judgeInterruptBarrier(heart, expected), signal);
  }

  /** An idle wake holder may settle only the exact still-unsubmitted input. */
  async settleUndeliveredTell(paths: AkumaPaths, tellId: string, signal: AbortSignal): Promise<boolean> {
    if (this.closed || this.bodySequence !== undefined) throw new Error("Tell settlement requires an idle held leash");
    return await withHeartTransaction(
      paths,
      (heart) => {
        const body = latestBodyFact(heart);
        if (body !== null && (body.end === undefined || body.hung !== undefined)) return false;
        const tell = tellFact(heart, tellId);
        if (tell === null || tell.deliveries.length !== 0) return false;
        if (tell.state === "told") return tellWasUndelivered(heart, tellId);
        return tellTerminalWriter(heart, "undelivered", new Date().toISOString(), true)(tellId);
      },
      signal,
    );
  }

  async recordBody(paths: AkumaPaths, input: Readonly<{ leashTakenAt: string }>): Promise<BodyFact> {
    if (this.closed || this.bodySequence !== undefined) throw new Error("Akuma leash cannot start another Body");
    const sequence = await withHeartTransaction(paths, (heart) => {
      const completion = judgeInterruptBarrier(heart);
      if (completion.kind === "unavailable") throw new BodyControlledError();
      const predecessor = latestBodyFact(heart);
      if (predecessor?.hung !== undefined) throw new Error("Akuma successor is permanently gated by hung custody");
      const stop = stopFact(heart);
      if (stop !== null) {
        if (predecessor?.sequence === stop.bodySequence && predecessor.end === "put-down")
          insertKillFact(heart, stop.bodySequence, stop.requestedAt);
        deleteControl(heart, "stop");
      }
      return Number(
        heart.prepare("INSERT INTO bodies(leash_taken_at) VALUES (?)").run(input.leashTakenAt).lastInsertRowid,
      );
    });
    this.bodySequence = sequence;
    return { sequence, leashTakenAt: input.leashTakenAt };
  }

  async recordBodyHung(paths: AkumaPaths, input: Readonly<{ sequence: number; diagnostic: string; at: string }>) {
    if (this.closed || this.bodySequence !== input.sequence) {
      throw new Error(`Akuma Body ${input.sequence} is not owned by this leash`);
    }
    return await withHeartTransaction(paths, (heart) => markBodyHung(heart, input));
  }

  async settleStop(paths: AkumaPaths, expectedBodySequence: number, signal?: AbortSignal): Promise<boolean> {
    return await withHeartTransaction(
      paths,
      (heart) => {
        const target = stopFact(heart);
        if (target === null) return killFactForBody(heart, expectedBodySequence) !== null;
        if (target.bodySequence !== expectedBodySequence) {
          throw new Error("Akuma stop target changed while kill was in progress");
        }
        const latest = latestBodyFact(heart);
        if (latest?.sequence !== target.bodySequence) throw new Error("Akuma stop target is not the latest Body");
        if (latest.hung || latest.end === "exited") return false;
        if (latestKillFact(heart)?.bodySequence !== target.bodySequence)
          insertKillFact(heart, target.bodySequence, target.requestedAt);
        deleteControl(heart, "stop");
        return true;
      },
      signal,
    );
  }

  release(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.database.exec("ROLLBACK");
    } finally {
      this.database.close();
    }
  }
}

type BodyRow = Readonly<{
  sequence: number;
  leash_taken_at: string;
  hung_diagnostic: string | null;
  hung_at: string | null;
  end: BodyEnd | null;
  ended_at: string | null;
}>;

function decodeBodyRow(row: BodyRow): BodyFact {
  return {
    sequence: row.sequence,
    leashTakenAt: row.leash_taken_at,
    ...(row.hung_diagnostic === null ? {} : { hung: { diagnostic: row.hung_diagnostic, at: row.hung_at! } }),
    ...(row.end === null ? {} : { end: row.end }),
    ...(row.ended_at === null ? {} : { endedAt: row.ended_at }),
  };
}

function insertKillFact(database: DatabaseSync, bodySequence: number, at: string): void {
  database
    .prepare("INSERT OR IGNORE INTO kills(body_sequence, evidence, at) VALUES (?, 'killed', ?)")
    .run(bodySequence, at);
}

function endBodyFact(
  database: DatabaseSync,
  input: Readonly<{ sequence: number; end: BodyEnd; at: string }>,
): AbnormalBodyEnd | undefined {
  const { sequence: bodySequence, end, at } = input;
  const row = database
    .prepare("UPDATE bodies SET end = ?, ended_at = ? WHERE sequence = ? AND end IS NULL RETURNING hung_at")
    .get(end, at, bodySequence);
  if (end !== "broke-off" || row?.hung_at !== null) return undefined;
  const audience = observeSurveillance(database);
  return { bodySequence, end, at, audience };
}

function markBodyHung(
  database: DatabaseSync,
  input: Readonly<{ sequence: number; diagnostic: string; at: string }>,
): AbnormalBodyEnd {
  const result = database
    .prepare(
      `UPDATE bodies SET hung_diagnostic = ?, hung_at = ?
    WHERE sequence = ? AND hung_diagnostic IS NULL`,
    )
    .run(input.diagnostic, input.at, input.sequence);
  if (result.changes !== 1) throw new Error(`Akuma Body ${input.sequence} cannot record hung custody`);
  const { sequence: bodySequence, at, diagnostic } = input;
  const audience = observeSurveillance(database);
  return { bodySequence, end: "hung", at, diagnostic, audience };
}

const bodyColumns = "sequence, leash_taken_at, hung_diagnostic, hung_at, end, ended_at";

function selectBody(database: DatabaseSync, tail: string, ...args: SQLInputValue[]): BodyFact | null {
  const row = database.prepare(`SELECT ${bodyColumns} FROM bodies ${tail}`).get(...args) as BodyRow | undefined;
  return row === undefined ? null : decodeBodyRow(row);
}

function bodyFact(database: DatabaseSync, sequence: number): BodyFact | null {
  return selectBody(database, "WHERE sequence = ?", sequence);
}

function latestBodyFact(database: DatabaseSync): BodyFact | null {
  return selectBody(database, "ORDER BY sequence DESC LIMIT 1");
}

function selectKill(database: DatabaseSync, tail: string, ...args: SQLInputValue[]): KillFact | null {
  const row = database
    .prepare(`SELECT sequence, body_sequence AS bodySequence, evidence, at FROM kills ${tail}`)
    .get(...args) as KillFact | undefined;
  return row === undefined ? null : { ...row };
}

function latestKillFact(database: DatabaseSync): KillFact | null {
  return selectKill(database, "ORDER BY sequence DESC LIMIT 1");
}

function killFactForBody(database: DatabaseSync, bodySequence: number): KillFact | null {
  return selectKill(database, "WHERE body_sequence = ?", bodySequence);
}

function selectSession(database: DatabaseSync, condition: string, ...args: SQLInputValue[]): SessionFact | null {
  const row = database
    .prepare(
      `SELECT sequence, provider, coordinate_json, cwd, options_json, admitted_at
    FROM sessions ${condition} ORDER BY sequence DESC LIMIT 1`,
    )
    .get(...args) as SessionRow | undefined;
  return row === undefined ? null : decodeSessionRow(row);
}

function latestSessionFact(database: DatabaseSync): SessionFact | null {
  return selectSession(database, "");
}

function sessionFactForCoordinate(database: DatabaseSync, coordinate: ResumeCoordinate): SessionFact | null {
  return selectSession(database, "WHERE coordinate_json = ?", encodeSessionCoordinate(coordinate));
}

function deleteControl(database: DatabaseSync, kind: "pause" | "stop"): void {
  database.prepare("DELETE FROM control WHERE kind = ?").run(kind);
}

function insertStopControl(database: DatabaseSync, bodySequence: number, at: string, owner?: string): void {
  database
    .prepare("INSERT OR IGNORE INTO control(kind, value_json, at) VALUES ('stop', ?, ?)")
    .run(JSON.stringify({ bodySequence, owner }), at);
}

function insertInterruptBarrier(database: DatabaseSync, bodySequence: number, tellId: string, at: string): PauseFact {
  const value = JSON.stringify({ bodySequence, frontierTellId: tellId });
  database.prepare("INSERT INTO control(kind, value_json, at) VALUES ('pause', ?, ?)").run(value, at);
  return { bodySequence, requestedAt: at, frontierTellId: tellId };
}

function judgeInterruptBarrier(database: DatabaseSync, expected?: PauseFact, consume = true): InterruptCompletion {
  const barrier = pauseFact(database);
  if (expected !== undefined && barrier !== null && !samePause(barrier, expected))
    return settledPreviousBarrier(database, expected);
  if (barrier === null) {
    if (expected === undefined) return { kind: "clear" };
    return settledPreviousBarrier(database, expected);
  }
  const latest = latestBodyFact(database);
  if (latest?.sequence !== barrier.bodySequence) return { kind: "unavailable", evidence: "untidy" };
  if (latest.hung !== undefined) return { kind: "unavailable", evidence: "hung" };
  if (latest.end === undefined || !consume) return { kind: "unavailable", evidence: "untidy" };
  deleteControl(database, "pause");
  return { kind: "completed" };
}

function settledPreviousBarrier(database: DatabaseSync, expected: PauseFact): InterruptCompletion {
  const previous = bodyFact(database, expected.bodySequence);
  if (previous?.hung !== undefined) return { kind: "unavailable", evidence: "hung" };
  if (previous?.end !== undefined) return { kind: "completed" };
  return { kind: "unavailable", evidence: "untidy" };
}

function samePause(left: PauseFact, right: PauseFact): boolean {
  return left.bodySequence === right.bodySequence && left.frontierTellId === right.frontierTellId;
}

function stopFact(database: DatabaseSync): StopFact | null {
  const row = database.prepare("SELECT value_json, at FROM control WHERE kind = 'stop'").get() as
    | ControlRow
    | undefined;
  if (row === undefined) return null;
  const value = parseHeartJson<{ bodySequence: unknown; owner?: unknown }>(row.value_json);
  if (!Number.isSafeInteger(value.bodySequence) || (value.bodySequence as number) <= 0) {
    throw new Error("Akuma stop control has an invalid Body sequence");
  }
  if (value.owner !== undefined && (typeof value.owner !== "string" || value.owner === "")) {
    throw new Error("Akuma stop control has an invalid Owner");
  }
  return {
    bodySequence: value.bodySequence as number,
    requestedAt: row.at,
    ...(value.owner === undefined ? {} : { owner: value.owner }),
  };
}

type ControlRow = Readonly<{ value_json: string; at: string }>;

const pauseControlSchema = z
  .object({
    bodySequence: z.number().int().positive(),
    frontierTellId: z
      .string()
      .refine((value) => value.trim() !== "")
      .optional(),
  })
  .strict();

function pauseFact(database: DatabaseSync): PauseFact | null {
  const row = database.prepare("SELECT value_json, at FROM control WHERE kind = 'pause'").get() as
    | ControlRow
    | undefined;
  if (row === undefined) return null;
  let value: z.infer<typeof pauseControlSchema>;
  try {
    value = pauseControlSchema.parse(parseHeartJson<unknown>(row.value_json));
  } catch (error) {
    throw heartCorruptionError("Akuma pause control is malformed", { cause: error });
  }
  if (value.frontierTellId !== undefined) {
    const tell = database.prepare("SELECT 1 FROM tells WHERE id = ?").get(value.frontierTellId);
    if (tell === undefined) throw heartCorruptionError("Akuma pause control references a missing Tell frontier");
  }
  return {
    bodySequence: value.bodySequence,
    requestedAt: row.at,
    ...(value.frontierTellId === undefined ? {} : { frontierTellId: value.frontierTellId }),
  };
}

function isTellProtectedByPause(database: DatabaseSync, tellId: string, bodySequence: number): boolean {
  const pause = pauseFact(database);
  if (pause?.bodySequence !== bodySequence) return false;
  if (pause.frontierTellId === undefined) return true;
  const tell = database.prepare("SELECT sequence FROM tells WHERE id = ?").get(tellId) as
    | { sequence: number }
    | undefined;
  const frontier = database.prepare("SELECT sequence FROM tells WHERE id = ?").get(pause.frontierTellId) as
    | { sequence: number }
    | undefined;
  if (tell === undefined || frontier === undefined)
    throw heartCorruptionError("Akuma pause control references a missing Tell frontier");
  return tell.sequence >= frontier.sequence;
}

function openTurnsForBody(database: DatabaseSync, bodySequence: number): readonly number[] {
  return database
    .prepare("SELECT sequence FROM turns WHERE body_sequence = ? AND end_sequence IS NULL ORDER BY sequence")
    .all(bodySequence)
    .map((row) => Number(row.sequence));
}

function admitTurnEnd(database: DatabaseSync, input: TurnEndInput, excluding: readonly string[] = []): ObservedTurnEnd {
  const audience = observeSurveillance(database, excluding);
  const sequence = Number(database.prepare("INSERT INTO timeline(kind) VALUES ('turn-end')").run().lastInsertRowid);
  const { outcome } = input;
  const answered = outcome.kind === "answered";
  const result = database
    .prepare(
      `UPDATE turns SET end_sequence = ?, outcome = ?, history_id = ?, session_json = ?,
      answer = ?, answer_json = ?, diagnostic = ?, completed_at = ?
      WHERE sequence = ? AND end_sequence IS NULL AND outcome IS NULL RETURNING body_sequence`,
    )
    .get(
      sequence,
      outcome.kind,
      answered ? (outcome.historyId ?? null) : null,
      answered ? encodeSessionCoordinate(outcome.session) : null,
      answered ? outcome.answer : null,
      null,
      outcome.kind === "failed" ? outcome.diagnostic : null,
      input.completedAt,
      input.turnSequence,
    );
  if (result === undefined) throw new Error(`Akuma Turn ${input.turnSequence} is not open`);
  return { ...input, kind: "turn-end", sequence, bodySequence: Number(result.body_sequence), audience };
}

function selectTurn(database: DatabaseSync, tail: string, ...args: SQLInputValue[]): TurnFact | null {
  const row = database.prepare(`SELECT ${turnColumns} FROM turns ${tail}`).get(...args) as TurnRow | undefined;
  return row === undefined ? null : decodeTurnRow(row);
}

function lastAnsweredTurnFact(database: DatabaseSync): TurnFact | null {
  return selectTurn(database, "WHERE outcome = 'answered' ORDER BY end_sequence DESC LIMIT 1");
}

function latestTurnFactForBody(database: DatabaseSync, bodySequence: number): TurnFact | null {
  return selectTurn(database, "WHERE body_sequence = ? ORDER BY sequence DESC LIMIT 1", bodySequence);
}

function latestTurnEndFact(database: DatabaseSync): TurnEndFact | undefined {
  return selectTurn(database, "WHERE end_sequence IS NOT NULL ORDER BY end_sequence DESC LIMIT 1")?.end;
}

function turnFact(database: DatabaseSync, turnSequence: number): TurnFact | null {
  return selectTurn(database, "WHERE sequence = ?", turnSequence);
}

function terminalTurnForTell(database: DatabaseSync, tellId: string): TurnEndFact | undefined {
  return selectTurn(
    database,
    `WHERE sequence = (
    SELECT t.sequence FROM tell_bindings b JOIN turns t ON t.sequence = b.turn_sequence
    WHERE b.tell_id = ? AND t.end_sequence IS NOT NULL
      AND (t.outcome <> 'answered' OR EXISTS (
        SELECT 1 FROM tell_deliveries d WHERE d.tell_id = b.tell_id AND d.turn_sequence = t.sequence
      ))
    ORDER BY b.sequence LIMIT 1
  )`,
    tellId,
  )?.end;
}

function hasPendingTell(database: DatabaseSync): boolean {
  return database.prepare(`SELECT 1 FROM tells WHERE ${pendingTellSql} LIMIT 1`).get() !== undefined;
}

export function insertTellFact(database: DatabaseSync, tell: TellInput): number {
  const sequence = Number(database.prepare("INSERT INTO timeline(kind) VALUES ('tell')").run().lastInsertRowid);
  database
    .prepare("INSERT INTO tells(id, sequence, body, initiator, schema_json, recorded_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(tell.id, sequence, tell.body, tell.initiator ?? null, null, tell.recordedAt);
  return sequence;
}

function tellFact(database: DatabaseSync, id: string): TellFact | null {
  return selectTellFacts(database, "id = ?", id)[0] ?? null;
}

function requireTell(database: DatabaseSync, id: string): void {
  if (database.prepare("SELECT 1 FROM tells WHERE id = ?").get(id) === undefined) throw new Error(`unknown tell ${id}`);
}

function tellWasUndelivered(database: DatabaseSync, id: string): boolean {
  const query = database.prepare(
    "SELECT undelivered FROM tell_terminal_receipts WHERE tell_id = ? AND kind = 'undelivered'",
  );
  return query.get(id)?.undelivered === 1;
}

function insertTellDeliveryFact(database: DatabaseSync, input: TellDeliveryInput): boolean {
  const { tellId, turnSequence, fence, route, deliveredAt } = input;
  const receipt = input.route === "live" ? input.receipt : null;
  const insert = database.prepare(`INSERT OR IGNORE INTO tell_deliveries
    (tell_id, turn_sequence, fence, route, receipt, delivered_at) VALUES (?, ?, ?, ?, ?, ?)`);
  if (insert.run(tellId, turnSequence, fence, route, receipt, deliveredAt).changes === 0) {
    const existing = database
      .prepare("SELECT route, receipt FROM tell_deliveries WHERE tell_id = ? AND turn_sequence = ? AND fence = ?")
      .get(tellId, turnSequence, fence);
    if (existing?.route !== route || existing?.receipt !== receipt)
      throw new Error(`tell delivery ${tellId} has conflicting evidence`);
    return false;
  }
  if (receipt !== "required") tellTerminalWriter(database, receipt ?? route, deliveredAt)(tellId);
  return true;
}

function tellTerminalWriter(database: DatabaseSync, kind: string, at: string, exact = false) {
  const insert =
    database.prepare(`INSERT INTO tell_terminal_receipts(tell_id, kind, received_at, undelivered) VALUES (?, ?, ?, ?)
    ON CONFLICT(tell_id, kind) DO UPDATE SET undelivered = 1 WHERE excluded.undelivered > undelivered`);
  return (id: string) => insert.run(id, kind, at, Number(exact && kind === "undelivered")).changes !== 0;
}

function tellIdsForFence(database: DatabaseSync, turnSequence: number, fence: string): readonly string[] {
  return database
    .prepare(
      `SELECT tell_id FROM tell_deliveries
    WHERE turn_sequence = ? AND fence = ? ORDER BY sequence`,
    )
    .all(turnSequence, fence)
    .map((row) => (row as { tell_id: string }).tell_id);
}

function pendingTellCount(database: DatabaseSync): number {
  return Number(database.prepare(`SELECT COUNT(*) AS n FROM tells WHERE ${pendingTellSql}`).get()!.n);
}

function pendingTellFacts(database: DatabaseSync): readonly TellFact[] {
  return selectTellFacts(database, pendingTellSql);
}

function insertTellBindingFact(
  database: DatabaseSync,
  input: Readonly<{ tellId: string; turnSequence: number; boundAt: string }>,
): void {
  const insert = database.prepare(`INSERT INTO tell_bindings(tell_id, turn_sequence, bound_at) VALUES (?, ?, ?)
    ON CONFLICT(tell_id, turn_sequence) DO NOTHING`);
  insert.run(input.tellId, input.turnSequence, input.boundAt);
}

function openBoundTurns(database: DatabaseSync, bodySequence: number): readonly number[] {
  return database
    .prepare(
      `SELECT DISTINCT turns.sequence AS sequence
    FROM turns
    JOIN tell_bindings ON tell_bindings.turn_sequence = turns.sequence
    WHERE turns.body_sequence = ? AND turns.end_sequence IS NULL
    ORDER BY turns.sequence`,
    )
    .all(bodySequence)
    .map((row) => (row as { sequence: number }).sequence);
}
/** Insert one already-admitted pending Tell into an already-open Heart transaction. */
function recordPendingTell(heart: DatabaseSync, tell: TellInput): Readonly<{ kind: "recorded"; tell: TellFact }> {
  const sequence = insertTellFact(heart, tell);
  changeSurveillanceFact(heart, tell.initiator, false, tell.recordedAt);
  pruneActivityFacts(heart, ACTIVITY_LIMIT);
  return { kind: "recorded", tell: { sequence, ...tell, state: "pending", deliveries: [] } };
}

export function drainPendingTells(
  pending: readonly TellFact[],
  activeTurnSequences: readonly number[] = [],
  pause?: PauseFact | null,
  bodySequence?: number,
): readonly TellFact[] {
  let available = pending;
  if (pause !== undefined && pause !== null && pause.bodySequence === bodySequence) {
    if (pause.frontierTellId === undefined) {
      available = [];
    } else {
      const frontier = pending.find((tell) => tell.id === pause.frontierTellId);
      available = frontier === undefined ? [] : pending.filter((tell) => tell.sequence < frontier.sequence);
    }
  }
  return available.filter(
    (tell) => tell.binding === undefined || !activeTurnSequences.includes(tell.binding.turnSequence),
  );
}

function insertReportFact(database: DatabaseSync, input: Omit<ReportFact, "kind" | "sequence">): ReportFact {
  const sequence = Number(database.prepare("INSERT INTO timeline(kind) VALUES ('report')").run().lastInsertRowid);
  const fact = reportFactSchema.parse({ kind: "report", sequence, ...input });
  database
    .prepare("INSERT INTO reports(sequence, body_sequence, turn_sequence, text, at) VALUES (?, ?, ?, ?, ?)")
    .run(sequence, input.bodySequence, input.turnSequence, input.text, input.at);
  return fact;
}

export function insertActivityFact(
  database: DatabaseSync,
  input: Readonly<{ turnSequence: number; event: AgentEvent; at: string }>,
): number {
  const sequence = Number(database.prepare("INSERT INTO timeline(kind) VALUES ('activity')").run().lastInsertRowid);
  database
    .prepare("INSERT INTO activity(sequence, turn_sequence, event_json, at) VALUES (?, ?, ?, ?)")
    .run(sequence, input.turnSequence, JSON.stringify(decodeAgentEvent(input.event)), input.at);
  return sequence;
}

function observeSurveillance(heart: DatabaseSync, excluding: readonly string[] = []): SurveillanceAudience {
  try {
    const owners = heart
      .prepare(
        `SELECT s.owner FROM surveillance s
      WHERE s.binding_frontier IS NULL
        AND s.sequence = (SELECT MAX(sequence) FROM surveillance WHERE owner = s.owner)
        AND s.owner <> ''
      ORDER BY s.owner`,
      )
      .all()
      .map(({ owner }) => owner as string)
      .filter((owner) => !excluding.includes(owner));
    return { kind: "known", owners };
  } catch (error) {
    return { kind: "unavailable", diagnostic: error instanceof Error ? error.message : String(error) };
  }
}

function changeSurveillanceFact(
  heart: DatabaseSync,
  owner: string | undefined,
  off: boolean,
  at = new Date().toISOString(),
): boolean {
  if (!owner?.trim()) return false;
  const standing =
    heart.prepare("SELECT binding_frontier FROM surveillance WHERE owner = ? ORDER BY sequence DESC LIMIT 1").get(owner)
      ?.binding_frontier === null;
  if (off !== standing) return false;
  const sequence = Number(heart.prepare("INSERT INTO timeline(kind) VALUES ('surveillance')").run().lastInsertRowid);
  heart
    .prepare("INSERT INTO surveillance (sequence, owner, binding_frontier, at) VALUES (?, ?, ?, ?)")
    .run(sequence, owner, off ? 0 : null, at);
  return true;
}
