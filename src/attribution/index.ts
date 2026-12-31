import { lstat, mkdir, unlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from "node:sqlite";
import { setTimeout } from "node:timers/promises";
import { decodeAkumaCaller, type AkumaCaller } from "../akuma/caller.js";
import { KeiyakuError } from "../errors.js";
import type { WorldRoot } from "../world.js";

const actionsByFamily = {
  akuma: ["spawn", "fork", "tell", "kill"],
  contract: ["bind", "amend", "arc", "deliver", "review", "verify", "abandon"], // Keep the retired value for byte-identical v1 DDL.
  debt: ["debt.add", "debt.update"],
} as const;
const originsByFamily = { akuma: ["spawn", "fork"], contract: ["bind"], debt: ["debt.add"] } as const;
export type AttributionEntityFamily = keyof typeof actionsByFamily;
export type AttributionActionKind = (typeof actionsByFamily)[AttributionEntityFamily][number];
type OriginKind = (typeof originsByFamily)[AttributionEntityFamily][number];
export type ExecutionAttribution = Readonly<{ provider?: string; model?: string; effort?: string }>;
export type RecordActionInput = ExecutionAttribution &
  Readonly<{ entityId: string; action: AttributionActionKind; at?: string; refId?: string; caller?: AkumaCaller }>;
export type AttributionActionRecord = RecordActionInput & Readonly<{ sequence: number; at: string }>;
export type AttributionOrigin = AttributionActionRecord & Readonly<{ action: OriginKind }>;
export type ListActionsFilter = ExecutionAttribution &
  Readonly<{ entityId?: string; action?: AttributionActionKind; caller?: AkumaCaller; since?: string; limit?: number }>;

export type Attribution = Readonly<{
  root: WorldRoot;
  origin(entityId: string): Promise<AttributionOrigin | null>;
  origins(entityIds: readonly string[]): Promise<ReadonlyMap<string, AttributionOrigin>>;
  fleet(caller: AkumaCaller, family: AttributionEntityFamily): Promise<readonly string[]>;
  actions(filter?: ListActionsFilter): Promise<readonly AttributionActionRecord[]>;
}>;

export const Attribution = Object.freeze({
  of(world: WorldRoot): Attribution {
    nonblank(world, "world");
    return Object.freeze({
      root: world,
      origin(entityId: string) {
        return readOrigin(world, nonblank(entityId, "entityId"));
      },
      origins(entityIds: readonly string[]) {
        if (!Array.isArray(entityIds))
          throw new KeiyakuError("invalid-input", "Attribution entityIds must be an array");
        for (const id of entityIds) nonblank(id, "entityId");
        return readOrigins(world, entityIds);
      },
      fleet(caller: AkumaCaller, family: AttributionEntityFamily) {
        const valid = decodeAkumaCaller(caller);
        if (valid === undefined) throw new KeiyakuError("invalid-input", "Attribution caller is required");
        if (family !== "akuma" && family !== "contract" && family !== "debt")
          throw new KeiyakuError("invalid-input", "Invalid Attribution family");
        return fleetEntities(world, valid, family);
      },
      actions(filter?: ListActionsFilter) {
        if (filter !== undefined) {
          if (
            filter === null ||
            typeof filter !== "object" ||
            (Object.getPrototypeOf(filter) !== Object.prototype && Object.getPrototypeOf(filter) !== null)
          )
            throw new KeiyakuError("invalid-input", "Attribution filter must be a plain object");
          const allowed = ["entityId", "action", "caller", "provider", "model", "effort", "since", "limit"];
          if (Reflect.ownKeys(filter).some((key) => typeof key !== "string" || !allowed.includes(key)))
            throw new KeiyakuError("invalid-input", "Invalid Attribution filter key");
          for (const key of ["entityId", "provider", "model", "effort", "since"] as const) {
            if (filter[key] !== undefined) nonblank(filter[key], key);
          }
          if (filter.action !== undefined && !actionSet.includes(filter.action))
            throw new KeiyakuError("invalid-input", "Invalid Attribution action");
          if (filter.caller !== undefined) decodeAkumaCaller(filter.caller);
          if (filter.limit !== undefined && (!Number.isSafeInteger(filter.limit) || filter.limit < 0))
            throw new KeiyakuError("invalid-input", "Attribution list limit must be a nonnegative safe integer");
        }
        return listActions(world, filter);
      },
    });
  },
});

type Row = Record<string, SQLOutputValue>;
const actionSet: readonly AttributionActionKind[] = Object.values(actionsByFamily).flat();
const originSet: readonly AttributionActionKind[] = Object.values(originsByFamily).flat();
const actionList = (actions: readonly AttributionActionKind[]): string =>
  actions.map((action) => `'${action}'`).join(", ");
const isOrigin = `action IN (${actionList(originSet)})`;
const schema = {
  attribution_schema: `CREATE TABLE attribution_schema (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    version INTEGER NOT NULL CHECK (version = 1)
  ) STRICT`,
  actions: `CREATE TABLE actions (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL CHECK (at <> ''),
    entity_id TEXT NOT NULL CHECK (entity_id <> ''),
    action TEXT NOT NULL CHECK (action IN (${actionList(actionSet)})),
    ref_id TEXT CHECK (ref_id IS NULL OR ref_id <> ''),
    caller TEXT CHECK (caller IS NULL OR caller GLOB 'akuma:aku/*@*' OR caller GLOB 'external:*:*'),
    provider TEXT CHECK (provider IS NULL OR provider <> ''),
    model TEXT CHECK (model IS NULL OR model <> ''),
    effort TEXT CHECK (effort IS NULL OR effort <> ''),
    CHECK (
      (action IN (${actionList(actionsByFamily.akuma)}) AND entity_id GLOB 'aku/*') OR
      (action IN (${actionList(actionsByFamily.contract)}) AND entity_id GLOB 'kei/*') OR
      (action IN (${actionList(actionsByFamily.debt)}) AND entity_id GLOB 'debt/*')
    )
  ) STRICT`,
  actions_unique_origin: `CREATE UNIQUE INDEX actions_unique_origin ON actions(entity_id) WHERE ${isOrigin}`,
  actions_origin_by_caller: `CREATE INDEX actions_origin_by_caller ON actions(caller, action, entity_id)
    WHERE caller IS NOT NULL AND ${isOrigin}`,
  actions_by_entity: `CREATE INDEX actions_by_entity ON actions(entity_id, sequence)`,
  actions_by_model: `CREATE INDEX actions_by_model ON actions(model, effort, action, at) WHERE model IS NOT NULL`,
};
const schemaObjects = Object.entries(schema);
const createSchema = `${Object.values(schema).join(";\n")}; INSERT INTO attribution_schema VALUES (1, 1);`;

function corruption(detail: string, cause?: unknown): KeiyakuError {
  return new KeiyakuError("authority-corruption", `Attribution: ${detail}`, { code: "authority-corruption", cause });
}

export function attributionDbPath(world: WorldRoot): string {
  return resolve(world, ".keiyaku", "attribution.db");
}

export function encodeAttributionCaller(caller: AkumaCaller): string {
  const validated = decodeAkumaCaller(caller);
  if (validated === undefined) throw new KeiyakuError("invalid-input", "Attribution caller is required");
  return validated.kind === "akuma"
    ? `akuma:${validated.akumaId}@${validated.world}`
    : `external:${validated.integration}:${validated.id}`;
}

export function decodeAttributionCaller(encoded: string): AkumaCaller {
  try {
    const akuma = encoded.startsWith("akuma:");
    if (akuma || encoded.startsWith("external:")) {
      const start = akuma ? 6 : 9;
      const split = encoded.indexOf(akuma ? "@" : ":", start);
      if (split >= 0) {
        const first = encoded.slice(start, split);
        const rest = encoded.slice(split + 1);
        return decodeAkumaCaller(
          akuma ? { kind: "akuma", akumaId: first, world: rest } : { kind: "external", integration: first, id: rest },
        )!;
      }
    }
  } catch (cause) {
    throw corruption("invalid persisted caller", cause);
  }
  throw corruption("invalid persisted caller");
}

async function existsAs(path: string, kind: "directory" | "file"): Promise<boolean> {
  const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (stat === undefined) return false;
  if (!(kind === "directory" ? stat.isDirectory() : stat.isFile())) {
    throw corruption(`expected a non-symlink ${kind}: ${path}`);
  }
  return true;
}

function ownedPaths(path: string): readonly string[] {
  return [path, `${path}-wal`, `${path}-shm`];
}

async function custody(path: string): Promise<readonly string[]> {
  if (!(await existsAs(dirname(path), "directory"))) return [];
  const paths = ownedPaths(path);
  const existing = await Promise.all(paths.map((file) => existsAs(file, "file")));
  return paths.filter((_, index) => existing[index]);
}

export async function nukeAttribution(world: WorldRoot): Promise<void> {
  for (const file of await custody(attributionDbPath(world))) {
    await unlink(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

function sqliteCode(error: unknown): number | undefined {
  const code = (error as { errcode?: unknown } | undefined)?.errcode;
  return typeof code === "number" ? code & 0xff : undefined;
}

async function acquire<T>(operation: () => T): Promise<T> {
  const deadline = performance.now() + 3_000;
  let delay = 10;
  for (;;) {
    try {
      return operation();
    } catch (error) {
      const code = sqliteCode(error);
      const remaining = deadline - performance.now();
      if ((code !== 5 && code !== 6) || remaining <= 0) throw error; // BUSY or LOCKED
      await setTimeout(Math.min(delay, remaining));
      if (performance.now() >= deadline) throw error;
      delay = Math.min(delay * 2, 100);
    }
  }
}

function finish<T>(database: DatabaseSync, body: () => T): T {
  try {
    const result = body();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // SQLite can already have rolled back; preserve the original cause.
    }
    throw error;
  }
}

function withCorruptionDiagnosis<T>(path: string, body: () => Promise<T>): Promise<T> {
  return body().catch((error: unknown) => {
    const code = sqliteCode(error);
    if (code === 11 || code === 26) throw corruption(`unreadable database: ${path}`, error); // CORRUPT or NOTADB
    throw error;
  });
}

function readSchema(database: DatabaseSync): ReadonlyMap<SQLOutputValue, SQLOutputValue> {
  return new Map(
    database
      .prepare("SELECT name, sql FROM sqlite_schema")
      .all()
      .map(({ name, sql }) => [name!, sql!]),
  );
}

function verifySchema(database: DatabaseSync, path: string, objects = readSchema(database)): void {
  // Compare against the same declarations used to initialize, including the
  // constraints and partial indexes, not just the presence of table names.
  const expected = objects.size === schemaObjects.length + 1 && objects.has("sqlite_sequence");
  if (!expected || schemaObjects.some(([name, sql]) => objects.get(name) !== sql)) {
    throw corruption(`invalid or unsupported database schema: ${path}`);
  }
  const versions = database.prepare("SELECT singleton, version FROM attribution_schema").all();
  if (versions.length !== 1 || versions[0]?.singleton !== 1 || versions[0]?.version !== 1) {
    throw corruption(`invalid or unsupported database version: ${path}`);
  }
}

function vacantDatabase(database: DatabaseSync, objects: ReadonlyMap<SQLOutputValue, SQLOutputValue>): boolean {
  // A process can stop after creating the file or switching it to WAL, but
  // before initializing it. Only SQLite's empty bootstrap has no schema and
  // at most the header page. An ordinary read never initializes it.
  return objects.size === 0 && Number(database.prepare("PRAGMA page_count").get()?.page_count) <= 1;
}

async function write(database: DatabaseSync, path: string, append: () => void): Promise<void> {
  await acquire(() => {
    if (database.prepare("PRAGMA journal_mode").get()?.journal_mode === "wal") return;
    const objects = readSchema(database);
    if (!vacantDatabase(database, objects)) verifySchema(database, path, objects);
    if (database.prepare("PRAGMA journal_mode=WAL").get()?.journal_mode !== "wal") {
      throw new Error(`Could not open Attribution in WAL mode: ${path}`);
    }
  });
  await acquire(() => database.exec("BEGIN IMMEDIATE"));
  // Publish v1 once, separately from caller input. A refused first batch must
  // not leave a schema-less authority behind.
  const initialized = finish(database, () => {
    const objects = readSchema(database);
    if (vacantDatabase(database, objects)) {
      database.exec(createSchema);
      return true;
    }
    verifySchema(database, path, objects);
    append();
    return false;
  });
  if (initialized) {
    await acquire(() => database.exec("BEGIN IMMEDIATE"));
    finish(database, append);
  }
}

function read<T>(world: WorldRoot, absent: T, body: (database: DatabaseSync) => T): Promise<T> {
  const path = attributionDbPath(world);
  return withCorruptionDiagnosis(path, async () => {
    if (!(await custody(path)).includes(path)) return absent;
    using database = new DatabaseSync(path, { readOnly: true, timeout: 0 });
    return await acquire(() => {
      database.exec("BEGIN DEFERRED");
      return finish(database, () => {
        verifySchema(database, path);
        return body(database);
      });
    });
  });
}

function nonblank(value: string, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new KeiyakuError("invalid-input", `Attribution ${field} must be nonblank`);
  }
  return value;
}

function optional(value: string | undefined, field: string): string | null {
  return value === undefined ? null : nonblank(value, field);
}

function actionValues(input: RecordActionInput): SQLInputValue[] {
  return [
    input.at === undefined ? new Date().toISOString() : nonblank(input.at, "at"),
    input.entityId,
    input.action,
    optional(input.refId, "refId"),
    input.caller === undefined ? null : encodeAttributionCaller(input.caller),
    optional(input.provider, "provider"),
    optional(input.model, "model"),
    optional(input.effort, "effort"),
  ];
}

export async function recordActions(world: WorldRoot, actions: readonly RecordActionInput[]): Promise<void> {
  if (actions.length === 0) return;
  const values = actions.map(actionValues);
  const path = attributionDbPath(world);
  await withCorruptionDiagnosis(path, async () => {
    await mkdir(dirname(path)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    await custody(path);
    using database = new DatabaseSync(path, { timeout: 0 });
    await write(database, path, () => {
      const insert =
        database.prepare(`INSERT INTO actions (at, entity_id, action, ref_id, caller, provider, model, effort)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const row of values) insert.run(...row);
    });
  });
}

export function recordAction(world: WorldRoot, action: RecordActionInput): Promise<void> {
  return recordActions(world, [action]);
}

/** The native admission is already final; even a broken diagnostic sink cannot change it. */
export async function attemptAttributionWrite(
  write: () => Promise<void>,
  report: (message: string) => void = console.error,
): Promise<void> {
  try {
    await write();
  } catch (error) {
    try {
      const detail = (error instanceof Error ? error.message : String(error)).replace(/\s+/gu, " ");
      report(`attribution write failed: ${detail.slice(0, 240)}`);
    } catch {
      // A diagnostic is not part of native admission.
    }
  }
}

function decodeAction(row: Row): AttributionActionRecord {
  const { sequence, at, entity_id: entityId, action, ref_id: refId, caller, provider, model, effort } = row;
  // The verified STRICT schema supplies the column types. Caller text still
  // needs semantic decoding; the SQL check enforces only its basic envelope.
  return {
    sequence: sequence as number,
    at: at as string,
    entityId: entityId as string,
    action: action as AttributionActionKind,
    ...(refId === null ? {} : { refId: refId as string }),
    ...(caller === null ? {} : { caller: decodeAttributionCaller(caller as string) }),
    ...(provider === null ? {} : { provider: provider as string }),
    ...(model === null ? {} : { model: model as string }),
    ...(effort === null ? {} : { effort: effort as string }),
  };
}

export function readOrigin(world: WorldRoot, entityId: string): Promise<AttributionOrigin | null> {
  return read(world, null, (database) => {
    const row = database.prepare(`SELECT * FROM actions WHERE entity_id = ? AND ${isOrigin}`).get(entityId);
    return row === undefined ? null : (decodeAction(row) as AttributionOrigin);
  });
}

export function readOrigins(
  world: WorldRoot,
  entityIds: readonly string[],
): Promise<ReadonlyMap<string, AttributionOrigin>> {
  const origins = new Map<string, AttributionOrigin>();
  if (entityIds.length === 0) return Promise.resolve(origins);
  const unique = [...new Set(entityIds)];
  return read(world, origins, (database) => {
    const chunkSize = 500;
    for (let start = 0; start < unique.length; start += chunkSize) {
      const chunk = unique.slice(start, start + chunkSize);
      const ids = chunk.map(() => "?").join(", ");
      const rows = database.prepare(`SELECT * FROM actions WHERE ${isOrigin} AND entity_id IN (${ids})`).all(...chunk);
      for (const row of rows) {
        const origin = decodeAction(row) as AttributionOrigin;
        origins.set(origin.entityId, origin);
      }
    }
    return origins;
  });
}

export async function fleetEntities(
  world: WorldRoot,
  caller: AkumaCaller,
  family: AttributionEntityFamily,
): Promise<readonly string[]> {
  const root = encodeAttributionCaller(caller);
  return read(world, [], (database) => {
    if (caller.kind === "akuma" && caller.world !== world) return [];
    const ownedOrigins = `actions.caller IS NOT NULL AND ${isOrigin}`;
    // UNION deduplicates caller coordinates even when retained edges cycle.
    return database
      .prepare(
        `WITH RECURSIVE fleet(caller) AS (
        VALUES (?)
        UNION
        SELECT 'akuma:' || entity_id || '@' || ?
        FROM fleet CROSS JOIN actions INDEXED BY actions_origin_by_caller USING (caller)
        WHERE ${ownedOrigins} AND action IN (${actionList(originsByFamily.akuma)})
      )
      SELECT entity_id FROM fleet CROSS JOIN actions INDEXED BY actions_origin_by_caller USING (caller)
      WHERE ${ownedOrigins} AND action IN (${actionList(originsByFamily[family])})
      ORDER BY entity_id`,
      )
      .all(root, world)
      .map((row) => row.entity_id as string);
  });
}

export async function listActions(
  world: WorldRoot,
  filter: ListActionsFilter = {},
): Promise<readonly AttributionActionRecord[]> {
  const { entityId, action, caller, provider, model, effort, since, limit } = filter;
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) {
    throw new KeiyakuError("invalid-input", "Attribution list limit must be a nonnegative integer");
  }
  const terms: [string, SQLInputValue | undefined][] = [
    ["entity_id = ?", entityId],
    ["action = ?", action],
    ["caller = ?", caller === undefined ? undefined : encodeAttributionCaller(caller)],
    ["provider = ?", provider],
    ["model = ?", model],
    ["effort = ?", effort],
    ["at >= ?", since],
  ];
  const present = terms.filter((term): term is [string, SQLInputValue] => term[1] !== undefined);
  const where = present.length === 0 ? "" : ` WHERE ${present.map(([condition]) => condition).join(" AND ")}`;
  return read(world, [], (database) =>
    database
      .prepare(`SELECT * FROM actions${where} ORDER BY sequence ASC LIMIT ?`)
      .all(...present.map(([, value]) => value), limit ?? -1)
      .map(decodeAction),
  );
}
