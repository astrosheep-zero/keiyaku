import { z } from "zod";
import { akumaStatusSchema } from "./akuma.js";
import { settledTurnSchema, turnHistoryIdSchema, type SettledTurn } from "./projection.js";
import type { TellSettlement } from "./call-initial-tell.js";
import { contractIdSchema } from "./dispatch-association.js";
import type { KillEvidence } from "./heart/facts.js";
import { akumaAliasSchema } from "../identity/selector.js";
import { akumaIdSchema, type AkumaId } from "./identity.js";

const warnings = z.array(z.string()).nonempty().readonly().exactOptional();

export const akumaCatalogueRowSchema = z
  .strictObject({
    id: akumaIdSchema,
    life: z.enum(["running", "asleep", "stranded", "hung", "untidy", "killed", "unborn", "stillborn"]),
    lifeAt: z.string().exactOptional(),
    lastActivityAt: z.string().exactOptional(),
    pending: z.number().int().positive().exactOptional(),
    aliases: z.array(akumaAliasSchema).nonempty().readonly().exactOptional(),
    parentAkumaId: akumaIdSchema.exactOptional(),
    contract: contractIdSchema.exactOptional(),
    warnings,
  })
  .readonly();
export const akumaCatalogueSchema = z
  .strictObject({
    kind: z.literal("akuma-catalogue"),
    observedAt: z.string(),
    rows: z.array(akumaCatalogueRowSchema).nonempty().readonly().exactOptional(),
    more: z.literal(true).exactOptional(),
    warnings,
  })
  .readonly();

const nativeStatus = akumaStatusSchema.unwrap();
export const akumaObservationSchema = nativeStatus
  .omit({ birth: true })
  .extend({ contract: contractIdSchema.exactOptional() })
  .readonly();
export const akumaWaitItemSchema = z
  .strictObject({
    akuma: akumaIdSchema,
    state: z.enum(["done", "failed", "canceled", "running", "waiting", "idle", "unavailable", "missing"]),
    lastActivityAt: nativeStatus.shape.lastActivityAt,
    pending: z.literal(true).exactOptional(),
    life: z.enum(["stranded", "hung", "untidy", "killed"]).exactOptional(),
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
type TurnHistoryId = z.output<typeof turnHistoryIdSchema>;
type TellSubject = Readonly<{ akumaId: AkumaId; tellId: string; warnings?: readonly string[] }>;
type TellFacts = TellSubject & Readonly<{ turn?: TurnHistoryId; outcome?: SettledTurn }>;
export type AkumaTellResult = TellFacts &
  (
    | Readonly<{ kind: "told"; observation?: "unanswered" | "deadline" }>
    | Readonly<{ kind: "failed"; undelivered?: true; errors: readonly [string, ...string[]] }>
  );

export type AkumaAskObservation =
  | Readonly<{ kind: "answered"; answer: z.output<ReturnType<typeof z.json>>; completedAt?: string }>
  | Readonly<{ kind: "failed"; errors: readonly [string, ...string[]]; completedAt?: string }>
  | Readonly<{ kind: "invalid-output"; diagnostic: string; answer: string; completedAt?: string }>
  | Readonly<{ kind: "unanswered" }>
  | Readonly<{ kind: "deadline" }>;
export const akumaAskNormalResultSchema = z
  .strictObject({
    kind: z.enum(["answered", "unanswered", "deadline"]),
    akumaId: akumaIdSchema,
    tellId: z.string(),
    answer: z.json().exactOptional(),
    completedAt: z.string().exactOptional(),
    warnings,
  })
  .readonly();
export type AkumaAskResult = AkumaAskObservation & TellSubject;

export type AkumaObservation = z.output<typeof akumaObservationSchema>;
type WaitSubject = Readonly<{ akuma: AkumaId; lastActivityAt?: string; pending?: true }>;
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
  | (WaitSubject &
      PreviousTurn &
      Readonly<{ state: "failed" | "canceled"; reason: string; life: "stranded" | "hung" | "untidy" | "killed" }>)
  | (WaitSubject & Readonly<{ state: "idle" }>)
  | (WaitSubject & PreviousTurn & Readonly<{ state: "unavailable"; reason?: string }>)
  | Readonly<{ akuma: AkumaId; state: "missing" }>;

export function tellCaveats(receipt: TellSettlement) {
  const { wake, interruption } = receipt;
  const errors =
    wake.kind === "failed"
      ? [
          `wake failed${wake.reason === undefined ? "" : ` (${wake.reason})`}: ${wake.diagnostic}${wake.logPath === undefined ? "" : `; log ${wake.logPath}`}`,
        ]
      : wake.kind === "confirmation-stopped"
        ? [`confirmation stopped (${wake.reason}): ${wake.diagnostic}`]
        : [];
  const warnings =
    interruption?.kind === "pending"
      ? ["interrupt pending"]
      : interruption?.kind === "unavailable"
        ? [`interrupt unavailable: ${interruption.evidence}`]
        : [];
  return { errors, warnings };
}

/** Project the exact admitted input and its witnessed outcome without rereading. */
export function tellAnswerResult(
  akumaId: AkumaId,
  receipt: TellSettlement,
  observed?: SettledTurn | "unanswered" | "deadline",
  stopped?: string,
  witnessedTurn?: TurnHistoryId,
): AkumaTellResult {
  const outcome = typeof observed === "object" ? observed : undefined;
  const { wake } = receipt;
  const turn = outcome?.turn ?? witnessedTurn ?? ("historyId" in wake ? wake.historyId : receipt.action?.historyId);
  const { errors, warnings } = tellCaveats(receipt);
  if (outcome?.state === "failed") errors.push(outcome.reason);
  if (stopped !== undefined) errors.push(stopped);
  const facts = {
    akumaId,
    tellId: receipt.admission.tellId,
    ...(turn === undefined ? {} : { turn }),
    ...(outcome === undefined ? {} : { outcome }),
    ...(warnings.length === 0 ? {} : { warnings: Object.freeze(warnings) }),
  };
  const [first, ...rest] = errors;
  return first === undefined
    ? { kind: "told", ...facts, ...(typeof observed === "string" ? { observation: observed } : {}) }
    : {
        kind: "failed",
        ...facts,
        errors: Object.freeze([first, ...rest] as const),
        ...(wake.kind === "failed" && wake.reason === "undelivered" ? { undelivered: true } : {}),
      };
}

export function interruptedTellAnswer(
  id: AkumaId,
  receipt: TellSettlement,
  reason: unknown,
  outcome?: SettledTurn,
  witnessedTurn?: TurnHistoryId,
): AkumaTellResult {
  return tellAnswerResult(
    id,
    receipt,
    outcome,
    `observation failed: ${reason instanceof Error ? reason.message : String(reason)}`,
    witnessedTurn,
  );
}
