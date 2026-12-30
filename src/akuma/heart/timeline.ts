import type { DatabaseSync } from "node:sqlite";
import type {
  CallFact,
  ReportFact,
  SurveillanceFact,
  TellFact,
  TurnEndFact,
  TurnStartFact,
  TurnTiming,
} from "./facts.js";
import { surveillanceFactsAt } from "./surveillance.js";
import {
  decodeReportRow,
  decodeActivityRow,
  decodeCallRow,
  decodeTurnRow,
  type ActivityFact,
  type ReportRow,
  type ActivityRow,
  type CallRow,
  type TurnRow,
} from "./rows.js";
import { decodeTellBatch, tellBatchAtSequences, tellStateSql } from "./tells.js";

export type TimelineFact =
  | TurnStartFact
  | CallFact
  | ReportFact
  | ActivityFact
  | TellFact
  | TurnEndFact
  | SurveillanceFact;
export type ActivityFactSlice = Readonly<{
  rows: readonly TimelineFact[];
  lowestRetained: number | null;
  highest: number | null;
}>;

/** Read just the last worker evidence, globally or through the per-Turn indexes. */
export function lastActivityAt(database: DatabaseSync, turn?: number): string | null {
  const where = turn === undefined ? "" : "WHERE turn_sequence = :turn";
  const latest = database.prepare(
    `SELECT at FROM (
      SELECT * FROM (SELECT sequence, at FROM activity ${where} ORDER BY sequence DESC LIMIT 1)
      UNION ALL
      SELECT * FROM (SELECT sequence, at FROM reports ${where} ORDER BY sequence DESC LIMIT 1)
    ) ORDER BY sequence DESC LIMIT 1`,
  );
  const row = (turn === undefined ? latest.get() : latest.get({ turn })) as { at: string } | undefined;
  return row?.at ?? null;
}

export function observeTurnTiming(
  database: DatabaseSync,
  turn: Pick<TurnStartFact, "sequence" | "startedAt">,
): TurnTiming {
  const at = lastActivityAt(database, turn.sequence);
  if (at !== null) return { startedAt: turn.startedAt, lastActivityAt: at };
  // A sweep can update its cursor without deleting anything. If one crossed
  // the opening, prove continuity only over a bounded interval of coordinates.
  const { sequence, startedAt } = turn;
  const checked = lastRetentionCheck(database);
  const complete =
    checked <= sequence ||
    (checked - sequence < ACTIVITY_LIMIT &&
      database.prepare("SELECT COUNT(*) AS count FROM timeline WHERE sequence BETWEEN ? AND ?").get(sequence, checked)
        ?.count ===
        checked - sequence + 1);
  return { startedAt, ...(complete ? { lastActivityAt: null } : {}) };
}

/** Keep the input-inclusive retirement rule independent of the worker clock. */
export function lastRetirementActivityAt(database: DatabaseSync): string | null {
  const row = database
    .prepare(
      `SELECT CASE timeline.kind
      WHEN 'call' THEN calls.at
      WHEN 'activity' THEN activity.at
      WHEN 'report' THEN reports.at
      WHEN 'tell' THEN tells.recorded_at
    END AS at
    FROM timeline
    LEFT JOIN calls ON timeline.kind = 'call' AND calls.sequence = timeline.sequence
    LEFT JOIN activity ON timeline.kind = 'activity' AND activity.sequence = timeline.sequence
    LEFT JOIN reports ON timeline.kind = 'report' AND reports.sequence = timeline.sequence
    LEFT JOIN tells ON timeline.kind = 'tell' AND tells.sequence = timeline.sequence
    WHERE timeline.kind IN ('call', 'activity', 'report', 'tell')
    ORDER BY timeline.sequence DESC LIMIT 1`,
    )
    .get() as { at: string | null } | undefined;
  return row?.at ?? null;
}

export function waitReportFrontier(database: DatabaseSync, after: number | null) {
  if (after === null) {
    const row = database.prepare("SELECT sequence FROM reports ORDER BY sequence DESC LIMIT 1").get() as
      | { sequence: number }
      | undefined;
    return { sequence: row?.sequence ?? 0, report: undefined };
  }
  const row = database
    .prepare(
      `SELECT sequence, body_sequence, turn_sequence, text, at
      FROM reports WHERE sequence > ? ORDER BY sequence DESC LIMIT 1`,
    )
    .get(after) as ReportRow | undefined;
  return row === undefined ? undefined : { sequence: row.sequence, report: decodeReportRow(row) };
}

export const ACTIVITY_LIMIT = 5_000;

function lastRetentionCheck(database: DatabaseSync): number {
  const checked = database.prepare("SELECT checked_sequence FROM activity_retention WHERE singleton = 1").get() as
    | { checked_sequence: number }
    | undefined;
  return checked?.checked_sequence ?? 0;
}

export function pruneActivityFacts(database: DatabaseSync, limit: number, protectionReleased = false): void {
  const highest = database.prepare("SELECT COALESCE(MAX(sequence), 0) AS value FROM timeline").get() as {
    value: number;
  };
  if (!protectionReleased && highest.value <= Math.max(limit, lastRetentionCheck(database)) + 500) return;
  // This cursor records attempted maintenance, including sweeps that delete no
  // protected facts. It never determines the retention window or lifecycle.
  database
    .prepare("INSERT OR REPLACE INTO activity_retention(singleton, checked_sequence) VALUES (1, ?)")
    .run(highest.value);
  const cutoff = database
    .prepare(`SELECT sequence FROM timeline ORDER BY sequence DESC LIMIT 1 OFFSET ?`)
    .get(limit - 1) as { sequence: number } | undefined;
  if (cutoff === undefined) return;
  // Pending and open-bound input keep their exact delivery and audience proof.
  // Historical disposition members retain storage integrity only; no decision
  // or resolution state is consulted.
  database
    .prepare(
      `WITH open_turns AS (
      SELECT sequence FROM turns WHERE end_sequence IS NULL
    ), protected_tells(sequence) AS (
      SELECT sequence FROM tells WHERE ${tellStateSql} = 'pending'
      UNION SELECT tells.sequence FROM tells JOIN tell_disposition_members m ON m.tell_id = tells.id
      UNION SELECT i.sequence FROM open_turns t JOIN tell_bindings b ON b.turn_sequence = t.sequence JOIN tells i ON i.id = b.tell_id
    ), protected_turns(sequence) AS (
      SELECT sequence FROM open_turns
      UNION SELECT turn_sequence FROM calls WHERE sequence >= ?
      UNION SELECT turn_sequence FROM activity WHERE sequence >= ?
      UNION SELECT turn_sequence FROM reports WHERE sequence >= ?
      UNION SELECT sequence FROM turns WHERE end_sequence >= ?
      UNION SELECT d.turn_sequence FROM tell_deliveries d
        JOIN tells ON tells.id = d.tell_id
        WHERE tells.sequence IN (SELECT sequence FROM protected_tells)
    ), protected(sequence) AS (
      SELECT sequence FROM protected_turns
      UNION SELECT MAX(sequence) FROM activity
        WHERE turn_sequence IN (SELECT sequence FROM open_turns)
        AND json_extract(event_json, '$.type') = 'permission' GROUP BY turn_sequence
      UNION SELECT sequence FROM calls WHERE turn_sequence IN (SELECT sequence FROM protected_turns)
      UNION SELECT end_sequence FROM turns WHERE sequence IN (SELECT sequence FROM protected_turns) AND end_sequence IS NOT NULL
      UNION SELECT sequence FROM protected_tells
      UNION SELECT s.sequence FROM surveillance s WHERE s.binding_frontier IS NULL
        AND s.sequence = (SELECT MAX(sequence) FROM surveillance WHERE owner = s.owner)
    )
    DELETE FROM timeline WHERE sequence < ? AND sequence NOT IN protected`,
    )
    .run(cutoff.sequence, cutoff.sequence, cutoff.sequence, cutoff.sequence, cutoff.sequence);
}

type TimelineRow = Readonly<{
  sequence: number;
  kind: TimelineFact["kind"];
}>;

type TimelineBatch = Readonly<{
  rows: readonly TimelineRow[];
  turns: readonly TurnRow[];
  calls: readonly CallRow[];
  reports: readonly ReportRow[];
  activity: readonly ActivityRow[];
  surveillance: readonly SurveillanceFact[];
  tells: ReturnType<typeof tellBatchAtSequences>;
}>;

function readTimelineBatch(database: DatabaseSync, rows: readonly TimelineRow[]): TimelineBatch {
  const sequences = (kind: TimelineRow["kind"]) =>
    JSON.stringify(rows.filter((row) => row.kind === kind).map((row) => row.sequence));
  const turns = database
    .prepare(
      `SELECT sequence, body_sequence, started_at, end_sequence, outcome,
    history_id, session_json, answer, answer_json, schema_json, initiator, diagnostic, completed_at FROM turns
    WHERE sequence IN (SELECT value FROM json_each(?)) OR end_sequence IN (SELECT value FROM json_each(?))
    ORDER BY sequence`,
    )
    .all(sequences("turn-start"), sequences("turn-end")) as unknown as readonly TurnRow[];
  const calls = database
    .prepare(
      `SELECT sequence, turn_sequence, body, at FROM calls
    WHERE sequence IN (SELECT value FROM json_each(?)) ORDER BY sequence`,
    )
    .all(sequences("call")) as unknown as readonly CallRow[];
  const activity = database
    .prepare(
      `SELECT sequence, turn_sequence, event_json, at FROM activity
    WHERE sequence IN (SELECT value FROM json_each(?)) ORDER BY sequence`,
    )
    .all(sequences("activity")) as unknown as readonly ActivityRow[];
  const reports = database
    .prepare(
      `SELECT sequence, body_sequence, turn_sequence, text, at
    FROM reports WHERE sequence IN (SELECT value FROM json_each(?)) ORDER BY sequence`,
    )
    .all(sequences("report")) as unknown as readonly ReportRow[];
  const tells = tellBatchAtSequences(
    database,
    rows.filter((row) => row.kind === "tell").map((row) => row.sequence),
  );
  const surveillance = rows.some((row) => row.kind === "surveillance")
    ? surveillanceFactsAt(database, sequences("surveillance"))
    : [];
  return { rows, turns, calls, reports, activity, surveillance, tells };
}

export function decodeTimelineBatch(batch: TimelineBatch): readonly TimelineFact[] {
  const facts = new Map<number, TimelineFact>();
  for (const row of batch.turns) {
    const { end, ...start } = decodeTurnRow(row);
    facts.set(start.sequence, start);
    if (end !== undefined) facts.set(end.sequence, end);
  }
  for (const row of batch.calls) facts.set(row.sequence, decodeCallRow(row));
  for (const row of batch.reports) facts.set(row.sequence, decodeReportRow(row));
  for (const fact of batch.surveillance) facts.set(fact.sequence, fact);
  for (const row of batch.activity) facts.set(row.sequence, decodeActivityRow(row));
  for (const fact of decodeTellBatch(batch.tells)) facts.set(fact.sequence, fact);
  return batch.rows.map((row) => {
    const fact = facts.get(row.sequence);
    if (fact === undefined || fact.kind !== row.kind)
      throw new Error(`Akuma timeline references missing ${row.kind} ${row.sequence}`);
    return fact;
  });
}

// The status frontier and its bounded Wait tail use the same retained membership.
const turnTimelineSelection = `
      SELECT sequence FROM turns WHERE sequence = :turn
      UNION SELECT sequence FROM calls WHERE turn_sequence = :turn
      UNION SELECT sequence FROM reports WHERE turn_sequence = :turn
      UNION SELECT sequence FROM activity WHERE turn_sequence = :turn
      UNION SELECT tells.sequence FROM tells
      JOIN tell_deliveries ON tell_deliveries.tell_id = tells.id
      WHERE tell_deliveries.turn_sequence = :turn`;

export const CURRENT_TURN_TAIL_LIMIT = 6;
// Leave room for tool starts that disappear from the logical tail.
const RAW_TAIL_SCAN_LIMIT = 32;

export function currentTurnTailFacts(database: DatabaseSync, turn: number): readonly TimelineFact[] {
  const rows = database
    .prepare(
      `WITH selected(sequence) AS (${turnTimelineSelection})
      SELECT timeline.sequence, timeline.kind FROM timeline JOIN selected USING(sequence)
      ORDER BY sequence DESC LIMIT ${RAW_TAIL_SCAN_LIMIT}`,
    )
    .all({ turn }) as unknown as TimelineRow[];
  return decodeTimelineBatch(readTimelineBatch(database, rows.reverse()));
}

/** Select the latest Turn, its delivered input, pending input and latest retained outcome. */
export function statusFacts(database: DatabaseSync) {
  const frontier = database.prepare("SELECT sequence FROM turns ORDER BY sequence DESC LIMIT 1").get() as
    | { sequence: number }
    | undefined;
  const rows = database
    .prepare(
      `WITH selected(sequence) AS (${turnTimelineSelection}
      UNION SELECT MAX(end_sequence) FROM turns WHERE end_sequence IS NOT NULL
      UNION SELECT sequence FROM tells WHERE ${tellStateSql} = 'pending'
    ) SELECT timeline.sequence, timeline.kind FROM timeline JOIN selected USING(sequence) ORDER BY sequence`,
    )
    .all({ turn: frontier?.sequence ?? null }) as unknown as readonly TimelineRow[];
  const timeline = decodeTimelineBatch(readTimelineBatch(database, rows));
  const turn = timeline.find((fact) => fact.kind === "turn-start");
  return { timeline, turnTiming: turn === undefined ? undefined : observeTurnTiming(database, turn) };
}

export type LostTurn = Readonly<{ turnSequence: number; reason: "untidy" | "hung" | "stranded" }>;

/** Judge unfinished Turns before clipping rows: even a long Turn can lose its owner. */
export function turnLosses(database: DatabaseSync, free: boolean, limit: number) {
  const rows = database
    .prepare(
      `SELECT t.sequence, b.end, b.hung_at, b.sequence = (SELECT MAX(sequence) FROM bodies)
      AND NOT EXISTS (SELECT 1 FROM kills WHERE body_sequence = b.sequence) AS current
    FROM turns t JOIN bodies b ON t.body_sequence = b.sequence
    WHERE t.end_sequence IS NULL ORDER BY t.sequence DESC LIMIT ?`,
    )
    .all(limit);
  const lostTurns: LostTurn[] = [];
  let watching = false;
  for (const row of rows) {
    if (!free && row.current) {
      watching = true;
      continue;
    }
    const reason = row.hung_at !== null ? "hung" : row.end === null ? "untidy" : "stranded";
    lostTurns.push({ turnSequence: Number(row.sequence), reason });
  }
  return { watching, lostTurns };
}

export function activityFactSlice(database: DatabaseSync): ActivityFactSlice {
  const bounds = database.prepare("SELECT MIN(sequence) AS lowest, MAX(sequence) AS highest FROM timeline").get() as {
    lowest: number | null;
    highest: number | null;
  };
  const rows = database
    .prepare("SELECT sequence, kind FROM timeline ORDER BY sequence")
    .all() as unknown as readonly TimelineRow[];
  return {
    rows: decodeTimelineBatch(readTimelineBatch(database, rows)),
    lowestRetained: bounds.lowest,
    highest: bounds.highest,
  };
}

/**
 * SQLite's cross-connection change counter, sampled inside the read
 * transaction. It identifies exactly the snapshot that transaction decodes: a
 * commit from another connection during the read cannot be mistaken for this
 * one and skipped, because the next transaction reports a new counter.
 */
export function timelineDataVersion(database: DatabaseSync): number {
  const row = database.prepare("PRAGMA data_version").get() as { data_version?: number } | undefined;
  return row?.data_version ?? 0;
}
