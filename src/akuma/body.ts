import { projectAkumaBirth } from "./caller.js";
import { recordPluginDiagnostic } from "./plugin-diagnostic.js";
import { abortable, abortableDelay } from "./abort.js";
import { isKeiyakuError, type KeiyakuError } from "../errors.js";
import { BodySupervisor } from "./body-supervisor.js";
import { driveTurn } from "./turn-drive.js";
import {
  HeldAkumaLeash,
  BodyControlledError,
  cancelBodyTurns,
  checkpointHeartBestEffort,
  drainPendingTells,
  failOpenBoundTurns,
  finishBodyIfIdle,
  heartExists,
  isHeartAbsent,
  readHasPendingTell,
  readLatestBody,
  readPause,
  readSoul,
  readOpenBoundTurns,
  readTellAction,
  readTurn,
  type AbnormalBodyEnd,
  type ObservedTurnEnd,
  type Soul,
} from "./heart/index.js";
import { worldRootForAkumaPaths, type AkumaPaths } from "./identity.js";
import { emitPluginSignal } from "../plugin/akuma-signals.js";
import { World, type WorldRoot } from "../world.js";
import type { ProviderAdapter } from "./provider.js";
import type { ExecutionAssociationReader } from "./execution-instructions.js";
import { resolveProviderExecution } from "./providers/index.js";
import {
  observeBodyLaunch,
  type BodyLaunch,
  type BodyLaunchEnd,
  type BodyLauncher,
  type LiveBodyLaunch,
} from "./body-launch.js";

const LEASH_RETRY_MS = 100;
export { CONTROL_RESPONSE_MS } from "./body-supervisor.js";

export type TellWake =
  | Readonly<{ kind: "submitted" | "pending" }>
  | Readonly<{ kind: "confirmation-stopped"; reason: "deadline" | "hung" | "untidy" | "stopped"; diagnostic: string }>
  | Readonly<{ kind: "failed"; diagnostic: string; reason?: "undelivered"; logPath?: string }>
  | Extract<Awaited<ReturnType<typeof readTellAction>>, { kind: "image-refused" }>;

type WakeEvidence = Readonly<{ wake: TellWake; turn?: `turn/${number}` }>;
export type TellWakeMode = "admission" | "submission" | "observe";

export function tellWakeFailed(wake: TellWake): boolean {
  return wake.kind === "failed" || wake.kind === "image-refused";
}

export type TellWakeRuntime = Readonly<{
  spawn(paths: AkumaPaths): Promise<LiveBodyLaunch>;
  schedule?(milliseconds: number, signal: AbortSignal): Promise<void>;
}>;

type OwnedWake = TellWakeRuntime & Readonly<{ mode: TellWakeMode; witness(evidence: WakeEvidence): void }>;

export type BodyRuntime = Readonly<{
  now(): string;
  signal?: AbortSignal;
  forceSignal?: AbortSignal;
  world: WorldRoot;
  executionAssociation?: ExecutionAssociationReader;
}>;

export function tellWakeRuntime(spawn: BodyLauncher): TellWakeRuntime {
  return { spawn: async (paths) => await spawn({ paths, refuseIfHeld: true }) };
}

function missing(error: unknown): boolean {
  return isHeartAbsent(error) || (error as NodeJS.ErrnoException).code === "ENOENT";
}

async function putDownBody(
  paths: AkumaPaths,
  bodySequence: number,
  now: () => string,
  turnOutcome?: TurnOutcomeEmitter,
): Promise<void> {
  const settled = await cancelBodyTurns(paths, { bodySequence, at: now() });
  for (const terminal of settled) await turnOutcome?.(terminal);
}

async function putDownIfControlled(
  paths: AkumaPaths,
  supervisor: BodySupervisor,
  bodySequence: number,
  now: () => string,
  turnOutcome: TurnOutcomeEmitter,
): Promise<void> {
  if ((supervisor.reason === "control" || supervisor.reason === "launch") && (await heartExists(paths)))
    await putDownBody(paths, bodySequence, now, turnOutcome);
}

async function takeLeash(
  paths: AkumaPaths,
  refuseIfHeld = false,
  signal?: AbortSignal,
): Promise<HeldAkumaLeash | "held" | "absent"> {
  for (;;) {
    signal?.throwIfAborted();
    try {
      const leash = await HeldAkumaLeash.try(paths);
      if (leash !== null) return leash;
      if (refuseIfHeld) return "held";
    } catch (error) {
      if (missing(error)) return "absent";
      throw error;
    }
    await abortableDelay(LEASH_RETRY_MS, signal);
  }
}

async function bornSoul(
  launch: BodyLaunch,
  leash: HeldAkumaLeash,
  now: string,
): Promise<Readonly<{ soul: Soul; created: boolean }> | null> {
  const before = await readSoul(launch.paths, undefined, { allowAbsent: false });
  if (before !== null) return { soul: before, created: false };
  if (launch.seed === undefined) throw new Error("Akuma wake has no born soul");
  const candidate: Soul = { ...launch.seed, createdAt: now };
  const result = await leash.birth(launch.paths, candidate, launch.birthSession, launch.birthInitiator);
  if (result === "sealed") return null;
  const born = await readSoul(launch.paths, undefined, { allowAbsent: false });
  if (born === null || born.id !== candidate.id) {
    throw new Error("Akuma birth identity does not match its directory");
  }
  return { soul: born, created: result === "born" };
}

/** The plugin host for one Body occurrence; a signal returns only after its diagnostics reach the Akuma log. */
function pluginHost(launch: BodyLaunch, world: WorldRoot, occurrence: string) {
  let recorded = Promise.resolve();
  const reportDiagnostic = (message: string): void => {
    recorded = recorded.then(() => recordPluginDiagnostic(launch.paths, occurrence, message));
  };
  return {
    reportDiagnostic,
    async emit(signal: Parameters<typeof emitPluginSignal>[1], producerControl?: AbortSignal): Promise<void> {
      await emitPluginSignal({ world, reportDiagnostic, producerControl }, signal);
      await recorded;
    },
  };
}

type BodyExecution = Readonly<{
  launch: BodyLaunch;
  soul: Soul;
  adapter: ProviderAdapter;
  bodySequence: number;
  supervisor: BodySupervisor;
  runtime: BodyRuntime;
  turnStarted: ReturnType<typeof turnStartedEmitter>;
  turnOutcome: TurnOutcomeEmitter;
  failedTurns: ObservedTurnEnd[];
}>;

async function prepareBodyExecution(
  launch: BodyLaunch,
  leash: HeldAkumaLeash,
  runtime: BodyRuntime,
  adapter: ProviderAdapter | undefined,
): Promise<Readonly<{ soul: Soul; created: boolean; adapter: ProviderAdapter }> | null> {
  runtime.signal?.throwIfAborted();
  const birth = await bornSoul(launch, leash, runtime.now());
  runtime.signal?.throwIfAborted();
  if (birth === null) return null;
  const { soul } = birth;
  if ((await leash.completeInterruptBarrier(launch.paths)).kind === "unavailable") return null;
  if (launch.seed === undefined && !(await readHasPendingTell(launch.paths))) return null;
  runtime.signal?.throwIfAborted();
  const selected = adapter ?? (await resolveProviderExecution(soul.provider));
  runtime.signal?.throwIfAborted();
  return { ...birth, adapter: selected };
}

async function preserveBodyFailure(
  paths: AkumaPaths,
  leash: HeldAkumaLeash,
  error: unknown,
  at: string,
): Promise<void> {
  if (!(await heartExists(paths))) return;
  try {
    await leash.sealIfUnborn(paths, {
      evidence: error instanceof Error ? error.message : String(error),
      at,
    });
  } catch {
    /* the original Body failure remains authoritative */
  }
}

type TurnOutcomeEmitter = (terminal: ObservedTurnEnd, caller?: AbortSignal) => Promise<void>;
type BodyEndObservation =
  | AbnormalBodyEnd
  | Readonly<{
      bodySequence: number;
      end: "exited" | "put-down";
      at: string | undefined;
      diagnostic?: never;
      audience?: never;
    }>;

async function emitBodyBirth(launch: BodyLaunch, soul: Soul, world: WorldRoot, bodySequence: number): Promise<void> {
  await pluginHost(launch, world, "birth").emit({
    kind: "akuma.born",
    akumaId: soul.id,
    bodySequence,
    ...projectAkumaBirth(soul, launch.birthCaller),
    ...(launch.birthInitiator === undefined ? {} : { initiator: launch.birthInitiator }),
    ...(launch.completion?.contractId === undefined ? {} : { contractId: launch.completion.contractId }),
  });
}

function turnStartedEmitter(launch: BodyLaunch, soul: Soul, world: WorldRoot) {
  return async (turnSequence: number): Promise<void> => {
    try {
      const turn = await readTurn(launch.paths, turnSequence);
      if (turn === null) throw new Error(`Committed Turn ${turnSequence} is missing from Heart`);
      await pluginHost(launch, world, "turn started").emit({
        kind: "akuma.turn-started",
        akumaId: soul.id,
        turnSequence,
        ...(turn.initiator === undefined ? {} : { initiator: turn.initiator }),
      });
    } catch (error) {
      await recordPluginDiagnostic(launch.paths, "turn started", error);
    }
  };
}

function turnOutcomeEmitter(launch: BodyLaunch, soul: Soul, world: WorldRoot): TurnOutcomeEmitter {
  const host = pluginHost(launch, world, "turn outcome");
  return async ({ bodySequence, turnSequence, completedAt, audience, outcome }, producerControl): Promise<void> => {
    if (audience.kind === "unavailable") host.reportDiagnostic(`audience unavailable: ${audience.diagnostic}`);
    await host.emit(
      {
        kind: "akuma.turn-outcome",
        akumaId: soul.id,
        bodySequence,
        turnSequence,
        at: completedAt,
        ...(audience.kind === "known" ? { audience: audience.owners } : {}),
        outcome:
          outcome.kind === "answered"
            ? { kind: "answered", text: outcome.answer }
            : outcome.kind === "canceled"
              ? { kind: "canceled" }
              : { kind: "failed", reason: outcome.diagnostic },
        ...(launch.completion?.contractId === undefined ? {} : { contractId: launch.completion.contractId }),
      },
      producerControl,
    );
  };
}

function bodyEndEmitter(launch: BodyLaunch, soul: Soul, world: WorldRoot) {
  const host = pluginHost(launch, world, "body end");
  return async ({ bodySequence, end, at, diagnostic, audience }: BodyEndObservation): Promise<void> => {
    if (audience?.kind === "unavailable") host.reportDiagnostic(`audience unavailable: ${audience.diagnostic}`);
    await host.emit({
      kind: "akuma.body-ended",
      akumaId: soul.id,
      bodySequence,
      end,
      ...(at === undefined ? {} : { at }),
      ...(audience?.kind === "known" ? { audience: audience.owners } : {}),
      ...(diagnostic === undefined ? {} : { diagnostic }),
      ...(launch.completion?.contractId === undefined ? {} : { contractId: launch.completion.contractId }),
    });
  };
}

async function failRemainingTurns(
  paths: AkumaPaths,
  bodySequence: number,
  diagnostic: string,
  now: () => string,
  failedTurns: ObservedTurnEnd[],
): Promise<void> {
  if (!(await heartExists(paths))) return;
  failedTurns.push(...(await failOpenBoundTurns(paths, { bodySequence, diagnostic, completedAt: now() })));
}

async function runBodyTurns(input: BodyExecution): Promise<void> {
  const { launch, soul, adapter, bodySequence, supervisor, runtime, turnStarted, turnOutcome, failedTurns } = input;
  for (;;) {
    const control = supervisor.current();
    const launchTells = drainPendingTells(
      control.pending,
      await readOpenBoundTurns(launch.paths, bodySequence),
      control.pause,
      bodySequence,
    );
    if (supervisor.signal.aborted) {
      await putDownIfControlled(launch.paths, supervisor, bodySequence, runtime.now, turnOutcome);
      return;
    }
    if (launchTells.length === 0) {
      const finished = await finishBodyIfIdle(launch.paths, { sequence: bodySequence, at: runtime.now() });
      if (finished.kind === "finished") return;
      if (finished.kind === "controlled") {
        supervisor.cancel("control");
        await putDownIfControlled(launch.paths, supervisor, bodySequence, runtime.now, turnOutcome);
        return;
      }
      await supervisor.refresh();
      continue;
    }
    const result = await driveTurn({
      paths: launch.paths,
      soul,
      adapter,
      bodySequence,
      supervisor,
      launchTells,
      world: runtime.world,
      ...(runtime.executionAssociation === undefined ? {} : { executionAssociation: runtime.executionAssociation }),
      now: runtime.now,
      turnStarted,
      turnOutcome,
    });
    if (result.kind === "continue") {
      await supervisor.refresh();
      continue;
    }
    if (result.kind === "stopped") {
      await putDownIfControlled(launch.paths, supervisor, bodySequence, runtime.now, turnOutcome);
    } else if (result.kind !== "hung") {
      const diagnostic = result.kind === "failed" ? result.diagnostic : "resume-unsupported with open bound Turns";
      await failRemainingTurns(launch.paths, bodySequence, diagnostic, runtime.now, failedTurns);
      await supervisor.breakOff(runtime.now());
    }
    return;
  }
}

async function finishBody(
  paths: AkumaPaths,
  bodySequence: number | undefined,
  supervisor: BodySupervisor | undefined,
  failedTurns: ObservedTurnEnd[],
  settlement: Readonly<{ now(): string; controlled: boolean; emitTurnOutcome: TurnOutcomeEmitter | undefined }>,
): Promise<BodyEndObservation | null> {
  const { now, controlled, emitTurnOutcome } = settlement;
  const abnormal = await supervisor?.close();
  if (abnormal !== undefined) {
    if (abnormal.cleanupDiagnostic !== undefined)
      await failRemainingTurns(paths, abnormal.end.bodySequence, abnormal.cleanupDiagnostic, now, failedTurns);
    if (abnormal.end.end !== "hung") await checkpointHeartBestEffort(paths);
    return abnormal.end;
  }
  if (bodySequence !== undefined && controlled) await putDownBody(paths, bodySequence, now, emitTurnOutcome);
  const finished = bodySequence === undefined ? null : await readCleanBodyEnd(paths, bodySequence);
  await checkpointHeartBestEffort(paths);
  return finished;
}

async function readCleanBodyEnd(paths: AkumaPaths, bodySequence: number): Promise<BodyEndObservation | null> {
  if (!(await heartExists(paths))) return null;
  const body = await readLatestBody(paths);
  if (body?.sequence !== bodySequence || body.hung !== undefined || (body.end !== "exited" && body.end !== "put-down"))
    return null;
  return { bodySequence, end: body.end, at: body.endedAt };
}

export async function driveAkumaBody(
  launch: BodyLaunch,
  adapter: ProviderAdapter | undefined,
  runtimeInput: Partial<BodyRuntime> = {},
): Promise<"held" | "hung" | void> {
  runtimeInput.signal?.throwIfAborted();
  const world = runtimeInput.world ?? (await World.at(worldRootForAkumaPaths(launch.paths)));
  const runtime: BodyRuntime = { now: () => new Date().toISOString(), ...runtimeInput, world };
  const acquired = await takeLeash(launch.paths, launch.refuseIfHeld, runtime.signal);
  if (acquired === "held") return "held";
  if (acquired === "absent") return;
  const leash = acquired;
  let bodySequence: number | undefined;
  let emitBodyEnd: ReturnType<typeof bodyEndEmitter> | undefined;
  let emitTurnOutcome: TurnOutcomeEmitter | undefined;
  const failedTurns: ObservedTurnEnd[] = [];
  let supervisor: BodySupervisor | undefined;
  let hung = false;
  let controlled = false;
  try {
    const prepared = await prepareBodyExecution(launch, leash, runtime, adapter);
    if (prepared === null) {
      if ((await readPause(launch.paths)) !== null) return "held";
      return;
    }
    emitBodyEnd = bodyEndEmitter(launch, prepared.soul, world);
    const emitTurnStarted = turnStartedEmitter(launch, prepared.soul, world);
    emitTurnOutcome = turnOutcomeEmitter(launch, prepared.soul, world);
    runtime.signal?.throwIfAborted();
    const body = await leash.recordBody(launch.paths, {
      leashTakenAt: runtime.now(),
    });
    bodySequence = body.sequence;
    supervisor = await BodySupervisor.open(launch.paths, body.sequence, leash, runtime.signal, runtime.forceSignal);
    if (prepared.created) await emitBodyBirth(launch, prepared.soul, world, body.sequence);
    await runBodyTurns({
      launch,
      soul: prepared.soul,
      adapter: prepared.adapter,
      bodySequence: body.sequence,
      supervisor,
      runtime,
      turnStarted: emitTurnStarted,
      turnOutcome: emitTurnOutcome,
      failedTurns,
    });
  } catch (error) {
    if (!(error instanceof BodyControlledError)) {
      await preserveBodyFailure(launch.paths, leash, error, runtime.now());
      throw error;
    }
    controlled = true;
  } finally {
    let finished: BodyEndObservation | null;
    try {
      finished = await finishBody(launch.paths, bodySequence, supervisor, failedTurns, {
        now: runtime.now,
        controlled,
        emitTurnOutcome,
      });
    } finally {
      leash.release();
      for (const terminal of failedTurns) await emitTurnOutcome?.(terminal);
    }
    if (finished !== null) await emitBodyEnd?.(finished);
    hung = finished?.end === "hung";
  }
  if (hung) return "hung";
  if (controlled) return "held";
}

function diagnostic(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type TellActionEvidence = Awaited<ReturnType<typeof readTellAction>>;

export function evidencedTellWake(observed: TellActionEvidence): WakeEvidence | null {
  switch (observed.kind) {
    case "pending":
      return null;
    case "launch":
    case "live":
      return { wake: { kind: "submitted" }, turn: `turn/${observed.turnSequence}` };
    case "undelivered":
      return { wake: { kind: "failed", reason: "undelivered", diagnostic: "Heart recorded this Tell as undelivered" } };
    case "image-refused":
      return { wake: observed };
    case "submission-failed":
      return { wake: { kind: "failed", diagnostic: observed.diagnostic } };
    case "hung":
      return { wake: { kind: "confirmation-stopped", reason: "hung", diagnostic: observed.diagnostic } };
    case "untidy":
      return {
        wake: { kind: "confirmation-stopped", reason: "untidy", diagnostic: "Interrupt predecessor custody changed" },
      };
  }
}

function failedLaunch({ diagnostic, child }: BodyLaunchEnd, turn?: WakeEvidence["turn"]): WakeEvidence {
  return {
    wake: { kind: "failed", diagnostic, ...(child === undefined ? {} : { logPath: child.log.path }) },
    ...(turn === undefined ? {} : { turn }),
  };
}

async function settleMissingWorkdir(
  paths: AkumaPaths,
  tellId: string,
  signal: AbortSignal,
  launchFailure: KeiyakuError,
): Promise<WakeEvidence> {
  const details = [launchFailure.message];
  let leash: HeldAkumaLeash | null = null;
  let undelivered = false;
  try {
    leash = await HeldAkumaLeash.try(paths);
    if (leash !== null) undelivered = await leash.settleUndeliveredTell(paths, tellId, signal);
  } catch (error) {
    if (!signal.aborted || error !== signal.reason)
      details.push(`Could not settle the exact Tell: ${diagnostic(error)}`);
  } finally {
    try {
      leash?.release();
    } catch (error) {
      details.push(`Could not release settlement custody: ${diagnostic(error)}`);
    }
  }
  let turn: WakeEvidence["turn"];
  if (!undelivered && !signal.aborted) {
    try {
      const observed = await readTellAction(paths, tellId, signal);
      turn = evidencedTellWake(observed)?.turn;
      undelivered = observed.kind === "undelivered";
    } catch (error) {
      if (!signal.aborted || error !== signal.reason)
        details.push(`Could not observe the exact Tell: ${diagnostic(error)}`);
    }
  }
  const wake = {
    kind: "failed" as const,
    ...(undelivered ? { reason: "undelivered" as const } : {}),
    diagnostic: details.join("\n"),
  };
  return { wake, ...(turn === undefined ? {} : { turn }) };
}

async function launchForTell(
  paths: AkumaPaths,
  tellId: string,
  runtime: OwnedWake,
  signal: AbortSignal,
  successorAfter: number | undefined,
): Promise<WakeEvidence | null> {
  signal.throwIfAborted();
  const read = () => readTellAction(paths, tellId, signal);
  const launched = Promise.resolve().then(() => {
    signal.throwIfAborted();
    return runtime.spawn(paths);
  });
  let child: LiveBodyLaunch;
  try {
    child = await abortable(launched, signal);
  } catch (error) {
    // Launch may yield a handle even after our observer is gone. Only release it.
    void launched.then((late) => late.release()).catch(() => undefined);
    if (signal.aborted && error === signal.reason) throw error;
    const end = { diagnostic: diagnostic(error) };
    runtime.witness(failedLaunch(end));
    const evidence = isKeiyakuError(error, "akuma-workdir-missing")
      ? await settleMissingWorkdir(paths, tellId, signal, error)
      : failedLaunch(end, evidencedTellWake(await read())?.turn);
    runtime.witness(evidence);
    return evidence;
  }
  try {
    const result = await observeBodyLaunch(
      child,
      async () => {
        const current = await read();
        if (
          current.kind === "pending" &&
          successorAfter !== undefined &&
          current.body !== null &&
          current.body.sequence > successorAfter &&
          current.body.end === undefined
        )
          return { wake: { kind: "pending" } } as const;
        return evidencedTellWake(current);
      },
      paths,
      signal,
      (end) => runtime.witness(failedLaunch(end)),
    );
    const { end, value } = result;
    let evidence: WakeEvidence;
    if (end?.failed) evidence = failedLaunch(end, value?.turn);
    else if (value !== null) evidence = value;
    else if (end.held) return null;
    else
      evidence =
        end.failed === false && runtime.mode === "admission" ? { wake: { kind: "pending" } } : failedLaunch(end);
    runtime.witness(evidence);
    return evidence;
  } finally {
    child.release();
  }
}

function wakeFromFreeSeat(current: TellActionEvidence, followedBody: number | undefined): WakeEvidence | null {
  if (current.kind !== "pending") return evidencedTellWake(current);
  const { body, control } = current;
  if (body !== null && body.end === undefined && (control !== null || body.sequence === followedBody))
    return {
      wake: {
        kind: "confirmation-stopped",
        reason: "untidy",
        diagnostic: "Previous Body released custody without settlement",
      },
    };
  if (control !== "interrupt" && body !== null && body.sequence === followedBody && body.end !== "exited")
    return {
      wake: {
        kind: "confirmation-stopped",
        reason: "stopped",
        diagnostic: "Body stopped before confirming submission; admitted input is retained",
      },
    };
  return null;
}

export async function wakeRecordedTell(
  paths: AkumaPaths,
  tellId: string,
  runtime: OwnedWake,
  signal: AbortSignal,
): Promise<WakeEvidence> {
  const read = () => readTellAction(paths, tellId, signal);
  const delay = runtime.schedule ?? abortableDelay;
  let followedBody: number | undefined;
  for (;;) {
    const before = await read();
    if (before.kind !== "pending") return evidencedTellWake(before)!;
    const leash = await HeldAkumaLeash.try(paths, "observe");
    if (leash === null) {
      if (before.body !== null && before.body.end === undefined) followedBody = before.body.sequence;
      if (runtime.mode !== "submission" && (before.control === "interrupt" || followedBody !== undefined))
        return { wake: { kind: "pending" } };
      await delay(LEASH_RETRY_MS, signal);
      continue;
    }
    try {
      const wake = wakeFromFreeSeat(await read(), followedBody);
      if (wake !== null) return wake;
    } finally {
      leash.release();
    }
    const wake = await launchForTell(
      paths,
      tellId,
      runtime,
      signal,
      runtime.mode === "submission" ? undefined : (before.body?.sequence ?? 0),
    );
    if (wake !== null) return wake;
    await delay(LEASH_RETRY_MS, signal);
  }
}
