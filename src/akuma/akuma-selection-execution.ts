import {
  akumaNotBornError,
  akumaKillError,
  akumaProviderError,
  withTellFailureReceipt,
  type KillAdmission,
} from "./akuma-errors.js";
import { isKeiyakuError } from "../errors.js";
import { projectSettledTurn } from "./projection.js";
import { pendingTellReceipt, type TellResult, type TellSettlement } from "./call-initial-tell.js";
import type { WorldRoot } from "../world.js";
import type { LiveStatusObservation, OutcomeObserver } from "./akuma-observe.js";
import { isWaitAbort } from "./akuma-wait.js";
import type { TurnEndFact } from "./heart/index.js";
import { AkumaOwner } from "./akuma-owner.js";
import type { AkumaStatus } from "./akuma.js";
import { tellWakeRuntime } from "./body.js";
import type { BodyLauncher } from "./body-launch.js";
import {
  interruptedTellAnswer,
  tellCaveats,
  tellAnswerResult,
  type AkumaAskResult,
  type AkumaKillResult,
  type AkumaTellResult,
} from "./selection-observation.js";

export type AskProgress =
  | Readonly<{ kind: "admitted"; tell: AkumaTellResult; id: AkumaStatus["id"] }>
  | Readonly<{ kind: "live"; observation: LiveStatusObservation }>;

export type AskObserver = Readonly<{
  admitted?: (tell: AkumaTellResult, id: AkumaStatus["id"]) => void | Promise<void>;
  observe?: (observation: LiveStatusObservation) => void | Promise<void>;
}>;

type TellExecutionInput = Readonly<{
  spawn: BodyLauncher;
  path: WorldRoot;
  id: AkumaStatus["id"];
  body: string;
  tellId?: string;
  recordedAt?: string;
  initiator?: string;
  signal?: AbortSignal;
  interrupt?: boolean;
  wait?: boolean;
  timeoutMs?: number;
  onObserve?: AskObserver;
  outcomeObserved?: OutcomeObserver;
}>;

type AskExecutionInput = TellExecutionInput & Readonly<{ schemaJson?: string }>;

async function admitExecutionTell(input: AskExecutionInput) {
  input.signal?.throwIfAborted();
  const owner = new AkumaOwner(input.id, input.path);
  const admission = await owner.admitTell(input.body, input);
  if (admission.kind === "not-born") throw akumaNotBornError(input.id);
  if (admission.kind === "unavailable") throw akumaProviderError(`Tell interrupt unavailable: ${admission.evidence}`);
  const receipt = pendingTellReceipt(admission.tell, admission.barrier);
  return { owner, admission, receipt };
}

export async function executeTellAkuma(input: TellExecutionInput): Promise<AkumaTellResult> {
  if (input.wait === true) {
    const { receipt, observation, end, turn } = await executeObservedTellAkuma(input, true);
    return tellAnswerResult(
      input.id,
      receipt,
      end === undefined ? (observation.kind === "deadline" ? "deadline" : "unanswered") : projectSettledTurn(end),
      undefined,
      turn,
    );
  }
  const { owner, admission, receipt } = await admitExecutionTell(input);
  let tell: TellSettlement = receipt;
  try {
    tell = await owner.settleTell(admission, tellWakeRuntime(input.spawn), {
      ...input,
      admissionOnly: true,
      onProgress: (receipt) => {
        tell = receipt;
      },
    });
    input.signal?.throwIfAborted();
    return tellAnswerResult(input.id, tell);
  } catch (error) {
    throw withTellFailureReceipt(error, interruptedTellAnswer(input.id, tell, error), input.signal);
  }
}

function tellObservation({ outcome, reason, completedAt }: Awaited<ReturnType<AkumaOwner["tellOutcome"]>>) {
  if (outcome === null && reason === "deadline") return { kind: "deadline" } as const;
  if (outcome === null || outcome.kind === "canceled") return { kind: "unanswered" } as const;
  const time = completedAt === null ? {} : { completedAt };
  if (outcome.kind === "answered") return { kind: outcome.kind, answer: outcome.answerJson ?? outcome.answer, ...time };
  const { kind, diagnostic } = outcome;
  return kind === "failed" ? { kind, diagnostic, ...time } : { kind, diagnostic, answer: outcome.answer, ...time };
}

async function retireTellWake(
  stop: AbortController | undefined,
  wake: Promise<TellSettlement> | undefined,
  failures: unknown[],
): Promise<void> {
  if (stop === undefined) return;
  stop.abort(new Error("Tell observation ended"));
  try {
    await wake;
  } catch (error) {
    if (!isWaitAbort(error, stop.signal) && !failures.includes(error)) failures.push(error);
  }
}

function observedTellFailure(
  input: Pick<TellExecutionInput, "id" | "signal">,
  receipt: TellSettlement,
  failures: readonly unknown[],
  witnessed: TurnEndFact | undefined,
  turn: `turn/${number}` | undefined,
) {
  const primary = failures[0];
  const cause =
    failures.length === 1
      ? primary
      : new AggregateError(
          failures,
          failures.map((error) => (error instanceof Error ? error.message : String(error))).join("; "),
          { cause: primary },
        );
  const outcome = witnessed === undefined ? undefined : projectSettledTurn(witnessed);
  return withTellFailureReceipt(
    primary,
    interruptedTellAnswer(input.id, receipt, cause, outcome, turn),
    input.signal,
    cause,
  );
}

export async function observeAdmittedTellAkuma(
  input: Readonly<{
    path: WorldRoot;
    id: AkumaStatus["id"];
    receipt: TellResult;
    timeoutMs?: number;
    closeAtBound?: boolean;
    signal?: AbortSignal;
    startedAt?: number;
    wake?: Promise<TellSettlement>;
    stopWake?: AbortController;
    knownReceipt?: () => TellSettlement;
    onObserve?: AskObserver;
    outcomeObserved?: OutcomeObserver;
  }>,
) {
  const { receipt: tell } = input;
  const owner = new AkumaOwner(input.id, input.path, input.outcomeObserved);
  let settled: TellSettlement | undefined;
  let wakeError: { error: unknown } | undefined;
  let wakeState: "launching" | "settled" | "failed" = input.wake === undefined ? "settled" : "launching";
  void input.wake?.then(
    (receipt) => {
      settled = receipt;
      wakeState = receipt.wake.kind === "failed" || receipt.wake.kind === "confirmation-stopped" ? "failed" : "settled";
    },
    (error: unknown) => {
      wakeError = { error };
      wakeState = "failed";
    },
  );
  const known = () => settled ?? input.knownReceipt?.() ?? tell;
  const admittedAt = input.startedAt ?? Date.parse(tell.row.at) - performance.timeOrigin;
  const elapsed = Number.isFinite(admittedAt) ? Math.max(0, performance.now() - admittedAt) : 0;
  const boundStartedAt = input.closeAtBound === true ? (input.startedAt ?? performance.now()) : undefined;
  const timeoutMs =
    input.timeoutMs === undefined || boundStartedAt !== undefined
      ? input.timeoutMs
      : Math.max(0, input.timeoutMs - elapsed);
  let witnessed: TurnEndFact | undefined;
  let turn: `turn/${number}` | undefined;
  let observed: Awaited<ReturnType<AkumaOwner["tellOutcome"]>> | undefined;
  const failures: unknown[] = [];
  try {
    await input.onObserve?.admitted?.(tellAnswerResult(input.id, tell), input.id);
    observed = await owner.tellOutcome(tell.admission.tellId, {
      witness: (end) => {
        witnessed = end;
      },
      witnessTurn: (known) => {
        turn = known;
      },
      ...(boundStartedAt === undefined ? {} : { boundStartedAt }),
      wake: () => {
        if (wakeError !== undefined) throw wakeError.error;
        return wakeState;
      },
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      ...(input.onObserve?.observe === undefined ? {} : { observe: input.onObserve.observe }),
    });
  } catch (error) {
    failures.push(error);
  }
  await retireTellWake(input.stopWake, input.wake, failures);
  if (observed === undefined || failures.length > 0)
    throw observedTellFailure(input, known(), failures, witnessed, turn);
  return { receipt: known(), observation: tellObservation(observed), end: observed.end, turn };
}

export async function executeAskAkuma(input: AskExecutionInput): Promise<AkumaAskResult> {
  const { receipt, observation } = await executeObservedTellAkuma(input);
  const { errors, warnings } = tellCaveats(receipt);
  warnings.push(...errors);
  if ((observation.kind === "unanswered" || observation.kind === "deadline") && receipt.wake.kind === "pending")
    warnings.push("wake pending");
  const subject = {
    akumaId: input.id,
    tellId: receipt.admission.tellId,
    ...(warnings.length === 0 ? {} : { warnings }),
  };
  if (observation.kind === "failed") {
    const { diagnostic, ...rest } = observation;
    return { ...subject, ...rest, errors: [diagnostic] };
  }
  return observation.kind === "answered" && input.schemaJson !== undefined
    ? { ...subject, ...observation, answer: JSON.parse(observation.answer) }
    : { ...subject, ...observation };
}

async function executeObservedTellAkuma(input: AskExecutionInput, closeAtBound = false) {
  const { owner, admission, receipt } = await admitExecutionTell(input);
  const startedAt = performance.now();
  const observing = new AbortController();
  const signal = input.signal === undefined ? observing.signal : AbortSignal.any([input.signal, observing.signal]);
  let known: TellSettlement = receipt;
  const wake = owner.settleTell(admission, tellWakeRuntime(input.spawn), {
    observeAnswer: true,
    signal,
    onProgress: (progress) => {
      known = progress;
    },
  });
  const retireWake = admission.barrier !== undefined || (closeAtBound && input.timeoutMs !== undefined);
  return await observeAdmittedTellAkuma({
    ...input,
    receipt,
    knownReceipt: () => known,
    wake,
    ...(retireWake ? { stopWake: observing } : {}),
    signal,
    startedAt,
    closeAtBound,
  });
}

type KillExecutionInput = Readonly<{
  path: WorldRoot;
  ids: readonly AkumaStatus["id"][];
  initiator?: string;
  signal?: AbortSignal;
}>;

export async function executeKillAkuma(input: KillExecutionInput): Promise<AkumaKillResult> {
  input.signal?.throwIfAborted();
  const options = {
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    ...(input.initiator === undefined ? {} : { initiator: input.initiator }),
  };
  const members = await Promise.all(
    input.ids.map(async (id) => {
      try {
        return { kind: "settled" as const, value: { id, outcome: await new AkumaOwner(id, input.path).kill(options) } };
      } catch (reason) {
        return { kind: "failed" as const, id, reason };
      }
    }),
  );
  const failures = members.flatMap((member) =>
    member.kind === "settled"
      ? []
      : [
          {
            id: member.id,
            reason: isKeiyakuError(member.reason, "akuma-kill")
              ? (member.reason.cause ?? member.reason)
              : member.reason,
          },
        ],
  );
  if (failures.length === 0)
    return { results: members.flatMap((member) => (member.kind === "settled" ? [member.value] : [])) };
  const known = members.flatMap<KillAdmission>((member) =>
    member.kind === "settled"
      ? [member.value]
      : isKeiyakuError(member.reason, "akuma-kill")
        ? (member.reason.kill ?? [])
        : [],
  );
  const primary = failures[0]!.reason;
  const cause =
    failures.length === 1
      ? primary
      : new AggregateError(
          failures.map(({ reason }) => reason),
          failures
            .map(({ id, reason }) => `${id}: ${reason instanceof Error ? reason.message : String(reason)}`)
            .join("; "),
          { cause: primary },
        );
  if (known.length === 0) throw cause;
  throw akumaKillError(primary, known, input.signal, cause);
}
