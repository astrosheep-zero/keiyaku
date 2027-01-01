import {
  akumaNotBornError,
  akumaKillError,
  akumaProviderError,
  withTellFailureReceipt,
  type KillAdmission,
} from "./akuma-errors.js";
import { isKeiyakuError } from "../errors.js";
import { projectSettledTurn } from "./projection.js";
import type { WorldRoot } from "../world.js";
import type { LiveStatusObservation, OutcomeObserver } from "./akuma-observe.js";
import { isWaitAbort } from "./akuma-wait.js";
import type { TurnEndFact } from "./heart/index.js";
import type { TellImage } from "./heart/facts.js";
import { AkumaOwner, pendingTellReceipt, type TellReceipt } from "./akuma-owner.js";
import type { AkumaStatus } from "./akuma.js";
import { tellWakeFailed, tellWakeRuntime, type TellWake } from "./body.js";
import type { BodyLauncher } from "./body-launch.js";
import {
  interruptedTellAnswer,
  tellAnswerResult,
  type AkumaKillResult,
  type AkumaTellResult,
} from "./selection-observation.js";

export type TellObserver = Readonly<{
  admitted?: (tell: AkumaTellResult, id: AkumaStatus["id"]) => void | Promise<void>;
  observe?: (observation: LiveStatusObservation) => void | Promise<void>;
}>;

type TellExecutionInput = Readonly<{
  spawn: BodyLauncher;
  path: WorldRoot;
  id: AkumaStatus["id"];
  body: string;
  images?: readonly TellImage[];
  tellId?: string;
  recordedAt?: string;
  initiator?: string;
  signal?: AbortSignal;
  interrupt?: boolean;
  wait?: boolean;
  timeoutMs?: number;
  onObserve?: TellObserver;
  outcomeObserved?: OutcomeObserver;
}>;

async function admitExecutionTell(input: TellExecutionInput) {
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
    const { receipt, reason, end, turn } = await executeObservedTellAkuma(input);
    return tellAnswerResult(
      input.id,
      receipt,
      end === undefined ? (reason === "deadline" ? "deadline" : "unanswered") : projectSettledTurn(end),
      undefined,
      turn,
    );
  }
  const { owner, admission, receipt } = await admitExecutionTell(input);
  let tell: TellReceipt = receipt;
  try {
    tell = await owner.settleTell(admission, tellWakeRuntime(input.spawn), {
      ...input,
      mode: "admission",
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

function observedTellFailure(
  input: Pick<TellExecutionInput, "id" | "signal">,
  receipt: TellReceipt,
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
    receipt: TellReceipt;
    timeoutMs?: number;
    signal?: AbortSignal;
    boundStartedAt?: number;
    wake?: Promise<TellReceipt>;
    stopWake?: AbortController;
    knownReceipt?: () => TellReceipt;
    onObserve?: TellObserver;
    outcomeObserved?: OutcomeObserver;
  }>,
) {
  const { receipt: tell, boundStartedAt } = input;
  const owner = new AkumaOwner(input.id, input.path, input.outcomeObserved);
  let settled: TellReceipt | undefined;
  let wakeError: { error: unknown } | undefined;
  let wakeState: "launching" | "settled" | "failed" = input.wake === undefined ? "settled" : "launching";
  void input.wake?.then(
    (receipt) => {
      settled = receipt;
      wakeState = tellWakeFailed(receipt.wake) || receipt.wake.kind === "confirmation-stopped" ? "failed" : "settled";
    },
    (error: unknown) => {
      wakeError = { error };
      wakeState = "failed";
    },
  );
  let refusal: Extract<TellWake, { kind: "image-refused" }> | undefined;
  const known = () => {
    const receipt = settled ?? input.knownReceipt?.() ?? tell;
    return refusal === undefined ? receipt : { ...receipt, wake: refusal };
  };
  const elapsed = performance.now() - (Date.parse(tell.recordedAt) - performance.timeOrigin);
  const timeoutMs =
    input.timeoutMs === undefined || boundStartedAt !== undefined
      ? input.timeoutMs
      : Math.max(0, input.timeoutMs - (Number.isFinite(elapsed) ? Math.max(0, elapsed) : 0));
  let witnessed: TurnEndFact | undefined;
  let turn: `turn/${number}` | undefined;
  let observed: Awaited<ReturnType<AkumaOwner["tellOutcome"]>> | undefined;
  const failures: unknown[] = [];
  try {
    await input.onObserve?.admitted?.(tellAnswerResult(input.id, tell), input.id);
    observed = await owner.tellOutcome(tell.tellId, {
      witness: (end) => {
        witnessed = end;
      },
      witnessTurn: (known) => {
        turn = known;
      },
      witnessRefusal: (wake) => {
        refusal = wake;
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
  if (input.stopWake !== undefined) {
    const { signal } = input.stopWake;
    input.stopWake.abort(new Error("Tell observation ended"));
    await input.wake?.catch((error: unknown) => {
      if (!isWaitAbort(error, signal) && !failures.includes(error)) failures.push(error);
    });
  }
  if (observed === undefined || failures.length > 0)
    throw observedTellFailure(input, known(), failures, witnessed, turn);
  return { receipt: known(), ...observed, turn };
}

async function executeObservedTellAkuma(input: TellExecutionInput) {
  const { owner, admission, receipt } = await admitExecutionTell(input);
  const startedAt = performance.now();
  const observing = new AbortController();
  const signal = input.signal === undefined ? observing.signal : AbortSignal.any([input.signal, observing.signal]);
  let known: TellReceipt = receipt;
  const wake = owner.settleTell(admission, tellWakeRuntime(input.spawn), {
    mode: "observe",
    signal,
    onProgress: (progress) => {
      known = progress;
    },
  });
  const retireWake = admission.barrier !== undefined || input.timeoutMs !== undefined;
  return await observeAdmittedTellAkuma({
    ...input,
    receipt,
    knownReceipt: () => known,
    wake,
    ...(retireWake ? { stopWake: observing } : {}),
    signal,
    boundStartedAt: startedAt,
  });
}

type KillExecutionInput = Readonly<{
  path: WorldRoot;
  ids: readonly AkumaStatus["id"][];
  initiator?: string;
  signal?: AbortSignal;
}>;

export async function executeKillAkuma(
  input: KillExecutionInput,
  onNewStop?: (id: AkumaStatus["id"]) => void,
): Promise<AkumaKillResult> {
  input.signal?.throwIfAborted();
  const options = {
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    ...(input.initiator === undefined ? {} : { initiator: input.initiator }),
  };
  const members = await Promise.all(
    input.ids.map(async (id) => {
      try {
        const outcome = await new AkumaOwner(id, input.path).kill(options, () => onNewStop?.(id));
        return { kind: "settled" as const, value: { id, outcome } };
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
