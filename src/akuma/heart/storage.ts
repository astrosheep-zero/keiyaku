import { DatabaseSync } from "node:sqlite";
import { lstat } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { setTimeout } from "node:timers/promises";
import type { AkumaPaths } from "../identity.js";
import type {
  BodyFact,
  InterruptCompletion,
  LeashProbe,
  PauseFact,
  SessionFact,
  Soul,
  StopFact,
  TellFact,
} from "./facts.js";
import { BodyControlledError } from "./facts.js";
import {
  HEART_SCHEMA,
  LEASH_SCHEMA,
  UnsupportedHeartSchemaError,
  assertLeashSchemaVersion,
  checkHeartSchema,
  upgradeHeartSchema,
} from "./schema.js";
import {
  deleteStopControl,
  completeInterruptBarrier as judgeInterruptBarrier,
  insertBodyFact,
  insertKillFact,
  insertSealFact,
  insertSessionFact,
  killFactForBody,
  latestBodyFact,
  latestKillFact,
  markBodyHung,
  sealExists,
  sealFact,
  stopFact,
} from "./rows.js";
import { insertTellFact, tellFact, tellTerminalWriter, tellWasUndelivered } from "./tells.js";
import { ACTIVITY_LIMIT, pruneActivityFacts } from "./timeline.js";
import { insertSoulFact, soulFact } from "./soul.js";
import { changeSurveillanceFact } from "./surveillance.js";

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

async function openExistingDatabase(path: string, timeout?: number, mode: "rw" | "ro" = "rw"): Promise<DatabaseSync> {
  const uri = pathToFileURL(path);
  uri.searchParams.set("mode", mode);
  try {
    return timeout === undefined ? new DatabaseSync(uri.href) : new DatabaseSync(uri.href, { timeout });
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

export async function classifyHeartSchema(paths: AkumaPaths): Promise<"supported" | "unsupported" | "absent"> {
  try {
    using database = await openExistingDatabase(paths.heart, 0, "ro");
    await acquire(() => checkHeartSchema(database, paths.heart, true));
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

async function beginTransaction(
  database: DatabaseSync,
  path: string,
  mode: "read" | "write" | "frozen-soul",
  signal?: AbortSignal,
): Promise<ReturnType<typeof checkHeartSchema>> {
  return await acquire(() => {
    try {
      database.exec(mode === "write" ? "BEGIN IMMEDIATE" : "BEGIN DEFERRED");
      // DEFERRED acquires its snapshot on the first read, not on BEGIN.
      return checkHeartSchema(database, path, mode !== "read");
    } catch (error) {
      rollbackTransaction(database);
      throw error;
    }
  }, signal);
}

async function observeHeart<T>(
  paths: AkumaPaths,
  mode: "read" | "frozen-soul",
  body: (database: DatabaseSync) => T,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  const database = await openExistingDatabase(paths.heart, 0, "ro");
  try {
    await beginTransaction(database, paths.heart, mode, signal);
    return finishTransaction(database, body);
  } finally {
    database.close();
  }
}

export function withReadOnlyHeart<T>(
  paths: AkumaPaths,
  body: (database: DatabaseSync) => T,
  signal?: AbortSignal,
): Promise<T> {
  return observeHeart(paths, "read", body, signal);
}

/** The frozen Soul layout is unchanged across the supported write-side predecessors. */
export function readSoulForTell(paths: AkumaPaths, signal?: AbortSignal): Promise<Soul | null> {
  return observeHeart(paths, "frozen-soul", soulFact, signal);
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
          database = await openExistingDatabase(paths.heart, 0, "ro");
          identity = current;
          opened += 1;
        }
        await beginTransaction(database, paths.heart, "read", signal);
        return finishTransaction(database, body);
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
  signal?.throwIfAborted();
  using reader = await openExistingDatabase(paths.heart, 0, "ro");
  // Pin the predecessor's WAL through a possible rollback; current writers close normally.
  if ((await acquire(() => checkHeartSchema(reader, paths.heart, true), signal)) === undefined) reader.close();
  signal?.throwIfAborted();
  using database = await openExistingDatabase(paths.heart, 0);
  const upgrade = await beginTransaction(database, paths.heart, "write", signal);
  return finishTransaction(database, body, upgrade);
}

async function heartWalSize(paths: AkumaPaths): Promise<number> {
  return await lstat(`${paths.heart}-wal`).then(
    (stat) => stat.size,
    () => 0,
  );
}

function checkpoint(database: DatabaseSync): void {
  database.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
}

/** Housekeeping must never disturb a settled Body outcome. */
export async function checkpointHeartBestEffort(paths: AkumaPaths): Promise<void> {
  try {
    if ((await heartWalSize(paths)) === 0) return;
    {
      using reader = await openExistingDatabase(paths.heart, 0, "ro");
      if (checkHeartSchema(reader, paths.heart, true) !== undefined) return;
    }
    using database = await openExistingDatabase(paths.heart, 0, "rw");
    checkpoint(database);
  } catch {
    // A busy, absent, or otherwise unavailable Heart does not alter settlement.
  }
}

/** Reconcile without admitting an execution or surveillance fact. */
export async function upgradeHeartIfNeeded(paths: AkumaPaths, signal?: AbortSignal): Promise<"upgraded" | "current"> {
  signal?.throwIfAborted();
  let observed: ReturnType<typeof checkHeartSchema>;
  {
    using reader = await openExistingDatabase(paths.heart, 0, "ro");
    observed = await acquire(() => checkHeartSchema(reader, paths.heart, true), signal);
  }
  if (observed === undefined) {
    if ((await heartWalSize(paths)) === 0) return "current";
    const claim = await HeldAkumaLeash.try(paths, "observe");
    if (claim === null) return "current";
    try {
      using database = await openExistingDatabase(paths.heart, 0, "rw");
      checkpoint(database);
      return "current";
    } finally {
      claim.release();
    }
  }

  signal?.throwIfAborted();
  using database = await openExistingDatabase(paths.heart, 0, "rw");
  const upgrade = await beginTransaction(database, paths.heart, "write", signal);
  const result = finishTransaction(database, () => {
    // Another writer may have converted it while this operation waited.
    if (upgrade === undefined) return "current";
    database.exec("PRAGMA cache_spill=OFF");
    upgradeHeartSchema(database, upgrade);
    return "upgraded";
  });
  if (result === "upgraded") {
    try {
      checkpoint(database);
    } catch {
      // Conversion is already committed.
    }
  }
  return result;
}

function rollbackTransaction(database: DatabaseSync): void {
  try {
    database.exec("ROLLBACK");
  } catch {
    /* preserve the failure that caused rollback */
  }
}

function finishTransaction<T>(
  database: DatabaseSync,
  body: (database: DatabaseSync) => T,
  upgrade?: ReturnType<typeof checkHeartSchema>,
): T {
  try {
    let changes: ReturnType<DatabaseSync["prepare"]> | undefined;
    if (upgrade !== undefined) {
      database.exec("PRAGMA cache_spill=OFF");
      upgradeHeartSchema(database, upgrade);
      changes = database.prepare("SELECT total_changes() AS count");
      changes.setReadBigInts(true);
    }
    const before = changes?.get()?.count;
    const result = body(database);
    // The writer's own fact changes, not its result shape, justify publishing the conversion.
    database.exec(changes !== undefined && changes.get()?.count === before ? "ROLLBACK" : "COMMIT");
    return result;
  } catch (error) {
    rollbackTransaction(database);
    throw error;
  }
}

/** Insert one already-admitted pending Tell into an already-open Heart transaction. */
export function recordPendingTell(
  heart: DatabaseSync,
  tell: Omit<TellFact, "sequence" | "state" | "deliveries" | "binding">,
): Readonly<{ kind: "recorded"; tell: TellFact }> {
  const sequence = insertTellFact(heart, tell);
  changeSurveillanceFact(heart, tell.initiator, false, tell.recordedAt);
  pruneActivityFacts(heart, ACTIVITY_LIMIT);
  return { kind: "recorded", tell: { sequence, ...tell, state: "pending", deliveries: [] } };
}

export async function initializeHeart(paths: AkumaPaths): Promise<void> {
  const heart = new DatabaseSync(paths.heart);
  try {
    heart.exec("PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL");
    heart.exec(HEART_SCHEMA);
    checkHeartSchema(heart, paths.heart);
  } finally {
    heart.close();
  }
  const leash = new DatabaseSync(paths.leash);
  try {
    leash.exec(LEASH_SCHEMA);
    assertLeashSchemaVersion(leash);
  } finally {
    leash.close();
  }
}

export class HeldAkumaLeash {
  private closed = false;
  private bodySequence: number | undefined;

  private constructor(private readonly database: DatabaseSync) {}

  static async try(paths: AkumaPaths, mode: "observe"): Promise<Pick<HeldAkumaLeash, "release"> | null>;
  static async try(paths: AkumaPaths): Promise<HeldAkumaLeash | null>;
  static async try(paths: AkumaPaths, mode?: "observe"): Promise<HeldAkumaLeash | null> {
    const database = await openExistingDatabase(paths.leash, 0, mode === "observe" ? "ro" : "rw");
    try {
      // The rollback-journal leash permits concurrent observers, never a Body alongside them.
      database.exec(mode === "observe" ? "BEGIN DEFERRED" : "BEGIN EXCLUSIVE");
      assertLeashSchemaVersion(database);
      return new HeldAkumaLeash(database);
    } catch (error) {
      database.close();
      if (isBusy(error)) return null;
      throw error;
    }
  }

  async birth(
    paths: AkumaPaths,
    soul: Soul,
    session?: Omit<SessionFact, "sequence">,
    owner?: string,
  ): Promise<"born" | "already-born" | "sealed"> {
    if (sealExists(this.database)) return "sealed";
    return await withHeartTransaction(paths, (heart) => {
      if (soulFact(heart) !== null) return "already-born";
      insertSoulFact(heart, soul);
      if (session !== undefined) insertSessionFact(heart, session);
      changeSurveillanceFact(heart, owner, false, soul.createdAt);
      return "born";
    });
  }

  async sealIfUnborn(paths: AkumaPaths, input: Readonly<{ evidence: string; at: string }>): Promise<"born" | "sealed"> {
    if (sealExists(this.database)) return "sealed";
    if ((await withReadOnlyHeart(paths, (heart) => soulFact(heart))) !== null) return "born";
    insertSealFact(this.database, input);
    this.database.exec("COMMIT");
    this.closed = true;
    this.database.close();
    return "sealed";
  }

  readSeal(): ReturnType<typeof sealFact> {
    return sealFact(this.database);
  }

  async completeInterruptBarrier(
    paths: AkumaPaths,
    expected?: PauseFact,
    signal?: AbortSignal,
  ): Promise<InterruptCompletion> {
    if (this.closed) throw new Error("Akuma interrupt completion requires a held leash");
    return await withHeartTransaction(paths, (heart) => judgeInterruptBarrier(heart, expected), signal);
  }

  /** An idle wake holder may settle only the exact still-unsubmitted input. */
  async settleUndeliveredTell(paths: AkumaPaths, tellId: string, signal: AbortSignal): Promise<boolean> {
    if (this.closed || this.bodySequence !== undefined) throw new Error("Tell settlement requires an idle held leash");
    return await withHeartTransaction(
      paths,
      (heart) => {
        const body = latestBodyFact(heart);
        if (body !== null && (body.end === undefined || body.hung !== undefined)) return false;
        const tell = tellFact(heart, tellId);
        if (tell === null || tell.deliveries.length !== 0) return false;
        if (tell.state === "told") return tellWasUndelivered(heart, tellId);
        return tellTerminalWriter(heart, "undelivered", new Date().toISOString(), true)(tellId);
      },
      signal,
    );
  }

  async recordBody(paths: AkumaPaths, input: Readonly<{ leashTakenAt: string }>): Promise<BodyFact> {
    if (this.closed || this.bodySequence !== undefined) throw new Error("Akuma leash cannot start another Body");
    const sequence = await withHeartTransaction(paths, (heart) => {
      const completion = judgeInterruptBarrier(heart);
      if (completion.kind === "unavailable") throw new BodyControlledError();
      const stop = stopFact(heart);
      if (stop !== null) {
        const predecessor = latestBodyFact(heart);
        if (predecessor?.sequence === stop.bodySequence && predecessor.end === "put-down") {
          insertKillFact(heart, stop.bodySequence, stop.requestedAt);
        }
        deleteStopControl(heart);
      }
      return insertBodyFact(heart, input);
    });
    this.bodySequence = sequence;
    return { sequence, leashTakenAt: input.leashTakenAt };
  }

  async recordBodyHung(paths: AkumaPaths, input: Readonly<{ sequence: number; diagnostic: string; at: string }>) {
    if (this.closed || this.bodySequence !== input.sequence) {
      throw new Error(`Akuma Body ${input.sequence} is not owned by this leash`);
    }
    return await withHeartTransaction(paths, (heart) => markBodyHung(heart, input));
  }

  async settleStop(
    paths: AkumaPaths,
    expectedBodySequence: number,
    signal?: AbortSignal,
  ): Promise<Readonly<{ target: StopFact; result: "recorded" | "already-killed" }> | null> {
    return await withHeartTransaction(
      paths,
      (heart) => {
        const target = stopFact(heart);
        if (target === null) {
          const existing = killFactForBody(heart, expectedBodySequence);
          return existing === null
            ? null
            : { target: { bodySequence: expectedBodySequence, requestedAt: existing.at }, result: "already-killed" };
        }
        if (target.bodySequence !== expectedBodySequence) {
          throw new Error("Akuma stop target changed while kill was in progress");
        }
        const latest = latestBodyFact(heart);
        if (latest?.sequence !== target.bodySequence) throw new Error("Akuma stop target is not the latest Body");
        if (latest.hung || latest.end === "exited") return null;
        const result =
          latestKillFact(heart)?.bodySequence === target.bodySequence
            ? ("already-killed" as const)
            : (insertKillFact(heart, target.bodySequence, target.requestedAt), "recorded" as const);
        deleteStopControl(heart);
        return { target, result };
      },
      signal,
    );
  }

  release(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.database.exec("ROLLBACK");
    } finally {
      this.database.close();
    }
  }
}

export async function probeLeash(paths: AkumaPaths): Promise<LeashProbe> {
  const claim = await HeldAkumaLeash.try(paths, "observe");
  if (claim === null) return "held";
  claim.release();
  return "free";
}

export async function readSealFromLeash(paths: AkumaPaths): Promise<ReturnType<typeof sealFact>> {
  const leash = await openExistingDatabase(paths.leash);
  try {
    assertLeashSchemaVersion(leash);
    return sealFact(leash);
  } finally {
    leash.close();
  }
}
