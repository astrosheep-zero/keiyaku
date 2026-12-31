import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { AkumaCaller } from "../src/akuma/caller.js";
import { HeldAkumaLeash, readSoul } from "../src/akuma/heart/index.js";
import { parseAkumaId, pathsForAkumaId } from "../src/akuma/identity.js";
import { createProviderAttempt } from "../src/akuma/provider.js";
import { claudeProvider } from "../src/akuma/providers/claude/index.js";
import { attributionDbPath, readOrigin } from "../src/attribution/index.js";
import { moveAlias } from "../src/alias/index.js";
import { parseAkumaAlias } from "../src/identity/selector.js";
import { Akumas, Keiyaku, KeiyakuError, World, type WorldRoot } from "../src/index.js";
import { akumasWithLauncher } from "../src/library/akumas.js";
import { allocatedHeart, bornLineageAkuma, claudeBodyLaunch, driveWithTell, seedLegacySchema } from "./support/akuma-fixtures.js";
import { answering, fixtureLauncher, settleFixtureBodies } from "./support/akuma-tell.js";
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

test("SDK fork attributes the invoking caller separately from lineage and emits birth", async (t) => {
  const world = await World.at(temporaryDirectory(t, "keiyaku-fork-caller-"));
  const source = await allocatedHeart(world, "claude", "f0a10001");
  const output = join(world, "birth.json");
  writeFileSync(join(world, "birth.mjs"), `
    import { writeFileSync } from "node:fs";
    export default {
      manifest: { id: "birth", apiVersion: 1 },
      activate() {
        return { signals: { "akuma.born": signal => writeFileSync(${JSON.stringify(output)}, JSON.stringify(signal)) } };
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
  const bodies: Promise<unknown>[] = [];
  t.after(() => settleFixtureBodies(bodies));
  const api = akumasWithLauncher(world, (launch) =>
    fixtureLauncher(bodies, new Map([[launch.paths.directory, { adapter, now: AT }]]))(launch),
  );
  const caller = { kind: "akuma", world, akumaId: parseAkumaId("aku/delegator/1234abcd").id } as const;
  const forked = await api.fork({ akuma: source.id, at: turn, caller, initiator: "Invoker", bare: false });
  assert.ok(forked.kind === "forked");
  await Promise.all(bodies);

  const child = await readSoul(pathsForAkumaId(world, forked.childAkumaId));
  const origin = { kind: "fork", parent: source.id, at: turn };
  assert.deepEqual(child?.origin, origin);
  assert.deepEqual((await readOrigin(world, forked.childAkumaId))?.caller, caller);
  assert.deepEqual((await api.akuma(forked.childAkumaId).status()).birth.caller, caller);
  assert.equal(child?.bare, true, "a fork cannot undo the source's opt-out");
  assert.deepEqual(JSON.parse(readFileSync(output, "utf8")), {
    kind: "akuma.born",
    akumaId: forked.childAkumaId,
    bodySequence: 1,
    origin,
    caller,
    initiator: "Invoker",
  });
});

test("invocation Fork attributes the caller recipe, not the source or child recipe", async (t) => {
  const world = await World.at(temporaryDirectory(t, "keiyaku-fork-provenance-"));
  const source = await allocatedHeart(world, "claude", "f0a10002");
  const { turn } = await answerChild(world, source);
  t.mock.method(claudeProvider as Required<typeof claudeProvider>, "fork", () =>
    createProviderAttempt(undefined, async () => ({ session: { sessionId: "native-fork" } })),
  );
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
    assert.deepEqual(status.birth.origin, { kind: "fork", parent: source.id, at: turn });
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
  assert.equal((await api.list()).rows, undefined, "sleeping Akumas leave the active roster");
  const row = (await api.list({ selection: "settled" })).rows?.[0];
  assert.equal(row?.life, "asleep");
  for (const key of ["cwd", "description", "outcome", "pending", "recent"]) {
    assert.ok(!(key in row!), `compact roster must not include ${key}`);
  }
  const status = await handle.status();
  assert.equal(status.cwd, world);
  assert.deepEqual(status.outcome, outcome);
  assert.deepEqual(await handle.history({ id: turn }), { kind: "akuma-exact", akumaId: id, outcome });
  assert.deepEqual((await handle.wait()).status, { akuma: id, lastActivityAt: status.lastActivityAt, ...outcome });

  const leash = await HeldAkumaLeash.try(paths);
  assert.ok(leash);
  try {
    const running = await handle.wait({ timeoutMs: 0 });
    assert.equal(running.reason, "deadline");
    assert.deepEqual(running.status, { akuma: id, state: "running", lastActivityAt: status.lastActivityAt, last: outcome });
  } finally {
    leash.release();
  }
  assert.equal(await handle.kill(), "already-stopped");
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

test("caller roster follows frozen ancestry before name filtering and bounding", async (t) => {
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
});

test("unreadable member Hearts do not erase attributed descendants", async (t) => {
  const world = await World.at(temporaryDirectory(t, "keiyaku-lineage-unreadable-"));
  const { direct, grandchild, deepest, sibling } = await lineage(world);
  const db = new DatabaseSync(direct.paths.heart);
  t.after(() => db.close());
  const original = db.prepare("SELECT soul_json FROM soul").get()!.soul_json as string;
  const update = db.prepare("UPDATE soul SET soul_json = ?");
  update.run("{}");
  const list = () => Akumas.of(world).list({ caller, selection: "all" });
  const incomplete = await list();
  assert.deepEqual(incomplete.rows?.map(row => row.id), [sibling.id, deepest.id, grandchild.id]);
  assert.equal(incomplete.more, true);
  update.run(original);
  assert.deepEqual((await list()).rows?.map(row => row.id), [sibling.id, deepest.id, grandchild.id, direct.id]);
});

test("a reclaimed member leaves its attributed descendants", async (t) => {
  const world = await World.at(temporaryDirectory(t, "keiyaku-lineage-reclaimed-"));
  const { direct, grandchild, deepest, sibling } = await lineage(world);
  rmSync(direct.paths.directory, { recursive: true });
  const listed = await Akumas.of(world).list({ caller, selection: "all" });
  assert.deepEqual(listed.rows?.map(row => row.id), [sibling.id, deepest.id, grandchild.id]);
  assert.equal(listed.more, undefined);
});

test("corrupt Attribution refuses a fleet read but degrades roster and standalone status", async (t) => {
  const world = await World.at(temporaryDirectory(t, "keiyaku-lineage-corrupt-"));
  const { direct, grandchild } = await lineage(world);
  writeFileSync(attributionDbPath(world), "not SQLite");
  const api = Akumas.of(world);
  await assert.rejects(api.list({ caller, selection: "all" }), { category: "authority-corruption" });
  const status = await api.akuma(grandchild.id).status();
  assert.equal(status.life, "asleep");
  assert.deepEqual(status.birth.caller, { kind: "unknown" });
  assert.match(status.warnings?.join(" ") ?? "", /attribution unavailable/u);
  const roster = await api.list({ selection: "all" });
  assert.ok(roster.rows?.some(({ id }) => id === direct.id));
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
    error instanceof Error && !isUnborn(error),
  );
  assert.deepEqual((await api.list()).rows, [{ id: visible.id, life: "unborn" }]);
});

function isUnborn(error: Error): boolean {
  return error instanceof KeiyakuError && error.code === "akuma-not-born";
}
