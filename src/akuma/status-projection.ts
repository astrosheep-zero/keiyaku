import { z } from "zod";
import { CURRENT_TURN_TAIL_LIMIT } from "./heart/index.js";
import type { TurnTiming } from "./heart/facts.js";
import { reportHistoryIdSchema } from "./identity.js";
import {
  publicPermissionRequestSchema,
  retainedTurnOutcome,
  settledTurnSchema,
  timelineItemSchema,
  turnHistoryIdSchema,
  type SettledTurn,
  type PermissionRow,
  type ReportRow,
  type ActivityRow,
  type ToolRow,
  type TimelineItem,
} from "./projection.js";
import {
  clipActionText,
  COMPACT_ACTION_PREVIEW_LIMIT,
  collapseCompactTimeline,
  compactTimelineItem,
  oneLine,
  permissionText,
  reportPreview,
  toolSummary,
} from "./timeline-text.js";

const sequence = z.number().int().nonnegative().safe();
const turnTimingSchema = z
  .strictObject({
    startedAt: z.string(),
    lastActivityAt: z.string().nullable().exactOptional(),
  })
  .readonly()
  .exactOptional();
const latestReportSchema = z
  .strictObject({ id: reportHistoryIdSchema, at: z.string(), text: z.string() })
  .readonly()
  .exactOptional();
export const currentWorkSchema = z
  .strictObject({
    kind: z.enum(["open", "idle"]),
    turn: z.strictObject({ sequence }).readonly().exactOptional(),
    turnTiming: turnTimingSchema,
    awaiting: z
      .strictObject({
        kind: z.literal("permission"),
        id: sequence,
        requests: z.array(publicPermissionRequestSchema).nonempty().readonly(),
        clipped: z.literal(true).exactOptional(),
      })
      .readonly()
      .exactOptional(),
    pending: z
      .array(z.strictObject({ id: sequence }).readonly())
      .nonempty()
      .readonly()
      .exactOptional(),
    outcome: z
      .strictObject({
        historyId: turnHistoryIdSchema,
        verdict: z.enum(["answered", "failed", "canceled"]),
      })
      .readonly()
      .exactOptional(),
    summary: z
      .strictObject({ id: sequence, text: z.string(), clipped: z.literal(true).exactOptional() })
      .readonly()
      .exactOptional(),
  })
  .readonly();
export type CurrentWork = z.output<typeof currentWorkSchema>;
const omittedCount = z.number().int().positive().exactOptional();
export const statusWorkFields = {
  turn: turnHistoryIdSchema.exactOptional(),
  turnTiming: turnTimingSchema,
  latestReport: latestReportSchema,
  latestSaid: timelineItemSchema.exactOptional(),
  omittedBeforeReport: omittedCount,
  omittedBeforeSaid: omittedCount,
  omitted: omittedCount,
  pending: currentWorkSchema.unwrap().shape.pending,
  awaiting: currentWorkSchema.unwrap().shape.awaiting,
  activity: z.string().exactOptional(),
  activityId: sequence.exactOptional(),
  outcome: (settledTurnSchema as z.ZodType<SettledTurn>).exactOptional(),
};

function currentAction(row: ActivityRow): CurrentWork["summary"] {
  let source: string;
  if (row.kind === "permission") source = permissionText(row);
  else if (row.kind === "tool") source = toolSummary(row);
  else if (row.kind === "said") source = row.text;
  else return undefined;
  const text = oneLine(source);
  if (text === "") return undefined;
  const partial =
    ("truncated" in row && row.truncated === true) ||
    (row.kind === "tool" && row.call.kind === "other" && row.call.input?.truncated === true);
  const pathTool = row.kind === "tool" && (row.call.kind === "read" || row.call.kind === "fileChange");
  return { id: row.sequence, ...clipActionText(text, partial, pathTool ? undefined : COMPACT_ACTION_PREVIEW_LIMIT) };
}

function belongsToTurn(row: ActivityRow, sequence: number | undefined): boolean {
  if (row.kind === "tell") return row.deliveries.some((delivery) => delivery.turnSequence === sequence);
  if (row.kind === "turn") return row.sequence === sequence;
  return "turnSequence" in row && row.turnSequence === sequence;
}

export function compactTimelineTail(
  rows: readonly ActivityRow[],
  limit = CURRENT_TURN_TAIL_LIMIT,
): readonly TimelineItem[] {
  return collapseCompactTimeline(rows).slice(-limit).map(compactTimelineItem);
}

/** Partition the retained prefix around the open Turn's pins, before clipping their text. */
function statusWindow(turnRows: readonly ActivityRow[], open: boolean, report: ReportRow | undefined) {
  const rows = collapseCompactTimeline(turnRows);
  const tailStart = Math.max(0, rows.length - CURRENT_TURN_TAIL_LIMIT);
  const recent = rows.slice(tailStart).map(compactTimelineItem);
  const reportIndex = report === undefined ? -1 : rows.indexOf(report);
  const pinnedReport = reportIndex >= 0 && reportIndex < tailStart;
  const afterReport = pinnedReport ? reportIndex + 1 : 0;
  const saidIndex = open
    ? rows.findLastIndex((row, i) => i >= afterReport && i < tailStart && row.kind === "said")
    : -1;
  const omitted = tailStart - (saidIndex < 0 ? afterReport : saidIndex + 1);
  return {
    ...(pinnedReport && reportIndex > 0 ? { omittedBeforeReport: reportIndex } : {}),
    ...(saidIndex > afterReport ? { omittedBeforeSaid: saidIndex - afterReport } : {}),
    ...(saidIndex < 0 ? {} : { latestSaid: compactTimelineItem(rows[saidIndex]!) }),
    ...(omitted > 0 ? { omitted } : {}),
    ...(recent.length === 0 ? {} : { recent }),
  };
}

function latestUnmatchedTool(rows: readonly ActivityRow[], turnSequence: number): ToolRow | undefined {
  const completed = new Set<string>();
  return rows.findLast((row): row is ToolRow => {
    if (row.kind !== "tool" || !belongsToTurn(row, turnSequence)) return false;
    if (row.phase === "started") return !completed.has(row.toolId);
    completed.add(row.toolId);
    return false;
  });
}

/** Current work reads the complete directly retained frontier, never a bounded tail. */
function workFrontier(rows: readonly ActivityRow[], driving: number | undefined, turnTiming?: TurnTiming) {
  const turn = rows.findLast((row) => row.kind === "turn");
  const outcome = rows.findLast((row) => row.kind === "outcome");
  const open = turn !== undefined && turn.bodySequence === driving && outcome?.turnSequence !== turn.sequence;
  const pending = rows.flatMap((row) => (row.kind === "tell" && row.state === "pending" ? [{ id: row.sequence }] : []));
  const permission = open
    ? rows.findLast((row): row is PermissionRow => row.kind === "permission" && belongsToTurn(row, turn.sequence))
    : undefined;
  const awaiting = permission?.requests.length ? permission : undefined;
  const selected =
    awaiting ??
    (open ? latestUnmatchedTool(rows, turn.sequence) : undefined) ??
    rows.findLast((row) => row.kind === "said" && belongsToTurn(row, turn?.sequence));
  const summary = selected === undefined ? undefined : currentAction(selected);
  const work: Omit<CurrentWork, "outcome"> = {
    kind: open ? "open" : "idle",
    ...(turn === undefined ? {} : { turn: { sequence: turn.sequence } }),
    ...(open && turnTiming !== undefined ? { turnTiming } : {}),
    ...(awaiting === undefined
      ? {}
      : {
          awaiting: {
            kind: "permission" as const,
            id: awaiting.sequence,
            requests: awaiting.requests,
            ...(awaiting.truncated === true ? { clipped: true as const } : {}),
          },
        }),
    ...(pending.length === 0 ? {} : { pending }),
    ...(summary === undefined ? {} : { summary }),
  };
  return { work, turn, outcome };
}

export function projectCurrentWork(
  rows: readonly ActivityRow[],
  driving: number | undefined,
  turnTiming?: TurnTiming,
): CurrentWork {
  const { work, outcome } = workFrontier(rows, driving, turnTiming);
  if (outcome === undefined) return work;
  return { ...work, outcome: { historyId: `turn/${outcome.turnSequence}`, verdict: outcome.outcome.kind } };
}

export function summarizeFrontier(rows: readonly ActivityRow[], driving: number | undefined, turnTiming?: TurnTiming) {
  const { work, turn, outcome } = workFrontier(rows, driving, turnTiming);
  const report =
    work.kind === "open"
      ? rows.findLast((row): row is ReportRow => row.kind === "report" && row.turnSequence === turn?.sequence)
      : undefined;
  const turnRows = rows.filter((row) => belongsToTurn(row, turn?.sequence));
  return {
    ...(work.kind !== "open" || turn === undefined ? {} : { turn: `turn/${turn.sequence}` as const }),
    ...(work.turnTiming === undefined ? {} : { turnTiming: work.turnTiming }),
    ...(report === undefined
      ? {}
      : {
          latestReport: {
            id: `report/${report.sequence}` as const,
            at: report.at,
            text: reportPreview(report.text),
          },
        }),
    ...(work.pending === undefined ? {} : { pending: work.pending }),
    ...(work.awaiting === undefined ? {} : { awaiting: work.awaiting }),
    ...(work.summary === undefined ? {} : { activity: work.summary.text, activityId: work.summary.id }),
    ...(outcome === undefined ? {} : { outcome: retainedTurnOutcome(outcome) }),
    ...statusWindow(turnRows, work.kind === "open", report),
  };
}
