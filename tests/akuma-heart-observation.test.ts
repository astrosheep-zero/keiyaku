import assert from "node:assert/strict";
import { copyFileSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { AkumaOwner, pendingTellReceipt } from "../src/akuma/akuma-owner.js";
import { countRunningAkuma } from "../src/akuma/akuma.js";
import { createLiveStatusReader, rosterListRow } from "../src/akuma/akuma-observe.js";
import { observeAdmittedTellAkuma } from "../src/akuma/akuma-selection-execution.js";
import { driveAkumaBody } from "../src/akuma/body.js";
import { BodySupervisor } from "../src/akuma/body-supervisor.js";
import {
  activitySlice, appendActivity, beginTurn, bindTellsToTurn, endTurn, finishBodyIfIdle, HeldAkumaLeash, readHeart, readTell,
  readTurn, recordTell, recordTellDeliveries,
} from "../src/akuma/heart/index.js";
import {
  classifyHeartSchema, createHeartReader, HeartAbsentError, HEART_SCHEMA, initializeHeart, LEASH_SCHEMA,
  UnsupportedHeartSchemaError, withHeartTransaction, withReadOnlyHeart,
} from "../src/akuma/heart/storage.js";
import { allocateAkumaDirectory, type AkumaPaths } from "../src/akuma/identity.js";
import { Akumas, Keis, Keiyaku, nuke, Repo, World } from "../src/index.js";
import type { WorldRoot } from "../src/world.js";
import { bornDirectAkuma, heartFixture } from "./support/akuma-fixtures.js";
import { answering } from "./support/akuma-tell.js";
import { runCli } from "./support/cli-fixtures.js";
import { accepted, document, repositoryWithMain } from "./support/library-verbs.js";
import { deferred, temporaryDirectory } from "./support/process.js";

const AT = "2026-10-01T00:00:00.000Z";
const input = { kind: "tell", id: "input", body: "hello", recordedAt: AT } as const;

async function bornIn(t: TestContext, prefix: string, akumaName = "worker") {
  const root = await World.at(temporaryDirectory(t, prefix));
  const value = await bornDirectAkuma({ root, akumaName, draw: "1234abcd", createdAt: AT });
  return { root, ...value };
}

async function unsupportedFixture(t: TestContext, version: number, world?: WorldRoot) {
  const root = world ?? await World.at(temporaryDirectory(t, "keiyaku-heart-format-"));
  const { id, paths } = await allocateAkumaDirectory({ worldRoot: root, akumaName: "claude", draw: () => "29abcdef" });
  const seed = join(root, "unsupported-wal-seed.db");
  using db = new DatabaseSync(seed);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
    CREATE TABLE akuma_schema (singleton INTEGER PRIMARY KEY, version INTEGER NOT NULL) STRICT;
    INSERT INTO akuma_schema VALUES (1, ${version});`);
  using leash = new DatabaseSync(paths.leash);
  leash.exec(LEASH_SCHEMA);
  for (const suffix of ["", "-wal", "-shm"]) copyFileSync(seed + suffix, paths.heart + suffix);
  return { id, paths, root, owner: new AkumaOwner(id, root) };
}

function retainedBytes(heart: string) {
  const wal = readFileSync(`${heart}-wal`);
  assert.ok(wal.length > 0, "fixture must retain a nonempty WAL");
  return { database: readFileSync(heart), wal };
}

function walSize(heart: string): number {
  return existsSync(`${heart}-wal`) ? statSync(`${heart}-wal`).size : 0;
}

function retainedFacts(db: DatabaseSync) {
  return Object.fromEntries(
    ["soul", "bodies", "turns", "tells", "tell_bindings", "tell_deliveries", "tell_terminal_receipts", "activity", "reports", "timeline", "sqlite_sequence"]
      .map((table) => [table, db.prepare(`SELECT * FROM ${table}`).all().map(({ launch_refused: _launch, image_refusal: _image, ...row }) => row)]),
  );
}

function mockLeashHeld(t: TestContext, paths: AkumaPaths, onHeld: () => Promise<void>) {
  const acquire = HeldAkumaLeash.try;
  let held = false;
  t.mock.method(HeldAkumaLeash, "try", async (selected: typeof paths, mode: "observe") => {
    if (held) await onHeld();
    const claim = await acquire(selected, mode);
    held = claim === null;
    return claim;
  });
}

test("Heart read admission executes once, never replays a missed snapshot, and the retained reader rejects replacement and absence", async (t) => {
  const fixture = await heartFixture("kei-reader-custody-");
  const { paths } = fixture.allocated;
  const reader = createHeartReader(paths);
  try {
    const blocker = new DatabaseSync(paths.heart);
    try {
      blocker.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE");
      const expected = blocker.prepare("SELECT version FROM akuma_schema").get();
      let calls = 0;
      const admitted = withReadOnlyHeart(paths, (db) => {
        calls++;
        return db.prepare("SELECT version FROM akuma_schema").get();
      });
      assert.equal(await Promise.race([admitted, delay(20, "waiting")]), "waiting");
      assert.equal(calls, 0);
      blocker.close();
      assert.deepEqual(await admitted, expected);
      assert.equal(calls, 1);
    } finally {
      if (blocker.isOpen) blocker.close();
    }

    const busy = Object.assign(new Error("post-admission busy"), { errcode: 5 });
    const exec = DatabaseSync.prototype.exec;
    let failCommit = false;
    let snapshots = 0;
    const injected = t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
      if (sql === "COMMIT" && failCommit) throw busy;
      return exec.call(this, sql);
    });
    const read = () => withReadOnlyHeart(paths, () => {
      snapshots++;
      if (!failCommit) throw busy;
    });
    await assert.rejects(read(), (error) => error === busy);
    assert.equal(snapshots, 1);
    failCommit = true;
    await assert.rejects(read(), (error) => error === busy);
    assert.equal(snapshots, 2);
    injected.mock.restore();
    assert.ok(await withReadOnlyHeart(paths, (db) => db.prepare("SELECT version FROM akuma_schema").get()));

    let first: DatabaseSync | undefined;
    await reader.read((db) => { first = db; });
    const writer = new DatabaseSync(paths.heart);
    try {
      writer.exec("CREATE TABLE reader_probe(value INTEGER); INSERT INTO reader_probe VALUES (1)");
      await reader.read((db) => {
        assert.equal(db, first);
        assert.equal(db.prepare("SELECT value FROM reader_probe").get()?.value, 1);
      });
      writer.exec("UPDATE reader_probe SET value=2");
      await reader.read((db) => assert.equal(db.prepare("SELECT value FROM reader_probe").get()?.value, 2));
      assert.equal(writer.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy, 0);
    } finally {
      writer.close();
    }
    const old = `${paths.heart}.old`;
    await rename(paths.heart, old);
    await rename(`${paths.heart}-wal`, `${old}-wal`).catch(() => {});
    await rename(`${paths.heart}-shm`, `${old}-shm`).catch(() => {});
    const replacement = new DatabaseSync(paths.heart);
    const source = new DatabaseSync(old, { readOnly: true });
    try {
      const version = source.prepare("SELECT version FROM akuma_schema").get()!.version;
      replacement.exec(
        `CREATE TABLE akuma_schema(singleton INTEGER PRIMARY KEY, version INTEGER); INSERT INTO akuma_schema VALUES(1, ${version})`,
      );
    } finally {
      source.close();
      replacement.close();
    }
    await reader.read((db) => assert.notEqual(db, first));
    assert.equal(first!.isOpen, false);
    await rm(paths.heart);
    await assert.rejects(reader.read(() => assert.fail("absent Heart must not be read")), HeartAbsentError);
  } finally {
    reader.clear();
    fixture.close();
  }
});

test("live Tell wakes on its exact outcome without a timer tick and retires its reader", { timeout: 5_000 }, async (context) => {
  const { root, id, paths, leash } = await bornIn(context, "kei-tell-reader-");
  const { sequence: bodySequence } = await leash.recordBody(paths, { leashTakenAt: AT });
  const { sequence: turnSequence } = await beginTurn(paths, { bodySequence, startedAt: AT });
  await recordTell(paths, { kind: "tell", id: "asked", body: "work", recordedAt: AT });
  await bindTellsToTurn(paths, { turnSequence, tellIds: ["asked"], boundAt: AT });
  const exact = `turn/${turnSequence}`;
  const detailFailure = new Error("frontier unavailable");
  const connections = new Set<DatabaseSync>();
  const notified: string[] = [];
  let refuseDetail = false;
  const prepare = DatabaseSync.prototype.prepare;
  context.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    if (sql.includes("FROM tells WHERE id = ?")) connections.add(this);
    if (refuseDetail && sql.includes("WITH selected(sequence)")) throw detailFailure;
    return prepare.call(this, sql);
  });
  const owner = new AkumaOwner(id, root, async (_id, identities) => {
    notified.push(...identities);
    if (notified.length === 1) await beginTurn(paths, { bodySequence, startedAt: AT });
  });
  try {
    const outcome = { kind: "failed", diagnostic: "test settlement" } as const;
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const result = await owner.tellOutcome("asked", {
      timeoutMs: 3000,
      signal: context.signal,
      observe: async ({ status }) => {
        assert.equal(status.turn ?? status.outcome?.turn, exact, "notification may run after the snapshot, not split it");
        if (status.turn !== undefined) await endTurn(paths, { turnSequence, outcome, completedAt: AT });
        else assert.deepEqual(status.outcome, { turn: exact, at: AT, state: "failed", reason: outcome.diagnostic });
      },
    });
    assert.equal(result.reason, "completed");
    assert.deepEqual(result.end?.outcome, outcome);
    assert.equal(result.end?.completedAt, AT);
    assert.equal(result.end?.turnSequence, turnSequence);
    assert.equal(connections.size, 1);
    assert.equal([...connections][0]!.isOpen, false);
    refuseDetail = true;
    assert.deepEqual((await owner.tellOutcome("asked")).end?.outcome, outcome);
    await assert.rejects(owner.tellOutcome("asked", { observe: () => assert.fail() }), detailFailure);
    assert.deepEqual(notified, [exact, exact, exact]);
  } finally {
    context.mock.timers.reset();
    leash.release();
  }
});

test("roster rereads under protection when the Body finishes after a held-leash read", async (t) => {
  const { id, paths, leash } = await bornIn(t, "kei-roster-finish-");
  const body = await leash.recordBody(paths, { leashTakenAt: AT });
  mockLeashHeld(t, paths, async () => {
    await finishBodyIfIdle(paths, { sequence: body.sequence, at: AT });
    leash.release();
  });
  t.after(() => leash.release());
  assert.equal((await rosterListRow(paths, id)).life, "asleep");
});

test("losing Heart and leash after observing Soul cannot turn a born coordinate into an unborn one", async (t) => {
  for (const operation of ["roster", "count"] as const) {
    await t.test(operation, async (t) => {
      const { root, id, paths, leash } = await bornIn(t, "kei-life-reclaimed-");
      t.after(() => leash.release());
      mockLeashHeld(t, paths, async () => {
        leash.release();
        await Promise.all([rm(paths.heart), rm(paths.leash)]);
      });
      if (operation === "roster") await assert.rejects(rosterListRow(paths, id), HeartAbsentError);
      else {
        await assert.rejects(countRunningAkuma(root), (error: unknown) =>
          error instanceof Error && error.message === "Cannot classify every recognized Akuma" &&
          error.cause instanceof HeartAbsentError);
      }
    });
  }
});

test("bounded Tell and Wait keep their exact terminal when the free-leash recheck hits expiry", async (t) => {
  const { root, id, paths, leash } = await bornIn(t, "kei-tell-expiry-recheck-");
  t.after(() => leash.release());
  const tellId = "before-expiry";
  const answer = "exact answer\n";
  const admitted = await recordTell(paths, { kind: "tell", id: tellId, body: "work", recordedAt: AT });
  assert.ok(admitted.kind === "recorded");
  const receipt = pendingTellReceipt(admitted.tell);
  const body = await leash.recordBody(paths, { leashTakenAt: AT });
  const turn = await beginTurn(paths, { bodySequence: body.sequence, startedAt: AT });
  await bindTellsToTurn(paths, { turnSequence: turn.sequence, tellIds: [tellId], boundAt: AT });
  await recordTellDeliveries(paths, [{ tellId, turnSequence: turn.sequence, route: "launch", fence: "exact", deliveredAt: AT }]);
  await endTurn(paths, {
    turnSequence: turn.sequence, completedAt: AT,
    outcome: { kind: "answered", answer, session: { sessionId: "exact" } },
  });
  assert.equal((await finishBodyIfIdle(paths, { sequence: body.sequence, at: AT })).kind, "finished");
  leash.release();

  let expired = false;
  let readsAfterExpiry = 0;
  const duration = 10_000;
  const now = performance.now.bind(performance);
  const prepare = DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, ...args: Parameters<typeof prepare>) {
    if (expired) readsAfterExpiry++;
    return prepare.apply(this, args);
  });
  t.mock.method(performance, "now", () => now() + (expired ? duration : 0));
  const acquire = HeldAkumaLeash.try;
  t.mock.method(HeldAkumaLeash, "try", async (selected: typeof paths, mode: "observe") => {
    const claim = await acquire(selected, mode);
    if (selected.heart === paths.heart) {
      assert.ok(claim, "read reaches the real free-leash recheck");
      expired = true;
    }
    return claim;
  });
  const { reason, end } = await observeAdmittedTellAkuma({
    path: root, id, receipt, boundStartedAt: performance.now(), timeoutMs: duration,
  });
  assert.ok(expired);
  assert.equal(readsAfterExpiry, 0);
  assert.equal(end?.turnSequence, turn.sequence);
  assert.equal(reason, "completed");
  assert.equal(end?.completedAt, AT);
  assert.equal(end?.outcome.kind === "answered" && end.outcome.answer, answer);
  expired = false;
  const reader = createLiveStatusReader(paths, id);
  t.after(() => reader.clear());
  let witnessed: number | undefined;
  await assert.rejects(reader.wait({ reportAfter: undefined, includeTail: false, includeTiming: false }, undefined,
    () => { if (expired) throw new Error("wait expired"); },
    ({ outcome }) => { witnessed = outcome?.turnSequence; }), /wait expired/);
  assert.equal(witnessed, turn.sequence);
  assert.equal(readsAfterExpiry, 0);
});

test("observed Tell preserves the launch gap, then returns an explicit failed wake without waiting forever", async (context) => {
  const { root, id, paths, leash } = await bornIn(context, "kei-tell-wake-failed-");
  const admitted = await recordTell(paths, { kind: "tell", id: "asked", body: "work", recordedAt: AT });
  leash.release();
  assert.ok(admitted.kind === "recorded");
  const receipt = pendingTellReceipt(admitted.tell);
  const { promise: wake, resolve } = deferred<typeof receipt>();
  let rounds = 0;
  const result = await observeAdmittedTellAkuma({
    path: root, id, receipt, wake,
    signal: AbortSignal.timeout(2000),
    onObserve: {
      observe: () => {
        if (++rounds === 2) resolve({ ...receipt, wake: { kind: "failed", diagnostic: "spawn failed" } });
      },
    },
  });
  assert.ok(rounds >= 3);
  assert.equal(result.reason, "completed");
  assert.equal(result.end, undefined);
  assert.deepEqual(result.receipt.wake, { kind: "failed", diagnostic: "spawn failed" });
  assert.equal((await readTell(paths, "asked"))?.state, "pending");
});

test("unchanged Body observations do not wake the Turn, but a new Tell does", async (context) => {
  const { paths, leash } = await bornIn(context, "kei-control-changes-");
  const body = await leash.recordBody(paths, { leashTakenAt: AT });
  const supervisor = await BodySupervisor.open(paths, body.sequence, leash);
  try {
    const previous = supervisor.current();
    let woke = false;
    const next = supervisor.next(previous).then((snapshot) => {
      woke = true;
      return snapshot;
    });
    await supervisor.refresh();
    await supervisor.refresh();
    assert.equal(supervisor.current(), previous);
    assert.equal(woke, false);
    await recordTell(paths, { kind: "tell", id: "new-tell", body: "work", recordedAt: AT });
    await supervisor.refresh();
    assert.equal((await next).pending[0]?.id, "new-tell");
  } finally {
    await supervisor.close();
    leash.release();
  }
});

test("unrecognized Hearts refuse reads, writes, wait and reconcile without changing bytes, and reset requires the exclusive leash", async (t) => {
  for (const version of [29, 30, 31, 32, 35]) {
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
      if (version === 32) {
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
      }
    });
  }
});

// All retained fact tables are identical between v33 and v34 except for the new image table.
function fixtureAsV33(paths: AkumaPaths) {
  using db = new DatabaseSync(paths.heart);
  db.exec(`BEGIN IMMEDIATE;
    DROP TABLE tell_images;
    ALTER TABLE turns DROP COLUMN launch_refused;
    ALTER TABLE tell_terminal_receipts DROP COLUMN image_refusal;
    DROP TABLE akuma_schema;
    CREATE TABLE akuma_schema (singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      version INTEGER NOT NULL CHECK (version = 33)) STRICT;
    INSERT INTO akuma_schema VALUES (1, 33);
    COMMIT;`);
}

test("explicit reconciliation upgrades an idle v33 Heart in place without changing retained facts", async (t) => {
  const root = await World.at(temporaryDirectory(t, "keiyaku-heart-format-"));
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
    const activitySequence = await appendActivity(paths, { turnSequence: turn.sequence, event: { type: "note", text: "old activity" }, at: AT });
    const outcome = { kind: "answered", answer: "old answer", historyId: "old-fork", session: { sessionId: "native" } } as const;
    const end = await endTurn(paths, { turnSequence: turn.sequence, completedAt: AT, outcome });
    assert.deepEqual(await finishBodyIfIdle(paths, { sequence: body.sequence, at: AT }), { kind: "finished" });
    const recorded = await recordTell(paths, input);
    assert.ok(recorded.kind === "recorded");
    const before = await withReadOnlyHeart(paths, retainedFacts);
    const inode = statSync(paths.heart).ino;
    fixtureAsV33(paths);
    const api = Akumas.of(root);
    await assert.rejects(api.akuma(id).status(), UnsupportedHeartSchemaError);
    await assert.rejects(api.akuma(id).tell("new input"), UnsupportedHeartSchemaError);
    {
      using db = new DatabaseSync(paths.heart, { readOnly: true });
      assert.equal(db.prepare("SELECT version FROM akuma_schema").get()?.version, 33);
      assert.deepEqual(retainedFacts(db), before);
    }
    leash.release();
    assert.deepEqual(await api.reconcile({ akuma: id }), { kind: "akuma", akumaId: id, upgraded: true });
    assert.deepEqual(await api.reconcile({ akuma: id }), { kind: "akuma", akumaId: id, upgraded: false });
    assert.equal(statSync(paths.heart).ino, inode);
    assert.deepEqual(await withReadOnlyHeart(paths, retainedFacts), before);
    assert.deepEqual((await activitySlice(paths)).rows.map(({ kind, sequence }) => [kind, sequence]), [
      ["turn-start", turn.sequence], ["activity", activitySequence], ["turn-end", end.sequence], ["tell", recorded.tell.sequence],
    ]);
    assert.deepEqual((await readTurn(paths, turn.sequence))?.end?.outcome, outcome);
    await withHeartTransaction(paths, (db) => {
      assert.equal(db.prepare("SELECT version FROM akuma_schema").get()?.version, 34);
      assert.throws(() => db.exec("UPDATE akuma_schema SET version = 33"), /CHECK constraint/u);
      assert.deepEqual(db.prepare("SELECT * FROM tell_images").all(), []);
      assert.equal(db.prepare("SELECT body FROM calls WHERE sequence = ?").get(call)?.body, "old prompt");
      assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    });
    assert.equal((await recordTell(paths, { ...input, id: "after-upgrade" })).kind, "recorded");
  } finally {
    leash.release();
  }
});

test("a running v33 Heart refuses an upgrade under the Body's leash", async (t) => {
  const { root, id, paths, leash } = await bornIn(t, "keiyaku-reconcile-busy-");
  try {
    await leash.recordBody(paths, { leashTakenAt: AT });
    fixtureAsV33(paths);
    const api = Akumas.of(root);
    await assert.rejects(api.reconcile({ akuma: id }), /upgrade.*execution custody is busy/u);
    using db = new DatabaseSync(paths.heart, { readOnly: true });
    assert.equal(db.prepare("SELECT version FROM akuma_schema").get()?.version, 33);
    assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'tell_images'").get(), undefined);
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
  const upgradable = await bornDirectAkuma({ root, akumaName: "claude", draw: "33abcdef", createdAt: AT });
  upgradable.leash.release();
  fixtureAsV33(upgradable.paths);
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
  assert.equal(report.upgradedHearts, 1);
  assert.deepEqual(await invocation.reconcile({ selector: upgradable.id }), { kind: "akuma", akumaId: upgradable.id });
  assert.deepEqual(report.contracts?.flatMap((row) => row.effects?.map((effect) => effect.kind) ?? []), ["worktree-hooks"]);
  assert.equal(report.errors?.length, 2);
  assert.ok(report.errors?.some((error) => error.startsWith(unsupported.id) && error.includes("found 31:")));
  assert.ok(report.errors?.some((error) => error.startsWith(corrupt.id) && error.includes("not a database")));
  assert.deepEqual(retainedBytes(unsupported.paths.heart), before);
  assert.equal(readFileSync(corrupt.paths.heart, "utf8"), "not a database");
});

test("Body completion checkpoints with and without an idle external reader", async (t) => {
  for (const external of [false, true]) {
    await t.test(external ? "reader retained" : "no reader", async (t) => {
      const { root, paths, leash } = await bornIn(t, "keiyaku-checkpoint-", "claude");
      leash.release();
      await recordTell(paths, input);
      const reader = external ? createHeartReader(paths) : undefined;
      await reader?.read((db) => db.prepare("SELECT * FROM soul").get());
      try {
        await driveAkumaBody({ paths }, answering("done"), { world: root, now: () => AT });
        assert.equal(walSize(paths.heart), 0);
        assert.equal(existsSync(`${paths.heart}-wal`), external);
        assert.equal((await readTell(paths, "input"))?.state, "told");
      } finally {
        reader?.clear();
      }
    });
  }
});

test("current Heart reconcile checkpoints only orphaned WAL under free custody", async (t) => {
  const { root, id, paths, leash } = await bornIn(t, "keiyaku-reconcile-", "claude");
  leash.release();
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
  assert.equal(locked.stdout.trimEnd(), `\u2713 reconciled  ${id}\n  unchanged`);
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

test("clean current reconcile opens no Heart writer or leash and observation stays physically read-only", async (t) => {
  const { root, id, paths, leash } = await bornIn(t, "keiyaku-clean-reconcile-", "claude");
  leash.release();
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
    await withReadOnlyHeart(paths, (db) => {
      assert.throws(() => db.exec("CREATE TABLE forbidden (x INTEGER)"), /readonly/u);
    });
  } finally {
    reader.clear();
  }
});
