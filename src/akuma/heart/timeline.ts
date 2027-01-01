import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { AkumaPaths, parseExactHistorySelector } from "../identity.js";
import {
  decodeActivityRow,
  decodeReportRow,
  decodeTurnRow,
  heartCorruptionError,
  soulFact,
  surveillanceFactSchema,
  turnColumns,
  type ActivityFact,
  type ActivityRow,
  type ReportFact,
  type ReportRow,
  type SurveillanceFact,
  type TellBinding,
  type TellDelivery,
  type TellFact,
  type TurnEndFact,
  type TurnRow,
  type TurnStartFact,
  type TurnTiming,
} from "./facts.js";
import { createHeartReader, tryLeash } from "./storage.js";

type TimelineTellFact = Omit<TellFact, "images">;
export type TimelineFact =
  | TurnStartFact
  | ReportFact
  | ActivityFact
  | TimelineTellFact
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
      WHEN 'activity' THEN activity.at
      WHEN 'report' THEN reports.at
      WHEN 'tell' THEN tells.recorded_at
    END AS at
    FROM timeline
    LEFT JOIN activity ON timeline.kind = 'activity' AND activity.sequence = timeline.sequence
    LEFT JOIN reports ON timeline.kind = 'report' AND reports.sequence = timeline.sequence
    LEFT JOIN tells ON timeline.kind = 'tell' AND tells.sequence = timeline.sequence
    WHERE timeline.kind IN ('activity', 'report', 'tell')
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

export function timelineFrontier(database: DatabaseSync): number {
  const row = database.prepare("SELECT COALESCE(MAX(sequence), 0) AS value FROM timeline").get() as { value: number };
  return row.value;
}

export function pruneActivityFacts(database: DatabaseSync, limit: number, protectionReleased = false): void {
  const highest = timelineFrontier(database);
  if (!protectionReleased && highest <= Math.max(limit, lastRetentionCheck(database)) + 500) return;
  // This cursor records attempted maintenance, including sweeps that delete no
  // protected facts. It never determines the retention window or lifecycle.
  database.prepare("INSERT OR REPLACE INTO activity_retention(singleton, checked_sequence) VALUES (1, ?)").run(highest);
  const cutoff = database
    .prepare(`SELECT sequence FROM timeline ORDER BY sequence DESC LIMIT 1 OFFSET ?`)
    .get(limit - 1) as { sequence: number } | undefined;
  if (cutoff === undefined) return;
  // Pending and open-bound input keep their exact delivery and audience proof.
  // Historical disposition members retain storage integrity only; no decision
  // or resolution state is consulted.
  const { changes } = database
    .prepare(
      `WITH open_turns AS (
      SELECT sequence FROM turns WHERE end_sequence IS NULL
    ), protected_tells(sequence) AS (
      SELECT sequence FROM tells WHERE ${pendingTellSql}
      UNION SELECT tells.sequence FROM tells JOIN tell_disposition_members m ON m.tell_id = tells.id
      UNION SELECT i.sequence FROM open_turns t JOIN tell_bindings b ON b.turn_sequence = t.sequence JOIN tells i ON i.id = b.tell_id
    ), protected_turns(sequence) AS (
      SELECT sequence FROM open_turns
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
      UNION SELECT end_sequence FROM turns WHERE sequence IN (SELECT sequence FROM protected_turns) AND end_sequence IS NOT NULL
      UNION SELECT sequence FROM protected_tells
      UNION SELECT s.sequence FROM surveillance s WHERE s.binding_frontier IS NULL
        AND s.sequence = (SELECT MAX(sequence) FROM surveillance WHERE owner = s.owner)
    )
    DELETE FROM timeline WHERE sequence < ? AND sequence NOT IN protected`,
    )
    .run(cutoff.sequence, cutoff.sequence, cutoff.sequence, cutoff.sequence);
  if (changes > 0) database.exec("PRAGMA incremental_vacuum(64)");
}

type TellRow = Pick<TellFact, "sequence" | "id" | "body" | "recordedAt" | "state"> & {
  initiator: string | null;
  deliveries: string;
  binding: string | null;
};

export const pendingTellSql = `NOT EXISTS (SELECT 1 FROM tell_terminal_receipts WHERE tell_id = tells.id)`;

export function selectTellFacts(
  database: DatabaseSync,
  selection: string,
  ...args: SQLInputValue[]
): readonly TimelineTellFact[] {
  const rows = database
    .prepare(
      `SELECT sequence, id, body, initiator, recorded_at AS recordedAt,
         CASE WHEN ${pendingTellSql} THEN 'pending' ELSE 'told' END AS state,
         (SELECT json_group_array(json_patch(
           json_object('turnSequence', turn_sequence, 'route', route, 'deliveredAt', delivered_at),
           json_object('receipt', receipt)) ORDER BY tell_deliveries.sequence)
          FROM tell_deliveries WHERE tell_id = tells.id) AS deliveries,
         (SELECT json_object('turnSequence', turn_sequence, 'boundAt', bound_at)
          FROM tell_bindings WHERE tell_id = tells.id ORDER BY tell_bindings.sequence DESC LIMIT 1) AS binding
       FROM tells WHERE ${selection} ORDER BY sequence`,
    )
    .all(...args) as unknown as readonly TellRow[];
  return rows.map(({ initiator, deliveries, binding, ...tell }) => {
    const delivered = JSON.parse(deliveries) as TellDelivery[];
    const bound = binding === null ? undefined : (JSON.parse(binding) as TellBinding);
    if (
      delivered.some(({ turnSequence }) => !Number.isSafeInteger(turnSequence)) ||
      (bound !== undefined && !Number.isSafeInteger(bound.turnSequence))
    )
      throw new RangeError("Akuma Tell references a Turn outside the safe integer range");
    return {
      kind: "tell",
      ...tell,
      ...(initiator === null ? {} : { initiator }),
      deliveries: delivered,
      ...(bound === undefined ? {} : { binding: bound }),
    };
  });
}

function surveillanceFactsAt(heart: DatabaseSync, sequences: string): readonly SurveillanceFact[] {
  return heart
    .prepare(
      `SELECT sequence, owner, binding_frontier IS NOT NULL AS off, at
      FROM surveillance WHERE sequence IN (SELECT value FROM json_each(?))`,
    )
    .all(sequences)
    .map(({ sequence, owner, off, at }) => {
      const fact = surveillanceFactSchema.safeParse({ kind: "surveillance", sequence, owner, off: off === 1, at });
      if (!fact.success)
        throw heartCorruptionError(`Invalid surveillance fact ${String(sequence)}`, { cause: fact.error });
      return fact.data;
    });
}

type TimelineRow = Readonly<{
  sequence: number;
  kind: TimelineFact["kind"];
}>;

function readTimelineBatch(database: DatabaseSync, rows: readonly TimelineRow[]): readonly TimelineFact[] {
  const groups = new Map<TimelineRow["kind"], number[]>();
  for (const { kind, sequence } of rows) {
    const group = groups.get(kind);
    if (group === undefined) groups.set(kind, [sequence]);
    else group.push(sequence);
  }
  const keys = (kind: TimelineRow["kind"]) => JSON.stringify(groups.get(kind) ?? []);
  const selected = "SELECT value FROM json_each(?)";
  const facts = new Map<number, TimelineFact>();
  if (groups.has("turn-start") || groups.has("turn-end")) {
    const turns = database
      .prepare(`SELECT ${turnColumns} FROM turns WHERE sequence IN (${selected}) OR end_sequence IN (${selected})`)
      .all(keys("turn-start"), keys("turn-end")) as unknown as TurnRow[];
    for (const row of turns) {
      const { end, ...start } = decodeTurnRow(row);
      facts.set(start.sequence, start);
      if (end !== undefined) facts.set(end.sequence, end);
    }
  }
  if (groups.has("activity")) {
    const activity = database
      .prepare(`SELECT sequence, turn_sequence, event_json, at FROM activity WHERE sequence IN (${selected})`)
      .all(keys("activity")) as unknown as ActivityRow[];
    for (const row of activity) facts.set(row.sequence, decodeActivityRow(row));
  }
  if (groups.has("report")) {
    const reports = database
      .prepare(`SELECT sequence, body_sequence, turn_sequence, text, at FROM reports WHERE sequence IN (${selected})`)
      .all(keys("report")) as unknown as ReportRow[];
    for (const row of reports) facts.set(row.sequence, decodeReportRow(row));
  }
  if (groups.has("tell")) {
    for (const fact of selectTellFacts(database, `sequence IN (${selected})`, keys("tell")))
      facts.set(fact.sequence, fact);
  }
  if (groups.has("surveillance")) {
    for (const fact of surveillanceFactsAt(database, keys("surveillance"))) facts.set(fact.sequence, fact);
  }
  return rows.map(({ sequence, kind }) => {
    const fact = facts.get(sequence);
    if (fact === undefined || fact.kind !== kind)
      throw new Error(`Akuma timeline references missing ${kind} ${sequence}`);
    return fact;
  });
}

// Status and running Wait use the same retained Turn membership.
const turnTimelineSelection = `
      SELECT sequence FROM turns WHERE sequence = :turn
      UNION SELECT sequence FROM reports WHERE turn_sequence = :turn
      UNION SELECT sequence FROM activity WHERE turn_sequence = :turn
      UNION SELECT tells.sequence FROM tells
      JOIN tell_deliveries ON tell_deliveries.tell_id = tells.id
      WHERE tell_deliveries.turn_sequence = :turn`;

export function currentTurnFacts(database: DatabaseSync, turn: number): readonly TimelineFact[] {
  const rows = database
    .prepare(
      `WITH selected(sequence) AS (${turnTimelineSelection})
      SELECT timeline.sequence, timeline.kind FROM timeline JOIN selected USING(sequence)
      ORDER BY sequence`,
    )
    .all({ turn }) as unknown as TimelineRow[];
  return readTimelineBatch(database, rows);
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
      UNION SELECT sequence FROM tells WHERE ${pendingTellSql}
    ) SELECT timeline.sequence, timeline.kind FROM timeline JOIN selected USING(sequence) ORDER BY sequence`,
    )
    .all({ turn: frontier?.sequence ?? null }) as unknown as readonly TimelineRow[];
  const timeline = readTimelineBatch(database, rows);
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

export function exactTimelineFact(
  heart: DatabaseSync,
  { kind, sequence }: NonNullable<ReturnType<typeof parseExactHistorySelector>>,
): TimelineFact | undefined {
  const query =
    kind === "turn"
      ? `SELECT timeline.sequence, timeline.kind FROM turns
        JOIN timeline ON timeline.sequence = turns.end_sequence WHERE turns.sequence = ?`
      : `SELECT sequence, kind FROM timeline WHERE sequence = ? AND ${
          kind === "report" ? "kind = 'report'" : "kind NOT IN ('call', 'turn-start', 'turn-end')"
        }`;
  const row = heart.prepare(query).get(sequence) as TimelineRow | undefined;
  return row === undefined ? undefined : readTimelineBatch(heart, [row])[0];
}

export function activityFactSlice(database: DatabaseSync): ActivityFactSlice {
  const rows = database
    .prepare("SELECT sequence, kind FROM timeline WHERE kind <> 'call' ORDER BY sequence")
    .all() as unknown as TimelineRow[];
  return {
    rows: readTimelineBatch(database, rows),
    lowestRetained: rows[0]?.sequence ?? null,
    highest: rows.at(-1)?.sequence ?? null,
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

export const STREAM_WINDOW = 500;

/** One live observation's current retained timeline, or a no-change witness. */
export type TimelineRead =
  | Readonly<{ changed: false }>
  | Readonly<{
      changed: true;
      born: boolean;
      slice: ActivityFactSlice;
      lostTurns: readonly LostTurn[];
      watching: boolean;
    }>;

/**
 * One operation-owned reader of the retained timeline. It keeps its read
 * custody between observations, skips decoding when the same connection's
 * change counter still names the observed snapshot, and renews that gate
 * whenever a replaced Heart gives it a new connection.
 */
export function createTimelineReader(paths: AkumaPaths): Readonly<{
  read(signal?: AbortSignal): Promise<TimelineRead>;
  clear(): void;
}> {
  const reader = createHeartReader(paths);
  let generation = -1;
  let version: number | undefined;
  let watching = false;
  const sample = (free: boolean, signal?: AbortSignal): Promise<TimelineRead> =>
    reader.read((heart) => {
      const current = reader.generation();
      const observed = timelineDataVersion(heart);
      if (current === generation && observed === version && !(free && watching)) return { changed: false };
      generation = current;
      version = observed;
      const losses = turnLosses(heart, free, STREAM_WINDOW);
      watching = losses.watching;
      return {
        changed: true,
        born: soulFact(heart) !== null,
        slice: activityFactSlice(heart),
        lostTurns: losses.lostTurns,
        watching,
      };
    }, signal);
  return {
    clear: reader.clear,
    async read(signal?: AbortSignal): Promise<TimelineRead> {
      const initial = await sample(false, signal);
      if (!watching) return initial;
      // A crash can release the seat without changing SQLite's data_version.
      // Re-read under the free seat: a natural terminal may have won the race.
      using seat = await tryLeash(paths, "observe");
      return seat === null ? initial : await sample(true, signal);
    },
  };
}
