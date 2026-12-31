import assert from "node:assert/strict";
import { copyFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { AkumaOwner } from "../src/akuma/akuma-owner.js";
import { activitySlice, readHeart, readTell, readTurn, recordTellReceipt } from "../src/akuma/heart/index.js";
import { HeartNeedsUpgradeError, LEASH_SCHEMA } from "../src/akuma/heart/schema.js";
import { encodeSoulRow } from "../src/akuma/heart/soul.js";
import { withReadOnlyHeart } from "../src/akuma/heart/storage.js";
import { allocateAkumaDirectory } from "../src/akuma/identity.js";
import { soulFixture } from "./support/akuma-fixtures.js";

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

async function legacyFixture(t: TestContext, version: Version) {
  const { root, soul, close } = await soulFixture("keiyaku-heart-upgrade-");
  t.after(close);
  const { id, paths } = await allocateAkumaDirectory({ worldRoot: root, akumaName: "claude", draw: () => "29abcdef" });
  const seed = join(root, "wal-seed.db");
  using db = new DatabaseSync(seed);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; BEGIN IMMEDIATE");
  db.exec(legacySchema(version));
  db.prepare("INSERT INTO soul VALUES (1, ?)").run(...encodeSoulRow({ ...soul, id }));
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
  db.prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = 'timeline'").run(HIGH_WATER);
  db.exec("COMMIT");
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  using leash = new DatabaseSync(paths.leash);
  leash.exec(LEASH_SCHEMA);
  // Leave the old WAL behind with no live connection to prevent a checkpoint.
  for (const suffix of ["", "-wal", "-shm"]) copyFileSync(seed + suffix, paths.heart + suffix);
  return { paths, owner: new AkumaOwner(id, root) };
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
        ["turn-start", 1], ["call", 2], ["tell", 3], ["turn-end", 4], ["tell", HIGH_WATER + 1],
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

test("current Heart stays physically read-only during observation", async (t) => {
  const value = await soulFixture("keiyaku-current-heart-");
  t.after(value.close);
  await withReadOnlyHeart(value.allocated.paths, (db) => {
    assert.throws(() => db.exec("CREATE TABLE forbidden (x INTEGER)"), /readonly/u);
  });
});
