import { z } from "zod";
import { akumaStatusSchema } from "./akuma.js";
import { settledTurnSchema, turnHistoryIdSchema, type SettledTurn } from "./projection.js";
import {
  failedWakeSchema,
  pendingWakeSchema,
  tellActionSchema,
  tellConfirmationStopSchema,
  type TellSettlement,
} from "./call-initial-tell.js";
import { contractIdSchema, type DispatchAssociation } from "./dispatch-association.js";
import type { KillEvidence } from "./heart/facts.js";
import { akumaAliasSchema } from "../identity/selector.js";
import { akumaIdSchema, type AkumaId } from "./identity.js";

const contractAssociation = z
  .strictObject({
    kind: z.enum(["associated", "unavailable", "failed"]),
    contractId: contractIdSchema.exactOptional(),
    diagnostic: z.string().exactOptional(),
  })
  .readonly();

export const akumaCatalogueRowSchema = z
  .strictObject({
    id: akumaIdSchema,
    life: z.enum(["running", "asleep", "stranded", "hung", "untidy", "killed", "unborn", "stillborn"]),
    lifeAt: z.string().exactOptional(),
    lastActivityAt: z.string().exactOptional(),
    pending: z.number().int().positive().exactOptional(),
    diagnostic: z.string().exactOptional(),
    aliases: z.array(akumaAliasSchema).nonempty().readonly().exactOptional(),
    parentAkumaId: akumaIdSchema.exactOptional(),
    contract: (
      contractAssociation as z.ZodType<
        Extract<DispatchAssociation, { kind: "associated" }> | Readonly<{ kind: "unavailable" }>
      >
    ).exactOptional(),
  })
  .readonly();
export const akumaCatalogueSchema = z
  .strictObject({
    kind: z.literal("akuma-catalogue"),
    observedAt: z.string(),
    rows: z.array(akumaCatalogueRowSchema).nonempty().readonly().exactOptional(),
    more: z.literal(true).exactOptional(),
    aliasesError: z.string().exactOptional(),
  })
  .readonly();

const nativeStatus = akumaStatusSchema.unwrap();
export const akumaObservationSchema = nativeStatus
  .omit({ birth: true })
  .extend({
    kind: z.literal("akuma"),
    cwd: nativeStatus.shape.cwd.unwrap(),
    provider: nativeStatus.shape.provider.unwrap(),
    contract: (contractAssociation as z.ZodType<Exclude<DispatchAssociation, { kind: "none" }>>).exactOptional(),
  })
  .readonly();
export const akumaWaitItemSchema = z
  .strictObject({
    akuma: akumaIdSchema,
    state: z.enum(["done", "failed", "canceled", "running", "waiting", "idle", "unavailable", "missing"]),
    lastActivityAt: nativeStatus.shape.lastActivityAt,
    turn: turnHistoryIdSchema.exactOptional(),
    at: settledTurnSchema.unwrap().shape.at.exactOptional(),
    answer: z.string().exactOptional(),
    reason: z.string().exactOptional(),
    last: settledTurnSchema.exactOptional(),
    events: z
      .union([nativeStatus.shape.recent.unwrap(), z.strictObject({ reason: z.string() }).readonly()])
      .exactOptional(),
  })
  .readonly();
export type AkumaWaitResult = Readonly<{
  kind: "akuma";
  reason: "completed" | "deadline";
  results: readonly AkumaWaitItem[];
}>;
export type AkumaKillResult = Readonly<{
  results: readonly Readonly<{ id: AkumaId; outcome: KillEvidence }>[];
}>;
export const operationDiagnosticSchema = z
  .strictObject({ kind: z.enum(["authority-corruption", "infrastructure"]), diagnostic: z.string() })
  .readonly();
type Interrupt = Readonly<{ kind: "pending" }> | Readonly<{ kind: "unavailable"; evidence: "hung" | "untidy" }>;
type InterruptReceipt = Interrupt | Readonly<{ kind: "completed" }>;
type TellFailure =
  | (Omit<z.output<typeof failedWakeSchema>, "kind"> & Readonly<{ stage: "wake" }>)
  | (Omit<z.output<typeof tellConfirmationStopSchema>, "kind"> & Readonly<{ stage: "confirmation" }>)
  | Readonly<{ stage: "observation"; diagnostic: string }>;
export const completedTextObservationSchema = z
  .strictObject({
    kind: z.enum(["answered", "unanswered", "deadline"]),
    answer: z.string().exactOptional(),
    completedAt: z.string().exactOptional(),
  })
  .readonly();
type TurnHistoryId = z.output<typeof turnHistoryIdSchema>;
type TellSubject = Readonly<{ akumaId: AkumaId; tellId: string }>;
export type AkumaTellResult =
  | Readonly<{ result: "told"; akumaId: AkumaId; tellId: string; turn?: TurnHistoryId }>
  | (SettledTurn & TellSubject)
  | (TellSubject & Readonly<{ state: "idle" | "waiting" }>)
  | Readonly<{
      result: "failed";
      akumaId: AkumaId;
      tellId: string;
      turn?: TurnHistoryId;
      interrupt?: InterruptReceipt;
      failures: readonly [TellFailure, ...TellFailure[]];
      outcome?: SettledTurn;
    }>;

export type AkumaAskObservation =
  | Readonly<{ kind: "answered"; answer: z.output<ReturnType<typeof z.json>>; completedAt?: string }>
  | Readonly<{ kind: "failed"; diagnostic: string; completedAt?: string }>
  | Readonly<{ kind: "invalid-output"; diagnostic: string; answer: string; completedAt?: string }>
  | Readonly<{ kind: "unanswered" }>
  | Readonly<{ kind: "deadline" }>;
type AskSubject = Readonly<{ akumaId: AkumaId; tellId: string; interrupt?: Interrupt }>;
type SettledAskSubject = AskSubject & Readonly<{ wake?: z.output<typeof failedWakeSchema> }>;
type PendingAskSubject = AskSubject &
  Readonly<{ wake?: z.output<typeof pendingWakeSchema> | z.output<typeof failedWakeSchema> }>;
export const akumaAskNormalResultSchema = z
  .strictObject({
    kind: z.enum(["answered", "unanswered", "deadline"]),
    akumaId: akumaIdSchema,
    tellId: z.string(),
    answer: z.json().exactOptional(),
    completedAt: z.string().exactOptional(),
    interrupt: z
      .strictObject({
        kind: z.enum(["pending", "unavailable"]),
        evidence: z.enum(["hung", "untidy"]).exactOptional(),
      })
      .readonly()
      .exactOptional(),
    wake: z
      .strictObject({
        kind: z.enum(["pending", "failed"]),
        diagnostic: z.string().exactOptional(),
        reason: z.literal("undelivered").exactOptional(),
        logPath: z.string().exactOptional(),
      })
      .readonly()
      .exactOptional(),
  })
  .readonly();
export type AkumaAskResult =
  | (Extract<AkumaAskObservation, { kind: "answered" | "failed" | "invalid-output" }> & SettledAskSubject)
  | (Extract<AkumaAskObservation, { kind: "unanswered" | "deadline" }> & PendingAskSubject);

export type AkumaObservation = z.output<typeof akumaObservationSchema>;
export type AkumaUnobserved = Readonly<{ id: AkumaId; diagnostic: string }>;
type WaitSubject = Readonly<{ akuma: AkumaId; lastActivityAt?: string }>;
type PreviousTurn = Readonly<{ last?: SettledTurn }>;
export type AkumaWaitItem =
  | (WaitSubject & SettledTurn)
  | (WaitSubject &
      PreviousTurn &
      Readonly<{
        state: "running";
        turn?: TurnHistoryId;
        events?: z.output<typeof nativeStatus.shape.recent> | Readonly<{ reason: string }>;
      }>)
  | (WaitSubject & PreviousTurn & Readonly<{ state: "waiting" }>)
  | (WaitSubject & PreviousTurn & Readonly<{ state: "failed" | "canceled"; reason: string }>)
  | (WaitSubject & Readonly<{ state: "idle" }>)
  | (WaitSubject & PreviousTurn & Readonly<{ state: "unavailable"; reason?: string }>)
  | Readonly<{ akuma: AkumaId; state: "missing" }>;

type TellAdmissionEvidence = Readonly<{
  akumaId: AkumaId;
  tellId: string;
  action?: z.output<typeof tellActionSchema>;
  interrupt?: InterruptReceipt;
  wake?: z.output<typeof pendingWakeSchema | typeof failedWakeSchema | typeof tellConfirmationStopSchema>;
}>;

/** Project this invocation's already observed admission, never reread it. */
export function tellAdmissionEvidence(akumaId: AkumaId, tell: TellSettlement): TellAdmissionEvidence {
  const { interruption, wake, action } = tell;
  const subject = {
    ...(action === undefined ? {} : { action }),
    akumaId,
    tellId: tell.admission.tellId,
    ...(interruption === undefined
      ? {}
      : {
          interrupt:
            interruption.kind === "unavailable"
              ? { kind: interruption.kind, evidence: interruption.evidence }
              : { kind: interruption.kind },
        }),
  };
  return wake.kind === "started" || wake.kind === "steering"
    ? { ...subject, action: wake }
    : { ...subject, wake: wake as NonNullable<TellAdmissionEvidence["wake"]> };
}

/** Keep wake and control evidence shared with Spawn's independent initial-input receipt. */
export function completeTell(receipt: TellAdmissionEvidence) {
  const { wake, interrupt, ...subject } = receipt;
  const failures: TellFailure[] = [];
  if (wake?.kind === "failed") {
    const { kind: _kind, ...failure } = wake;
    failures.push({ stage: "wake", ...failure });
  } else if (wake?.kind === "confirmation-stopped") {
    failures.push({ stage: "confirmation", reason: wake.reason, diagnostic: wake.diagnostic });
  }
  const answer = { ...subject, ...(wake?.kind === "pending" ? { wake } : {}) };
  const [first, ...rest] = failures;
  return first === undefined
    ? { kind: "admitted" as const, ...answer }
    : {
        kind: "failed" as const,
        ...answer,
        ...(interrupt === undefined ? {} : { interrupt }),
        failures: [first, ...rest] as const,
      };
}

export function tellAnswerResult(
  id: AkumaId,
  receipt: TellSettlement,
  observed?: SettledTurn | Readonly<{ state: "idle" | "waiting" }>,
): AkumaTellResult {
  const evidence = tellAdmissionEvidence(id, receipt);
  return projectTellAnswer(evidence, observed);
}

export function interruptedTellAnswer(
  id: AkumaId,
  receipt: TellSettlement,
  reason: unknown,
  outcome?: SettledTurn,
): AkumaTellResult {
  const diagnostic = reason instanceof Error ? reason.message : String(reason);
  return projectTellAnswer(tellAdmissionEvidence(id, receipt), outcome, { stage: "observation", diagnostic });
}

function projectTellAnswer(
  admission: TellAdmissionEvidence,
  observed?: SettledTurn | Readonly<{ state: "idle" | "waiting" }>,
  stopped?: TellFailure,
): AkumaTellResult {
  const evidence = completeTell(admission);
  const subject = { akumaId: evidence.akumaId, tellId: evidence.tellId };
  const action = evidence.action === undefined ? {} : { turn: evidence.action.historyId };
  const failures: [TellFailure, ...TellFailure[]] | undefined =
    evidence.kind === "failed"
      ? [...evidence.failures, ...(stopped === undefined ? [] : [stopped])]
      : stopped === undefined
        ? undefined
        : [stopped];
  if (failures !== undefined) {
    for (const failure of failures) Object.freeze(failure);
    return {
      result: "failed",
      ...subject,
      ...action,
      failures: Object.freeze(failures),
      ...(admission.interrupt === undefined ? {} : { interrupt: admission.interrupt }),
      ...(observed !== undefined && "turn" in observed ? { outcome: observed } : {}),
    };
  }
  return observed === undefined ? { result: "told", ...subject, ...action } : { ...subject, ...observed };
}
