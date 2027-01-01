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
} from "../src/attribution/index.js";
import { KeiyakuError } from "../src/errors.js";
import { Attribution, Keiyaku, Keis, Repo } from "../src/index.js";
import { cliJson, runCli } from "./support/cli-fixtures.js";
import type { ContractHistory } from "../src/library/contract-types.js";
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

test("records origin, action provenance, public reads, batches, and fleet lineage", async (t) => {
  const world = await scratch(t);
  const child = akumaCaller(world);
  const origin = { entityId: FIRST, action: "spawn", at: AT, caller: ROOT, refId: "body/1" } as const;
  const bind = { entityId: CONTRACT, action: "bind", at: LATER, caller: child, model: "model", effort: "high" } as const;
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
  for (const filter of [{ action: "review" as const }, { provider: "pi" }, { model: "reviewer" }]) {
    assert.deepEqual(await listActions(world, filter), [{ ...review, sequence: 4 }]);
  }
  for (const filter of [{ effort: "high" }, { since: LATER }, { caller: child, since: LATER }]) {
    assert.deepEqual(await listActions(world, filter), [{ ...bind, sequence: 2 }, { ...review, sequence: 4 }]);
  }
  assert.deepEqual(await listActions(world, { model: "reviewer", effort: "low" }), []);
  using database = new DatabaseSync(attributionDbPath(world), { readOnly: true });
  assert.equal(database.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
  const unknown = database
    .prepare("SELECT ref_id, caller, provider, model, effort FROM actions WHERE entity_id = ?")
    .get(DEBT)!;
  assert.deepEqual(Object.values(unknown), [null, null, null, null, null]);

  const before = await listActions(world);
  const rejected = akumaId({ akumaName: "batch", suffix: "00000001" });
  await assert.rejects(recordActions(world, [
    { entityId: rejected, action: "spawn", caller: ROOT, at: AT },
    { entityId: rejected, action: "fork", caller: ROOT, at: AT },
  ]), /UNIQUE constraint failed/u);
  assert.deepEqual(await listActions(world), before);
  await assert.rejects(recordActions(world, [mutation, { entityId: CONTRACT, action: "tell" }]), /CHECK constraint failed/u);
  assert.deepEqual(await listActions(world), before);
  for (const field of ["refId", "provider", "model", "effort"] as const) {
    await assert.rejects(recordAction(world, { ...mutation, [field]: "  " }), { category: "invalid-input" });
  }

  const api = Attribution.of(world);
  assert.equal(api.root, world);
  assert.equal((await api.origin(CONTRACT))?.caller?.kind, "akuma");
  assert.deepEqual([...((await api.origins([FIRST, CONTRACT])).keys())].sort(), [FIRST, CONTRACT].sort());
  assert.deepEqual(await api.fleet(ROOT, "contract"), [CONTRACT]);
  assert.equal((await api.actions({ model: "model", effort: "high", action: "bind", since: LATER, limit: 1 })).length, 1);
  assert.deepEqual(await api.actions({ model: "model", limit: 0 }), []);
  const invalid = (error: unknown) => error instanceof KeiyakuError && error.category === "invalid-input";
  for (const value of [null, 1, " "]) {
    assert.throws(() => Attribution.of(value as WorldRoot), invalid);
    assert.throws(() => api.origin(value as string), invalid);
  }
  for (const value of [null, "id", ["ok", " "]]) assert.throws(() => api.origins(value as string[]), invalid);
  assert.throws(() => api.fleet(undefined as unknown as AkumaCaller, "debt"), invalid);
  assert.throws(() => api.fleet(ROOT, "invalid" as "debt"), invalid);
  for (const filter of [null, [], { extra: true }, { model: " " }, { action: "unknown" }, { caller: {} }, { limit: -1 }, { limit: 1.5 }])
    assert.throws(() => api.actions(filter as never), invalid);

  const elsewhere = await scratch(t);
  const outside = akumaCaller(elsewhere);
  await recordActions(world, [
    { entityId: SECOND, action: "fork", caller: child },
    { entityId: THIRD, action: "spawn", caller: akumaCaller(world, SECOND) },
    { entityId: "kei/direct", action: "bind", caller: ROOT },
    { entityId: "kei/nested", action: "bind", caller: akumaCaller(world, THIRD) },
    { entityId: "debt/direct", action: "debt.add", caller: ROOT },
    { entityId: "debt/nested", action: "debt.add", caller: akumaCaller(world, SECOND) },
    { entityId: "debt/foreign", action: "debt.add", caller: outside },
    { entityId: "debt/unknown-origin", action: "debt.update", caller: ROOT },
  ]);
  assert.deepEqual(await fleetEntities(world, ROOT, "akuma"), [FIRST, SECOND, THIRD]);
  assert.deepEqual(await fleetEntities(world, ROOT, "contract"), ["kei/direct", "kei/example", "kei/nested"]);
  assert.deepEqual(await fleetEntities(world, ROOT, "debt"), ["debt/direct", "debt/nested"]);
  assert.deepEqual(await fleetEntities(world, outside, "debt"), []);
  assert.deepEqual(await fleetEntities(world, child, "debt"), ["debt/nested"]);

  const a = akumaId({ akumaName: "loop", suffix: "00000001" });
  const b = akumaId({ akumaName: "loop", suffix: "00000002" });
  await recordActions(world, [
    { entityId: a, action: "spawn", caller: akumaCaller(world, b) },
    { entityId: b, action: "fork", caller: akumaCaller(world, a) },
    { entityId: "kei/cycle", action: "bind", caller: akumaCaller(world, b) },
  ]);
  assert.deepEqual(await fleetEntities(world, akumaCaller(world, a), "akuma"), [a, b]);
  assert.deepEqual(await fleetEntities(world, akumaCaller(world, a), "contract"), ["kei/cycle"]);
});

const execution = { provider: "pi", model: "fixture-caller", effort: "high" };
const environment = { PI_SESSION_ID: ROOT.id, KEIYAKU_CALLER_PROVIDER: execution.provider,
  KEIYAKU_CALLER_MODEL: execution.model, KEIYAKU_CALLER_EFFORT: execution.effort };

async function checkAdmission(invocation: ReturnType<Keiyaku["verify"]>) {
  const check = accepted(await invocation).checks[0];
  assert.ok(check?.status === "satisfied", JSON.stringify(check));
  return check.admission;
}

test("Contract and Debt verbs attribute only committed writes and tolerate corrupt Attribution", async (t) => {
  const world = await scratch(t);
  const repository = repositoryWithMain();
  const repoWorld = await World.prove(repository.path);
  const facet = Keiyaku.for({ cwd: world, repo: repository.path, home: world, environment });
  const bound = accepted(await facet.bind({ terms: document("true"), target: null, gates: ["verified", "reviewed"] }));
  const selector = bound.contractId;
  commitCandidate(repository, bound.worktreePath!);
  accepted(await facet.amend({ selector, reason: "Exercise invocation attribution.", edits: [{ oldText: "Call only the package-root API.", newText: "Invoke through the facet." }] }));
  const actorExecution = { provider: "test-provider", model: "review-model", effort: "low" };
  const actorEnvironment = { KEIYAKU_ACTOR_ID: FIRST, KEIYAKU_ACTOR_WORLD: world,
    KEIYAKU_ACTOR_PROVIDER: actorExecution.provider, KEIYAKU_ACTOR_MODEL: actorExecution.model,
    KEIYAKU_ACTOR_EFFORT: actorExecution.effort };
  const actorFacet = Keiyaku.for({ cwd: world, repo: repository.path, home: world, environment: actorEnvironment });
  accepted(await actorFacet.review({ selector, verdict: "unsatisfied", summary: "Additional work remains" }));
  assert.equal(await checkAdmission(facet.verify({ selector })), "admitted");
  assert.equal(await checkAdmission(facet.verify({ selector })), "reused");
  await facet.deliver({ selector, dryRun: true });
  accepted(await facet.deliver({ selector }));
  accepted(await facet.deliver({ selector }));
  accepted(await facet.abandon({ selector }));

  const git = await repositoryAt(repoWorld);
  const { entries } = await withGitDecodeChannel(git, (channel) => observeContractAt(git, channel, selector));
  assert.deepEqual(entries.map(({ kind }) => kind), ["bind", "amend", "attestation", "attestation", "deliver", "abandoned"]);
  const actions = ["bind", "amend", "review", "verify", "deliver", "abandon"];
  const provenance = entries.map((_entry, i) => i === 2
    ? { caller: akumaCaller(world), ...actorExecution }
    : { caller: ROOT, ...execution });
  assert.deepEqual((await listActions(repoWorld)).map(({ sequence: _sequence, ...row }) => row), entries.map((fact, i) => ({
    entityId: selector, action: actions[i], refId: fact.entry, at: fact.at, ...provenance[i],
  })));
  assert.deepEqual(await listActions(world), []);

  const page = await facet.history({ selector });
  assert.equal(page.kind, "contract");
  if (page.kind !== "contract") throw new Error("expected page");
  const journalRows = page.events.filter((event) => event.kind !== "dispatch");
  assert.deepEqual(journalRows.map((row) => row.attribution), provenance);
  const pure = await Keis.of(await Repo.at(repository.path)).kei(selector).history();
  assert.equal(pure.kind, "contract");
  if (pure.kind !== "contract") throw new Error("expected pure page");
  assert.ok(pure.events.every((row) => row.kind === "dispatch" || row.attribution === undefined));
  const runtime = { cwd: world, environment };
  const repoOption = ["--repo", repository.path];
  const text = await runCli(["history", selector, ...repoOption], runtime);
  assert.equal(text.exit, 0, text.stderr);
  assert.match(text.stdout, /· by pi:owner:session:o…/u);
  assert.match(text.stdout, new RegExp(`× review · by ${FIRST}\n +Additional work remains`, "u"));
  const json = await cliJson<ContractHistory>(["history", selector, ...repoOption], runtime);
  assert.deepEqual(json.value, page);
  for (const [index, row] of journalRows.entries()) {
    const exact = await facet.history({ selector, item: row.id });
    assert.equal(exact.kind, "contract-exact");
    if (exact.kind !== "contract-exact") throw new Error("expected exact history");
    assert.deepEqual(exact.event.attribution, provenance[index]);
    const cli = await runCli(["history", selector, row.id, ...repoOption], runtime);
    assert.equal(cli.exit, 0, cli.stderr);
    if (index === 2) {
      assert.ok(cli.stdout.includes(`  by  ${FIRST} · world ${world}`));
      assert.match(cli.stdout, /  runtime  test-provider · review-model · low/u);
    } else {
      assert.match(cli.stdout, /  by  pi:owner:session:one/u);
      assert.match(cli.stdout, /  runtime  pi · fixture-caller · high/u);
    }
    const exactJson = await cliJson<ContractHistory>(["history", selector, row.id, ...repoOption], runtime);
    assert.deepEqual(exactJson.value, exact);
  }

  const sameWorldFacet = Keiyaku.for({ cwd: world, repo: repository.path, home: world,
    environment: { ...actorEnvironment, KEIYAKU_ACTOR_WORLD: repoWorld } });
  const same = accepted(await sameWorldFacet.bind({ terms: document("true"), target: null, gates: ["reviewed"] }));
  const sameText = await runCli(["history", same.contractId, "1", ...repoOption], runtime);
  assert.equal(sameText.exit, 0, sameText.stderr);
  assert.ok(sameText.stdout.includes(`  by  ${FIRST}\n`));
  assert.doesNotMatch(sameText.stdout, /· world/u);
  const sameJson = await cliJson<ContractHistory>(["history", same.contractId, "1", ...repoOption], runtime);
  assert.equal(sameJson.value.kind, "contract-exact");
  if (sameJson.value.kind !== "contract-exact") throw new Error("expected exact history");
  assert.deepEqual(sameJson.value.event.attribution?.caller, akumaCaller(repoWorld));
  assert.equal(sameJson.value.world, repoWorld);
  const pureExact = await Keis.of(await Repo.at(repository.path)).kei(same.contractId).history({ item: "1" });
  assert.equal(pureExact.kind, "contract-exact");
  if (pureExact.kind !== "contract-exact") throw new Error("expected pure exact history");
  assert.equal(pureExact.world, undefined);
  assert.equal(pureExact.event.attribution, undefined);

  const unrecorded = accepted(await facet.bind({ terms: document("true"), target: null, gates: ["reviewed"] }));
  commitCandidate(repository, unrecorded.worktreePath!);
  assert.equal(await checkAdmission(facet.verify({ selector: unrecorded.contractId })), "unrecorded");
  assert.deepEqual((await listActions(repoWorld, { entityId: unrecorded.contractId })).map(({ action }) => action), ["bind"]);

  await writeFile(attributionDbPath(repoWorld), "not SQLite");
  accepted(await facet.abandon({ selector: unrecorded.contractId }));
  assert.equal(await readFile(attributionDbPath(repoWorld), "utf8"), "not SQLite");
  for (const item of [undefined, "1"]) {
    const history = await facet.history({ selector, ...(item === undefined ? {} : { item }) });
    assert.ok(history.kind === "contract" || history.kind === "contract-exact");
    assert.equal(history.attribution?.kind, "unavailable");
    assert.equal(history.attribution?.category, "authority-corruption");
    if (history.kind === "contract") {
      assert.ok(history.events.length > 0);
      assert.deepEqual(history.events.map((event) => event.kind), page.events.map((event) => event.kind));
    } else {
      assert.equal(history.event.kind, "bind");
    }
    const output = await runCli(["history", selector, ...(item === undefined ? [] : [item]), ...repoOption], runtime);
    assert.equal(output.exit, 0, output.stderr);
    assert.match(output.stdout, /! Attribution unavailable/u);
  }
  const journal = await withGitDecodeChannel(git, (channel) => observeContractAt(git, channel, unrecorded.contractId));
  assert.equal(journal.entries.at(-1)?.kind, "abandoned");

  const debts = Keiyaku.for({ cwd: world, home: world, environment });
  const structured = accepted(await debts.debtAdd({ title: "First issue" }));
  const documented = accepted(await debts.debtAddDocument({ markdown: "# Second issue\n\nRecord the issue.\n" }));
  assert.equal((await debts.debtUpdate({ debt: structured.id, state: "done" })).kind, "accepted");
  assert.deepEqual(await debts.debtUpdate({ debt: structured.id, state: "done" }), { kind: "accepted" });
  assert.equal((await debts.debtUpdate({ debt: "debt/not-present", state: "done" })).kind, "refused");
  assert.deepEqual((await listActions(world)).map(({ sequence: _seq, at: _at, ...row }) => row), [
    { entityId: structured.id, action: "debt.add", caller: ROOT, ...execution },
    { entityId: documented.id, action: "debt.add", caller: ROOT, ...execution },
    { entityId: structured.id, action: "debt.update", caller: ROOT, ...execution },
  ]);
  await writeFile(attributionDbPath(world), "not SQLite");
  assert.equal((await debts.debtUpdate({ debt: documented.id, title: "Third title" })).kind, "accepted");
  assert.equal((await debts.debtAdd({ title: "Created after corruption" })).kind, "accepted");
  assert.equal(await readFile(attributionDbPath(world), "utf8"), "not SQLite");
});

test("Contract history leaves missing Attribution absent", async (t) => {
  const repository = repositoryWithMain();
  const bound = accepted(await Keis.of(await Repo.at(repository.path)).bind({ terms: document(), target: null }));
  const elsewhere = await scratch(t);
  const world = await World.prove(repository.path);
  const path = attributionDbPath(world);
  await assert.rejects(lstat(path), { code: "ENOENT" });
  const facet = Keiyaku.for({ cwd: elsewhere, repo: repository.path, environment: {} });
  for (const item of [undefined, "1"]) {
    const history = await facet.history({ selector: bound.contractId, ...(item === undefined ? {} : { item }) });
    assert.ok(history.kind === "contract" || history.kind === "contract-exact");
    assert.equal(history.attribution, undefined);
    const rows = history.kind === "contract" ? history.events : [history.event];
    assert.ok(rows.every((row) => row.kind === "dispatch" || row.attribution === undefined));
  }
  await assert.rejects(lstat(path), { code: "ENOENT" });
  await assert.rejects(lstat(join(elsewhere, ".keiyaku")), { code: "ENOENT" });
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

test("missing and corrupt attribution authority stays explicit and is never repaired", async (t) => {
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

test("attribution reads retry through an exclusive SQLite lock while WAL observation proceeds", async (t) => {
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
  held.exec("PRAGMA journal_mode=WAL; BEGIN IMMEDIATE");
  const pending = recordAction(world, { ...mutation, refId: "after-release" });
  try {
    assert.deepEqual(await listActions(world), [{ ...mutation, sequence: 1 }]);
  } finally {
    held.exec("ROLLBACK");
    await pending;
  }
  assert.equal((await listActions(world)).at(-1)?.refId, "after-release");
});
