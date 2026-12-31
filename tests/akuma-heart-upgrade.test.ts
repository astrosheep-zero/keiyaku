import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { AkumaOwner } from "../src/akuma/akuma-owner.js";
import { driveAkumaBody } from "../src/akuma/body.js";
import { activitySlice, classifyHeartSchema, HeldAkumaLeash, readHeart, readTell, readTurn, recordTell, recordTellReceipt } from "../src/akuma/heart/index.js";
import { HeartNeedsUpgradeError, LEASH_SCHEMA, UnsupportedHistoricalHeartError } from "../src/akuma/heart/schema.js";
import { encodeSoulRow } from "../src/akuma/heart/soul.js";
import { createHeartReader, withReadOnlyHeart } from "../src/akuma/heart/storage.js";
import { allocateAkumaDirectory } from "../src/akuma/identity.js";
import { moveAlias } from "../src/alias/index.js";
import { parseAkumaAlias } from "../src/identity/selector.js";
import { Akumas, Debts, Keis, Keiyaku, nuke, Repo, World } from "../src/index.js";
import type { WorldRoot } from "../src/world.js";
import { modelOutputSchemas, modelToolOutput } from "../src/library/model-tools.js";
import { runCli } from "./support/cli-fixtures.js";
import { accepted, document, repositoryWithMain } from "./support/library-verbs.js";
import { soulFixture } from "./support/akuma-fixtures.js";
import { answering } from "./support/akuma-tell.js";

const AT = "2026-10-29T00:00:00.000Z";
const HIGH_WATER = 9000;
type Version = 29 | 30 | 31 | 32;

// Start from the historical DDL, not a current Heart relabeled as old.
function legacySchema(version: Version): string {
  let schema = readFileSync("tests/fixtures/heart-v29.sql", "utf8");
  if (version >= 30) {
    schema = schema
      .replace("version = 29", `version = ${version}`)
      .replace("VALUES (1, 29)", `VALUES (1, ${version})`)
      .replace("'invalid-output'", "'invalid-output', 'canceled'")
      .replace("    OR (outcome IS NULL", `    OR (outcome = 'canceled' AND history_id IS NULL
      AND session_json IS NULL AND answer IS NULL AND answer_json IS NULL AND diagnostic IS NULL)
    OR (outcome IS NULL`);
  }
  if (version >= 31) {
    schema = schema.replace("'tell', 'turn-end'", "'tell', 'turn-end', 'report'") + `
      DROP TABLE requests;
      CREATE TABLE reports (
        sequence INTEGER PRIMARY KEY REFERENCES timeline(sequence) ON DELETE CASCADE,
        body_sequence INTEGER NOT NULL REFERENCES bodies(sequence),
        turn_sequence INTEGER NOT NULL REFERENCES turns(sequence) ON DELETE CASCADE,
        text TEXT NOT NULL,
        at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX reports_by_turn ON reports(turn_sequence);`;
  }
  if (version === 32) {
    schema += `
      DROP TABLE tell_receipts;
      CREATE TABLE tell_terminal_receipts (
        tell_id TEXT NOT NULL REFERENCES tells(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        received_at TEXT NOT NULL,
        undelivered INTEGER NOT NULL CHECK (undelivered = 0 OR (undelivered = 1 AND kind = 'undelivered')),
        PRIMARY KEY (tell_id, kind)
      ) STRICT;`;
  }
  return schema;
}

async function fixtureWorld(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "keiyaku-heart-upgrade-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return World.at(directory);
}

function retainedFacts(db: DatabaseSync) {
  return Object.fromEntries(
    ["soul", "bodies", "turns", "tells", "tell_bindings", "tell_deliveries", "reports", "timeline", "sqlite_sequence"]
      .map((table) => [table, db.prepare(`SELECT * FROM ${table}`).all()]),
  );
}

async function legacyFixture(t: TestContext, version: Version, world?: WorldRoot, suffix = "29abcdef") {
  const root = world ?? await fixtureWorld(t);
  const { id, paths } = await allocateAkumaDirectory({ worldRoot: root, akumaName: "claude", draw: () => suffix });
  const seed = join(root, `wal-seed-${suffix}.db`);
  using db = new DatabaseSync(seed);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; BEGIN IMMEDIATE");
  db.exec(legacySchema(version));
  db.prepare("INSERT INTO soul VALUES (1, ?)").run(...encodeSoulRow({
    id, akumaName: "claude", cwd: root, origin: { kind: "direct" }, createdAt: AT,
    provider: { name: "claude", kind: "claude-agent-sdk" }, options: {},
  }));
  db.prepare("INSERT INTO bodies VALUES (1, ?, NULL, NULL, 'exited', ?)").run(AT, AT);
  db.exec("INSERT INTO timeline VALUES (1, 'turn-start'), (2, 'call'), (3, 'tell'), (4, 'turn-end')");
  db.prepare(`INSERT INTO turns (sequence, body_sequence, started_at, end_sequence, outcome,
    history_id, session_json, answer, completed_at)
    VALUES (1, 1, ?, 4, 'answered', 'old-answer', '{"sessionId":"native"}', 'old answer', ?)`)
    .run(AT, AT);
  db.prepare("INSERT INTO calls VALUES (2, 1, 'old prompt', ?)").run(AT);
  db.prepare("INSERT INTO tells VALUES ('old', 3, 'steer', NULL, NULL, ?)").run(AT);
  db.prepare("INSERT INTO tell_bindings VALUES (1, 'old', 1, ?)").run(AT);
  db.prepare("INSERT INTO tell_deliveries VALUES (1, 'old', 'live', 1, 'native-fence', 'required', ?)").run(AT);
  if (version === 32) {
    db.prepare("INSERT INTO tell_terminal_receipts VALUES ('old', 'accepted', ?, 0)").run(AT);
  } else {
    db.prepare("INSERT INTO tell_receipts VALUES (1, 'fence', NULL, 1, 'native-fence', 'accepted', ?)").run(AT);
  }
  if (version >= 31) {
    db.exec("INSERT INTO timeline VALUES (5, 'report')");
    db.prepare("INSERT INTO reports VALUES (5, 1, 1, 'old report', ?)").run(AT);
  }
  db.prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = 'timeline'").run(HIGH_WATER);
  db.exec("COMMIT");
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  using leash = new DatabaseSync(paths.leash);
  leash.exec(LEASH_SCHEMA);
  // Leave the old WAL behind with no live connection to prevent a checkpoint.
  for (const suffix of ["", "-wal", "-shm"]) copyFileSync(seed + suffix, paths.heart + suffix);
  return { id, paths, root, owner: new AkumaOwner(id, root), facts: version >= 31 ? retainedFacts(db) : undefined };
}

function retainedBytes(heart: string) {
  const wal = readFileSync(`${heart}-wal`);
  assert.ok(wal.length > 0, "fixture must retain a nonempty WAL");
  return { database: readFileSync(heart), wal };
}

test("unsupported legacy Hearts refuse ordinary access without mutating WAL", async (t) => {
  for (const version of [29, 30] as const) {
    await t.test(`v${version}`, async (t) => {
      const { paths, owner } = await legacyFixture(t, version);
      const before = retainedBytes(paths.heart);
      const refusal = new RegExp(`found ${version}: .*No converter.*copying the entire custody directory`, "u");
      await assert.rejects(readHeart(paths), refusal);
      await assert.rejects(owner.wait({ signal: AbortSignal.timeout(2_000) }), refusal);
      await assert.rejects(owner.admitTell("must not be admitted", { tellId: "new" }), refusal);
      assert.deepEqual(retainedBytes(paths.heart), before);
    });
  }
});

test("a supported predecessor converts atomically on its first real write", async (t) => {
  for (const version of [31, 32] as const) {
    await t.test(`v${version}`, async (t) => {
      const { paths, owner } = await legacyFixture(t, version);
      const before = retainedBytes(paths.heart);
      await assert.rejects(readHeart(paths), HeartNeedsUpgradeError);
      const receipt = { evidence: "exact", tellId: "old", kind: "accepted", receivedAt: AT } as const;
      await recordTellReceipt(paths, receipt); // Already admitted, so no conversion.
      await assert.rejects(owner.admitTell("different input", { tellId: "old", recordedAt: AT }), /reused different input/u);
      await assert.rejects(recordTellReceipt(paths, {
        evidence: "fence", turnSequence: 1, fence: "unknown", kind: "accepted", receivedAt: AT,
      }), /no delivery mapping/u);
      assert.deepEqual(retainedBytes(paths.heart), before);

      const admit = () => owner.admitTell("real write", { tellId: "new", recordedAt: AT });
      const exec = DatabaseSync.prototype.exec;
      const failure = new Error("injected upgrade commit failure");
      const commit = t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
        if (sql === "COMMIT" && this.prepare("SELECT version FROM akuma_schema").get()?.version === 33) {
          throw failure;
        }
        return exec.call(this, sql);
      });
      try {
        await assert.rejects(admit(), failure);
      } finally {
        commit.mock.restore();
      }
      await assert.rejects(readHeart(paths), HeartNeedsUpgradeError);
      assert.deepEqual(retainedBytes(paths.heart), before);

      const admitted = await admit();
      assert.ok(admitted.kind === "recorded");
      assert.equal(admitted.tell.sequence, HIGH_WATER + 1);
      assert.deepEqual((await activitySlice(paths)).rows.map(({ kind, sequence }) => [kind, sequence]), [
        ["turn-start", 1], ["call", 2], ["tell", 3], ["turn-end", 4], ["report", 5], ["tell", HIGH_WATER + 1],
      ]);
      assert.deepEqual((await readTurn(paths, 1))?.end?.outcome, {
        kind: "answered", answer: "old answer", historyId: "old-answer", session: { sessionId: "native" },
      });
      const old = await readTell(paths, "old");
      assert.equal(old?.state, "told");
      assert.equal(old.binding?.turnSequence, 1);
      await withReadOnlyHeart(paths, (db) => {
        assert.equal(db.prepare("SELECT version FROM akuma_schema").get()?.version, 33);
        assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
      });
    });
  }
});

test("reset refuses a supported predecessor without changing or deleting any custody", async (t) => {
  const { paths, root } = await legacyFixture(t, 32);
  const before = retainedBytes(paths.heart);
  const added = accepted(await Debts.of(root).add({ title: "Keep until reset is safe" }));
  assert.equal(await classifyHeartSchema(paths), "supported");
  const result = await nuke({ world: root, confirm: root });
  assert.ok(result.kind === "failed");
  assert.equal(result.retryable, true);
  assert.match(result.errors[0], /Upgrade requires a Heart write/u);
  assert.deepEqual(retainedBytes(paths.heart), before);
  assert.equal((await Debts.of(root).debt(added.id).read()).kind, "present");
});

test("unsupported Heart reset retains exclusive leash custody without interpreting Heart facts", async (t) => {
  const { paths, root } = await legacyFixture(t, 29);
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

test("addressed reconcile upgrades a retained v32 Heart by identity or alias without admitting facts", async (t) => {
  for (const byAlias of [false, true]) {
    await t.test(byAlias ? "alias" : "identity", async (t) => {
      const { root, id, paths, facts } = await legacyFixture(t, 32);
      const invocation = Keiyaku.for({ cwd: root, environment: {} });
      await assert.rejects(invocation.status({ selector: id }), /found 32: .*Upgrade requires a Heart write/u);
      const before = (await invocation.kanshi()).akumas;
      assert.ok("skipped" in before && before.skipped === 1);

      if (byAlias) {
        const alias = parseAkumaAlias("@legacy");
        await moveAlias({ world: root, alias, akumaId: id });
        const receipt = await runCli(["reconcile", alias], { cwd: root, environment: {} });
        assert.equal(receipt.exit, 0);
        assert.equal(receipt.stdout.trimEnd(), `✓ reconciled  ${id}\n  hearts upgraded  1`);
      } else {
        assert.deepEqual(await invocation.reconcile({ selector: id }), { kind: "akuma", akumaId: id, upgradedHearts: 1 });
      }
      assert.equal(walSize(paths.heart), 0);
      await withReadOnlyHeart(paths, (db) => {
        assert.equal(db.prepare("SELECT version FROM akuma_schema").get()?.version, 33);
        assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
        assert.deepEqual(db.prepare("SELECT * FROM surveillance").all(), []);
        assert.deepEqual(retainedFacts(db), facts);
      });
      const after = (await invocation.kanshi()).akumas;
      assert.ok("rows" in after && after.rows?.some((row) => row.id === id && row.life === "asleep"));
      assert.equal((await invocation.status({ selector: id })).kind, "akuma");

      // A current Heart remains reconcilable even under another writer's lock.
      using writer = new DatabaseSync(paths.heart);
      writer.exec("BEGIN IMMEDIATE");
      const repeated = await runCli(["reconcile", id], { cwd: root, environment: {} });
      assert.equal(repeated.exit, 0);
      assert.equal(repeated.stdout.trimEnd(), `✓ reconciled  ${id}\n  unchanged`);
    });
  }
});

test("a non-Git World upgrades all supported predecessors without inventing facts", async (t) => {
  const root = await fixtureWorld(t);
  const invocation = Keiyaku.for({ cwd: root, environment: {} });
  const peers = [await legacyFixture(t, 31, root), await legacyFixture(t, 32, root, "32abcdef")];
  const value = await invocation.reconcile();
  assert.deepEqual(value, { kind: "world", upgradedHearts: 2 });
  assert.deepEqual(
    modelOutputSchemas.reconcile.parse(modelToolOutput("reconcile", { kind: "returned", value }, "accepted").structuredContent),
    value,
  );
  for (const { id, paths, facts } of peers) {
    assert.equal((await readTell(paths, "old"))?.state, "told");
    await withReadOnlyHeart(paths, (db) => assert.deepEqual(retainedFacts(db), facts));
    assert.equal((await invocation.status({ selector: id })).kind, "akuma");
  }
  assert.deepEqual(await Akumas.of(root).reconcile(), { kind: "world" });
});

test("World reconcile keeps both Contract and Heart progress beside per-Heart failures", async (t) => {
  const repository = repositoryWithMain();
  const root = await World.at(repository.path);
  const invocation = Keiyaku.for({ cwd: root, home: join(root, ".git", "isolated-home"), environment: {} });
  const contracts = Keis.of(await Repo.at(root));
  const { contractId } = accepted(await contracts.bind({ terms: document() }));
  const { id, paths } = await legacyFixture(t, 32, root);
  const unsupported = await legacyFixture(t, 30, root, "30abcdef");
  const corrupt = await allocateAkumaDirectory({ worldRoot: root, akumaName: "claude", draw: () => "31abcdef" });
  writeFileSync(corrupt.paths.heart, "not a database");
  const before = retainedBytes(unsupported.paths.heart);

  assert.deepEqual(await contracts.reconcile({}), { kind: "world" });
  assert.deepEqual(await invocation.reconcile({ selector: contractId }), { kind: "contract", contractId });
  await assert.rejects(readHeart(paths), HeartNeedsUpgradeError);
  await assert.rejects(invocation.reconcile({ selector: unsupported.id }), UnsupportedHistoricalHeartError);
  await assert.rejects(invocation.reconcile({ selector: corrupt.id }), /not a database/u);

  writeFileSync(join(root, ".keiyaku", "settings.json"), JSON.stringify({
    worktree: { create: [{ name: "retry witness", argv: [process.execPath, "-e", ""], timeoutMs: 10_000 }] },
  }));
  const report = await invocation.reconcile({ retryHooks: true });
  assert.equal(report.kind, "world");
  assert.equal(report.upgradedHearts, 1);
  assert.deepEqual(report.contracts?.flatMap((row) => row.effects?.map((effect) => effect.kind) ?? []), ["worktree-hooks"]);
  assert.equal(report.errors?.length, 2);
  assert.ok(report.errors?.some((error) => error.startsWith(unsupported.id) && error.includes("No converter")));
  assert.ok(report.errors?.some((error) => error.startsWith(corrupt.id) && error.includes("not a database")));
  assert.deepEqual(retainedBytes(unsupported.paths.heart), before);
  assert.equal(readFileSync(corrupt.paths.heart, "utf8"), "not a database");
  assert.equal((await invocation.status({ selector: id })).kind, "akuma");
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
  assert.equal(walSize(paths.heart), 0);
  const close = DatabaseSync.prototype.close;
  let writers = 0;
  const probe = t.mock.method(DatabaseSync.prototype, "close", function (this: DatabaseSync) {
    const files = this.prepare("PRAGMA database_list").all();
    if (files.some((file) => file.file === paths.heart)) {
      this.exec("SAVEPOINT writer_probe");
      try {
        this.exec("PRAGMA user_version = 0");
        writers++;
      } catch (error) {
        assert.match(String(error), /readonly/u);
      } finally {
        this.exec("ROLLBACK TO writer_probe; RELEASE writer_probe");
      }
    }
    return close.call(this);
  });
  const leash = t.mock.method(HeldAkumaLeash, "try", async () => { throw new Error("unexpected leash probe"); });
  try {
    assert.deepEqual(await invocation.reconcile({ selector: id }), { kind: "akuma", akumaId: id });
    const reader = createHeartReader(paths);
    await reader.read((db) => db.prepare("SELECT * FROM soul").get());
    try {
      assert.ok(existsSync(`${paths.heart}-wal`));
      assert.equal(walSize(paths.heart), 0);
      assert.deepEqual(await invocation.reconcile({ selector: id }), { kind: "akuma", akumaId: id });
    } finally {
      reader.clear();
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    assert.equal(writers, 0);
  } finally {
    probe.mock.restore();
    leash.mock.restore();
  }
});

test("unsupported Hearts remain byte-identical on explicit reconcile", async (t) => {
  for (const version of [29, 30] as const) {
    const { root, id, paths } = await legacyFixture(t, version);
    const before = retainedBytes(paths.heart);
    await assert.rejects(Keiyaku.for({ cwd: root, environment: {} }).reconcile({ selector: id }), UnsupportedHistoricalHeartError);
    assert.deepEqual(retainedBytes(paths.heart), before);
  }
});

test("current Heart stays physically read-only during observation", async (t) => {
  const value = await soulFixture("keiyaku-current-heart-");
  t.after(value.close);
  await withReadOnlyHeart(value.allocated.paths, (db) => {
    assert.throws(() => db.exec("CREATE TABLE forbidden (x INTEGER)"), /readonly/u);
  });
});
