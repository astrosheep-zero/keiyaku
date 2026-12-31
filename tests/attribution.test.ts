import assert from "node:assert/strict";
import { lstat, mkdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import type { AkumaCaller } from "../src/akuma/caller.js";
import { akumaId } from "../src/akuma/identity.js";
import {
  attributionDbPath,
  decodeAttributionCaller,
  encodeAttributionCaller,
  fleetEntities,
  listActions,
  nukeAttribution,
  readOrigin,
  recordAction,
  recordActions,
  type RecordActionInput,
} from "../src/attribution/index.js";
import { KeiyakuError } from "../src/errors.js";
import { World, type WorldRoot } from "../src/world.js";
import { temporaryDirectory } from "./support/process.js";

const ROOT: AkumaCaller = { kind: "external", integration: "pi", id: "owner:session:one" };
const FIRST = akumaId({ akumaName: "worker", suffix: "00000001" });
const SECOND = akumaId({ akumaName: "worker", suffix: "00000002" });
const THIRD = akumaId({ akumaName: "worker", suffix: "00000003" });
const AT = "2026-08-19T00:00:00.000Z";
const LATER = "2026-08-20T00:00:00.000Z";
const CONTRACT = "kei/example";
const DEBT = "debt/example";
const mutation = { entityId: CONTRACT, action: "review", at: LATER } as const;
const akumaCaller = (world: WorldRoot, id = FIRST): AkumaCaller => ({ kind: "akuma", world, akumaId: id });

async function scratch(t: TestContext): Promise<WorldRoot> {
  return World.prove(await realpath(temporaryDirectory(t, "attribution-")));
}

function corrupt(error: unknown): boolean {
  return error instanceof KeiyakuError && error.category === "authority-corruption";
}

test("records origin and action provenance independently across all entity families", async (t) => {
  const world = await scratch(t);
  const child = akumaCaller(world);
  const origin = { entityId: FIRST, action: "spawn", at: AT, caller: ROOT, refId: "body/1" } as const;
  const bind = { entityId: CONTRACT, action: "bind", at: AT, caller: child } as const;
  const debt = { entityId: DEBT, action: "debt.add", at: AT } as const;
  const review = { ...mutation, caller: child, refId: "entry/2", provider: "pi", model: "reviewer", effort: "high" };
  await recordActions(world, [origin, bind, debt]);
  await recordAction(world, review);

  assert.deepEqual(await readOrigin(world, FIRST), { ...origin, sequence: 1 });
  assert.deepEqual(await readOrigin(world, CONTRACT), { ...bind, sequence: 2 });
  assert.deepEqual(await readOrigin(world, DEBT), { ...debt, sequence: 3 });
  assert.equal(await readOrigin(world, "kei/unknown"), null);
  assert.deepEqual(
    await listActions(world),
    [origin, bind, debt, review].map((input, i) => ({ ...input, sequence: i + 1 })),
  );
  assert.deepEqual(await listActions(world, { entityId: CONTRACT, limit: 1 }), [{ ...bind, sequence: 2 }]);
  for (const filter of [
    { action: "review" as const },
    { provider: "pi" },
    { model: "reviewer" },
    { effort: "high" },
    { since: LATER },
    { caller: child, since: LATER },
  ]) {
    assert.deepEqual(await listActions(world, filter), [{ ...review, sequence: 4 }]);
  }
  assert.deepEqual(await listActions(world, { model: "reviewer", effort: "low" }), []);
  using database = new DatabaseSync(attributionDbPath(world), { readOnly: true });
  assert.equal(database.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
  const unknown = database
    .prepare("SELECT ref_id, caller, provider, model, effort FROM actions WHERE entity_id = ?")
    .get(DEBT)!;
  assert.deepEqual(Object.values(unknown), [null, null, null, null, null]);
});

test("caller codec preserves canonical coordinates containing separators", () => {
  const winPath = "C:\\repo@work";
  const path = process.platform === "win32" ? winPath : resolve("/world", winPath);
  const caller = akumaCaller(path as WorldRoot);
  assert.equal(encodeAttributionCaller(caller), `akuma:${FIRST}@${path}`);
  assert.deepEqual(decodeAttributionCaller(encodeAttributionCaller(caller)), caller);
  assert.equal(encodeAttributionCaller(ROOT), "external:pi:owner:session:one");
  assert.deepEqual(decodeAttributionCaller(encodeAttributionCaller(ROOT)), ROOT);
  assert.throws(() => decodeAttributionCaller("akuma:aku/no-suffix@relative"), corrupt);
  assert.throws(() => decodeAttributionCaller("external:bad!:id"), corrupt);
});

test("refused batches leave no partial actions and cannot replace an origin", async (t) => {
  const world = await scratch(t);
  const spawn = { entityId: FIRST, action: "spawn", caller: ROOT, at: AT } as const;
  await assert.rejects(recordActions(world, [spawn, { ...spawn, action: "fork" }]), /UNIQUE constraint failed/u);
  assert.deepEqual(await listActions(world), []);
  await recordAction(world, spawn);
  await assert.rejects(
    recordActions(world, [mutation, { entityId: CONTRACT, action: "tell" }]),
    /CHECK constraint failed/u,
  );
  assert.deepEqual(await listActions(world), [{ ...spawn, sequence: 1 }]);
  for (const field of ["refId", "provider", "model", "effort"] as const) {
    await assert.rejects(recordAction(world, { ...mutation, [field]: "  " }), { category: "invalid-input" });
  }
});

test("fleet follows only World-local birth caller edges through multiple hops", async (t) => {
  const world = await scratch(t);
  const elsewhere = await scratch(t);
  const outside = akumaCaller(elsewhere);
  const actions: RecordActionInput[] = [
    { entityId: FIRST, action: "spawn", caller: ROOT },
    { entityId: SECOND, action: "fork", caller: akumaCaller(world) },
    { entityId: THIRD, action: "spawn", caller: akumaCaller(world, SECOND) },
    { entityId: "kei/direct", action: "bind", caller: ROOT },
    { entityId: "kei/nested", action: "bind", caller: akumaCaller(world, THIRD) },
    { entityId: "debt/direct", action: "debt.add", caller: ROOT },
    { entityId: "debt/nested", action: "debt.add", caller: akumaCaller(world, SECOND) },
    { entityId: "debt/foreign", action: "debt.add", caller: outside },
    { entityId: "debt/unknown-origin", action: "debt.update", caller: ROOT },
  ];
  await recordActions(world, actions);
  assert.deepEqual(await fleetEntities(world, ROOT, "akuma"), [FIRST, SECOND, THIRD]);
  assert.deepEqual(await fleetEntities(world, ROOT, "contract"), ["kei/direct", "kei/nested"]);
  assert.deepEqual(await fleetEntities(world, ROOT, "debt"), ["debt/direct", "debt/nested"]);
  assert.deepEqual(await fleetEntities(world, outside, "debt"), []);
  assert.deepEqual(await fleetEntities(world, akumaCaller(world), "debt"), ["debt/nested"]);

  const a = akumaId({ akumaName: "loop", suffix: "00000001" });
  const b = akumaId({ akumaName: "loop", suffix: "00000002" });
  await recordActions(world, [
    { entityId: a, action: "spawn", caller: akumaCaller(world, b) },
    { entityId: b, action: "fork", caller: akumaCaller(world, a) },
    { entityId: CONTRACT, action: "bind", caller: akumaCaller(world, b) },
  ]);
  assert.deepEqual(await fleetEntities(world, akumaCaller(world, a), "akuma"), [a, b]);
  assert.deepEqual(await fleetEntities(world, akumaCaller(world, a), "contract"), [CONTRACT]);
});

test("attribution reads do not establish missing storage", async (t) => {
  const world = await scratch(t);
  const path = attributionDbPath(world);
  assert.deepEqual(
    await Promise.all([readOrigin(world, FIRST), fleetEntities(world, ROOT, "akuma"), listActions(world)]),
    [null, [], []],
  );
  await assert.rejects(lstat(dirname(path)), { code: "ENOENT" });
  await mkdir(dirname(path));
  assert.deepEqual(await listActions(world), []);
  await assert.rejects(lstat(path), { code: "ENOENT" });
});

test("corrupt bytes, unsupported versions, and broken schema never read as empty or get repaired", async (t) => {
  const world = await scratch(t);
  const path = attributionDbPath(world);
  await mkdir(dirname(path));
  await writeFile(path, "not SQLite");
  await assert.rejects(readOrigin(world, FIRST), corrupt);
  await assert.rejects(recordAction(world, mutation), corrupt);
  assert.equal(await readFile(path, "utf8"), "not SQLite");
  await nukeAttribution(world);
  await recordAction(world, mutation);
  {
    using database = new DatabaseSync(path);
    database.exec("PRAGMA ignore_check_constraints=ON; UPDATE attribution_schema SET version = 2");
  }
  await assert.rejects(fleetEntities(world, ROOT, "akuma"), corrupt);
  await assert.rejects(recordAction(world, mutation), corrupt);
  {
    using database = new DatabaseSync(path);
    assert.equal(database.prepare("SELECT version FROM attribution_schema").get()?.version, 2);
    database.exec("UPDATE attribution_schema SET version = 1; DROP INDEX actions_unique_origin");
  }
  await assert.rejects(listActions(world), corrupt);
});

test("refuses symlink custody without touching its target", { skip: process.platform === "win32" }, async (t) => {
  const world = await scratch(t);
  const path = attributionDbPath(world);
  const target = join(world, "foreign");
  await writeFile(target, "foreign");
  await mkdir(dirname(path));
  await symlink(target, path);
  await assert.rejects(listActions(world), corrupt);
  await assert.rejects(recordAction(world, mutation), corrupt);
  await assert.rejects(nukeAttribution(world), corrupt);
  assert.ok((await lstat(path)).isSymbolicLink());
  assert.equal(await readFile(target, "utf8"), "foreign");
});

test("WAL observation proceeds while a contending writer waits for admission", async (t) => {
  const world = await scratch(t);
  await recordAction(world, mutation);
  using held = new DatabaseSync(attributionDbPath(world));
  held.exec("BEGIN IMMEDIATE");
  const pending = recordAction(world, { ...mutation, refId: "after-release" });
  try {
    assert.deepEqual(await listActions(world), [{ ...mutation, sequence: 1 }]);
  } finally {
    held.exec("ROLLBACK");
    await pending;
  }
  assert.equal((await listActions(world)).at(-1)?.refId, "after-release");
});
