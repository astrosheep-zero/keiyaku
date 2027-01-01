import { z } from "zod";
import type { TurnTiming } from "./heart/facts.js";
import { reportHistoryIdSchema } from "./identity.js";
import {
  historyWindow,
  publicPermissionRequestSchema,
  selectHistory,
  retainedTurnOutcome,
  settledTurnSchema,
  turnHistoryIdSchema,
  type HistoryCursor,
  type RetainedTimeline,
  type SettledTurn,
  type PermissionRow,
  type ReportRow,
  type ActivityRow,
  type ToolRow,
  type TimelineEntry,
} from "./projection.js";
import {
  clipActionText,
  COMPACT_ACTION_PREVIEW_LIMIT,
  collapseCompactTimeline,
  compactTimelineItem,
  oneLine,
  permissionText,
  prosePreview,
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
export const statusWorkFields = {
  turn: turnHistoryIdSchema.exactOptional(),
  turnTiming: turnTimingSchema,
  latestReport: latestReportSchema,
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
  const partial = "truncated" in row && row.truncated === true;
  const pathTool = row.kind === "tool" && (row.call.kind === "read" || row.call.kind === "fileChange");
  return { id: row.sequence, ...clipActionText(text, partial, pathTool ? undefined : COMPACT_ACTION_PREVIEW_LIMIT) };
}

function belongsToTurn(row: ActivityRow, sequence: number | undefined): boolean {
  if (row.kind === "tell") return row.deliveries.some((delivery) => delivery.turnSequence === sequence);
  if (row.kind === "turn") return row.sequence === sequence;
  return "turnSequence" in row && row.turnSequence === sequence;
}

export const STATUS_SIGNAL_LIMIT = 8;
export const WAIT_SIGNAL_LIMIT = 30;

type LogicalRow = ReturnType<typeof collapseCompactTimeline>[number];
export function isSignal(row: LogicalRow): boolean {
  return row.kind !== "tool" || row.phase === "started" || row.result?.status === "error";
}

function projectSignals(rows: readonly LogicalRow[], show = isSignal): readonly TimelineEntry[] {
  const events: TimelineEntry[] = [];
  let count = 0;
  for (const row of rows) {
    if (!show(row)) {
      count++;
      continue;
    }
    if (count > 0) events.push({ kind: "gap", count });
    events.push(compactTimelineItem(row));
    count = 0;
  }
  if (count > 0) events.push({ kind: "gap", count });
  return events;
}

function selectSignalHistory(timeline: RetainedTimeline<LogicalRow>, cursor: HistoryCursor) {
  const { before, since, limit } = cursor;
  const eligible = timeline.rows.filter(({ sequence }) =>
    before !== undefined ? sequence < before : since === undefined || sequence > since,
  );
  const signals = eligible.filter(isSignal);
  const rows = since === undefined ? signals.slice(-limit) : signals.slice(0, limit);
  let interval = eligible;
  if (rows.length > 0) {
    interval =
      since === undefined
        ? eligible.slice(eligible.indexOf(rows[0]!))
        : eligible.slice(0, eligible.indexOf(rows.at(-1)!) + 1);
  }
  return {
    rows,
    entries: projectSignals(interval),
    ...historyWindow(timeline, cursor, eligible.length - interval.length),
  };
}

export function projectHistoryPage(timeline: RetainedTimeline<LogicalRow>, cursor: HistoryCursor & { full?: boolean }) {
  if (cursor.full !== true) return selectSignalHistory(timeline, cursor);
  const page = selectHistory(timeline, cursor);
  return { ...page, entries: page.rows.map(compactTimelineItem) };
}

export function projectSignalWindow(
  turnRows: readonly ActivityRow[],
  { afterSequence }: Readonly<{ afterSequence?: number }> = {},
): Readonly<{ events: readonly TimelineEntry[]; quiet?: true }> {
  const rows = collapseCompactTimeline(turnRows);
  let scope = rows;
  if (afterSequence !== undefined) {
    const first = rows.findIndex(({ sequence }) => sequence > afterSequence);
    if (first === -1) {
      const approval = rows.findLast((row) => row.kind === "permission");
      const anchor =
        (approval?.kind === "permission" && approval.requests.length ? approval : undefined) ??
        rows.findLast((row) => row.kind === "tool" && row.phase === "started") ??
        rows.findLast(isSignal);
      return { quiet: true, events: anchor === undefined ? [] : [compactTimelineItem(anchor)] };
    }
    scope = rows.slice(first);
  }

  const limit = afterSequence === undefined ? STATUS_SIGNAL_LIMIT : WAIT_SIGNAL_LIMIT;
  const pin = afterSequence === undefined ? scope.findLast((row) => row.kind === "report") : undefined;
  const start = scope.filter(isSignal).slice(-limit)[0]?.sequence ?? Infinity;
  return { events: projectSignals(scope, (row) => row === pin || (row.sequence >= start && isSignal(row))) };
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
  const recent =
    work.kind === "open" ? projectSignalWindow(rows.filter((row) => belongsToTurn(row, turn?.sequence))).events : [];
  return {
    ...(work.kind !== "open" || turn === undefined ? {} : { turn: `turn/${turn.sequence}` as const }),
    ...(work.turnTiming === undefined ? {} : { turnTiming: work.turnTiming }),
    ...(report === undefined
      ? {}
      : {
          latestReport: {
            id: `report/${report.sequence}` as const,
            at: report.at,
            text: prosePreview(report.text),
          },
        }),
    ...(work.pending === undefined ? {} : { pending: work.pending }),
    ...(work.awaiting === undefined ? {} : { awaiting: work.awaiting }),
    ...(work.summary === undefined ? {} : { activity: work.summary.text, activityId: work.summary.id }),
    ...(outcome === undefined ? {} : { outcome: retainedTurnOutcome(outcome) }),
    ...(recent.length === 0 ? {} : { recent }),
  };
}
