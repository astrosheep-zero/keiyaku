import { allocatedHeart, bornBody, bornLineageAkuma, recordTell } from "./support/akuma-fixtures.js";
import assert from "node:assert/strict";
import fs, {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { beginTurn, endTurn, finishBodyIfIdle, HeldAkumaLeash, readHeart, recordTellDeliveries } from "../src/akuma/heart/index.js";
import { reconcileHeartStorage } from "../src/akuma/heart/storage.js";
import { akumaRunRoot, type AllocatedAkuma } from "../src/akuma/identity.js";
import { readRetentionCandidate, retireInactiveAkuma } from "../src/akuma/retention.js";
import { moveAlias, readAliases, tryAcquireAliasCustody } from "../src/alias/index.js";
import { contractId } from "../src/core/facts/types.js";
import { publishDispatch } from "../src/dispatch/index.js";
import { repositoryAt } from "../src/git/repository.js";
import { parseAkumaAlias } from "../src/identity/selector.js";
import { withPrivateStatePublicationSeat } from "../src/git/private-state-seat.js";
import { AkumaHost, Akumas } from "../src/index.js";
import { sweepInactiveAkumas } from "../src/library/akuma-retention.js";
import { World, type WorldRoot } from "../src/world.js";
import { makeGitRepository } from "./support/git.js";
import { accepted, bind, present } from "./support/library-verbs.js";
import { deferred, temporaryDirectory } from "./support/process.js";
import { isolateUserHome } from "./support/user-home.js";

// Retention fixtures own their user Settings, independent of the invoking host's observers.
isolateUserHome();

const DAY_MS = 24 * 60 * 60 * 1_000;
const OLD = "2020-01-01T00:00:00.000Z";

function worldAt(context: TestContext, prefix: string): Promise<WorldRoot> {
  return World.at(temporaryDirectory(context, prefix));
}

/** Age the durable custody metadata so the cheap prefilter can see an old Heart. */
function ageAkuma(allocated: AllocatedAkuma, at: string): void {
  const date = new Date(at);
  for (const path of [allocated.paths.heart, `${allocated.paths.heart}-wal`]) {
    if (existsSync(path)) utimesSync(path, date, date);
  }
}

/** A durable old life with a settled Body; retention judges age and associations, not Turn prose. */
async function oldAkuma(world: WorldRoot, suffix: string, at = OLD): Promise<AllocatedAkuma> {
  const allocated = await bornLineageAkuma({
    root: world,
    akumaName: "claude",
    draw: suffix,
    createdAt: at,
  });
  // The first Heart open materializes its WAL; age both files the prefilter reads.
  await readHeart(allocated.paths);
  ageAkuma(allocated, at);
  return allocated;
}

async function runningAkuma(world: WorldRoot, suffix: string) {
  const result = await bornBody(world, suffix, OLD);
  ageAkuma(result.allocated, OLD);
  return result;
}

test("birth can trigger retirement, with its signal emitted after custody removal", async (t) => {
  const world = await worldAt(t, "keiyaku-retention-retired-");
  const old = await oldAkuma(world, "a0000001");
  const recent = await oldAkuma(world, "a0000002", new Date().toISOString());
  const trace = join(world, "retired.json");
  const defs = join(world, ".keiyaku", "akumas");
  mkdirSync(defs, { recursive: true });
  writeFileSync(join(defs, "worker.md"), "---\nprovider: claude\n---\n");
  writeFileSync(join(world, ".keiyaku", "settings.json"), JSON.stringify({
    plugins: { fixture: { package: "./retirement.mjs" } },
  }));
  writeFileSync(join(world, "retirement.mjs"), `
    import { existsSync, writeFileSync } from "node:fs";
    export default {
      manifest: { id: "fixture", apiVersion: 1 },
      activate() {
        return { signals: { "akuma.retired": ({ akumaId }) => writeFileSync(
          ${JSON.stringify(trace)}, JSON.stringify({ akumaId, exists: existsSync(${JSON.stringify(old.paths.directory)}) })
        ) } };
      }
    };
  `);
  const host = AkumaHost.inProcess();
  const api = Akumas.of(world, host);
  try {
    assert.ok((await api.list({ selection: "all" })).rows?.some(row => row.id === old.id));
    await api.wait({ akuma: [old.id] });
    assert.ok(existsSync(old.paths.heart));
    assert.equal(existsSync(trace), false);
    assert.equal((await api.spawn({ akumaName: "worker" })).kind, "spawned");
    assert.deepEqual(JSON.parse(readFileSync(trace, "utf8")), { akumaId: old.id, exists: false });
    assert.ok(existsSync(recent.paths.heart));
    assert.deepEqual(await sweepInactiveAkumas(world), []);
  } finally {
    await host.close();
  }
});

test("reconcile preserves Heart timestamps through both a WAL checkpoint and a schema upgrade", async (t) => {
  const world = await worldAt(t, "keiyaku-retention-maintenance-");
  const { paths } = await oldAkuma(world, "a0000003");
  using db = new DatabaseSync(paths.heart);
  db.exec("PRAGMA wal_autocheckpoint=0; CREATE TABLE pending_checkpoint (value INTEGER) STRICT;");
  const wal = `${paths.heart}-wal`;
  const atime = new Date("2020-01-02T00:00:00.000Z");
  const mtime = new Date(OLD);
  const checkMaintenance = async (upgrade: boolean) => {
    assert.ok(statSync(wal).size > 0, "fixture must have pending WAL frames");
    utimesSync(paths.heart, atime, mtime);
    assert.equal(await reconcileHeartStorage(paths), upgrade);
    const after = statSync(paths.heart);
    assert.equal(after.atimeMs, atime.getTime());
    assert.equal(after.mtimeMs, mtime.getTime());
    assert.equal(statSync(wal).size, 0);
  };
  await checkMaintenance(false);
  db.exec(`BEGIN;
    DROP TABLE tell_images;
    ALTER TABLE turns DROP COLUMN launch_refused;
    ALTER TABLE tell_terminal_receipts DROP COLUMN image_refusal;
    DROP TABLE akuma_schema;
    CREATE TABLE akuma_schema (singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      version INTEGER NOT NULL CHECK (version = 33)) STRICT;
    INSERT INTO akuma_schema VALUES (1, 33);
    COMMIT;`);
  await checkMaintenance(true);
  assert.equal(db.prepare("SELECT version FROM akuma_schema").get()?.version, 34);
});

test("World reconciliation retires durably old Hearts even with fresh filesystem timestamps", async (t) => {
  const world = await worldAt(t, "keiyaku-retention-reconcile-");
  const old = await oldAkuma(world, "a0000004");
  const recent = await oldAkuma(world, "a0000005", new Date().toISOString());
  const pending = await oldAkuma(world, "a0000006");
  await recordTell(pending.paths, { id: "pending-tell", body: "keep input", recordedAt: OLD });
  const busy = await oldAkuma(world, "a0000007");
  const busySeat = await HeldAkumaLeash.try(busy.paths);
  assert.ok(busySeat);
  try {
    const { allocated: running, holder } = await runningAkuma(world, "a0000008");
    try {
      ageAkuma(old, new Date().toISOString());
      assert.deepEqual(await sweepInactiveAkumas(world), [], "ordinary retention skips fresh metadata");
      const api = Akumas.of(world);
      assert.equal((await api.reconcile({ akuma: old.id })).upgraded, false);
      assert.ok(existsSync(old.paths.heart), "addressed reconciliation does not sweep");
      assert.deepEqual(await api.reconcile(), { kind: "world" });
      assert.equal(existsSync(old.paths.directory), false);
      for (const kept of [recent, pending, running, busy]) assert.ok(existsSync(kept.paths.heart), kept.id);
    } finally {
      holder.release();
    }
  } finally {
    busySeat.release();
  }
});

test("a sweep keeps cutoff, protected and unknown custody while retiring eligible lives", async (context) => {
  const world = await worldAt(context, "keiyaku-retention-sweep-");
  const now = Date.parse("2030-01-01T00:00:00.000Z");
  const exact = await oldAkuma(world, "b0000001", new Date(now - 15 * DAY_MS).toISOString());
  const older = await oldAkuma(world, "b0000002", new Date(now - 15 * DAY_MS - 1).toISOString());
  // Both metadata bounds pass the cheap prefilter; only semantic Heart age decides.
  ageAkuma(exact, OLD);
  ageAkuma(older, OLD);
  const { allocated: running, holder } = await runningAkuma(world, "c0000001");
  try {
    const aliased = await oldAkuma(world, "c0000002");
    const pending = await oldAkuma(world, "c0000003");
    const keptAlias = parseAkumaAlias("@kept");
    await moveAlias({ world, alias: keptAlias, akumaId: exact.id });
    for (const name of ["@old", "@also-old"]) {
      await moveAlias({ world, alias: parseAkumaAlias(name), akumaId: aliased.id });
    }
    await recordTell(pending.paths, { id: "pending-tell", body: "still recoverable", recordedAt: OLD });
    ageAkuma(pending, OLD);

    const unborn = await allocatedHeart(world, "claude", "f0000001");
    ageAkuma(unborn, OLD);
    const stillborn = await allocatedHeart(world, "claude", "f0000002");
    const leash = (await HeldAkumaLeash.try(stillborn.paths))!;
    try {
      await leash.sealIfUnborn(stillborn.paths, { evidence: "fixture stillborn", at: OLD });
    } finally {
      leash.release();
    }
    ageAkuma(stillborn, OLD);
    const foreign = await oldAkuma(world, "f0000003");
    writeFileSync(join(foreign.paths.directory, "foreign.bin"), "keep me\n");
    const noncanonical = join(akumaRunRoot(world), "Bad_Name-12345678");
    mkdirSync(noncanonical);

    const custody = await tryAcquireAliasCustody(world);
    assert.ok(custody);
    try {
      assert.deepEqual(await sweepInactiveAkumas(world, { now }), []);
      assert.ok(existsSync(aliased.paths.heart));
      assert.equal((await readAliases(world)).filter(({ akumaId }) => akumaId === aliased.id).length, 2);
    } finally {
      custody.release();
    }
    assert.deepEqual([...(await sweepInactiveAkumas(world, { now }))].sort(), [older.id, aliased.id, foreign.id].sort());
    assert.equal(existsSync(aliased.paths.directory), false);
    assert.deepEqual(await readAliases(world), [{ alias: keptAlias, akumaId: exact.id }]);
    for (const kept of [exact, running, pending]) assert.equal(existsSync(kept.paths.heart), true);
    assert.equal(existsSync(unborn.paths.heart), true);
    assert.equal(existsSync(stillborn.paths.leash), true);
    assert.equal(existsSync(join(foreign.paths.directory, "foreign.bin")), true);
    assert.equal(existsSync(foreign.paths.heart), false);
    assert.equal(existsSync(noncanonical), true);
  } finally {
    holder.release();
  }
});

test("a failed Alias replacement keeps custody available for the next sweep", async (t) => {
  const world = await worldAt(t, "keiyaku-retention-alias-retry-");
  const { id, paths } = await oldAkuma(world, "c0000004");
  const alias = parseAkumaAlias("@old");
  await moveAlias({ world, alias, akumaId: id });

  const authority = join(world, ".keiyaku", "akuma", "alias.json");
  const rename = fs.renameSync;
  const replacement = t.mock.method(fs, "renameSync", (...args: Parameters<typeof rename>) => {
    if (args[1] === authority) throw Object.assign(new Error("Alias replacement denied"), { code: "EACCES" });
    rename(...args);
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(await sweepInactiveAkumas(world), []);
    assert.equal(replacement.mock.callCount(), 1);
    assert.ok(existsSync(paths.heart));
    assert.ok(existsSync(paths.leash));
    assert.deepEqual(await readAliases(world), [{ alias, akumaId: id }]);
  } finally {
    replacement.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(await sweepInactiveAkumas(world), [id]);
  assert.equal(existsSync(paths.directory), false);
  assert.deepEqual(await readAliases(world), []);
});

test("Dispatch retention requires a terminal Contract and the publication seat", async (t) => {
  const raw = makeGitRepository();
  t.after(() => rmSync(raw.path, { recursive: true, force: true }));
  raw.run(["commit", "--allow-empty", "--quiet", "-m", "initial"]);
  const world = await World.at(raw.path);
  const repository = await repositoryAt(raw.path);
  const associated = await oldAkuma(world, "d0000001");
  const missing = await oldAkuma(world, "d0000004");
  const contract = await bind(raw);
  const contractIdForBirth = present(await contract.state()).id;
  assert.equal((await publishDispatch({ repository, akumaId: associated.id, contractId: contractIdForBirth })).kind, "dispatched");
  assert.equal((await publishDispatch({ repository, akumaId: missing.id, contractId: contractId("kei/never-bound") })).kind, "dispatched");
  assert.deepEqual(await sweepInactiveAkumas(world), []);
  accepted(await contract.abandon());

  const held = deferred<void>();
  const acquired = deferred<void>();
  const holder = withPrivateStatePublicationSeat(repository, async () => {
    acquired.resolve();
    await held.promise;
  });
  await acquired.promise;
  try {
    assert.deepEqual(await sweepInactiveAkumas(world), []);
    assert.ok(existsSync(associated.paths.heart));
  } finally {
    held.resolve();
    await holder;
  }
  assert.deepEqual(await sweepInactiveAkumas(world), [associated.id]);
  assert.equal(existsSync(associated.paths.directory), false);
  assert.ok(existsSync(missing.paths.heart));
});

test("a pending Tell observed by the final read prevents removal", async (context) => {
  const world = await worldAt(context, "keiyaku-retention-late-tell-");
  const now = Date.parse("2030-01-01T00:00:00.000Z");
  const allocated = await oldAkuma(world, "e0000004", new Date(now - 20 * DAY_MS).toISOString());
  const candidate = await readRetentionCandidate({ id: allocated.id, paths: allocated.paths }, now);
  assert.ok(candidate !== null);

  const receipt = await retireInactiveAkuma({
    entry: candidate,
    now,
    retireUnderCustody: async (retire) => {
      assert.equal(
        (await recordTell(allocated.paths, { id: "late-tell", body: "late", recordedAt: OLD })).kind,
        "recorded",
      );
      assert.equal(await retire(async () => assert.fail("a refused retirement cannot clear aliases")), false);
      return "retained";
    },
  });
  assert.equal(receipt, "retained");
  assert.equal(existsSync(allocated.paths.heart), true);
});

test("settled input protects retirement age without becoming roster activity", async (context) => {
  const world = await worldAt(context, "keiyaku-retention-settled-input-");
  const now = Date.parse("2030-01-01T00:00:00.000Z");
  const { allocated: entry, holder, body } = await runningAkuma(world, "e0000005");
  const { paths, id } = entry;
  let turn;
  try {
    turn = await beginTurn(paths, { bodySequence: body.sequence, startedAt: OLD });
    await endTurn(paths, { turnSequence: turn.sequence, completedAt: OLD, outcome: { kind: "canceled" } });
    assert.equal((await finishBodyIfIdle(paths, { sequence: body.sequence, at: OLD })).kind, "finished");
  } finally {
    holder.release();
  }
  assert.ok(await readRetentionCandidate(entry, now));

  const receipt = await retireInactiveAkuma({
    entry, now,
    retireUnderCustody: async (retire) => {
      const at = new Date(now).toISOString();
      const input = await recordTell(paths, { id: "settled", body: "late input", recordedAt: at });
      assert.ok(input.kind === "recorded");
      await recordTellDeliveries(paths, [{
        tellId: input.tell.id, route: "launch", turnSequence: turn.sequence, fence: "launch", deliveredAt: at,
      }]);
      assert.deepEqual((await readHeart(paths)).pending, []);
      return await retire() ? "retired" : "retained";
    },
  });
  assert.equal(receipt, "retained", "the final age check still considers input");
  assert.equal(await readRetentionCandidate(entry, now), null, "candidate selection uses the same retirement age");
  const row = (await Akumas.of(world).list({ selection: "settled" })).rows?.find(row => row.id === id);
  assert.ok(row);
  assert.equal(row.lastActivityAt, undefined);
  assert.equal(row.lifeAt, OLD);
});
