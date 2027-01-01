import { akumaNotBornError, akumaProviderError, akumaKillError, akumaWorkdirMissingError } from "./akuma-errors.js";
import { durationSchema, validateAkumaInput } from "./call-input.js";
import { randomUUID } from "node:crypto";
import type { WorldRoot } from "../world.js";
import {
  createLiveStatusReader,
  bornStatus,
  executionProgress,
  observeOutcomeRows,
  observeStatusOutcome,
  type OutcomeObserver,
  type LiveStatusObservation,
  type WaitReason,
} from "./akuma-observe.js";
import { executeWaitAkuma, isWaitAbort, startWaitClock } from "./akuma-wait.js";
import { createAkumaStream, type AkumaStreamSnapshot } from "./akuma-stream.js";
import { observeLaunchPath } from "./body-launch.js";
import {
  evidencedTellWake,
  tellWakeFailed,
  wakeRecordedTell,
  type TellWake,
  type TellWakeMode,
  type TellWakeRuntime,
} from "./body.js";
import { acquireLeash, confirmAction, confirmationTimedOut } from "./control.js";
import {
  HeldAkumaLeash,
  activitySlice,
  readExactHistoryFact,
  readInterruptCompletion,
  readStopEvidence,
  readSurveillants,
  readLastAnsweredTurn,
  readSoul,
  readTellAction,
  recordReport,
  recordSurveillance,
  recordTell,
  requestStop,
  type InterruptCompletion,
  type InterruptTellAdmission,
  type KillEvidence,
  type TellFact,
  type TurnEndFact,
  type PauseFact,
} from "./heart/index.js";
import { parseExactHistorySelector, pathsForAkumaId, type AkumaId, type AkumaPaths } from "./identity.js";
import {
  HeartUnbornError,
  type ReportAdmission,
  type TellImage,
  heartCorruptionError,
  localClosure,
} from "./heart/facts.js";
import type { ExactActivityRow, ReportRow, SettledTurn, TimelineEntry } from "./projection.js";
import { projectFact, projectSettledTurn } from "./projection.js";
import { projectHistoryPage } from "./status-projection.js";
import { collapseCompactTimeline } from "./timeline-text.js";
import type { AkumaWaitItem } from "./selection-observation.js";
import { createDirectoryWake, heartWatchFiles } from "./watch-poll.js";
import { z } from "zod";

import { historyPageSchemas } from "../history.js";

export const historyInputSchemas = [
  z.strictObject({
    id: z
      .string()
      .regex(/^(?:(?:turn|report)\/)?[1-9][0-9]*$/u)
      .refine((id) => parseExactHistorySelector(id) !== null, {
        message:
          "id must be a positive safe decimal integer, turn/<positive safe integer> or report/<positive safe integer>",
      }),
  }),
  historyPageSchemas[0].extend({ full: z.boolean().exactOptional() }),
  historyPageSchemas[1].extend({ full: z.boolean().exactOptional() }),
] as const;
const historyInputSchema = z.union(historyInputSchemas);
const answerHistoryInputSchema = z.strictObject({ id: z.literal("answer") });

export type AkumaSurveillanceResult = Readonly<{ id: AkumaId; kind: "recorded" | "unchanged" }>;

export type AkumaHistoryPageOptions = Readonly<{ before?: number; since?: number; limit?: number; full?: boolean }>;
export type AkumaHistoryOptions = AkumaHistoryPageOptions | Readonly<{ id: string }>;
export type AkumaHistoryResult =
  | Readonly<{
      kind: "akuma";
      akumaId: AkumaId;
      events: readonly TimelineEntry[];
      omitted?: number;
      retentionLost?: true;
      lowestRetainedSequence?: number;
      highestSequence?: number;
    }>
  | Readonly<{ kind: "akuma-activity"; akumaId: AkumaId; row: ExactActivityRow }>
  | Readonly<{ kind: "akuma-exact"; akumaId: AkumaId; outcome: SettledTurn }>
  | (Omit<ReportRow, "kind"> & Readonly<{ kind: "akuma-report"; akumaId: AkumaId }>)
  | Readonly<{ kind: "akuma-unknown-history"; akumaId: AkumaId }>
  | (Extract<SettledTurn, { state: "done" }> & Readonly<{ kind: "akuma-answer"; akumaId: AkumaId }>)
  | Readonly<{ kind: "akuma-no-answer"; akumaId: AkumaId }>;

export type TellReceipt = Readonly<{
  tellId: string;
  recordedAt: string;
  wake: TellWake;
  turn?: `turn/${number}`;
  interruption?:
    | Readonly<{ kind: "completed" | "pending"; bodySequence: number }>
    | Readonly<{ kind: "unavailable"; bodySequence: number; evidence: "hung" | "untidy" }>;
}>;

export function pendingTellReceipt({ id, recordedAt }: TellFact, barrier?: PauseFact): TellReceipt {
  return {
    tellId: id,
    recordedAt,
    wake: { kind: "pending" },
    ...(barrier === undefined ? {} : { interruption: { kind: "pending", bodySequence: barrier.bodySequence } }),
  };
}

type AdmittedTell = Readonly<{ tell: TellFact; barrier?: PauseFact; workdirUnavailable?: true }>;

async function awaitInterruptCompletion(
  paths: AkumaPaths,
  barrier: PauseFact,
  signal: AbortSignal,
): Promise<Extract<InterruptCompletion, { kind: "completed" | "unavailable" }>> {
  const leash = await acquireLeash(paths, { bodySequence: barrier.bodySequence, deadline: Infinity, signal });
  if (leash === null) return await readInterruptCompletion(paths, barrier, signal);
  try {
    const result = await leash.completeInterruptBarrier(paths, barrier, signal);
    if (result.kind === "completed" || result.kind === "unavailable") return result;
    return { kind: "unavailable", evidence: "untidy" };
  } finally {
    leash.release();
  }
}

type KillSettlement = Readonly<{ evidence: KillEvidence; leash?: HeldAkumaLeash }>;

export async function settleAkumaKill(
  paths: AkumaPaths,
  signal?: AbortSignal,
  retainLeash = false,
  callbacks?: Readonly<{ onStop(): void; onNewStop?: () => void }>,
  owner?: string,
): Promise<KillSettlement> {
  const request = await requestStop(paths, new Date().toISOString(), signal, owner);
  if (request.kind === "witnessed" || (request.kind === "requested" && request.newlyRequested))
    callbacks?.onNewStop?.();
  if (request.kind !== "requested") {
    const evidence =
      request.kind === "witnessed" || request.kind === "already-killed"
        ? (localClosure(request.body) ?? (request.kind === "witnessed" ? "killed" : "already-killed"))
        : request.kind;
    if (!retainLeash || (evidence !== "killed" && evidence !== "already-stopped" && evidence !== "already-killed"))
      return { evidence };
    const leash = await acquireLeash(paths, signal === undefined ? {} : { signal });
    return leash === null ? { evidence: "unavailable" } : { evidence, leash };
  }
  callbacks?.onStop();
  const bodySequence = request.body.sequence;
  const stopped = async (observation: AbortSignal): Promise<KillEvidence | undefined> => {
    const { body, outcome } = await readStopEvidence(paths, bodySequence, observation);
    return outcome ?? (body?.end === undefined ? undefined : "untidy");
  };
  return await confirmAction<KillSettlement>(
    signal,
    async (observation) => {
      const leash = await acquireLeash(paths, {
        bodySequence,
        signal: observation,
        ...(signal === undefined ? {} : { deadline: Infinity }),
      });
      if (leash === null) return { evidence: (await stopped(observation)) ?? "unavailable" };
      let retain = false;
      try {
        const { outcome, body } = await readStopEvidence(paths, bodySequence, observation);
        if (outcome !== undefined) return { evidence: outcome };
        if (!body || !(await leash.settleStop(paths, bodySequence, observation))) return { evidence: "unavailable" };
        const evidence = localClosure(body) ?? "killed";
        retain = retainLeash && evidence === "killed";
        return retain ? { evidence, leash } : { evidence };
      } finally {
        if (!retain) leash.release();
      }
    },
    async (observation) => {
      try {
        const evidence = await stopped(observation);
        if (evidence !== undefined) return { evidence };
      } catch (error) {
        signal?.throwIfAborted();
        if (!confirmationTimedOut(error)) throw error;
      }
      if (retainLeash) return { evidence: "unavailable" };
      throw new Error("Stop not confirmed before the action deadline; admitted stop can still advance");
    },
  );
}

/**
 * The one lower native Akuma owner: standalone identity, plural selection and
 * the request service all consume these same single-target algorithms. It reads
 * only Heart, leash, provider and filesystem state; optional Alias, Dispatch,
 * Debt and Contract associations are composed above this boundary.
 */
export class AkumaOwner {
  constructor(
    readonly id: AkumaId,
    private readonly worldPath: WorldRoot,
    private readonly outcomeObserved?: OutcomeObserver,
  ) {}

  private get paths(): AkumaPaths {
    return pathsForAkumaId(this.worldPath, this.id);
  }

  async surveil(owner: string, off: boolean, signal?: AbortSignal): Promise<AkumaSurveillanceResult> {
    try {
      return { id: this.id, kind: await recordSurveillance(this.paths, this.id, owner, off, signal) };
    } catch (error) {
      if (error instanceof HeartUnbornError) throw akumaNotBornError(this.id);
      throw error;
    }
  }

  async report(input: Readonly<{ text: string; at: string }>, signal?: AbortSignal): Promise<ReportAdmission> {
    return await recordReport(this.paths, input, signal);
  }

  async status(): Promise<LiveStatusObservation["status"]> {
    const status = await bornStatus(this.paths, this.id);
    await observeStatusOutcome(status, this.outcomeObserved);
    return status;
  }

  async surveillants() {
    try {
      return await readSurveillants(this.paths, this.id);
    } catch (error) {
      if (error instanceof HeartUnbornError) throw akumaNotBornError(this.id);
      throw error;
    }
  }

  async historyResult(input: AkumaHistoryOptions = {}): Promise<AkumaHistoryResult> {
    const subject = { akumaId: this.id };
    if (typeof input === "object" && input !== null && "id" in input && input.id === "answer") {
      validateAkumaInput(answerHistoryInputSchema, input);
      const turn = await readLastAnsweredTurn(this.paths);
      if (turn?.end?.outcome.kind === "answered") {
        await this.outcomeObserved?.(this.id, [`turn/${turn.sequence}`]);
        const outcome = projectSettledTurn(turn.end);
        if (outcome.state === "done") return { kind: "akuma-answer", ...subject, ...outcome };
      }
      return { kind: "akuma-no-answer", ...subject };
    }
    const selected = validateAkumaInput(historyInputSchema, input);
    if ("id" in selected) return await this.historyAt(selected.id);
    const slice = await activitySlice(this.paths);
    const timeline = { ...slice, rows: collapseCompactTimeline(slice.rows.map(projectFact)) };
    const history = projectHistoryPage(timeline, { ...selected, limit: selected.limit ?? 12 });
    await observeOutcomeRows(this.id, history.rows, this.outcomeObserved);
    return {
      kind: "akuma",
      ...subject,
      events: history.entries,
      ...(history.omitted === 0 ? {} : { omitted: history.omitted }),
      ...(history.historyLost ? { retentionLost: true } : {}),
      ...(history.lowestRetained === null ? {} : { lowestRetainedSequence: history.lowestRetained }),
      ...(history.highest === null ? {} : { highestSequence: history.highest }),
    };
  }

  private async historyAt(id: string): Promise<AkumaHistoryResult> {
    const subject = { akumaId: this.id };
    const selector = parseExactHistorySelector(id)!;
    const fact = await readExactHistoryFact(this.paths, selector);
    if (fact?.kind === "turn-end") {
      const outcome = projectSettledTurn(fact);
      await this.outcomeObserved?.(this.id, [outcome.turn]);
      return { kind: "akuma-exact", ...subject, outcome };
    }
    if (fact?.kind === "report" && selector.kind === "report") {
      const { kind: _kind, ...row } = fact;
      return { kind: "akuma-report", ...subject, ...row };
    }
    if (fact !== undefined) {
      const row = projectFact(fact);
      if (row.kind !== "turn" && row.kind !== "outcome") return { kind: "akuma-activity", ...subject, row };
    }
    return { kind: "akuma-unknown-history", ...subject };
  }

  /**
   * Continuously observe that same retained timeline. Each emission is the whole
   * latest bounded window through the existing history projection, and the
   * operation observes until its caller stops pulling or aborts.
   */
  stream(options: Readonly<{ signal?: AbortSignal }> = {}): AsyncIterable<AkumaStreamSnapshot> {
    return createAkumaStream(this.paths, this.id, options, this.outcomeObserved);
  }

  async waitReceipt(
    options: Readonly<{ timeoutMs?: number; signal?: AbortSignal }> = {},
  ): Promise<Readonly<{ reason: WaitReason; status: Exclude<AkumaWaitItem, { state: "missing" | "unavailable" }> }>> {
    validateAkumaInput(durationSchema.optional(), options.timeoutMs);
    const waited = await executeWaitAkuma({
      path: this.worldPath,
      ids: [this.id],
      completion: "all",
      ...options,
      ...(this.outcomeObserved === undefined ? {} : { outcomeObserved: this.outcomeObserved }),
    });
    const status = waited.results[0];
    if (status?.state === "missing") throw akumaNotBornError(this.id);
    if (status === undefined || status.state === "unavailable")
      throw akumaProviderError(status?.reason ?? "Akuma wait returned no observation");
    return { reason: waited.reason, status };
  }

  /** Admission is independent of the invocation's action or answer observation. */
  async admitTell(
    body: string,
    options: Readonly<{
      tellId?: string;
      images?: readonly TellImage[];
      recordedAt?: string;
      initiator?: string;
      signal?: AbortSignal;
      interrupt?: boolean;
    }> = {},
  ): Promise<InterruptTellAdmission & Readonly<{ workdirUnavailable?: true }>> {
    const { initiator, images, signal } = options;
    const soul = await readSoul(this.paths, signal, { allowAbsent: false });
    if (soul === null) return { kind: "not-born" };
    if (soul.id !== this.id) throw heartCorruptionError("Akuma soul does not match its coordinate");
    const directory = await observeLaunchPath(soul.cwd);
    signal?.throwIfAborted();
    const newTellStop =
      directory === "absent"
        ? { cause: akumaWorkdirMissingError(this.id, soul.cwd) }
        : directory === "present"
          ? undefined
          : directory;
    const tell = {
      kind: "tell" as const,
      id: options.tellId ?? randomUUID(),
      body,
      ...(images === undefined ? {} : { images }),
      recordedAt: options.recordedAt ?? new Date().toISOString(),
      ...(initiator === undefined ? {} : { initiator }),
    };
    const cancellation = signal === undefined ? {} : { signal };
    const admissionOptions = { ...cancellation, ...(newTellStop === undefined ? {} : { newTellStop }) };
    const paths = this.paths;
    const admission =
      options.interrupt === true
        ? await recordTell(paths, tell, { ...admissionOptions, interrupt: true })
        : await recordTell(paths, tell, admissionOptions);
    return admission.kind === "recorded" && newTellStop !== undefined
      ? { ...admission, workdirUnavailable: true }
      : admission;
  }

  /** Observe evidence for this exact Tell without substituting Akuma-wide idleness. */
  async tellOutcome(
    tellId: string,
    options: Readonly<{
      timeoutMs?: number;
      boundStartedAt?: number;
      signal?: AbortSignal;
      observe?: (observation: LiveStatusObservation) => void | Promise<void>;
      witness?: (end: TurnEndFact) => void;
      witnessTurn?: (turn: `turn/${number}`) => void;
      witnessRefusal?: (wake: Extract<TellWake, { kind: "image-refused" }>) => void;
      wake?: () => "launching" | "settled" | "failed";
    }> = {},
  ): Promise<Readonly<{ reason: WaitReason; end: TurnEndFact | undefined }>> {
    const reader = createLiveStatusReader(this.paths, this.id);
    const { observe, boundStartedAt } = options;
    const clock =
      boundStartedAt === undefined ? undefined : startWaitClock(options.timeoutMs, options.signal, boundStartedAt);
    const signal = clock?.signal ?? options.signal;
    const wake = createDirectoryWake(options.timeoutMs === 0 ? [] : heartWatchFiles(this.paths.heart), signal);
    let witnessed: TurnEndFact | undefined;
    let announced = false;
    const witness = (end: TurnEndFact) => {
      if (witnessed !== undefined) return;
      witnessed = end;
      options.witness?.(end);
    };
    const announce = async () => {
      if (witnessed === undefined || announced) return;
      announced = true;
      await this.outcomeObserved?.(this.id, [`turn/${witnessed.turnSequence}`]);
    };
    const deadline = options.timeoutMs === undefined ? Infinity : performance.now() + options.timeoutMs;
    const remaining = clock?.remaining ?? (() => deadline - performance.now());
    const observeStep = async () => {
      signal?.throwIfAborted();
      const { tell, life, live, refusal } = await reader.tellOutcome(
        tellId,
        observe !== undefined,
        signal,
        clock?.beforeRead,
        witness,
      );
      if (tell === null) throw akumaProviderError(`recorded Tell ${tellId} is missing from Heart`);
      const delivery = tell.deliveries[0];
      if (delivery !== undefined) options.witnessTurn?.(`turn/${delivery.turnSequence}`);
      if (refusal !== undefined) options.witnessRefusal?.(refusal);
      const progress = executionProgress(life, true, options.wake?.());
      await announce();
      if (live !== undefined) await observe?.(await live());
      signal?.throwIfAborted();
      return (
        refusal !== undefined ||
        witnessed !== undefined ||
        (tell.state === "told" && tell.binding === undefined) ||
        progress === "stopped"
      );
    };
    try {
      for (;;) {
        if (await observeStep()) return { reason: "completed", end: witnessed };
        const left = remaining();
        if (left <= 0) return { reason: "deadline", end: witnessed };
        await wake.wait(500, left);
      }
    } catch (error) {
      if (options.signal !== undefined && isWaitAbort(error, options.signal)) options.signal.throwIfAborted();
      if (clock?.expired() !== true || !isWaitAbort(error, clock.stop.signal)) throw error;
      await announce();
      return { reason: witnessed === undefined ? "deadline" : "completed", end: witnessed };
    } finally {
      wake.close();
      clock?.close();
      reader.clear();
    }
  }

  async settleTell(
    { tell, barrier, workdirUnavailable }: AdmittedTell,
    runtime: TellWakeRuntime,
    options: Readonly<{
      signal?: AbortSignal;
      mode?: TellWakeMode;
      onProgress?: (receipt: TellReceipt) => void;
    }> = {},
  ): Promise<TellReceipt> {
    const paths = this.paths;
    let receipt = pendingTellReceipt(tell, barrier);
    // An exact replay behind an unavailable directory is evidence, not a new wake attempt.
    if (workdirUnavailable) {
      const action = await readTellAction(paths, tell.id, options.signal);
      return { ...receipt, ...evidencedTellWake(action) };
    }
    const mode = options.mode ?? "submission";
    const witness = (known: Partial<TellReceipt>) => {
      receipt = { ...receipt, ...known };
      options.onProgress?.(receipt);
    };
    const interruption = (result: Extract<InterruptCompletion, { kind: "completed" | "unavailable" }>) => {
      const wake =
        result.kind === "unavailable"
          ? {
              kind: "confirmation-stopped" as const,
              reason: result.evidence,
              diagnostic: `Could not complete interrupt: ${result.evidence} custody`,
            }
          : receipt.wake;
      witness({ wake, interruption: { ...result, bodySequence: barrier!.bodySequence } });
    };
    const settle = async (signal: AbortSignal): Promise<TellReceipt> => {
      if (barrier !== undefined) {
        const result = await awaitInterruptCompletion(paths, barrier, signal);
        interruption(result);
        if (result.kind === "unavailable") return receipt;
      }
      const evidence = await wakeRecordedTell(paths, tell.id, { ...runtime, mode, witness }, signal);
      return { ...receipt, ...evidence };
    };
    if (mode === "observe") return await settle(options.signal ?? new AbortController().signal);
    return await confirmAction(options.signal, settle, async (signal) => {
      if (tellWakeFailed(receipt.wake)) return receipt;
      let custody = "";
      try {
        if (barrier !== undefined && receipt.interruption?.kind === "pending") {
          const latest = await readInterruptCompletion(paths, barrier, signal);
          if (latest.kind === "completed" || latest.evidence === "hung") {
            interruption(latest);
            if (latest.kind === "unavailable") return receipt;
          }
        }
        if (mode === "submission") {
          const observed = await readTellAction(paths, tell.id, signal);
          const wake = evidencedTellWake(observed);
          if (wake !== null && receipt.interruption?.kind !== "pending") return { ...receipt, ...wake };
          if (observed.kind === "pending" && observed.control !== null) custody = ` (${observed.control} retained)`;
        }
      } catch (error) {
        options.signal?.throwIfAborted();
        if (!confirmationTimedOut(error)) throw error;
      }
      return {
        ...receipt,
        wake: {
          kind: "confirmation-stopped",
          reason: "deadline",
          diagnostic:
            mode === "admission"
              ? `Tell ${receipt.interruption?.kind === "pending" ? "interrupt" : "wake"} did not settle; admitted input is retained`
              : `Tell submission not confirmed before the action deadline${custody}; admitted input can still advance`,
        },
      };
    });
  }

  async kill(
    options: Readonly<{ signal?: AbortSignal; initiator?: string }> = {},
    onNewStop?: () => void,
  ): Promise<KillEvidence> {
    let admitted = false;
    try {
      return (
        await settleAkumaKill(
          this.paths,
          options.signal,
          false,
          {
            onStop: () => {
              admitted = true;
            },
            ...(onNewStop === undefined ? {} : { onNewStop }),
          },
          options.initiator,
        )
      ).evidence;
    } catch (error) {
      if (!admitted) throw error;
      throw akumaKillError(error, [{ id: this.id, outcome: "stop-admitted" }], options.signal);
    }
  }
}
