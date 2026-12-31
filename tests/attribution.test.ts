import assert from "node:assert/strict";
import { lstat, mkdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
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
  readOrigins,
  recordAction,
  recordActions,
  type RecordActionInput,
} from "../src/attribution/index.js";
import { KeiyakuError } from "../src/errors.js";
import { Attribution, Keiyaku } from "../src/index.js";
import { observeContractAt } from "../src/git/observe.js";
import { withGitDecodeChannel } from "../src/git/read-observation.js";
import { repositoryAt } from "../src/git/repository.js";
import { accepted, commitCandidate, document, repositoryWithMain } from "./support/library-verbs.js";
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

test("public Attribution queries validate their boundary and expose read-only provenance", async (t) => {
  const world = await scratch(t);
  const api = Attribution.of(world);
  assert.equal(api.root, world);
  await recordActions(world, [
    { entityId: FIRST, action: "spawn", caller: ROOT, at: AT },
    { entityId: CONTRACT, action: "bind", caller: akumaCaller(world), at: LATER, model: "model", effort: "high" },
  ]);
  assert.equal((await api.origin(CONTRACT))?.caller?.kind, "akuma");
  assert.deepEqual([...((await api.origins([FIRST, CONTRACT])).keys())].sort(), [FIRST, CONTRACT].sort());
  assert.deepEqual(await api.fleet(ROOT, "contract"), [CONTRACT]);
  assert.equal((await api.actions({ model: "model", effort: "high", action: "bind", since: LATER, limit: 1 })).length, 1);
  assert.deepEqual(await api.actions({ model: "model", limit: 0 }), []);
  const invalid = (error: unknown) => error instanceof KeiyakuError && error.category === "invalid-input";
  for (const value of [null, 1, " "]) assert.throws(() => Attribution.of(value as WorldRoot), invalid);
  for (const value of [null, 1, " "]) assert.throws(() => api.origin(value as string), invalid);
  for (const value of [null, "id", ["ok", " "]]) assert.throws(() => api.origins(value as string[]), invalid);
  assert.throws(() => api.fleet(undefined as unknown as AkumaCaller, "debt"), invalid);
  assert.throws(() => api.fleet(ROOT, "invalid" as "debt"), invalid);
  for (const filter of [null, [], { extra: true }, { model: " " }, { action: "unknown" }, { caller: {} }, { limit: -1 }, { limit: 1.5 }])
    assert.throws(() => api.actions(filter as never), invalid);
});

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
  const batch = await readOrigins(world, [FIRST, FIRST, ...Array.from({ length: 550 }, (_, i) => `kei/unseen-${i}`), DEBT]);
  assert.deepEqual(batch, new Map([[FIRST, { ...origin, sequence: 1 }], [DEBT, { ...debt, sequence: 3 }]]));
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

const execution = { provider: "pi", model: "fixture-caller", effort: "high" };
const environment = { PI_SESSION_ID: ROOT.id, KEIYAKU_CALLER_PROVIDER: execution.provider,
  KEIYAKU_CALLER_MODEL: execution.model, KEIYAKU_CALLER_EFFORT: execution.effort };

async function checkAdmission(invocation: ReturnType<Keiyaku["verify"]>) {
  const check = accepted(await invocation).checks[0];
  assert.ok(check?.status === "satisfied", JSON.stringify(check));
  return check.admission;
}

test("Contract verbs attribute only new native journal entries in the selected Repo World", async (t) => {
  const world = await scratch(t);
  const repository = repositoryWithMain();
  const repoWorld = await World.prove(repository.path);
  const facet = Keiyaku.for({ cwd: world, repo: repository.path, home: world, environment });
  const bound = accepted(await facet.bind({ terms: document("true"), target: null, gates: ["verified", "reviewed"] }));
  const selector = bound.contractId;
  commitCandidate(repository, bound.worktreePath!);
  accepted(await facet.amend({ selector }));
  accepted(await facet.amend({ selector, edits: [{ old: "Call only the package-root API.", new: "Invoke through the facet." }] }));
  accepted(await facet.arc({ selector, body: "# Chapter\n\nRecord the current candidate.\n" }));
  accepted(await facet.review({ selector, verdict: "unsatisfied", summary: "Additional work remains" }));
  assert.equal(await checkAdmission(facet.verify({ selector })), "admitted");
  assert.equal(await checkAdmission(facet.verify({ selector })), "reused");
  await facet.deliver({ selector, dryRun: true });
  accepted(await facet.deliver({ selector }));
  accepted(await facet.deliver({ selector }));
  accepted(await facet.abandon({ selector }));

  const git = await repositoryAt(repoWorld);
  const { entries } = await withGitDecodeChannel(git, (channel) => observeContractAt(git, channel, selector));
  assert.deepEqual(entries.map(({ kind }) => kind), ["bind", "amend", "arc", "attestation", "attestation", "deliver", "abandoned"]);
  const actions = ["bind", "amend", "arc", "review", "verify", "deliver", "abandon"];
  assert.deepEqual((await listActions(repoWorld)).map(({ sequence: _sequence, ...row }) => row), entries.map((fact, i) => ({
    entityId: selector, action: actions[i], refId: fact.entry, at: fact.at, caller: ROOT, ...execution,
  })));
  assert.deepEqual(await listActions(world), []);

  const unrecorded = accepted(await facet.bind({ terms: document("true"), target: null, gates: ["reviewed"] }));
  commitCandidate(repository, unrecorded.worktreePath!);
  assert.equal(await checkAdmission(facet.verify({ selector: unrecorded.contractId })), "unrecorded");
  assert.deepEqual((await listActions(repoWorld, { entityId: unrecorded.contractId })).map(({ action }) => action), ["bind"]);

  await writeFile(attributionDbPath(repoWorld), "not SQLite");
  accepted(await facet.abandon({ selector: unrecorded.contractId }));
  assert.equal(await readFile(attributionDbPath(repoWorld), "utf8"), "not SQLite");
  const journal = await withGitDecodeChannel(git, (channel) => observeContractAt(git, channel, unrecorded.contractId));
  assert.equal(journal.entries.at(-1)?.kind, "abandoned");
});

test("Debt invocation records only committed writes and tolerates corrupt Attribution", async (t) => {
  const world = await scratch(t);
  const facet = Keiyaku.for({ cwd: world, home: world, environment });
  const structured = accepted(await facet.debtAdd({ title: "First issue" }));
  const documented = accepted(await facet.debtAddDocument({ markdown: "# Second issue\n\nRecord the issue.\n" }));
  assert.equal((await facet.debtUpdate({ debt: structured.id, state: "done" })).kind, "accepted");
  assert.deepEqual(await facet.debtUpdate({ debt: structured.id, state: "done" }), { kind: "accepted" });
  assert.equal((await facet.debtUpdate({ debt: "debt/not-present", state: "done" })).kind, "refused");
  assert.deepEqual((await listActions(world)).map(({ sequence: _seq, at: _at, ...row }) => row), [
    { entityId: structured.id, action: "debt.add", caller: ROOT, ...execution },
    { entityId: documented.id, action: "debt.add", caller: ROOT, ...execution },
    { entityId: structured.id, action: "debt.update", caller: ROOT, ...execution },
  ]);
  await writeFile(attributionDbPath(world), "not SQLite");
  assert.equal((await facet.debtUpdate({ debt: documented.id, title: "Third title" })).kind, "accepted");
  assert.equal((await facet.debtAdd({ title: "Created after corruption" })).kind, "accepted");
  assert.equal(await readFile(attributionDbPath(world), "utf8"), "not SQLite");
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
    await Promise.all([readOrigin(world, FIRST), readOrigins(world, [FIRST]), fleetEntities(world, ROOT, "akuma"), listActions(world)]),
    [null, new Map(), [], []],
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
  await assert.rejects(readOrigins(world, [FIRST]), corrupt);
  assert.deepEqual(await readOrigins(world, []), new Map());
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

test("attribution reads retry through an exclusive SQLite lock", async (t) => {
  const world = await scratch(t);
  await recordAction(world, mutation);
  using held = new DatabaseSync(attributionDbPath(world));
  held.exec("PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE");
  assert.throws(() => {
    using probe = new DatabaseSync(attributionDbPath(world), { readOnly: true, timeout: 0 });
    probe.prepare("SELECT * FROM sqlite_schema").all();
  }, { errcode: 5 });
  const unlock = delay(100).then(() => held.exec("ROLLBACK"));
  try {
    assert.deepEqual(await listActions(world), [{ ...mutation, sequence: 1 }]);
  } finally {
    await unlock;
  }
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
