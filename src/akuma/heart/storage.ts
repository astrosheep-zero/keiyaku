import { DatabaseSync } from "node:sqlite";
import type { Stats } from "node:fs";
import { lstat, utimes } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { setTimeout } from "node:timers/promises";
import type { AkumaPaths } from "../identity.js";
import { heartCorruptionError, TELL_IMAGE_MIME_TYPES, type LeashProbe, type SealFact } from "./facts.js";

const HEART_SCHEMA_VERSION = 34n;
const UPGRADABLE_HEART_SCHEMA_VERSION = 33n;
const LEASH_SCHEMA_VERSION = 4;

export class UnsupportedHeartSchemaError extends Error {
  override name = "UnsupportedHeartSchemaError";
}

function readHeartSchemaVersion(database: DatabaseSync, path: string): bigint {
  const query = database.prepare("SELECT version FROM akuma_schema WHERE singleton = 1");
  query.setReadBigInts(true);
  const version = query.get()?.version;
  if (typeof version !== "bigint") throw heartCorruptionError(`Akuma heart schema version is corrupt: ${path}`);
  return version;
}

function checkHeartSchemaVersion(version: bigint, path: string): void {
  if (version !== HEART_SCHEMA_VERSION)
    throw new UnsupportedHeartSchemaError(
      `Akuma heart schema version must be ${HEART_SCHEMA_VERSION}; found ${version}: ${path}`,
    );
}

function assertLeashSchemaVersion(database: DatabaseSync): void {
  if (database.prepare("SELECT version FROM leash_schema WHERE singleton = 1").get()?.version !== LEASH_SCHEMA_VERSION)
    throw new Error(`Akuma leash schema version must be ${LEASH_SCHEMA_VERSION}`);
}

const HEART_VERSION_SCHEMA = `
  CREATE TABLE IF NOT EXISTS akuma_schema (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    version INTEGER NOT NULL CHECK (version = ${HEART_SCHEMA_VERSION})
  ) STRICT;
  INSERT OR IGNORE INTO akuma_schema(singleton, version) VALUES (1, ${HEART_SCHEMA_VERSION});
`;

const TELL_IMAGES_SCHEMA = `
  CREATE TABLE tell_images (
    tell_id TEXT NOT NULL REFERENCES tells(id) ON DELETE CASCADE,
    position INTEGER NOT NULL CHECK (position >= 0),
    mime_type TEXT NOT NULL CHECK (mime_type IN ('${TELL_IMAGE_MIME_TYPES.join("', '")}')),
    bytes BLOB NOT NULL CHECK (length(bytes) > 0),
    sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
    PRIMARY KEY (tell_id, position)
  ) STRICT;
`;

const LAUNCH_REFUSED_COLUMN = "launch_refused INTEGER NOT NULL DEFAULT 0 CHECK (launch_refused IN (0, 1))";
const IMAGE_REFUSAL_COLUMN = "image_refusal TEXT";

export const HEART_SCHEMA = `
  ${HEART_VERSION_SCHEMA}
  CREATE TABLE IF NOT EXISTS soul (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    soul_json TEXT NOT NULL CHECK (json_valid(soul_json))
  ) STRICT;
  CREATE TABLE IF NOT EXISTS bodies (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    leash_taken_at TEXT NOT NULL,
    hung_diagnostic TEXT,
    hung_at TEXT,
    end TEXT CHECK (end IN ('exited', 'broke-off', 'put-down')),
    ended_at TEXT,
    CHECK ((hung_diagnostic IS NULL AND hung_at IS NULL)
      OR (hung_diagnostic IS NOT NULL AND hung_at IS NOT NULL))
  ) STRICT;
  CREATE TABLE IF NOT EXISTS sessions (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    provider TEXT NOT NULL,
    coordinate_json TEXT NOT NULL CHECK (json_valid(coordinate_json)),
    cwd TEXT NOT NULL,
    options_json TEXT NOT NULL CHECK (json_valid(options_json)),
    admitted_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS turns (
    sequence INTEGER PRIMARY KEY REFERENCES timeline(sequence) ON DELETE CASCADE,
    body_sequence INTEGER NOT NULL REFERENCES bodies(sequence),
    started_at TEXT NOT NULL,
    initiator TEXT,
    end_sequence INTEGER UNIQUE REFERENCES timeline(sequence) ON DELETE SET NULL,
    outcome TEXT CHECK (outcome IN ('answered', 'failed', 'invalid-output', 'canceled')),
    history_id TEXT UNIQUE,
    session_json TEXT CHECK (session_json IS NULL OR json_valid(session_json)),
    answer TEXT,
    answer_json TEXT CHECK (answer_json IS NULL OR json_valid(answer_json)),
    schema_json TEXT CHECK (schema_json IS NULL OR json_valid(schema_json)),
    diagnostic TEXT,
    completed_at TEXT,
    ${LAUNCH_REFUSED_COLUMN},
    CHECK (
      (outcome = 'answered' AND session_json IS NOT NULL AND answer IS NOT NULL AND diagnostic IS NULL
        AND ((schema_json IS NULL AND answer_json IS NULL) OR (schema_json IS NOT NULL AND answer_json IS NOT NULL)))
      OR (outcome = 'failed' AND history_id IS NULL AND session_json IS NULL AND answer IS NULL
        AND answer_json IS NULL AND diagnostic IS NOT NULL)
      OR (outcome = 'invalid-output' AND answer IS NOT NULL AND answer_json IS NULL
        AND diagnostic IS NOT NULL AND schema_json IS NOT NULL)
      OR (outcome = 'canceled' AND history_id IS NULL AND session_json IS NULL AND answer IS NULL
        AND answer_json IS NULL AND diagnostic IS NULL)
      OR (outcome IS NULL AND end_sequence IS NULL AND history_id IS NULL AND session_json IS NULL
        AND answer IS NULL AND answer_json IS NULL AND diagnostic IS NULL AND completed_at IS NULL)
    )
  ) STRICT;
  CREATE TABLE IF NOT EXISTS timeline (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL DEFAULT 'turn-start'
      CHECK (kind IN ('turn-start', 'activity', 'tell', 'turn-end', 'report', 'surveillance'))
  ) STRICT;
  CREATE TABLE IF NOT EXISTS surveillance (
    sequence INTEGER PRIMARY KEY REFERENCES timeline(sequence) ON DELETE CASCADE,
    owner TEXT NOT NULL CHECK (owner <> ''),
    binding_frontier INTEGER CHECK (binding_frontier >= 0),
    at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS surveillance_by_owner ON surveillance(owner, sequence);
  CREATE TABLE IF NOT EXISTS reports (
    sequence INTEGER PRIMARY KEY REFERENCES timeline(sequence) ON DELETE CASCADE,
    body_sequence INTEGER NOT NULL REFERENCES bodies(sequence),
    turn_sequence INTEGER NOT NULL REFERENCES turns(sequence) ON DELETE CASCADE,
    text TEXT NOT NULL,
    at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS reports_by_turn ON reports(turn_sequence);
  CREATE TABLE IF NOT EXISTS activity_retention (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    checked_sequence INTEGER NOT NULL
  ) STRICT;
  INSERT OR IGNORE INTO activity_retention(singleton, checked_sequence) VALUES (1, 0);
  CREATE TABLE IF NOT EXISTS activity (
    sequence INTEGER PRIMARY KEY REFERENCES timeline(sequence) ON DELETE CASCADE,
    turn_sequence INTEGER NOT NULL REFERENCES turns(sequence) ON DELETE CASCADE,
    event_json TEXT NOT NULL CHECK (json_valid(event_json)),
    at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS tells (
    id TEXT PRIMARY KEY,
    sequence INTEGER NOT NULL UNIQUE REFERENCES timeline(sequence) ON DELETE CASCADE,
    body TEXT NOT NULL,
    initiator TEXT,
    schema_json TEXT CHECK (schema_json IS NULL OR json_valid(schema_json)),
    recorded_at TEXT NOT NULL
  ) STRICT;
  ${TELL_IMAGES_SCHEMA}
  CREATE TABLE IF NOT EXISTS tell_bindings (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    tell_id TEXT NOT NULL REFERENCES tells(id) ON DELETE CASCADE,
    turn_sequence INTEGER NOT NULL REFERENCES turns(sequence) ON DELETE CASCADE,
    bound_at TEXT NOT NULL,
    UNIQUE (tell_id, turn_sequence)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS tell_deliveries (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    tell_id TEXT NOT NULL REFERENCES tells(id) ON DELETE CASCADE,
    route TEXT NOT NULL CHECK (route IN ('launch', 'live')),
    turn_sequence INTEGER NOT NULL REFERENCES turns(sequence) ON DELETE CASCADE,
    fence TEXT NOT NULL,
    receipt TEXT CHECK (receipt IN ('unavailable', 'required')),
    delivered_at TEXT NOT NULL,
    CHECK ((route = 'launch' AND receipt IS NULL) OR (route = 'live' AND receipt IS NOT NULL)),
    UNIQUE (tell_id, turn_sequence, fence)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS tell_terminal_receipts (
    tell_id TEXT NOT NULL REFERENCES tells(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    received_at TEXT NOT NULL,
    undelivered INTEGER NOT NULL CHECK (undelivered = 0 OR (undelivered = 1 AND kind = 'undelivered')),
    ${IMAGE_REFUSAL_COLUMN},
    PRIMARY KEY (tell_id, kind)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS tell_dispositions (
    body_sequence INTEGER PRIMARY KEY REFERENCES bodies(sequence),
    decided_at TEXT NOT NULL,
    resolved_at TEXT
  ) STRICT;
  CREATE TABLE IF NOT EXISTS tell_disposition_members (
    body_sequence INTEGER NOT NULL REFERENCES tell_dispositions(body_sequence) ON DELETE CASCADE,
    tell_id TEXT NOT NULL REFERENCES tells(id),
    PRIMARY KEY (body_sequence, tell_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS activity_by_turn ON activity(turn_sequence);
  CREATE INDEX IF NOT EXISTS tell_bindings_by_turn ON tell_bindings(turn_sequence);
  CREATE INDEX IF NOT EXISTS tell_deliveries_by_turn ON tell_deliveries(turn_sequence);
  CREATE INDEX IF NOT EXISTS tell_disposition_members_by_tell ON tell_disposition_members(tell_id);
  CREATE TABLE IF NOT EXISTS control (
    kind TEXT PRIMARY KEY CHECK (kind IN ('stop', 'pause')),
    value_json TEXT NOT NULL CHECK (json_valid(value_json)),
    at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS kills (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    body_sequence INTEGER NOT NULL UNIQUE REFERENCES bodies(sequence),
    evidence TEXT NOT NULL CHECK (evidence = 'killed'),
    at TEXT NOT NULL
  ) STRICT;
`;

export const LEASH_SCHEMA = `
  PRAGMA journal_mode=DELETE;
  CREATE TABLE IF NOT EXISTS leash_schema (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    version INTEGER NOT NULL CHECK (version = ${LEASH_SCHEMA_VERSION})
  ) STRICT;
  INSERT OR IGNORE INTO leash_schema(singleton, version) VALUES (1, ${LEASH_SCHEMA_VERSION});
  CREATE TABLE IF NOT EXISTS seal (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    evidence TEXT NOT NULL,
    at TEXT NOT NULL
  ) STRICT;
`;

const SQLITE_CANTOPEN = 14;
const TRANSACTION_ACQUISITION_MS = 5_000;

export class HeartAbsentError extends Error {
  constructor(
    readonly path: string,
    options?: ErrorOptions,
  ) {
    super(`Akuma Heart database is absent: ${path}`, options);
    this.name = "HeartAbsentError";
  }
}

export function isHeartAbsent(error: unknown): error is HeartAbsentError {
  return error instanceof HeartAbsentError;
}

function isBusy(error: unknown): boolean {
  const value = error as { code?: unknown; errcode?: unknown };
  return value?.code === "ERR_SQLITE_BUSY" || (typeof value?.errcode === "number" && (value.errcode & 0xff) === 5);
}

async function openExistingDatabase(path: string, mode: "rw" | "ro" = "rw"): Promise<DatabaseSync> {
  const uri = pathToFileURL(path);
  uri.searchParams.set("mode", mode);
  try {
    return new DatabaseSync(uri.href, { timeout: 0 });
  } catch (error) {
    if ((error as { errcode?: unknown }).errcode === SQLITE_CANTOPEN) {
      try {
        await lstat(path);
      } catch (metadataError) {
        if ((metadataError as NodeJS.ErrnoException).code === "ENOENT") {
          throw new HeartAbsentError(path, { cause: error });
        }
      }
    }
    throw error;
  }
}

async function observeHeartSchemaVersion(paths: AkumaPaths, signal?: AbortSignal): Promise<bigint> {
  signal?.throwIfAborted();
  using reader = await openExistingDatabase(paths.heart, "ro");
  return await acquire(() => readHeartSchemaVersion(reader, paths.heart), signal);
}

async function assertCurrentHeart(paths: AkumaPaths, signal?: AbortSignal): Promise<void> {
  checkHeartSchemaVersion(await observeHeartSchemaVersion(paths, signal), paths.heart);
}

export async function classifyHeartSchema(paths: AkumaPaths): Promise<"supported" | "unsupported" | "absent"> {
  try {
    await assertCurrentHeart(paths);
    return "supported";
  } catch (error) {
    if (isHeartAbsent(error)) return "absent";
    if (error instanceof UnsupportedHeartSchemaError) return "unsupported";
    throw error;
  }
}

async function acquire<T>(operation: () => T, signal?: AbortSignal): Promise<T> {
  const deadline = performance.now() + TRANSACTION_ACQUISITION_MS;
  let delay = 10;
  for (;;) {
    signal?.throwIfAborted();
    try {
      return operation();
    } catch (error) {
      // Only failed admission can be retried: no caller statement has run.
      const remaining = deadline - performance.now();
      if (!isBusy(error) || remaining <= 0) throw error;
      await setTimeout(Math.min(delay, remaining), undefined, { signal }).catch((error: unknown) => {
        signal?.throwIfAborted();
        throw error;
      });
      if (performance.now() >= deadline) throw error;
      delay = Math.min(delay * 2, 100);
    }
  }
}

async function transact<T>(
  database: DatabaseSync,
  path: string,
  mode: "read" | "write" | "upgrade",
  body: (database: DatabaseSync) => T,
  signal?: AbortSignal,
): Promise<T> {
  await acquire(() => {
    try {
      database.exec(mode === "read" ? "BEGIN DEFERRED" : "BEGIN IMMEDIATE");
      // DEFERRED acquires its snapshot on the first read, not on BEGIN.
      if (mode !== "upgrade") checkHeartSchemaVersion(readHeartSchemaVersion(database, path), path);
    } catch (error) {
      rollbackTransaction(database);
      throw error;
    }
  }, signal);
  try {
    const result = body(database);
    database.exec("COMMIT");
    return result;
  } catch (error) {
    rollbackTransaction(database);
    throw error;
  }
}

export async function withReadOnlyHeart<T>(
  paths: AkumaPaths,
  body: (database: DatabaseSync) => T,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  using database = await openExistingDatabase(paths.heart, "ro");
  return await transact(database, paths.heart, "read", body, signal);
}

export type HeartRead = <T>(body: (database: DatabaseSync) => T, signal?: AbortSignal) => Promise<T>;

export type HeartReader = Readonly<{
  read: HeartRead;
  clear(): void;
  /** Counts opened connections, so a caller's own reuse cannot survive a replaced Heart. */
  generation(): number;
}>;

/**
 * A bounded observer owns its connection between observations, never a
 * transaction: each read settles the transaction it began, and a removed or
 * replaced Heart invalidates the retained custody through file identity.
 * Release never interrupts an executing read; it settles after the current
 * observation, so a caller may release while a pull is still in flight.
 */
export function createHeartReader(paths: AkumaPaths): HeartReader {
  let database: DatabaseSync | undefined;
  let identity: Awaited<ReturnType<typeof lstat>> | undefined;
  let tail: Promise<unknown> = Promise.resolve();
  let opened = 0;
  const release = (): void => {
    const retained = database;
    database = undefined;
    identity = undefined;
    try {
      retained?.close();
    } catch {
      // A connection already released by its own failed read stays released.
    }
  };
  const clear = (): void => {
    tail = tail.then(release, release);
  };
  const read: HeartRead = (body, signal) => {
    const pending = tail.then(async () => {
      try {
        signal?.throwIfAborted();
        const current = await lstat(paths.heart).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") throw new HeartAbsentError(paths.heart, { cause: error });
          throw error;
        });
        if (identity?.dev !== current.dev || identity?.ino !== current.ino) release();
        if (database === undefined) {
          database = await openExistingDatabase(paths.heart, "ro");
          identity = current;
          opened += 1;
        }
        return await transact(database, paths.heart, "read", body, signal);
      } catch (error) {
        release();
        throw error;
      }
    });
    tail = pending.catch(() => undefined);
    return pending;
  };
  return { read, clear, generation: () => opened };
}

export async function withHeartTransaction<T>(
  paths: AkumaPaths,
  body: (database: DatabaseSync) => T,
  signal?: AbortSignal,
): Promise<T> {
  await assertCurrentHeart(paths, signal);
  signal?.throwIfAborted();
  using database = await openExistingDatabase(paths.heart);
  return await transact(database, paths.heart, "write", body, signal);
}

function rollbackTransaction(database: DatabaseSync): void {
  try {
    database.exec("ROLLBACK");
  } catch {
    /* preserve the failure that caused rollback */
  }
}

async function hasHeartWal(paths: AkumaPaths): Promise<boolean> {
  try {
    return (await lstat(`${paths.heart}-wal`)).size > 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function checkpoint(paths: AkumaPaths): Promise<void> {
  using database = await openExistingDatabase(paths.heart);
  checkHeartSchemaVersion(readHeartSchemaVersion(database, paths.heart), paths.heart);
  database.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
}

/** Housekeeping must never disturb a settled Body outcome. */
export async function checkpointHeartBestEffort(paths: AkumaPaths): Promise<void> {
  try {
    if (!(await hasHeartWal(paths))) return;
    await assertCurrentHeart(paths);
    await checkpoint(paths);
  } catch {
    // A busy, absent, or otherwise unavailable Heart does not alter settlement.
  }
}

async function upgradeHeart(paths: AkumaPaths, signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted();
  using database = await openExistingDatabase(paths.heart);
  const upgraded = await transact(
    database,
    paths.heart,
    "upgrade",
    (heart) => {
      const version = readHeartSchemaVersion(heart, paths.heart);
      if (version !== UPGRADABLE_HEART_SCHEMA_VERSION) {
        checkHeartSchemaVersion(version, paths.heart);
        return false;
      }
      heart.exec(`DROP TABLE akuma_schema; ${HEART_VERSION_SCHEMA} ${TELL_IMAGES_SCHEMA}
        ALTER TABLE turns ADD COLUMN ${LAUNCH_REFUSED_COLUMN};
        ALTER TABLE tell_terminal_receipts ADD COLUMN ${IMAGE_REFUSAL_COLUMN};`);
      return true;
    },
    signal,
  );
  if (await hasHeartWal(paths)) database.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
  return upgraded;
}

async function preserveHeartTimes<T>(
  path: string,
  beforeProbe: Stats | undefined,
  maintain: () => Promise<T>,
): Promise<T> {
  const before = await lstat(path).catch(() => undefined);
  try {
    return await maintain();
  } finally {
    if (before !== undefined) {
      // A schema read can update access time. Use the pre-read value only if
      // the file and its write metadata stayed unchanged while taking custody.
      const atime =
        beforeProbe?.dev === before.dev &&
        beforeProbe.ino === before.ino &&
        beforeProbe.ctimeMs === before.ctimeMs &&
        beforeProbe.mtimeMs === before.mtimeMs
          ? beforeProbe.atimeMs
          : before.atimeMs;
      await utimes(path, atime / 1000, before.mtimeMs / 1000).catch(() => undefined);
    }
  }
}

export async function reconcileHeartStorage(paths: AkumaPaths, signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted();
  const beforeProbe = await lstat(paths.heart).catch(() => undefined);
  const version = await observeHeartSchemaVersion(paths, signal);
  if (version === UPGRADABLE_HEART_SCHEMA_VERSION) {
    signal?.throwIfAborted();
    using seat = await tryLeash(paths);
    if (seat === null) throw new Error(`Cannot upgrade Akuma Heart while execution custody is busy: ${paths.heart}`);
    return await preserveHeartTimes(paths.heart, beforeProbe, () => upgradeHeart(paths, signal));
  }
  checkHeartSchemaVersion(version, paths.heart);
  if (await hasHeartWal(paths)) {
    signal?.throwIfAborted();
    using seat = await tryLeash(paths, "observe");
    if (seat !== null) await preserveHeartTimes(paths.heart, beforeProbe, () => checkpoint(paths));
  }
  return false;
}

export async function initializeHeart(paths: AkumaPaths): Promise<void> {
  try {
    await assertCurrentHeart(paths);
  } catch (error) {
    if (!isHeartAbsent(error)) throw error;
    using heart = new DatabaseSync(paths.heart);
    heart.exec("PRAGMA foreign_keys=ON; PRAGMA auto_vacuum=INCREMENTAL; PRAGMA journal_mode=WAL");
    heart.exec(HEART_SCHEMA);
    checkHeartSchemaVersion(readHeartSchemaVersion(heart, paths.heart), paths.heart);
  }
  using leash = new DatabaseSync(paths.leash);
  leash.exec(LEASH_SCHEMA);
  assertLeashSchemaVersion(leash);
}

export async function tryLeash(paths: AkumaPaths, mode?: "observe"): Promise<DatabaseSync | null> {
  const database = await openExistingDatabase(paths.leash, mode === "observe" ? "ro" : "rw");
  try {
    // The rollback-journal leash permits concurrent observers, never a Body alongside them.
    database.exec(mode === "observe" ? "BEGIN DEFERRED" : "BEGIN EXCLUSIVE");
    assertLeashSchemaVersion(database);
    return database;
  } catch (error) {
    database.close();
    if (isBusy(error)) return null;
    throw error;
  }
}

export async function probeLeash(paths: AkumaPaths): Promise<LeashProbe> {
  using seat = await tryLeash(paths, "observe");
  return seat === null ? "held" : "free";
}

export function sealFact(database: DatabaseSync): SealFact | null {
  const row = database.prepare("SELECT evidence, at FROM seal WHERE singleton = 1").get() as SealFact | undefined;
  return row === undefined ? null : { evidence: row.evidence, at: row.at };
}

export function insertSealFact(database: DatabaseSync, input: SealFact): void {
  database
    .prepare("INSERT OR IGNORE INTO seal(singleton, evidence, at) VALUES (1, ?, ?)")
    .run(input.evidence, input.at);
}

export async function readSealFromLeash(paths: AkumaPaths): Promise<SealFact | null> {
  using leash = await openExistingDatabase(paths.leash, "ro");
  assertLeashSchemaVersion(leash);
  return sealFact(leash);
}
