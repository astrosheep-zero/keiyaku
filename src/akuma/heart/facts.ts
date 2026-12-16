import { KeiyakuError } from "../../errors.js";
import type { AkumaCaller } from "../caller.js";
import { z } from "zod";
import { akumaIdSchema, type AkumaId } from "../identity.js";
import type { ResumeCoordinate } from "../coordinate.js";
import type { ProviderExecution, ProviderOptions } from "../provider-recipe.js";
export type { ResumeCoordinate } from "../coordinate.js";

export function heartCorruptionError(message: string, options?: ErrorOptions): KeiyakuError {
  return new KeiyakuError("authority-corruption", message, { ...options, code: "heart-authority-corruption" });
}

const originText = z.string().refine((value) => value.trim().length > 0);
export class HeartUnbornError extends Error {
  constructor(readonly id: AkumaId) {
    super(`Akuma ${id} is not born`);
  }
}

export const akumaOriginSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("direct") }),

  z.object({ kind: z.literal("fork"), parent: akumaIdSchema, at: originText }),
]);
export type AkumaOrigin = z.infer<typeof akumaOriginSchema>;
export const akumaOriginWireSchema = z.union([
  akumaOriginSchema.options[0].strict().readonly(),
  akumaOriginSchema.options[1].strict().readonly(),
]);

export type Soul = Readonly<{
  id: AkumaId;
  akumaName: string;
  description?: string;
  provider: ProviderExecution;
  options: ProviderOptions;
  cwd: string;
  origin: AkumaOrigin;
  caller?: AkumaCaller;
  bare?: boolean;
  createdAt: string;
}>;

export type BodyEnd = "exited" | "broke-off" | "put-down";

export type BodyFact = Readonly<{
  sequence: number;
  leashTakenAt: string;
  hung?: Readonly<{ diagnostic: string; at: string }>;
  end?: BodyEnd;
  endedAt?: string;
}>;

export type SessionFact = import("zod").infer<typeof import("./rows.js").sessionAdmissionSchema> &
  Readonly<{ sequence: number }>;

export type ForkPoint = Readonly<{
  historyId: string;
  session: ResumeCoordinate;
  provider: string;
  cwd: string;
  options: ProviderOptions;
}>;

export type TurnOutcome =
  | Readonly<{
      kind: "answered";
      historyId?: string;
      session: ResumeCoordinate;
      answer: string;
    }>
  | Readonly<{ kind: "canceled" }>
  | Readonly<{ kind: "failed"; diagnostic: string }>;

export type TurnStartFact = Readonly<{
  kind: "turn-start";
  sequence: number;
  bodySequence: number;
  startedAt: string;
  initiator?: string;
}>;

export type TurnEndFact = Readonly<{
  kind: "turn-end";
  sequence: number;
  turnSequence: number;
  outcome: TurnOutcome;
  completedAt: string;
}>;

export type TurnFact = TurnStartFact & Readonly<{ end?: TurnEndFact }>;

export const reportFactSchema = z
  .object({
    kind: z.literal("report"),
    sequence: z.number().int().positive().safe(),
    bodySequence: z.number().int().positive().safe(),
    turnSequence: z.number().int().positive().safe(),
    text: z.string().refine((value) => value.trim() !== "", "expected nonblank report text"),
    at: z.string().refine((value) => Number.isFinite(Date.parse(value)), "expected report timestamp"),
  })
  .strict();

export type ReportFact = z.infer<typeof reportFactSchema>;
export type ReportFactWire = Readonly<ReportFact>;

export const surveillanceFactSchema = z
  .strictObject({
    kind: z.literal("surveillance"),
    sequence: z.number().int().positive().safe(),
    owner: z.string(),
    off: z.boolean(),
    at: z.string().refine((value) => Number.isFinite(Date.parse(value)), "expected surveillance timestamp"),
  })
  .readonly();

export type SurveillanceFact = z.output<typeof surveillanceFactSchema>;
export const surveillanceAudienceSchema = z.union([
  z.strictObject({ kind: z.literal("known"), owners: z.array(z.string()).readonly() }).readonly(),
  z.strictObject({ kind: z.literal("unavailable"), diagnostic: z.string() }).readonly(),
]);
export type SurveillanceAudience = z.output<typeof surveillanceAudienceSchema>;
export type AbnormalBodyEnd = Readonly<{
  bodySequence: number;
  at: string;
  audience: SurveillanceAudience;
}> &
  (Readonly<{ end: "hung"; diagnostic: string }> | Readonly<{ end: "broke-off"; diagnostic?: never }>);
export type ObservedTurnEnd = TurnEndFact & Readonly<{ bodySequence: number; audience: SurveillanceAudience }>;

export type ReportAdmission =
  | Readonly<{ kind: "recorded"; report: ReportFact; audience: SurveillanceAudience }>
  | Readonly<{ kind: "refused"; reason: "not-born" | "not-executing" }>;

export type CallFact = Readonly<{
  kind: "call";
  sequence: number;
  turnSequence: number;
  body: string;
  at: string;
}>;

export type TellDelivery = Readonly<{
  turnSequence: number;
  route: "launch" | "live";
  receipt?: "unavailable" | "required";
  deliveredAt: string;
}>;

export type TellBinding = Readonly<{
  turnSequence: number;
  boundAt: string;
}>;

export type TellFact = Readonly<{
  kind: "tell";
  sequence: number;
  id: string;
  body: string;
  initiator?: string;
  recordedAt: string;
  state: "pending" | "told";
  deliveries: readonly TellDelivery[];
  binding?: TellBinding;
}>;

export type TellDeliveryInput = Readonly<{
  tellId: string;
  turnSequence: number;
  fence: string;
  deliveredAt: string;
}> &
  (Readonly<{ route: "launch" }> | Readonly<{ route: "live"; receipt: "unavailable" | "required" }>);

export type TellReceiptInput = Readonly<{
  kind: string;
  receivedAt: string;
}> &
  (
    | Readonly<{ evidence: "exact"; tellId: string }>
    | Readonly<{ evidence: "fence"; turnSequence: number; fence: string }>
  );

export type KillEvidence =
  | "killed"
  | "already-killed"
  | "already-stopped"
  | "closed-untidy"
  | "closed-hung"
  | "hung"
  | "untidy"
  | "unavailable";
export type KillFact = Readonly<{ sequence: number; bodySequence: number; evidence: "killed"; at: string }>;
export type StopFact = Readonly<{ bodySequence: number; requestedAt: string; owner?: string }>;
export type PauseFact = Readonly<{
  bodySequence: number;
  requestedAt: string;
  frontierTellId?: string;
}>;
export type InterruptCompletion =
  | Readonly<{ kind: "clear" }>
  | Readonly<{ kind: "completed" }>
  | Readonly<{ kind: "unavailable"; evidence: "hung" | "untidy" }>;

export class BodyControlledError extends Error {
  constructor() {
    super("Akuma Body admission is fenced by durable control");
    this.name = "BodyControlledError";
  }
}
export type SealFact = Readonly<{ evidence: string; at: string }>;
export type LeashProbe = "held" | "free";

export type AkumaLife = "running" | "asleep" | "stranded" | "hung" | "untidy" | "killed";

export function akumaLifecycle(life: AkumaLife | "unborn" | "stillborn"): "active" | "faulted" | "settled" {
  switch (life) {
    case "running":
    case "unborn":
      return "active";
    case "stranded":
    case "hung":
    case "untidy":
      return "faulted";
    case "asleep":
    case "killed":
    case "stillborn":
      return "settled";
  }
}

export type HeartSnapshot = Readonly<{
  soul: Soul | null;
  latestBody: BodyFact | null;
  latestSession: SessionFact | null;
  pending: readonly TellFact[];
  latestKill: KillFact | null;
  stop: StopFact | null;
  pause: PauseFact | null;
}>;

export type TurnTiming = Readonly<{
  startedAt: string;
  // Null is known absence; omission is unavailable retained evidence.
  lastActivityAt?: string | null;
}>;

export function life(
  input: Readonly<{
    leash: LeashProbe;
    body: BodyFact | null;
    kill: KillFact | null;
  }>,
): AkumaLife {
  if (input.body !== null && input.kill?.bodySequence === input.body.sequence) return "killed";
  if (input.body?.hung !== undefined) return "hung";
  if (input.leash === "held") return "running";
  if (input.body === null || input.body.end === undefined) return "untidy";
  return input.body.end === "exited" ? "asleep" : "stranded";
}

/** A local witness never upgrades missing native closure evidence. */
export function localClosure(body: BodyFact | null) {
  if (!body) return undefined;
  if (body.hung !== undefined) return "closed-hung" as const;
  return body.end === undefined ? ("closed-untidy" as const) : undefined;
}

export function drivingBody(body: BodyFact | null, current: AkumaLife): number | undefined {
  return current === "running" && body?.end === undefined ? body?.sequence : undefined;
}

export function lifeAt(
  current: AkumaLife,
  body: BodyFact | null,
  kill: KillFact | null,
  createdAt: string,
): string | null {
  if (current === "running") return body?.leashTakenAt ?? null;
  if (current === "hung") return body?.hung?.at ?? null;
  if (current === "killed") return kill?.at ?? null;
  if (current === "asleep") return body?.endedAt ?? createdAt;
  return current === "stranded" ? (body?.endedAt ?? null) : null;
}

export type SoulRow = Readonly<{
  soul_json: string;
}>;
