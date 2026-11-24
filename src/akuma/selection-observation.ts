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
import { dispatchAssociationSchema } from "./dispatch-association.js";
import type { KillEvidence } from "./heart/facts.js";
import { akumaAliasSchema } from "../identity/selector.js";
import { akumaIdSchema, type AkumaId } from "./identity.js";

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
    contract: z
      .union([dispatchAssociationSchema.options[1], z.strictObject({ kind: z.literal("unavailable") }).readonly()])
      .exactOptional(),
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
    contract: z.union([dispatchAssociationSchema.options[1], dispatchAssociationSchema.options[2]]).exactOptional(),
  })
  .readonly();
const waitIdentity = { akuma: akumaIdSchema };
const observedWait = { ...waitIdentity, lastActivityAt: nativeStatus.shape.lastActivityAt };
const previousTurn = { last: settledTurnSchema.exactOptional() };
export const observedAkumaWaitItemSchema = z.union([
  ...settledTurnSchema.options.map((schema) => schema.unwrap().extend(observedWait).readonly()),
  z
    .strictObject({
      ...observedWait,
      ...previousTurn,
      state: z.literal("running"),
      turn: turnHistoryIdSchema.exactOptional(),
      events: z
        .union([nativeStatus.shape.recent.unwrap(), z.strictObject({ reason: z.string() }).readonly()])
        .exactOptional(),
    })
    .readonly(),
  z.strictObject({ ...observedWait, ...previousTurn, state: z.literal("waiting") }).readonly(),
  z
    .strictObject({ ...observedWait, ...previousTurn, state: z.enum(["failed", "canceled"]), reason: z.string() })
    .readonly(),
  z.strictObject({ ...observedWait, state: z.literal("idle") }).readonly(),
]);
export const akumaUnavailableWaitSchema = z
  .strictObject({
    ...observedWait,
    ...previousTurn,
    state: z.literal("unavailable"),
    reason: z.string().exactOptional(),
  })
  .readonly();
export const akumaWaitItemSchema = z.union([
  ...observedAkumaWaitItemSchema.options,
  akumaUnavailableWaitSchema,
  z.strictObject({ ...waitIdentity, state: z.literal("missing") }).readonly(),
]);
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
const interruptSchema = z.union([
  pendingWakeSchema,
  z.strictObject({ kind: z.literal("unavailable"), evidence: z.enum(["hung", "untidy"]) }).readonly(),
]);
const interruptReceiptSchema = z.union([
  ...interruptSchema.options,
  z.strictObject({ kind: z.literal("completed") }).readonly(),
]);
export const tellFailureSchema = z.union([
  failedWakeSchema
    .unwrap()
    .omit({ kind: true })
    .extend({ stage: z.literal("wake") })
    .readonly(),
  tellConfirmationStopSchema
    .unwrap()
    .omit({ kind: true })
    .extend({ stage: z.literal("confirmation") })
    .readonly(),
  z.strictObject({ stage: z.literal("observation"), diagnostic: z.string() }).readonly(),
]);
type TellFailure = z.output<typeof tellFailureSchema>;
const akumaTextObservationSchema = z.union([
  z
    .strictObject({ kind: z.literal("answered"), answer: z.string(), completedAt: z.string().exactOptional() })
    .readonly(),
  z
    .strictObject({ kind: z.literal("failed"), diagnostic: z.string(), completedAt: z.string().exactOptional() })
    .readonly(),
  z.strictObject({ kind: z.literal("unanswered") }).readonly(),
  z.strictObject({ kind: z.literal("deadline") }).readonly(),
]);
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
      interrupt?: z.output<typeof interruptReceiptSchema>;
      failures: readonly [TellFailure, ...TellFailure[]];
      outcome?: SettledTurn;
    }>;

export const akumaAskObservationSchema = z.union([
  z.strictObject({ kind: z.literal("answered"), answer: z.json(), completedAt: z.string().exactOptional() }).readonly(),
  akumaTextObservationSchema.options[1],
  z
    .strictObject({
      kind: z.literal("invalid-output"),
      diagnostic: z.string(),
      answer: z.string(),
      completedAt: z.string().exactOptional(),
    })
    .readonly(),
  akumaTextObservationSchema.options[2],
  akumaTextObservationSchema.options[3],
]);
type AskSubject = Readonly<{ akumaId: AkumaId; tellId: string; interrupt?: z.output<typeof interruptSchema> }>;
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
  | (z.output<(typeof akumaAskObservationSchema.options)[0]> & SettledAskSubject)
  | (z.output<(typeof akumaAskObservationSchema.options)[3]> & PendingAskSubject)
  | (z.output<(typeof akumaAskObservationSchema.options)[4]> & PendingAskSubject)
  | (z.output<(typeof akumaAskObservationSchema.options)[1]> & SettledAskSubject)
  | (z.output<(typeof akumaAskObservationSchema.options)[2]> & SettledAskSubject);

export type AkumaObservation = z.output<typeof akumaObservationSchema>;
export type AkumaUnobserved = Readonly<{ id: AkumaId; diagnostic: string }>;
export type AkumaWaitItem = z.output<typeof akumaWaitItemSchema>;
export type AkumaAskObservation = z.output<typeof akumaAskObservationSchema>;

type TellAdmissionEvidence = Readonly<{
  akumaId: AkumaId;
  tellId: string;
  action?: z.output<typeof tellActionSchema>;
  interrupt?: z.output<typeof interruptReceiptSchema>;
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
