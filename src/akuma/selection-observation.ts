import { z } from "zod";
import { akumaStatusSchema } from "./akuma.js";
import {
  settledTurnSchema,
  timelineEntrySchema,
  turnHistoryIdSchema,
  type SettledTurn,
  type TimelineEntry,
} from "./projection.js";
import { WAIT_SIGNAL_LIMIT } from "./status-projection.js";
import type { TellReceipt } from "./akuma-owner.js";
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
    surveillants: akumaStatusSchema.unwrap().shape.surveillants,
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
    turnTiming: nativeStatus.shape.turnTiming,
    at: settledTurnSchema.unwrap().shape.at.exactOptional(),
    answer: z.string().exactOptional(),
    reason: z.string().exactOptional(),
    last: settledTurnSchema.exactOptional(),
    quiet: z.literal(true).exactOptional(),
    events: z
      .union([
        z
          .array(timelineEntrySchema)
          .max(2 * WAIT_SIGNAL_LIMIT + 1)
          .readonly(),
        z.strictObject({ reason: z.string() }).readonly(),
      ])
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
        turnTiming?: NonNullable<z.output<typeof nativeStatus.shape.turnTiming>>;
        quiet?: true;
        events?: readonly TimelineEntry[] | Readonly<{ reason: string }>;
      }>)
  | (WaitSubject & PreviousTurn & Readonly<{ state: "waiting" }>)
  | (WaitSubject &
      PreviousTurn &
      Readonly<{ state: "failed" | "canceled"; reason: string; life: "stranded" | "hung" | "untidy" | "killed" }>)
  | (WaitSubject & Readonly<{ state: "idle" }>)
  | (WaitSubject & PreviousTurn & Readonly<{ state: "unavailable"; reason?: string }>)
  | Readonly<{ akuma: AkumaId; state: "missing" }>;

function tellCaveats(receipt: TellReceipt) {
  const { wake, interruption } = receipt;
  const newline = wake.kind === "failed" ? wake.diagnostic.indexOf("\n") : -1;
  const errors =
    wake.kind === "failed"
      ? [
          `wake failed${wake.reason === undefined ? "" : ` (${wake.reason})`}: ${newline < 0 ? wake.diagnostic : wake.diagnostic.slice(0, newline)}${wake.logPath === undefined ? "" : `; log ${wake.logPath}`}${newline < 0 ? "" : wake.diagnostic.slice(newline)}`,
        ]
      : wake.kind === "image-refused"
        ? [wake.diagnostic]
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
  receipt: TellReceipt,
  observed?: SettledTurn | "unanswered" | "deadline",
  stopped?: string,
  witnessedTurn?: TurnHistoryId,
): AkumaTellResult {
  const outcome = typeof observed === "object" ? observed : undefined;
  const { wake } = receipt;
  const turn = outcome?.turn ?? witnessedTurn ?? receipt.turn;
  const { errors, warnings } = tellCaveats(receipt);
  if (outcome?.state === "failed") errors.push(outcome.reason);
  if (stopped !== undefined) errors.push(stopped);
  const facts = {
    akumaId,
    tellId: receipt.tellId,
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
        ...((wake.kind === "failed" && wake.reason === "undelivered") ||
        (wake.kind === "image-refused" && wake.undelivered)
          ? { undelivered: true }
          : {}),
      };
}

export function interruptedTellAnswer(
  id: AkumaId,
  receipt: TellReceipt,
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
