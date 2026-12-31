import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { AkumaOwner } from "../src/akuma/akuma-owner.js";
import { driveAkumaBody } from "../src/akuma/body.js";
import { activitySlice, beginTurn, endTurn, HeldAkumaLeash, readHeart, readTurn, readTell, recordTell } from "../src/akuma/heart/index.js";
import {
  classifyHeartSchema, createHeartReader, HEART_SCHEMA, initializeHeart, LEASH_SCHEMA,
  UnsupportedHeartSchemaError, withHeartTransaction, withReadOnlyHeart,
} from "../src/akuma/heart/storage.js";
import { allocateAkumaDirectory } from "../src/akuma/identity.js";
import { Keis, Keiyaku, nuke, Repo, World } from "../src/index.js";
import type { WorldRoot } from "../src/world.js";
import { runCli } from "./support/cli-fixtures.js";
import { accepted, document, repositoryWithMain } from "./support/library-verbs.js";
import { soulFixture } from "./support/akuma-fixtures.js";
import { answering } from "./support/akuma-tell.js";

const AT = "2026-10-29T00:00:00.000Z";
const input = { kind: "tell", id: "input", body: "hello", recordedAt: AT } as const;

async function fixtureWorld(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "keiyaku-heart-format-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return World.at(directory);
}

async function unsupportedFixture(t: TestContext, version: number, world?: WorldRoot) {
  const root = world ?? await fixtureWorld(t);
  const { id, paths } = await allocateAkumaDirectory({ worldRoot: root, akumaName: "claude", draw: () => "29abcdef" });
  const seed = join(root, "unsupported-wal-seed.db");
  using db = new DatabaseSync(seed);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
    CREATE TABLE akuma_schema (singleton INTEGER PRIMARY KEY, version INTEGER NOT NULL) STRICT;
    INSERT INTO akuma_schema VALUES (1, ${version});`);
  using leash = new DatabaseSync(paths.leash);
  leash.exec(LEASH_SCHEMA);
  // The schema marker itself is in an orphaned WAL. No current fact tables are needed to reject it.
  for (const suffix of ["", "-wal", "-shm"]) copyFileSync(seed + suffix, paths.heart + suffix);
  return { id, paths, root, owner: new AkumaOwner(id, root) };
}

function retainedBytes(heart: string) {
  const wal = readFileSync(`${heart}-wal`);
  assert.ok(wal.length > 0, "fixture must retain a nonempty WAL");
  return { database: readFileSync(heart), wal };
}

function retainedFacts(db: DatabaseSync) {
  return Object.fromEntries(
    ["soul", "bodies", "turns", "tells", "tell_bindings", "tell_deliveries", "reports", "timeline", "sqlite_sequence"]
      .map((table) => [table, db.prepare(`SELECT * FROM ${table}`).all()]),
  );
}

test("non-v33 Hearts refuse reads, writes, wait and reconcile without changing the database or WAL", async (t) => {
  for (const version of [29, 30, 31, 32, 34]) {
    await t.test(`v${version}`, async (t) => {
      const { id, paths, root, owner } = await unsupportedFixture(t, version);
      const before = retainedBytes(paths.heart);
      await assert.rejects(readHeart(paths), (error: unknown) =>
        error instanceof UnsupportedHeartSchemaError && error.message.includes(`found ${version}:`));
      await assert.rejects(withHeartTransaction(paths, () => assert.fail("admitted unsupported writer")), UnsupportedHeartSchemaError);
      await assert.rejects(initializeHeart(paths), UnsupportedHeartSchemaError);
      await assert.rejects(owner.admitTell("must not be admitted"), UnsupportedHeartSchemaError);
      await assert.rejects(owner.waitReceipt({ signal: AbortSignal.timeout(2_000) }), UnsupportedHeartSchemaError);
      await assert.rejects(Keiyaku.for({ cwd: root, environment: {} }).reconcile({ selector: id }), UnsupportedHeartSchemaError);
      assert.deepEqual(retainedBytes(paths.heart), before);
    });
  }
});

test("unsupported Heart reset requires the exclusive leash without interpreting Heart facts", async (t) => {
  const { paths, root } = await unsupportedFixture(t, 32);
  const before = retainedBytes(paths.heart);
  assert.equal(await classifyHeartSchema(paths), "unsupported");
  const held = await HeldAkumaLeash.try(paths);
  assert.ok(held);
  try {
    const result = await nuke({ world: root, confirm: root });
    assert.ok(result.kind === "failed");
    assert.match(result.errors[0], /could not be verified stopped/u);
    assert.deepEqual(retainedBytes(paths.heart), before);
  } finally {
    held.release();
  }
  assert.deepEqual(await nuke({ world: root, confirm: root }), { kind: "reset", akumas: 1 });
  assert.equal(await classifyHeartSchema(paths), "absent");
});

test("an existing v33 Heart keeps Turn outcomes and accepts new Tells without reading its Call rows", async (t) => {
  const root = await fixtureWorld(t);
  const { id, paths } = await allocateAkumaDirectory({ worldRoot: root, akumaName: "claude", draw: () => "33abcdef" });
  {
    using db = new DatabaseSync(paths.heart);
    db.exec(`PRAGMA journal_mode=WAL;
      ${HEART_SCHEMA.replace("'turn-start', 'activity'", "'turn-start', 'call', 'activity'")}
      CREATE TABLE calls (
        sequence INTEGER PRIMARY KEY REFERENCES timeline(sequence) ON DELETE CASCADE,
        turn_sequence INTEGER NOT NULL REFERENCES turns(sequence) ON DELETE CASCADE,
        body TEXT NOT NULL, at TEXT NOT NULL
      ) STRICT;`);
    using leash = new DatabaseSync(paths.leash);
    leash.exec(LEASH_SCHEMA);
  }
  const leash = await HeldAkumaLeash.try(paths);
  assert.ok(leash);
  try {
    await leash.birth(paths, {
      id, akumaName: "claude", cwd: root, origin: { kind: "direct" }, createdAt: AT,
      provider: { name: "claude", kind: "claude-agent-sdk" }, options: {},
    });
    const body = await leash.recordBody(paths, { leashTakenAt: AT });
    const turn = await beginTurn(paths, { bodySequence: body.sequence, startedAt: AT });
    const call = await withHeartTransaction(paths, (db) => {
      const { lastInsertRowid: sequence } = db.prepare("INSERT INTO timeline(kind) VALUES ('call')").run();
      db.prepare("INSERT INTO calls VALUES (?, ?, 'old prompt', ?)").run(sequence, turn.sequence, AT);
      return Number(sequence);
    });
    const outcome = { kind: "answered", answer: "old answer", historyId: "old-fork", session: { sessionId: "native" } } as const;
    const end = await endTurn(paths, { turnSequence: turn.sequence, completedAt: AT, outcome });
    const recorded = await recordTell(paths, input);
    assert.ok(recorded.kind === "recorded");
    assert.deepEqual((await activitySlice(paths)).rows.map(({ kind, sequence }) => [kind, sequence]), [
      ["turn-start", turn.sequence], ["turn-end", end.sequence], ["tell", recorded.tell.sequence],
    ]);
    assert.deepEqual((await readTurn(paths, turn.sequence))?.end?.outcome, outcome);
    await withReadOnlyHeart(paths, (db) => {
      assert.equal(db.prepare("SELECT version FROM akuma_schema").get()?.version, 33);
      assert.equal(db.prepare("SELECT body FROM calls WHERE sequence = ?").get(call)?.body, "old prompt");
      assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    });
  } finally {
    leash.release();
  }
});

test("World reconcile keeps Contract progress beside per-Heart failures", async (t) => {
  const repository = repositoryWithMain();
  const root = await World.at(repository.path);
  const invocation = Keiyaku.for({ cwd: root, home: join(root, ".git", "isolated-home"), environment: {} });
  const contracts = Keis.of(await Repo.at(root));
  const { contractId } = accepted(await contracts.bind({ terms: document() }));
  const unsupported = await unsupportedFixture(t, 31, root);
  const corrupt = await allocateAkumaDirectory({ worldRoot: root, akumaName: "claude", draw: () => "31abcdef" });
  writeFileSync(corrupt.paths.heart, "not a database");
  const before = retainedBytes(unsupported.paths.heart);

  assert.deepEqual(await invocation.reconcile({ selector: contractId }), { kind: "contract", contractId });
  await assert.rejects(invocation.reconcile({ selector: corrupt.id }), /not a database/u);
  writeFileSync(join(root, ".keiyaku", "settings.json"), JSON.stringify({
    worktree: { create: [{ name: "retry witness", argv: [process.execPath, "-e", ""], timeoutMs: 10_000 }] },
  }));
  const report = await invocation.reconcile({ retryHooks: true });
  assert.equal(report.kind, "world");
  assert.equal(report.upgradedHearts, undefined);
  assert.deepEqual(report.contracts?.flatMap((row) => row.effects?.map((effect) => effect.kind) ?? []), ["worktree-hooks"]);
  assert.equal(report.errors?.length, 2);
  assert.ok(report.errors?.some((error) => error.startsWith(unsupported.id) && error.includes("found 31:")));
  assert.ok(report.errors?.some((error) => error.startsWith(corrupt.id) && error.includes("not a database")));
  assert.deepEqual(retainedBytes(unsupported.paths.heart), before);
  assert.equal(readFileSync(corrupt.paths.heart, "utf8"), "not a database");
});

async function bornCurrent(t: TestContext) {
  const fixture = await soulFixture("keiyaku-checkpoint-");
  t.after(fixture.close);
  const { paths } = fixture.allocated;
  const leash = (await HeldAkumaLeash.try(paths))!;
  try {
    await leash.birth(paths, fixture.soul);
  } finally {
    leash.release();
  }
  return fixture;
}

function walSize(heart: string): number {
  return existsSync(`${heart}-wal`) ? statSync(`${heart}-wal`).size : 0;
}

test("Body completion checkpoints with and without an idle external reader", async (t) => {
  for (const external of [false, true]) {
    await t.test(external ? "reader retained" : "no reader", async (t) => {
      const { root, allocated: { paths } } = await bornCurrent(t);
      await recordTell(paths, { kind: "tell", id: "input", body: "hello", recordedAt: AT });
      const reader = external ? createHeartReader(paths) : undefined;
      await reader?.read((db) => db.prepare("SELECT * FROM soul").get());
      try {
        await driveAkumaBody({ paths }, answering("done"), { world: root, now: () => AT });
        assert.equal(walSize(paths.heart), 0);
        if (external) assert.ok(existsSync(`${paths.heart}-wal`));
        else assert.equal(existsSync(`${paths.heart}-wal`), false);
        assert.equal((await readTell(paths, "input"))?.state, "told");
      } finally {
        reader?.clear();
      }
    });
  }
});

test("current Heart reconcile checkpoints only orphaned WAL under free custody", async (t) => {
  const { root, allocated: { id, paths } } = await bornCurrent(t);
  const invocation = Keiyaku.for({ cwd: root, environment: {} });
  const result = { kind: "akuma", akumaId: id };
  const reader = createHeartReader(paths);
  await reader.read((db) => db.prepare("SELECT * FROM soul").get());
  await recordTell(paths, { kind: "tell", id: "retained", body: "retained", recordedAt: AT });
  assert.ok(walSize(paths.heart) > 0);
  const before = await reader.read(retainedFacts);
  const held = (await HeldAkumaLeash.try(paths))!;
  try {
    assert.deepEqual(await invocation.reconcile({ selector: id }), result);
    assert.ok(walSize(paths.heart) > 0);
  } finally {
    held.release();
  }
  using writer = new DatabaseSync(paths.heart);
  writer.exec("BEGIN IMMEDIATE");
  const locked = await runCli(["reconcile", id], { cwd: root, environment: {} });
  assert.equal(locked.exit, 0);
  assert.equal(locked.stdout.trimEnd(), `✓ reconciled  ${id}\n  unchanged`);
  assert.ok(walSize(paths.heart) > 0);
  writer.exec("ROLLBACK");
  writer.close();
  reader.clear();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.ok(walSize(paths.heart) > 0, "last reader leaves an orphaned WAL");
  assert.deepEqual(await invocation.reconcile({ selector: id }), result);
  assert.equal(walSize(paths.heart), 0);
  assert.deepEqual(await withReadOnlyHeart(paths, retainedFacts), before);
});

test("clean current reconcile opens no Heart writer or leash", async (t) => {
  const { root, allocated: { id, paths } } = await bornCurrent(t);
  const invocation = Keiyaku.for({ cwd: root, environment: {} });
  const reader = createHeartReader(paths);
  const prepare = DatabaseSync.prototype.prepare;
  let reads = 0;
  t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    assert.notEqual(this.location(), paths.leash, "clean reconcile must not open the leash");
    if (this.location() === paths.heart && sql.startsWith("SELECT version")) {
      assert.throws(() => this.exec("PRAGMA user_version = 0"), /readonly/u);
      reads++;
    }
    return prepare.call(this, sql);
  });
  try {
    assert.equal(walSize(paths.heart), 0);
    assert.deepEqual(await invocation.reconcile({ selector: id }), { kind: "akuma", akumaId: id });
    await reader.read((db) => db.prepare("SELECT * FROM soul").get());
    assert.ok(existsSync(`${paths.heart}-wal`));
    assert.equal(walSize(paths.heart), 0);
    assert.deepEqual(await invocation.reconcile({ selector: id }), { kind: "akuma", akumaId: id });
    assert.equal(reads, 3);
  } finally {
    reader.clear();
  }
});

test("current Heart stays physically read-only during observation", async (t) => {
  const value = await soulFixture("keiyaku-current-heart-");
  t.after(value.close);
  await withReadOnlyHeart(value.allocated.paths, (db) => {
    assert.throws(() => db.exec("CREATE TABLE forbidden (x INTEGER)"), /readonly/u);
  });
});
