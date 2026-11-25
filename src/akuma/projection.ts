import { selectHistoryPage } from "../history.js";
import { z } from "zod";
import {
  fileChangeSchema,
  diffstatSchema,
  permissionRequestSchema,
  type SearchScope,
  type ToolCall,
  type ToolResult,
} from "./heart/activity-schema.js";
import type { TimelineFact, TurnEndFact } from "./heart/index.js";
import type { ReportFactWire, SurveillanceFact, TellDelivery } from "./heart/facts.js";

const countSchema = z.number().int().nonnegative();
const timestampSchema = z.string().refine((value) => Number.isFinite(Date.parse(value)), "expected timestamp");
const strictDiffstatSchema = diffstatSchema.strict().readonly();
export const publicFileChangeSchema = fileChangeSchema
  .extend({
    diffstat: strictDiffstatSchema.exactOptional(),
    patch: fileChangeSchema.shape.patch.unwrap().exactOptional(),
  })
  .strict()
  .readonly();
export const publicPermissionRequestSchema = permissionRequestSchema
  .extend({ tool: permissionRequestSchema.shape.tool.unwrap().exactOptional() })
  .strict()
  .readonly();
export type PublicPermissionRequest = z.output<typeof publicPermissionRequestSchema>;
type PublicFileChange = z.output<typeof publicFileChangeSchema>;

// Public call observations admit zero-based read positions and omit private display text.
type PublicToolCall =
  | Readonly<{ kind: "run"; command: string }>
  | Readonly<{ kind: "read"; path: string; offset?: number; limit?: number }>
  | Readonly<{ kind: "search"; query: string; scope?: SearchScope; path?: string; glob?: string }>
  | Readonly<{ kind: "fileChange"; changes: readonly PublicFileChange[] }>
  | Readonly<{ kind: "other"; input?: Readonly<{ json: string; truncated?: true }> }>;
type PublicToolResult = Readonly<{
  status: "ok" | "error";
  message?: string;
  output?: string;
  exitCode?: number;
}>;

export type TurnStartRow = Readonly<{
  kind: "turn";
  sequence: number;
  bodySequence: number;
  at: string;
}>;
type CallRow = Readonly<{
  kind: "call";
  sequence: number;
  turnSequence: number;
  at: string;
  text: string;
}>;
export type PermissionRow = Readonly<{
  kind: "permission";
  sequence: number;
  turnSequence: number;
  at: string;
  requests: readonly PublicPermissionRequest[];
  truncated?: true;
}>;
export type ReportRow = ReportFactWire;
export type TextRow = Readonly<{
  kind: "said" | "thought" | "note";
  sequence: number;
  turnSequence: number;
  at: string;
  text: string;
  truncated?: true;
}>;
export type Outcome =
  | Readonly<{ kind: "answered"; answer: string }>
  | Readonly<{ kind: "failed"; diagnostic: string }>
  | Readonly<{ kind: "canceled" }>;
export type OutcomeRow = Readonly<{
  kind: "outcome";
  sequence: number;
  turnSequence: number;
  at: string;
  outcome: Outcome;
}>;
export type ToolRow = Readonly<{
  kind: "tool";
  sequence: number;
  turnSequence: number;
  at: string;
  name: string;
  call: PublicToolCall;
  phase: "started" | "completed";
  result?: PublicToolResult;
  toolId: string;
  truncated?: true;
}>;
export type TellRow = Readonly<{
  kind: "tell";
  sequence: number;
  at: string;
  tellId: string;
  text: string;
  state: "pending" | "told";
  deliveries: readonly Omit<TellDelivery, "receipt">[];
}>;
export type ExactActivityRow = PermissionRow | CallRow | ReportRow | SurveillanceFact | TextRow | TellRow | ToolRow;
export type ActivityRow = TurnStartRow | ExactActivityRow | OutcomeRow;

export const timelineItemSchema = z.strictObject({ id: countSchema, text: z.string() }).readonly();
export const turnHistoryIdSchema = z.templateLiteral(["turn/", z.number().int().positive().safe()]);
export const settledTurnSchema = z
  .strictObject({
    turn: turnHistoryIdSchema,
    at: timestampSchema,
    state: z.enum(["done", "failed", "canceled"]),
    answer: z.string().exactOptional(),
    reason: z.string().exactOptional(),
  })
  .readonly()
  .meta({ id: "SettledTurn" });
export const turnOutcomeSchema = z
  .strictObject({
    ...settledTurnSchema.unwrap().shape,
    at: timestampSchema.exactOptional(),
    state: z.enum(["done", "failed", "canceled", "running"]),
  })
  .readonly() as z.ZodType<TurnOutcome>;
type TurnIdentity = Readonly<{ turn: z.output<typeof turnHistoryIdSchema>; at: string }>;
export type SettledTurn = TurnIdentity &
  (
    | Readonly<{ state: "done"; answer: string }>
    | Readonly<{ state: "failed"; reason: string }>
    | Readonly<{ state: "canceled" }>
  );
export type TurnOutcome = SettledTurn | Readonly<{ turn: z.output<typeof turnHistoryIdSchema>; state: "running" }>;

export function retainedTurnOutcome(row: OutcomeRow): SettledTurn;
export function retainedTurnOutcome(row: TurnStartRow): Extract<TurnOutcome, { state: "running" }>;
export function retainedTurnOutcome(row: OutcomeRow | TurnStartRow): TurnOutcome {
  if (row.kind === "turn") return { turn: `turn/${row.sequence}`, state: "running" };
  const { turnSequence, at, outcome } = row;
  const turn = `turn/${turnSequence}` as const;
  switch (outcome.kind) {
    case "answered":
      return { turn, at, state: "done", answer: outcome.answer };
    case "failed":
      return { turn, at, state: "failed", reason: outcome.diagnostic };
    case "canceled":
      return { turn, at, state: "canceled" };
  }
}

export function projectSettledTurn(end: TurnEndFact): SettledTurn {
  return retainedTurnOutcome(projectFact(end));
}

export type TimelineItem = z.output<typeof timelineItemSchema>;
type HistoryWindow = Readonly<{
  omitted: number;
  hasEarlier: boolean;
  hasLater: boolean;
  historyLost: boolean;
  lowestRetained: number | null;
  highest: number | null;
}>;
export type ActivityHistory = HistoryWindow & Readonly<{ rows: readonly TimelineItem[] }>;
export type ActivityStreamSnapshot = HistoryWindow & Readonly<{ rows: readonly ActivityRow[] }>;
export type ExactHistory =
  | Readonly<{ kind: "exact"; outcome: SettledTurn }>
  | Readonly<{ kind: "exact-report"; report: ReportRow }>
  | Readonly<{ kind: "exact-activity"; row: ExactActivityRow }>
  | Readonly<{ kind: "unknown-history"; id: string }>;
export type HistoryCursor = Readonly<{ before?: number; since?: number; limit: number }>;

function publicOutcome(outcome: TurnEndFact["outcome"]): OutcomeRow["outcome"] {
  if (outcome.kind === "answered") return { kind: "answered", answer: outcome.answer };
  if (outcome.kind === "canceled") return { kind: "canceled" };
  return { kind: "failed", diagnostic: outcome.diagnostic };
}

/** Omit absent wire members while constructing trusted neutral values. */
function publicCall(call: ToolCall): ToolRow["call"] {
  switch (call.kind) {
    case "read":
      return {
        kind: "read",
        path: call.path,
        ...(call.offset === undefined ? {} : { offset: call.offset }),
        ...(call.limit === undefined ? {} : { limit: call.limit }),
      };
    case "search":
      return {
        kind: "search",
        query: call.query,
        ...(call.scope === undefined ? {} : { scope: call.scope }),
        ...(call.path === undefined ? {} : { path: call.path }),
        ...(call.glob === undefined ? {} : { glob: call.glob }),
      };
    case "fileChange":
      return {
        kind: "fileChange",
        changes: call.changes.map((change) => ({
          op: change.op,
          path: change.path,
          ...(change.diffstat === undefined ? {} : { diffstat: change.diffstat }),
          ...(change.patch === undefined ? {} : { patch: change.patch }),
        })),
      };
    case "other":
      return {
        kind: "other",
        ...(call.input === undefined
          ? {}
          : {
              input: { json: call.input.json, ...(call.input.truncated ? { truncated: true } : {}) },
            }),
      };
    case "run":
      return { kind: "run", command: call.command };
  }
}

function publicResult(result: ToolResult): NonNullable<ToolRow["result"]> {
  return {
    status: result.status,
    ...(result.message === undefined ? {} : { message: result.message }),
    ...(result.output === undefined ? {} : { output: result.output }),
    ...(result.exitCode === undefined ? {} : { exitCode: result.exitCode }),
  };
}

/** Each retained fact has exactly one row, with its durable identity unchanged. */
export function projectFact(fact: TurnEndFact): OutcomeRow;
export function projectFact(fact: TimelineFact): ActivityRow;
export function projectFact(fact: TimelineFact): ActivityRow {
  switch (fact.kind) {
    case "turn-start":
      return { kind: "turn", sequence: fact.sequence, bodySequence: fact.bodySequence, at: fact.startedAt };
    case "turn-end":
      return {
        kind: "outcome",
        sequence: fact.sequence,
        turnSequence: fact.turnSequence,
        at: fact.completedAt,
        outcome: publicOutcome(fact.outcome),
      };
    case "call":
      return { kind: "call", sequence: fact.sequence, turnSequence: fact.turnSequence, at: fact.at, text: fact.body };
    case "report":
    case "surveillance":
      return fact;
    case "tell":
      return {
        kind: "tell",
        sequence: fact.sequence,
        at: fact.recordedAt,
        tellId: fact.id,
        text: fact.body,
        state: fact.state,
        deliveries: fact.deliveries.map(({ receipt: _receipt, ...delivery }) => delivery),
      };
    case "activity": {
      const event = fact.event;
      const coordinate = { sequence: fact.sequence, turnSequence: fact.turnSequence, at: fact.at };
      const truncated = "truncated" in event && event.truncated === true ? { truncated: true as const } : {};
      if (event.type === "tool") {
        return {
          kind: "tool",
          ...coordinate,
          name: event.name,
          toolId: event.id,
          call: publicCall(event.call),
          phase: event.phase,
          ...(event.phase === "completed" ? { result: publicResult(event.result) } : {}),
          ...truncated,
        };
      }
      if (event.type === "permission") {
        return {
          kind: "permission",
          ...coordinate,
          requests: event.requests.map(({ tool, ...request }) => ({
            ...request,
            ...(tool === undefined ? {} : { tool }),
          })),
          ...truncated,
        };
      }
      if (event.type === "assistant" || event.type === "thought" || event.type === "note") {
        return {
          kind: event.type === "assistant" ? "said" : event.type,
          ...coordinate,
          text: event.text,
          ...truncated,
        };
      }
      return {
        kind: "note",
        ...coordinate,
        text: event.type === "unknown" ? event.kind : JSON.stringify(event),
        ...truncated,
      };
    }
  }
}

export function selectHistory<Row extends Readonly<{ sequence: number }>>(
  timeline: Readonly<{ rows: readonly Row[]; lowestRetained: number | null; highest: number | null }>,
  cursor: HistoryCursor,
): Omit<ActivityHistory, "rows"> & Readonly<{ rows: readonly Row[] }> {
  const { rows, omitted } = selectHistoryPage(timeline.rows, (row) => row.sequence, cursor);
  const historyLost =
    cursor.since !== undefined
      ? timeline.rows[0] !== undefined && timeline.rows[0].sequence > cursor.since + 1
      : timeline.lowestRetained !== null && timeline.lowestRetained > 1 && omitted === 0;
  return {
    rows,
    omitted,
    hasEarlier: cursor.since === undefined && omitted > 0,
    hasLater: cursor.since !== undefined && omitted > 0,
    historyLost,
    lowestRetained: timeline.lowestRetained,
    highest: timeline.highest,
  };
}

export function selectExactHistory(
  rows: readonly ActivityRow[],
  selector: Readonly<{ kind: "turn" | "report"; sequence: number }>,
): ExactHistory {
  const id = `${selector.kind}/${selector.sequence}`;
  if (selector.kind === "report") {
    const report = rows.find((row): row is ReportRow => row.kind === "report" && row.sequence === selector.sequence);
    return report === undefined ? { kind: "unknown-history", id } : { kind: "exact-report", report };
  }
  const outcome = rows.find(
    (row): row is OutcomeRow => row.kind === "outcome" && row.turnSequence === selector.sequence,
  );
  return outcome === undefined
    ? { kind: "unknown-history", id }
    : { kind: "exact", outcome: retainedTurnOutcome(outcome) };
}
