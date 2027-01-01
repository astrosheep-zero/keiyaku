import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { observeAkumaBoard } from "../src/akuma/akuma.js";
import type { AkumaCaller } from "../src/akuma/caller.js";
import { appendActivity, beginTurn, HeldAkumaLeash, readSoul, readTell, recordTell } from "../src/akuma/heart/index.js";
import { withHeartTransaction } from "../src/akuma/heart/storage.js";
import { parseAkumaId, pathsForAkumaId } from "../src/akuma/identity.js";
import { createProviderAttempt } from "../src/akuma/provider.js";
import { claudeProvider } from "../src/akuma/providers/claude/index.js";
import { attributionDbPath, readOrigin } from "../src/attribution/index.js";
import { moveAlias } from "../src/alias/index.js";
import { parseAkumaAlias } from "../src/identity/selector.js";
import { Akumas, Keiyaku, KeiyakuError, World, type TellImageInput, type TellImageMimeType, type WorldRoot } from "../src/index.js";
import { akumasWithLauncher } from "../src/library/akumas.js";
import { allocatedHeart, bornBody, bornDirectAkuma, bornLineageAkuma, claudeBodyLaunch, driveWithTell, seedLegacySchema } from "./support/akuma-fixtures.js";
import { answering, bornWorld, fixtureHost } from "./support/akuma-tell.js";
import { cleanupSpawnCapableFixtureForTest, installAkumaBodyPidReceipt, temporaryDirectory } from "./support/process.js";
import { isolateUserHome } from "./support/user-home.js";

isolateUserHome();

const AT = "2026-08-08T00:00:00.000Z";
const adapter = answering("public answer");

async function answerChild(world: WorldRoot, allocated: Awaited<ReturnType<typeof allocatedHeart>>) {
  await driveWithTell(
    claudeBodyLaunch(allocated, world, {}, { description: "Fixture Akuma", bare: true }),
    "work",
    adapter,
    { now: () => AT },
  );
  const answer = await Akumas.of(world).akuma(allocated.id).history({ id: "answer" });
  assert.ok(answer.kind === "akuma-answer");
  return answer;
}

test("SDK and invocation forks attribute the invoking caller separately from lineage and emit birth", async (t) => {
  const world = await World.at(temporaryDirectory(t, "keiyaku-fork-caller-"));
  const source = await allocatedHeart(world, "claude", "f0a10001");
  const output = join(world, "birth.json");
  const aliasOutput = join(world, "alias.json");
  await moveAlias({ world, alias: parseAkumaAlias("@fork"), akumaId: source.id });
  writeFileSync(join(world, "birth.mjs"), `
    import { writeFileSync } from "node:fs";
    export default {
      manifest: { id: "birth", apiVersion: 1 },
      activate() {
        return { signals: {
          "akuma.born": signal => writeFileSync(${JSON.stringify(output)}, JSON.stringify(signal)),
          "akuma.alias-moved": signal => {
            writeFileSync(${JSON.stringify(aliasOutput)}, JSON.stringify(signal));
            throw new Error("alias observer failed");
          },
        } };
      }
    };
  `);
  writeFileSync(join(world, ".keiyaku", "settings.json"), JSON.stringify({
    plugins: { birth: { package: "./birth.mjs" } },
  }));
  const { turn } = await answerChild(world, source);
  t.mock.method(claudeProvider as Required<typeof claudeProvider>, "fork", () =>
    createProviderAttempt(undefined, async () => ({ session: { sessionId: "native-fork" } })),
  );
  const { spawn, bodies } = fixtureHost(t, adapter, AT);
  const diagnostics: string[] = [];
  const api = akumasWithLauncher(world, spawn, { reportDiagnostic: message => diagnostics.push(message) });
  const caller = { kind: "akuma", world, akumaId: parseAkumaId("aku/delegator/1234abcd").id } as const;
  const forked = await api.fork({ akuma: source.id, at: turn, caller, initiator: "Invoker", bare: false, alias: "@fork" });
  assert.ok(forked.kind === "forked");
  await Promise.all(bodies);
  const child = await readSoul(pathsForAkumaId(world, forked.childAkumaId));
  const origin = { kind: "fork", parent: source.id, at: turn };
  assert.deepEqual(child?.origin, origin);
  assert.deepEqual((await readOrigin(world, forked.childAkumaId))?.caller, caller);
  assert.deepEqual((await api.akuma(forked.childAkumaId).status()).birth.caller, caller);
  assert.equal(child?.bare, true, "a fork cannot undo the source's opt-out");
  assert.deepEqual(JSON.parse(readFileSync(output, "utf8")), {
    kind: "akuma.born", akumaId: forked.childAkumaId, bodySequence: 1, origin, caller, initiator: "Invoker",
  });
  assert.deepEqual(JSON.parse(readFileSync(aliasOutput, "utf8")), {
    kind: "akuma.alias-moved", alias: "@fork", akumaId: forked.childAkumaId, previousAkumaId: source.id,
  });
  assert.deepEqual(await api.aliases({ akumaIds: [source.id, forked.childAkumaId] }), [
    { alias: "@fork", akumaId: forked.childAkumaId },
  ]);
  assert.ok(diagnostics.some(message => message.includes("alias observer failed")));

  const pidReceiptPath = join(world, "body-pids");
  const restore = installAkumaBodyPidReceipt(pidReceiptPath);
  let operationFailed = true;
  try {
    const facet = Keiyaku.for({ cwd: world, home: world, environment: {
      PI_SESSION_ID: "forker", KEIYAKU_CALLER_PROVIDER: "pi", KEIYAKU_CALLER_MODEL: "caller-model", KEIYAKU_CALLER_EFFORT: "low",
    } });
    const fork = await facet.fork({ selector: source.id, at: turn });
    assert.ok(fork.kind === "forked", JSON.stringify(fork));
    const attributed = await readOrigin(world, fork.childAkumaId);
    assert.ok(attributed);
    const { sequence: _sequence, at: _at, ...row } = attributed;
    assert.deepEqual(row, {
      entityId: fork.childAkumaId, action: "fork", caller: { kind: "external", integration: "pi", id: "forker" },
      provider: "pi", model: "caller-model", effort: "low",
    });
    const status = await Akumas.of(world).akuma(fork.childAkumaId).status();
    assert.equal(status.provider, "claude");
    assert.deepEqual(status.birth.origin, origin);
    operationFailed = false;
  } finally {
    try {
      await cleanupSpawnCapableFixtureForTest(t, { fixturePath: world, pidReceiptPath, timeoutMs: 30_000, operationFailed });
    } finally {
      restore();
    }
  }
});

test("the roster stays compact while status, wait and exact history agree on the outcome", async (t) => {
  const world = await World.at(temporaryDirectory(t, "keiyaku-akuma-public-"));
  const api = Akumas.of(world);
  assert.equal((await api.list()).rows, undefined);
  const allocated = await allocatedHeart(world, "claude", "1234abcd");
  const { id, paths } = allocated;
  await moveAlias({ world, alias: parseAkumaAlias("@early"), akumaId: id });
  assert.deepEqual((await api.list({ akumaName: "claude" })).rows, [{ id, life: "unborn", aliases: ["@early"] }]);
  assert.equal((await api.list({ akumaName: "reviewer" })).rows, undefined);
  await assert.rejects(api.list({ akumaName: "not/a-name" }), /Akuma name/u);

  const { turn, at, answer } = await answerChild(world, allocated);
  const handle = api.akuma(id);
  const outcome = { turn, at, answer, state: "done" };
  const row = (await api.list()).rows?.[0];
  assert.equal(row?.life, "asleep");
  assert.equal((await api.list({ selection: "active" })).rows, undefined);
  for (const key of ["cwd", "description", "outcome", "pending", "recent"]) {
    assert.ok(!(key in row!), `compact roster must not include ${key}`);
  }
  const status = await handle.status();
  assert.deepEqual({ cwd: status.cwd, outcome: status.outcome }, { cwd: world, outcome });
  assert.ok(!("lastActivityAt" in status), "the provider's session coordinate is not worker activity");
  assert.deepEqual(await handle.history({ id: turn }), { kind: "akuma-exact", akumaId: id, outcome });
  assert.deepEqual((await handle.wait()).status, { akuma: id, ...outcome });

  const leash = await HeldAkumaLeash.try(paths);
  assert.ok(leash);
  try {
    const running = await handle.wait({ timeoutMs: 0 });
    assert.equal(running.reason, "deadline");
    assert.deepEqual(running.status, { akuma: id, state: "running", last: outcome });
  } finally {
    leash.release();
  }
  assert.equal(await handle.kill(), "already-stopped");
});

test("the board skips work reads for hidden non-running rows while keeping running rows single-transaction", async (t) => {
  const world = await World.at(temporaryDirectory(t, "keiyaku-akuma-board-"));
  const settled = await bornLineageAkuma({
    root: world, akumaName: "claude", draw: "b0a2d001", createdAt: "2026-08-08T00:00:03.000Z",
  });
  const hidden = await bornBody(world, "b0a2d002", AT);
  t.after(() => hidden.holder.release());
  const visible = await bornBody(world, "b0a2d003", "2026-08-08T00:00:01.000Z");
  t.after(() => visible.holder.release());
  const broken = await allocatedHeart(world, "claude", "b0a2d004");
  rmSync(broken.paths.heart, { force: true });
  seedLegacySchema(broken.paths.heart, "akuma_schema", 13);
  const { paths } = visible.allocated;
  const turn = await beginTurn(paths, { bodySequence: visible.body.sequence, startedAt: visible.body.leashTakenAt });
  const at = "2026-08-08T00:00:02.000Z";
  await appendActivity(paths, { turnSequence: turn.sequence, event: { type: "note", text: "working" }, at });

  const workReads = new Set<string | null>();
  const prepare = DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    if (sql === "SELECT sequence FROM turns ORDER BY sequence DESC LIMIT 1") workReads.add(this.location());
    return prepare.call(this, sql);
  });
  const page = await observeAkumaBoard(world, 1);
  assert.deepEqual([...workReads].sort(), [hidden.allocated.paths.heart, paths.heart].sort());
  assert.equal(workReads.has(pathsForAkumaId(world, settled.id).heart), false);
  assert.deepEqual(page.rows?.map(({ id }) => id), [visible.allocated.id]);
  const work = page.rows?.[0]?.work;
  assert.ok(work?.kind === "open");
  assert.deepEqual(work.turnTiming, { startedAt: visible.body.leashTakenAt, lastActivityAt: at });
  assert.deepEqual({ total: page.total, skipped: page.skipped, more: page.more }, { total: 3, skipped: 1, more: true });
  assert.deepEqual([...page.active], [
    [visible.allocated.id, { life: "running", activityAt: at }],
    [hidden.allocated.id, { life: "running", activityAt: AT }],
  ]);
  assert.ok(!page.active.has(settled.id));
});

function imageInput(mimeType: TellImageMimeType, bytes: Uint8Array): TellImageInput {
  return { mimeType, data: Buffer.from(bytes).toString("base64") };
}

test("image-only SDK Tell retains ordered input and replays exactly, without loading pixels for observation", async (t) => {
  const { spawn, bodies } = fixtureHost(t, adapter, AT);
  const { akuma, allocated: { paths } } = await bornWorld(temporaryDirectory(t, "kei-image-tell-"), "1a6e0001", spawn);
  const pixels = [Uint8Array.of(255, 0, 17), Uint8Array.of(32, 0, 13, 9)];
  const images = [imageInput("image/png", pixels[0]!), imageInput("image/webp", pixels[1]!)];
  const submitted = akuma.tell("", { images, wait: true, timeoutMs: 5_000 });
  images.reverse(); // The caller no longer owns the admitted order after submission.
  const result = await submitted;
  await Promise.all(bodies);
  const tell = await readTell(paths, result.tellId);
  assert.ok(tell?.images);
  assert.equal(tell.body, "");
  assert.equal(tell.state, "told");
  assert.deepEqual(tell.images, pixels.map((bytes, position) => ({
    mimeType: position === 0 ? "image/png" : "image/webp", bytes, sha256: createHash("sha256").update(bytes).digest("hex"),
  })));
  const replay = { kind: "tell", id: tell.id, body: tell.body, recordedAt: tell.recordedAt, images: tell.images } as const;
  assert.deepEqual(await recordTell(paths, replay), { kind: "recorded", tell });
  const [first, second] = tell.images;
  assert.ok(first && second);
  await assert.rejects(recordTell(paths, { ...replay, images: [second, first] }), /reused different input/u);
  await assert.rejects(recordTell(paths, { ...replay, images: [{ ...first, mimeType: "image/jpeg" }, second] }), /reused different input/u);

  const prepare = DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    assert.ok(!sql.includes("tell_images"), "public observation must not query Tell attachments");
    return prepare.call(this, sql);
  });
  const status = await akuma.status();
  assert.equal(status.outcome?.state, "done");
  const history = await akuma.history();
  const stream = akuma.stream()[Symbol.asyncIterator]();
  try {
    const window = await stream.next();
    assert.equal(window.done, false);
    assert.ok(history.events.some((event) => event.kind === "input" && event.id === tell.sequence && !("images" in event)));
    const entry = window.value.rows.find((row) => row.kind === "tell");
    assert.ok(entry && entry.tellId === tell.id && !("images" in entry));
  } finally {
    await stream.return?.();
  }
});

test("retained image bytes share one Heart budget and are released with their Tell", async (t) => {
  const world = await World.at(temporaryDirectory(t, "kei-image-budget-"));
  const { id, paths, leash } = await bornDirectAkuma({ root: world, akumaName: "claude", draw: "1a6e0002", createdAt: AT });
  try {
    await leash.recordBody(paths, { leashTakenAt: AT });
    const akuma = Akumas.of(world).akuma(id);
    const mib = 1024 * 1024;
    const large = imageInput("image/png", new Uint8Array(5 * mib));
    const full = [large, large, large, imageInput("image/gif", new Uint8Array(mib))];
    const { tellId: oldest } = await akuma.tell(" ", { images: full });
    for (let i = 0; i < 3; i++) await akuma.tell(" ", { images: full });
    const single = [imageInput("image/jpeg", Uint8Array.of(1))];
    await assert.rejects(akuma.tell("", { images: single }), { category: "invalid-input", message: /64 MiB/u });
    await withHeartTransaction(paths, (db) => {
      assert.equal(db.prepare("SELECT COUNT(*) AS count FROM tells").get()?.count, 4);
      db.prepare("DELETE FROM timeline WHERE sequence = (SELECT sequence FROM tells WHERE id = ?)").run(oldest);
      assert.equal(db.prepare("SELECT COUNT(*) AS count FROM tell_images").get()?.count, 12);
    });
    const admitted = await akuma.tell("", { images: single });
    assert.ok(admitted.tellId);
  } finally {
    leash.release();
  }
});

const caller = { kind: "external", integration: "test", id: "root" } as const;

async function lineage(world: WorldRoot) {
  const child = (akumaName: string, index: number, parent: AkumaCaller = caller) => bornLineageAkuma({
    root: world,
    akumaName,
    draw: `ca11000${index}`,
    createdAt: `2026-08-08T00:00:0${index}.000Z`,
    caller: parent,
  });
  const direct = await child("worker", 1);
  const descendantOf = (akumaId: typeof direct.id): AkumaCaller => ({ kind: "akuma", world, akumaId });
  const grandchild = await child("intern", 2, descendantOf(direct.id));
  const deepest = await child("intern", 3, descendantOf(grandchild.id));
  return { direct, grandchild, deepest, sibling: await child("worker", 4), descendantOf };
}

test("caller roster follows frozen ancestry across filtering, unreadable Hearts and reclaimed members", async (t) => {
  const world = await World.at(temporaryDirectory(t, "keiyaku-caller-roster-"));
  const { direct, grandchild, deepest, sibling, descendantOf } = await lineage(world);
  await bornLineageAkuma({
    root: world,
    akumaName: "intern",
    draw: "ca110005",
    createdAt: "2026-08-08T00:00:05.000Z",
    origin: { kind: "fork", parent: direct.id, at: "turn/1" },
  });
  const api = Akumas.of(world);
  const all = { caller, selection: "all" } as const;
  const future = new Date("2030-01-01T00:00:00.000Z");
  utimesSync(direct.paths.heart, future, future);
  const listed = await api.list(all);
  assert.deepEqual(listed.rows?.map(row => row.id), [sibling.id, deepest.id, grandchild.id, direct.id]);
  const narrow = await api.list({ ...all, akumaName: "intern", limit: 1 });
  assert.deepEqual(narrow.rows?.map(row => row.id), [deepest.id]);
  assert.ok(narrow.more);
  const leaf = narrow.rows?.[0];
  assert.ok(leaf && "parentAkumaId" in leaf);
  assert.equal(leaf.parentAkumaId, grandchild.id);
  const descendants = await api.list({ ...all, caller: descendantOf(direct.id) });
  assert.deepEqual(descendants.rows?.map(row => row.id), [deepest.id, grandchild.id]);
  await assert.rejects(api.list({ caller: { kind: "unknown" } } as never), { category: "invalid-input" });

  const db = new DatabaseSync(direct.paths.heart);
  try {
    const original = db.prepare("SELECT soul_json FROM soul").get()!.soul_json as string;
    const update = db.prepare("UPDATE soul SET soul_json = ?");
    update.run("{}");
    const incomplete = await api.list(all);
    assert.deepEqual(incomplete.rows?.map(row => row.id), [sibling.id, deepest.id, grandchild.id]);
    assert.equal(incomplete.more, true);
    update.run(original);
  } finally {
    db.close();
  }
  assert.deepEqual((await api.list(all)).rows?.map(row => row.id), [sibling.id, deepest.id, grandchild.id, direct.id]);

  rmSync(direct.paths.directory, { recursive: true });
  const reclaimed = await api.list(all);
  assert.deepEqual(reclaimed.rows?.map(row => row.id), [sibling.id, deepest.id, grandchild.id]);
  assert.equal(reclaimed.more, undefined);

  writeFileSync(attributionDbPath(world), "not SQLite");
  await assert.rejects(api.list(all), { category: "authority-corruption" });
  const status = await api.akuma(grandchild.id).status();
  assert.equal(status.life, "asleep");
  assert.deepEqual(status.birth.caller, { kind: "unknown" });
  assert.match(status.warnings?.join(" ") ?? "", /attribution unavailable/u);
  const roster = await api.list({ selection: "all" });
  assert.ok(roster.rows?.some(({ id }) => id === grandchild.id));
  assert.equal(roster.rows?.find(({ id }) => id === grandchild.id)?.parentAkumaId, undefined);
  assert.match(roster.warnings?.join(" ") ?? "", /attribution unavailable/u);
});

test("roster skips an unreadable Heart, but exact status distinguishes it from unborn", async (t) => {
  const world = await World.at(temporaryDirectory(t, "keiyaku-akuma-list-unreadable-"));
  const broken = await allocatedHeart(world, "claude", "c1000001");
  rmSync(broken.paths.heart, { force: true });
  seedLegacySchema(broken.paths.heart, "akuma_schema", 13);
  const visible = await allocatedHeart(world, "claude", "c1000003");
  mkdirSync(join(visible.paths.directory, "..", "NOISE-notid"));
  const api = Akumas.of(world);
  await assert.rejects(api.akuma(broken.id).status(), (error: unknown) =>
    error instanceof Error && !(error instanceof KeiyakuError && error.code === "akuma-not-born"));
  assert.deepEqual((await api.list()).rows, [{ id: visible.id, life: "unborn" }]);
});
