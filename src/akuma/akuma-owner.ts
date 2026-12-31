import { akumaNotBornError, akumaProviderError, akumaKillError, akumaWorkdirMissingError } from "./akuma-errors.js";
import { errorCategory, KeiyakuError } from "../errors.js";
import { bareOption, durationSchema, validateAkumaInput } from "./call-input.js";
import { attemptAttributionWrite, recordAction, type ExecutionAttribution } from "../attribution/index.js";
import { decodeAkumaCaller, type AkumaCaller } from "./caller.js";
import { randomUUID } from "node:crypto";
import type { WorldRoot } from "../world.js";
import {
  createLiveStatusReader,
  bornStatus,
  executionProgress,
  observeOutcomeRows,
  observeStatusOutcome,
  type OutcomeObserver,
  waitForObservation,
  type LiveStatusObservation,
  type WaitReason,
} from "./akuma-observe.js";
import { executeWaitAkuma, isWaitAbort, startWaitClock } from "./akuma-wait.js";
import { createAkumaStream, type AkumaStreamSnapshot } from "./akuma-stream.js";
import { observeLaunchPath, type BodyLauncher } from "./body-launch.js";
import {
  CONTROL_RESPONSE_MS,
  evidencedTellWake,
  wakeRecordedTell,
  type TellResult,
  type TellWakeRuntime,
} from "./body.js";
import type { ForkInput, ProviderAdapter } from "./provider.js";
import {
  pendingTellReceipt,
  type CallInitialTell,
  type CallInitialTellAdmission,
  type TellSettlement,
} from "./call-initial-tell.js";
import { acquireLeash, confirmAction, confirmationTimedOut } from "./control.js";
import {
  HeldAkumaLeash,
  activitySlice,
  readForkPoint,
  readInterruptCompletion,
  readStopEvidence,
  readSurveillants,
  readLastAnsweredTurn,
  readSoul,
  readSoulForTell,
  readTellAction,
  recordReport,
  recordSurveillance,
  recordTell,
  requestStop,
  type InterruptCompletion,
  type InterruptTellAdmission,
  type KillEvidence,
  type ResumeCoordinate,
  type SessionFact,
  type TellFact,
  type TurnEndFact,
  type TurnOutcome,
  type PauseFact,
} from "./heart/index.js";
import { parseExactHistorySelector, pathsForAkumaId, type AkumaId, type AkumaPaths } from "./identity.js";
import { HeartUnbornError, type ReportAdmission, heartCorruptionError, localClosure } from "./heart/facts.js";
import type {
  ActivityHistory,
  ExactHistory,
  ExactActivityRow,
  ReportRow,
  SettledTurn,
  TimelineItem,
} from "./projection.js";
import { projectFact, projectSettledTurn, selectExactHistory, selectHistory } from "./projection.js";
import { collapseCompactTimeline, compactTimelineItem } from "./timeline-text.js";
import type { AkumaWaitItem } from "./selection-observation.js";
import { resolveProviderExecution } from "./providers/index.js";
import { publishAkuma } from "./publication.js";
import { z } from "zod";
import { publicSessionCoordinate, type PublicSessionCoordinate } from "./coordinate.js";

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
  ...historyPageSchemas,
] as const;
const historyInputSchema = z.union(historyInputSchemas);
const answerHistoryInputSchema = z.strictObject({ id: z.literal("answer") });

export type AkumaSurveillanceResult = Readonly<{ id: AkumaId; kind: "recorded" | "unchanged" }>;

export type AkumaHistoryPageOptions = Readonly<{ before?: number; since?: number; limit?: number }>;
export type AkumaHistoryOptions = AkumaHistoryPageOptions | Readonly<{ id: string }>;
export type AkumaHistoryResult =
  | Readonly<{
      kind: "akuma";
      akumaId: AkumaId;
      events: readonly TimelineItem[];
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

export type InterruptReceipt = TellResult | Extract<InterruptTellAdmission, { kind: "unavailable" }>;

export type ForkReceipt =
  | Readonly<{ kind: "forked"; childAkumaId: AkumaId }>
  | Readonly<{ kind: "provider-cannot-fork" }>
  | Readonly<{ kind: "unknown-history" }>
  | Readonly<{ kind: "fork-failed"; diagnostic: string }>
  | Readonly<{ kind: "provider-forked-local-birth-failed"; session: PublicSessionCoordinate; diagnostic: string }>;

export type LastAnswer =
  | (Readonly<{ kind: "answer" }> & Extract<SettledTurn, { state: "done" }>)
  | Readonly<{ kind: "no-answer" }>;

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

async function resolveForkTarget(paths: AkumaPaths, explicit?: string) {
  let at: string;
  if (explicit !== undefined) {
    at = explicit;
  } else {
    const turn = await readLastAnsweredTurn(paths);
    if (turn === null) return null;
    at = `turn/${turn.sequence}`;
  }
  const point = await readForkPoint(paths, at);
  return point === null ? null : { at, point };
}

function diagnostic(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function forkedWithoutBirth(session: ResumeCoordinate, diagnostic: string) {
  return { kind: "provider-forked-local-birth-failed" as const, session: publicSessionCoordinate(session), diagnostic };
}

async function forkProvider(fork: NonNullable<ProviderAdapter["fork"]>, input: ForkInput) {
  const { signal } = input;
  try {
    const attempt = fork(input);
    const cancel = () => {
      const force = () => {
        void attempt.forceDispose().catch(() => undefined); // Closure retains failure from forced disposal.
      };
      const timer = setTimeout(force, CONTROL_RESPONSE_MS);
      void attempt.abort()
        .then(() => attempt.closed.catch(() => undefined), force)
        .finally(() => clearTimeout(timer));
    };
    // Keep control through closure, even after native fork evidence has arrived.
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    try {
      const [result, closed] = await Promise.allSettled([attempt.result, attempt.closed]);
      const retirement =
        closed.status === "rejected" ? `Provider fork retirement failed: ${diagnostic(closed.reason)}` : undefined;
      if (result.status === "rejected") {
        const primary = diagnostic(result.reason);
        return {
          kind: "fork-failed" as const,
          diagnostic: retirement === undefined ? primary : `${primary}; ${retirement}`,
        };
      }
      return retirement === undefined ? result.value : forkedWithoutBirth(result.value.session, retirement);
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  } catch (error) {
    return { kind: "fork-failed" as const, diagnostic: diagnostic(error) };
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
        if (!body || (await leash.settleStop(paths, bodySequence, observation)) === null)
          return { evidence: "unavailable" };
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

  private async historyTimeline() {
    const slice = await activitySlice(this.paths);
    return { ...slice, rows: slice.rows.map(projectFact) };
  }

  private async exactHistory(id: string): Promise<ExactHistory> {
    const selector = parseExactHistorySelector(id);
    if (selector === null)
      throw new KeiyakuError(
        "invalid-input",
        "Akuma history id must be a positive safe decimal integer, turn/<positive safe integer> or report/<positive safe integer>",
      );
    const timeline = await this.historyTimeline();
    if (selector.kind !== "activity")
      return selectExactHistory(timeline.rows, { kind: selector.kind, sequence: selector.sequence });
    const row = timeline.rows.find((row) => row.sequence === selector.sequence);
    return row === undefined || row.kind === "turn" || row.kind === "outcome"
      ? { kind: "unknown-history", id }
      : { kind: "exact-activity", row };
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
      const answer = await this.lastAnswer();
      if (answer.kind !== "answer") return { kind: "akuma-no-answer", ...subject };
      const { kind: _kind, ...outcome } = answer;
      return { kind: "akuma-answer", ...subject, ...outcome };
    }
    const history = await this.history(input);
    if ("kind" in history) {
      if (history.kind === "exact-activity") return { kind: "akuma-activity", ...subject, row: history.row };
      if (history.kind === "exact") return { kind: "akuma-exact", ...subject, outcome: history.outcome };
      if (history.kind === "exact-report") {
        const { kind: _kind, ...row } = history.report;
        return { kind: "akuma-report", ...subject, ...row };
      }
      return { kind: "akuma-unknown-history", ...subject };
    }
    return {
      kind: "akuma",
      ...subject,
      events: history.rows,
      ...(history.omitted === 0 ? {} : { omitted: history.omitted }),
      ...(history.historyLost ? { retentionLost: true } : {}),
      ...(history.lowestRetained === null ? {} : { lowestRetainedSequence: history.lowestRetained }),
      ...(history.highest === null ? {} : { highestSequence: history.highest }),
    };
  }

  async history(
    input: Readonly<{ id?: string; before?: number; since?: number; limit?: number }> = {},
  ): Promise<ActivityHistory | ExactHistory> {
    validateAkumaInput(historyInputSchema, input);
    if (input.id !== undefined) {
      const exact = await this.exactHistory(input.id);
      if (exact.kind === "exact") await this.outcomeObserved?.(this.id, [exact.outcome.turn]);
      return exact;
    }
    const timeline = await this.historyTimeline();
    const history = selectHistory(
      { ...timeline, rows: collapseCompactTimeline(timeline.rows) },
      { ...input, limit: input.limit ?? 12 },
    );
    await observeOutcomeRows(this.id, history.rows, this.outcomeObserved);
    return { ...history, rows: history.rows.map(compactTimelineItem) };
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

  async wait(options: Readonly<{ timeoutMs?: number; signal?: AbortSignal }> = {}) {
    return (await this.waitReceipt(options)).status;
  }

  async admitInitialTell(
    initialTell: CallInitialTell,
    options: Readonly<{ signal?: AbortSignal; runtime: TellWakeRuntime; observeAnswer?: boolean }>,
  ): Promise<CallInitialTellAdmission> {
    const admitted = await this.admitTell(initialTell.body, { ...options, ...initialTell });
    if (admitted.kind === "not-born") return admitted;
    if (admitted.kind !== "recorded") throw new Error("Uninterrupting initial Tell refused control");
    return { kind: "admitted", tell: admitted.tell, wake: this.settleTell(admitted, options.runtime, options) };
  }

  async tell(
    body: string,
    tellId: string = randomUUID(),
    recordedAt = new Date().toISOString(),
    runtime: TellWakeRuntime,
    options: Readonly<{ initiator?: string; signal?: AbortSignal }> = {},
  ): Promise<TellResult> {
    const admitted = await this.admitTell(body, { ...options, tellId, recordedAt });
    if (admitted.kind !== "recorded") throw akumaNotBornError(this.id);
    return await this.settleTell(admitted, runtime, options);
  }

  /** Admission is independent of the invocation's action or answer observation. */
  async admitTell(
    body: string,
    options: Readonly<{
      tellId?: string;
      recordedAt?: string;
      initiator?: string;
      signal?: AbortSignal;
      interrupt?: boolean;
    }> = {},
  ): Promise<InterruptTellAdmission & Readonly<{ workdirUnavailable?: true }>> {
    const { initiator, signal } = options;
    const soul = await readSoulForTell(this.paths, signal);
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
      wake?: () => "launching" | "settled" | "failed";
    }> = {},
  ): Promise<
    Readonly<{ reason: WaitReason; outcome: TurnOutcome | null; completedAt: string | null; end?: TurnEndFact }>
  > {
    const reader = createLiveStatusReader(this.paths, this.id);
    const { observe, boundStartedAt } = options;
    const clock =
      boundStartedAt === undefined ? undefined : startWaitClock(options.timeoutMs, options.signal, boundStartedAt);
    const signal = clock?.signal ?? options.signal;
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
    const receipt = (reason: WaitReason) => ({
      reason,
      outcome: witnessed?.outcome ?? null,
      completedAt: witnessed?.completedAt ?? null,
      ...(witnessed === undefined ? {} : { end: witnessed }),
    });
    try {
      const waited = await waitForObservation({
        ...(clock === undefined
          ? options.timeoutMs === undefined
            ? {}
            : { timeoutMs: options.timeoutMs }
          : { remaining: clock.remaining }),
        ...(signal === undefined ? {} : { signal }),
        observe: async () => {
          clock?.beforeRead();
          const { tell, life, live } = await reader.tellOutcome(
            tellId,
            observe !== undefined,
            signal,
            clock?.beforeRead,
            witness,
          );
          if (tell === null) throw akumaProviderError(`recorded Tell ${tellId} is missing from Heart`);
          const delivery = tell.deliveries[0];
          if (delivery !== undefined) options.witnessTurn?.(`turn/${delivery.turnSequence}`);
          const progress = executionProgress(life, true, options.wake?.());
          await announce();
          if (live !== undefined) await observe?.(await live());
          return (
            witnessed !== undefined || (tell.state === "told" && tell.binding === undefined) || progress === "stopped"
          );
        },
        complete: (settled) => settled,
      });
      return receipt(waited.reason);
    } catch (error) {
      if (options.signal !== undefined && isWaitAbort(error, options.signal)) options.signal.throwIfAborted();
      if (clock?.expired() !== true || !isWaitAbort(error, clock.stop.signal)) throw error;
      await announce();
      return receipt(witnessed === undefined ? "deadline" : "completed");
    } finally {
      clock?.close();
      reader.clear();
    }
  }

  async interrupt(
    body: string,
    options: Readonly<{
      tellId?: string;
      recordedAt?: string;
      initiator?: string;
      signal?: AbortSignal;
      runtime: TellWakeRuntime;
    }>,
  ): Promise<InterruptReceipt> {
    const admitted = await this.admitTell(body, { ...options, interrupt: true });
    if (admitted.kind === "not-born") throw akumaNotBornError(this.id);
    if (admitted.kind === "unavailable") return admitted;
    return await this.settleTell(admitted, options.runtime, options);
  }

  async settleTell(
    { tell, barrier, workdirUnavailable }: AdmittedTell,
    runtime: TellWakeRuntime,
    options: Readonly<{
      signal?: AbortSignal;
      observeAnswer?: boolean;
      admissionOnly?: boolean;
      onProgress?: (receipt: TellSettlement) => void;
    }> = {},
  ): Promise<TellSettlement> {
    const paths = this.paths;
    let receipt = pendingTellReceipt(tell, barrier);
    // An exact replay behind an unavailable directory is evidence, not a new wake attempt.
    if (workdirUnavailable) {
      const action = await readTellAction(paths, tell.id, options.signal);
      return { ...receipt, wake: evidencedTellWake(action) ?? receipt.wake };
    }
    const admissionOnly = options.admissionOnly === true;
    const witness = (known: Partial<TellSettlement>) => {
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
    const settle = async (signal: AbortSignal): Promise<TellSettlement> => {
      if (barrier !== undefined) {
        const result = await awaitInterruptCompletion(paths, barrier, signal);
        interruption(result);
        if (result.kind === "unavailable") return receipt;
      }
      const owned = { ...runtime, admissionOnly, witness };
      const submission = options.observeAnswer !== true && !admissionOnly;
      const evidence = await wakeRecordedTell(paths, tell.id, owned, signal, submission);
      return { ...receipt, ...evidence };
    };
    if (options.observeAnswer) return await settle(options.signal ?? new AbortController().signal);
    return await confirmAction(options.signal, settle, async (signal) => {
      if (receipt.wake.kind === "failed") return receipt;
      let custody = "";
      try {
        if (barrier !== undefined && receipt.interruption?.kind === "pending") {
          const latest = await readInterruptCompletion(paths, barrier, signal);
          if (latest.kind === "completed" || latest.evidence === "hung") {
            interruption(latest);
            if (latest.kind === "unavailable") return receipt;
          }
        }
        if (!admissionOnly) {
          const observed = await readTellAction(paths, tell.id, signal);
          const wake = evidencedTellWake(observed);
          if (wake !== null && receipt.interruption?.kind !== "pending") return { ...receipt, wake };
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
          diagnostic: admissionOnly
            ? `Tell ${receipt.interruption?.kind === "pending" ? "interrupt" : "wake"} did not settle; admitted input is retained`
            : `Tell submission not confirmed before the action deadline${custody}; admitted input can still advance`,
        },
      };
    });
  }

  async fork(
    input: Readonly<{
      at?: string;
      bare?: boolean;
      caller?: AkumaCaller;
      execution?: ExecutionAttribution;
      reportDiagnostic?: (message: string) => void;
      initiator?: string;
      awaitAsleep?: boolean;
      signal?: AbortSignal;
    }>,
    spawn: BodyLauncher,
  ): Promise<ForkReceipt> {
    input.signal?.throwIfAborted();
    const bare = bareOption(input.bare);
    const caller = decodeAkumaCaller(input.caller);
    const source = await readSoul(this.paths);
    if (source === null) throw akumaNotBornError(this.id);
    if (source.id !== this.id) throw new Error("Akuma soul does not match its coordinate");
    const adapter = (await resolveProviderExecution(source.provider)).adapter;
    if (adapter.fork === undefined) return { kind: "provider-cannot-fork" };
    const resolved = await resolveForkTarget(this.paths, input.at);
    if (resolved === null) return { kind: "unknown-history" };
    const { at, point } = resolved;
    if (point.provider !== source.provider.name) throw new Error(`Akuma fork point ${at} has a mismatched provider`);

    input.signal?.throwIfAborted();
    const upstream = await forkProvider(adapter.fork, {
      session: point.session,
      at: point.historyId,
      cwd: point.cwd,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
    if ("kind" in upstream) return upstream;
    const childSession = upstream.session;

    const admittedAt = new Date().toISOString();
    const birthSession: Omit<SessionFact, "sequence"> = {
      provider: point.provider,
      coordinate: childSession,
      cwd: point.cwd,
      options: point.options,
      admittedAt,
    };
    let birth: Awaited<ReturnType<typeof publishAkuma>>;
    try {
      birth = await publishAkuma({
        worldPath: this.worldPath,
        akumaName: source.akumaName,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        ...(input.awaitAsleep === undefined ? {} : { awaitAsleep: input.awaitAsleep }),
        launch: async (allocated) =>
          await spawn({
            paths: allocated.paths,
            seed: {
              id: allocated.id,
              akumaName: source.akumaName,
              ...(source.description === undefined ? {} : { description: source.description }),
              provider: source.provider,
              options: source.options,
              bare: source.bare === true || bare === true,
              cwd: source.cwd,
              origin: { kind: "fork", parent: this.id, at },
            },
            birthSession,
            ...(caller === undefined ? {} : { birthCaller: caller }),
            ...(input.initiator === undefined ? {} : { birthInitiator: input.initiator }),
          }),
      });
    } catch (error) {
      return forkedWithoutBirth(childSession, diagnostic(error));
    }
    return this.finishFork(birth, caller, input);
  }

  private async finishFork(
    birth: Awaited<ReturnType<typeof publishAkuma>>,
    caller: AkumaCaller | undefined,
    input: Readonly<{ execution?: ExecutionAttribution; reportDiagnostic?: (message: string) => void }>,
  ): Promise<ForkReceipt> {
    await attemptAttributionWrite(
      () =>
        recordAction(this.worldPath, {
          entityId: birth.child.id,
          action: "fork",
          ...(caller === undefined ? {} : { caller }),
          ...input.execution,
        }),
      input.reportDiagnostic,
    );
    if (birth.failureStage !== undefined)
      throw new KeiyakuError(
        errorCategory(birth.failure),
        `Forked child ${birth.child.id}: ${diagnostic(birth.failure)}`,
        { cause: birth.failure },
      );
    return { kind: "forked", childAkumaId: birth.child.id };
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

  async lastAnswer(): Promise<LastAnswer> {
    const turn = await readLastAnsweredTurn(this.paths);
    if (turn?.end?.outcome.kind !== "answered") return { kind: "no-answer" };
    await this.outcomeObserved?.(this.id, [`turn/${turn.sequence}`]);
    const outcome = projectSettledTurn(turn.end);
    if (outcome.state !== "done") return { kind: "no-answer" };
    return { kind: "answer", ...outcome };
  }
}

/* ---------------------------------------------------------------------------
 * One wait owner and its legitimate observation modes
 * ------------------------------------------------------------------------ */

/** The alias and Dispatch association an upper caller resolves for one observed Akuma. */
