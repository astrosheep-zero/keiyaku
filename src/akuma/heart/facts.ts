import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { KeiyakuError } from "../../errors.js";
import { z } from "zod";
import { akumaIdSchema, parseAkumaId, type AkumaId } from "../identity.js";
import {
  decodeResumeCoordinate,
  encodeResumeCoordinate,
  resumeCoordinateSchema,
  type ResumeCoordinate,
} from "../coordinate.js";
import {
  decodeProviderOptions,
  decodeProviderRecipe,
  providerOptionsSchema,
  withoutModel,
  type ProviderExecution,
  type ProviderOptions,
} from "../provider-recipe.js";
import type { AkumaLife } from "./lifecycle.js";
export type { ResumeCoordinate } from "../coordinate.js";
export { akumaLifecycle, type AkumaLife } from "./lifecycle.js";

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

export type SessionFact = z.infer<typeof sessionAdmissionSchema> & Readonly<{ sequence: number }>;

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
export type SurveillanceAudience =
  | Readonly<{ kind: "known"; owners: readonly string[] }>
  | Readonly<{ kind: "unavailable"; diagnostic: string }>;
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

export const TELL_IMAGE_MIME_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
export type TellImageMimeType = (typeof TELL_IMAGE_MIME_TYPES)[number];
export type TellImageInput = Readonly<{ data: string; mimeType: TellImageMimeType }>;
export type TellImage = Readonly<{ mimeType: TellImageMimeType; bytes: Uint8Array; sha256: string }>;

const MAX_TELL_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_TELL_IMAGES = 10;
const MAX_TELL_TOTAL_IMAGE_BYTES = 16 * 1024 * 1024;
export const MAX_HEART_IMAGE_BYTES = 64 * 1024 * 1024;

function decodeTellImageInput(value: unknown, position: number): TellImage {
  const label = `Akuma Tell image ${position + 1}`;
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new KeiyakuError("invalid-input", `${label} must be an object`);
  const { mimeType: inputMimeType, data } = value as Partial<Record<keyof TellImageInput, unknown>>;
  const mimeType = TELL_IMAGE_MIME_TYPES.find((type) => type === inputMimeType);
  if (mimeType === undefined) throw new KeiyakuError("invalid-input", `${label} has an unsupported MIME type`);
  if (typeof data !== "string" || data.length === 0)
    throw new KeiyakuError("invalid-input", `${label} must contain nonempty base64 data`);
  const tooLarge = () => new KeiyakuError("invalid-input", `${label} exceeds the 5 MiB byte limit`);
  if (data.length > Math.ceil(MAX_TELL_IMAGE_BYTES / 3) * 4) throw tooLarge();
  const decoded = Buffer.from(data, "base64");
  if (decoded.length === 0 || decoded.toString("base64") !== data)
    throw new KeiyakuError("invalid-input", `${label} must contain canonical base64 data`);
  if (decoded.length > MAX_TELL_IMAGE_BYTES) throw tooLarge();
  const bytes = new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength);
  return { mimeType, bytes, sha256: createHash("sha256").update(bytes).digest("hex") };
}

export function decodeTellImages(value: unknown): readonly TellImage[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new KeiyakuError("invalid-input", "Akuma Tell images must be an array");
  if (value.length > MAX_TELL_IMAGES) throw new KeiyakuError("invalid-input", "Akuma Tell may have at most 10 images");
  const images: TellImage[] = [];
  let total = 0;
  for (let position = 0; position < value.length; position++) {
    const image = decodeTellImageInput(value[position], position);
    total += image.bytes.length;
    if (total > MAX_TELL_TOTAL_IMAGE_BYTES)
      throw new KeiyakuError("invalid-input", "Akuma Tell images exceed the 16 MiB total byte limit");
    images.push(image);
  }
  return images.length === 0 ? undefined : images;
}

export type TellFact = Readonly<{
  kind: "tell";
  sequence: number;
  id: string;
  body: string;
  images?: readonly TellImage[];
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

export type HeartSnapshot = Readonly<{
  soul: Soul | null;
  latestBody: BodyFact | null;
  latestSession: SessionFact | null;
  pending: readonly Omit<TellFact, "images">[];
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

function record(value: unknown): Readonly<Record<string, unknown>> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : null;
}

function nonblank(value: unknown, what: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Akuma soul ${what} must be a nonblank string`);
  }
  return value;
}

function soulAkuIdentity(value: unknown, what: string): ReturnType<typeof parseAkumaId> {
  try {
    return parseAkumaId(nonblank(value, what));
  } catch (error) {
    throw new Error(`Akuma soul ${what} is not an Akuma identity coordinate`, { cause: error });
  }
}

export function decodeSoulSeed(value: unknown): Omit<Soul, "createdAt"> {
  const soul = record(value);
  if (soul === null) throw new Error("Akuma soul must be an object");
  const identity = soulAkuIdentity(soul.id, "id");
  const id: AkumaId = identity.id;
  const akumaName = nonblank(soul.akumaName, "name");
  if (identity.akumaName !== akumaName) throw new Error("Akuma soul id and name must agree");
  const description = soul.description === undefined ? undefined : nonblank(soul.description, "description");
  const provider = decodeProviderRecipe(soul.provider);
  const options = decodeProviderOptions(soul.options);
  if (soul.bare !== undefined && typeof soul.bare !== "boolean") {
    throw new Error("Akuma soul bare must be a boolean");
  }
  return {
    id,
    akumaName,
    ...(description === undefined ? {} : { description }),
    provider,
    options,
    cwd: nonblank(soul.cwd, "cwd"),
    origin: akumaOriginSchema.parse(soul.origin),
    ...(soul.bare === undefined ? {} : { bare: soul.bare }),
  };
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const key of Object.keys(value as Readonly<Record<string, unknown>>)) {
      deepFreeze((value as Readonly<Record<string, unknown>>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

export function decodeSoul(value: unknown): Soul {
  const soul = record(value);
  if (soul === null) throw new Error("Akuma soul must be an object");
  return deepFreeze({ ...decodeSoulSeed(soul), createdAt: nonblank(soul.createdAt, "createdAt") });
}

export function encodeSoul(soul: Soul): string {
  return JSON.stringify(decodeSoul(soul));
}

function storedSoul(database: DatabaseSync) {
  const row = database.prepare("SELECT soul_json FROM soul WHERE singleton = 1").get();
  if (row === undefined) return null;
  try {
    const raw = parseHeartJson<unknown>(row.soul_json);
    const soul = decodeSoul(raw);
    return { raw: record(raw)!, soul };
  } catch (error) {
    throw heartCorruptionError(error instanceof Error ? error.message : String(error), { cause: error });
  }
}

export function soulFact(database: DatabaseSync): Soul | null {
  return storedSoul(database)?.soul ?? null;
}

export function insertSoulFact(database: DatabaseSync, soul: Soul): void {
  database.prepare("INSERT INTO soul(singleton, soul_json) VALUES (1, ?)").run(encodeSoul(soul));
}

/**
 * Replace only the current-model member of the singleton Soul and report
 * whether the stored value actually moved. Every other raw member is carried
 * through byte-identically: the codec normalizes recipe options and origin,
 * so decoding and re-encoding a whole Soul here would silently
 * rewrite fields this update never touched. A Soul this build cannot read is
 * refused rather than mutated.
 */
export function setSoulModel(database: DatabaseSync, model: string | undefined): boolean {
  const stored = storedSoul(database);
  if (stored === null) throw new Error("Akuma soul is absent");
  const options = record(stored.raw.options);
  if (options === null) throw new Error("Akuma soul options must be an object");
  const current = options.model;
  if (model === undefined ? current === undefined : current === model) return false;
  const next: Record<string, unknown> = { ...options };
  if (model === undefined) delete next.model;
  else next.model = model;
  database
    .prepare("UPDATE soul SET soul_json = ? WHERE singleton = 1")
    .run(JSON.stringify({ ...stored.raw, options: next }));
  return true;
}

const sessionText = z.string().refine((value) => value.trim() !== "");
export const sessionAdmissionSchema = z
  .object({
    provider: sessionText,
    coordinate: resumeCoordinateSchema,
    cwd: sessionText,
    options: providerOptionsSchema,
    admittedAt: sessionText,
  })
  .strict();

export type SessionRow = Readonly<{
  sequence: number;
  provider: string;
  coordinate_json: string;
  cwd: string;
  options_json: string;
  admitted_at: string;
}>;

export function parseHeartJson<T>(value: unknown): T {
  if (typeof value !== "string") throw new Error("Akuma authority contains non-text JSON");
  return JSON.parse(value) as T;
}

function resumeCoordinate(value: unknown): ResumeCoordinate {
  const coordinate = decodeResumeCoordinate(value);
  if (coordinate === null) throw new Error("Akuma authority contains an invalid resume coordinate");
  return coordinate;
}

export function encodeSessionCoordinate(coordinate: ResumeCoordinate): string {
  return JSON.stringify(encodeResumeCoordinate(coordinate));
}

export function decodeSessionRow(row: SessionRow): SessionFact {
  return {
    sequence: row.sequence,
    provider: row.provider,
    coordinate: resumeCoordinate(parseHeartJson<unknown>(row.coordinate_json)),
    cwd: row.cwd,
    // A session's own model copy is obsolete: the Soul owns the one current
    // model, so an old row never re-admits the model it happened to start with.
    options: withoutModel(parseHeartJson<ProviderOptions>(row.options_json)),
    admittedAt: row.admitted_at,
  };
}

export function insertSessionFact(database: DatabaseSync, input: Omit<SessionFact, "sequence">): number {
  const result = database
    .prepare("INSERT INTO sessions(provider, coordinate_json, cwd, options_json, admitted_at) VALUES (?, ?, ?, ?, ?)")
    .run(
      input.provider,
      encodeSessionCoordinate(input.coordinate),
      input.cwd,
      JSON.stringify(withoutModel(input.options)),
      input.admittedAt,
    );
  return Number(result.lastInsertRowid);
}

export const turnColumns = `sequence, body_sequence, started_at, end_sequence, outcome,
  history_id, session_json, answer, initiator, diagnostic, completed_at`;

export type TurnRow = Readonly<{
  sequence: number;
  body_sequence: number;
  started_at: string;
  end_sequence: number | null;
  outcome: "answered" | "failed" | "invalid-output" | "canceled" | null;
  history_id: string | null;
  session_json: string | null;
  answer: string | null;
  initiator: string | null;
  diagnostic: string | null;
  completed_at: string | null;
}>;

function decodeTurnOutcome(row: TurnRow): TurnOutcome {
  if (row.outcome === "answered") {
    return {
      kind: "answered",
      ...(row.history_id === null ? {} : { historyId: row.history_id }),
      session: resumeCoordinate(parseHeartJson<unknown>(row.session_json)),
      answer: row.answer!,
    };
  }
  if (row.outcome === "canceled") return { kind: "canceled" };
  // Historical invalid-output rows are failures with the original diagnostic.
  return { kind: "failed", diagnostic: row.diagnostic! };
}

export function decodeTurnRow(row: TurnRow): TurnFact {
  const start: TurnStartFact = {
    kind: "turn-start",
    sequence: row.sequence,
    bodySequence: row.body_sequence,
    startedAt: row.started_at,
    ...(row.initiator == null ? {} : { initiator: row.initiator }),
  };
  if (row.outcome === null) return start;
  const end: TurnEndFact = {
    kind: "turn-end",
    sequence: row.end_sequence!,
    turnSequence: row.sequence,
    outcome: decodeTurnOutcome(row),
    completedAt: row.completed_at!,
  };
  return { ...start, end };
}

export type ReportRow = Readonly<{
  sequence: number;
  body_sequence: number;
  turn_sequence: number;
  text: string;
  at: string;
}>;

export function decodeReportRow(row: ReportRow): ReportFact {
  return reportFactSchema.parse({
    kind: "report",
    sequence: row.sequence,
    bodySequence: row.body_sequence,
    turnSequence: row.turn_sequence,
    text: row.text,
    at: row.at,
  });
}

export type ActivityRow = Readonly<{
  sequence: number;
  turn_sequence: number;
  event_json: string;
  at: string;
}>;
export type ActivityFact = Readonly<{
  kind: "activity";
  sequence: number;
  turnSequence: number;
  event: AgentEvent;
  at: string;
}>;
export function decodeActivityRow(row: ActivityRow): ActivityFact {
  return {
    kind: "activity",
    sequence: row.sequence,
    turnSequence: row.turn_sequence,
    event: decodeAgentEvent(parseHeartJson(row.event_json)),
    at: row.at,
  };
}

const nonnegativeInteger = z.number().int().safe().nonnegative();
const positiveInteger = z.number().int().safe().positive();
const text = z.string();
const truncated = z.literal(true).optional();

const searchScopeSchema = z.enum(["content", "files", "web"]);

const legacyToolCallSchema = z.object({
  display: text,
  input: z.object({ json: text, truncated: z.boolean() }).optional(),
});
const diffstatSchema = z.object({ added: nonnegativeInteger, removed: nonnegativeInteger });
const fileChangeSchema = z.object({
  op: z.enum(["add", "update", "delete", "unspecified"]),
  path: text,
  diffstat: diffstatSchema.optional(),
  patch: text.optional(),
  content: text.optional(),
  oldText: text.optional(),
  newText: text.optional(),
});
const toolCallSchema = z.union([
  z.object({ kind: z.literal("run"), command: text }),
  z.object({
    kind: z.literal("read"),
    path: text,
    offset: positiveInteger.optional(),
    limit: positiveInteger.optional(),
  }),
  z.object({
    kind: z.literal("search"),
    query: text,
    scope: searchScopeSchema.optional(),
    path: text.optional(),
    glob: text.optional(),
  }),
  z.object({ kind: z.literal("fetch"), url: text, prompt: text.optional() }),
  z.object({ kind: z.literal("fileChange"), changes: z.array(fileChangeSchema).readonly() }),
  z.strictObject({ kind: z.literal("other"), input: z.json().optional() }),
]);

const toolResultSchema = z.object({
  status: z.enum(["ok", "error"]),
  message: text.optional(),
  output: text.optional(),
  exitCode: z.number().int().safe().optional(),
});

const nonblankText = text.refine((value) => value.trim() !== "");
const mcpToolIdentitySchema = z.strictObject({ server: nonblankText, tool: nonblankText });
const toolFields = {
  type: z.literal("tool"),
  id: text,
  name: text,
  call: toolCallSchema,
  mcp: mcpToolIdentitySchema.optional(),
  truncated,
};
const toolEventSchema = z.union([
  z.object({ ...toolFields, phase: z.literal("started"), result: z.never().optional() }),
  z.object({ ...toolFields, phase: z.literal("completed"), result: toolResultSchema }),
]);

export const permissionRequestSchema = z.object({
  id: text,
  action: text,
  resources: z.array(text).readonly(),
  tool: text.optional(),
});

const agentEventSchema = z.union([
  z.object({ type: z.literal("session"), coordinate: resumeCoordinateSchema }),
  // One provider-neutral runtime-model observation in the shared agent-event
  // vocabulary. Body admits it into the Soul's single current model; it is
  // never appended to activity, so compaction cannot lose or resurrect it.
  z.object({ type: z.literal("model"), model: text.optional() }),
  z.object({ type: z.literal("permission"), requests: z.array(permissionRequestSchema).readonly(), truncated }),
  z.object({ type: z.literal("assistant"), text, truncated }),
  z.object({ type: z.literal("thought"), text, truncated }),
  toolEventSchema,
  z.object({ type: z.literal("note"), text, truncated }),
  z.object({ type: z.literal("unknown"), kind: text, truncated }),
]);

export type PermissionRequest = z.infer<typeof permissionRequestSchema>;
export type SearchScope = z.infer<typeof searchScopeSchema>;
export type ToolInput = z.output<ReturnType<typeof z.json>>;
export type ToolCall = z.infer<typeof toolCallSchema>;
export type McpToolIdentity = z.infer<typeof mcpToolIdentitySchema>;
export type ToolResult = z.infer<typeof toolResultSchema>;
export type AgentEvent = z.infer<typeof agentEventSchema>;

function legacyInput(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return json;
  }
}

export function decodeAgentEvent(value: unknown): AgentEvent {
  const event = record(value);
  const call = record(event?.call);
  if (event?.type === "tool" && call?.kind === "other" && "display" in call) {
    const { input } = legacyToolCallSchema.parse(call);
    return agentEventSchema.parse({
      ...event,
      call: { kind: "other", ...(input === undefined ? {} : { input: legacyInput(input.json) }) },
      ...(input?.truncated === true ? { truncated: true } : {}),
    });
  }
  return agentEventSchema.parse(value);
}
