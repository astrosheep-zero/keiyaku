import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { syncBuiltinESMExports } from "node:module";
import url from "node:url";
import { isAbsolute, join, relative } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { countRunningAkuma } from "../src/akuma/akuma.js";
import { boundedMap, PAGE_POOL_SIZE } from "../src/akuma/read-pool.js";
import { breakBody, finishBodyIfIdle, readSoul, recordTell } from "../src/akuma/heart/index.js";
import { attributionDbPath } from "../src/attribution/index.js";
import { Akumas, Debts, Kanshi, Keis, Keiyaku, KeiyakuError, Repo, World } from "../src/index.js";
import type { AkumaCaller, BindOutcome, KanshiCountsOptions, KanshiScopeInput } from "../src/index.js";
import { allocatedHeart, bornDirectAkuma } from "./support/akuma-fixtures.js";
import { makeGitRepository } from "./support/git.js";
import { accepted, commitCandidate, document, repositoryWithMain } from "./support/library-verbs.js";
import { captureOutput } from "./support/cli-fixtures.js";
import { main } from "../src/cli/main.js";
import { contractMarkdown } from "./support/markdown.js";
import { temporaryDirectory } from "./support/process.js";
import { isolateUserHome } from "./support/user-home.js";

isolateUserHome();

async function traceGit<T>(path: string, action: () => Promise<T>) {
  writeFileSync(path, "");
  const previous = process.env.GIT_TRACE2_EVENT;
  process.env.GIT_TRACE2_EVENT = path;
  const start = performance.now();
  try {
    const value = await action();
    const events = readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const commands: string[][] = events.filter((event) => event.event === "start").map((event) => event.argv.slice(1));
    return { value, commands, wallMs: Math.round(performance.now() - start) };
  } finally {
    if (previous === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = previous;
  }
}

test("running counts probe the leash before narrow lifecycle evidence", async t => {
  const root = await World.at(temporaryDirectory(t, "kei-count-life-"));
  const createdAt = "2026-08-09T00:00:00.000Z";
  const settled = await bornDirectAkuma({ root, akumaName: "worker", draw: "abcd1234", createdAt });
  const finished = await settled.leash.recordBody(settled.paths, { leashTakenAt: createdAt });
  await finishBodyIfIdle(settled.paths, { sequence: finished.sequence, at: createdAt });
  settled.leash.release();
  const prepare = DatabaseSync.prototype.prepare;
  let reads = 0;
  t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    if (sql.includes("SELECT soul_json FROM soul")) reads++;
    return prepare.call(this, sql);
  });
  assert.equal(await countRunningAkuma(root), 0);
  assert.equal(reads, 0);
  writeFileSync(settled.paths.heart, "corrupt");
  assert.equal(await countRunningAkuma(root), 0);
  assert.equal(reads, 0);
  renameSync(settled.paths.leash, `${settled.paths.leash}.saved`);
  await assert.rejects(countRunningAkuma(root), /Cannot classify/);
  writeFileSync(settled.paths.leash, "corrupt");
  await assert.rejects(countRunningAkuma(root), /Cannot classify/);
  rmSync(settled.paths.leash);
  renameSync(`${settled.paths.leash}.saved`, settled.paths.leash);

  const running = await bornDirectAkuma({ root, akumaName: "worker", draw: "abcd1235", createdAt });
  t.after(() => running.leash.release());
  const body = await running.leash.recordBody(running.paths, { leashTakenAt: createdAt });
  reads = 0;
  assert.equal(await countRunningAkuma(root), 1);
  assert.equal(reads, 1);
  const db = new DatabaseSync(running.paths.heart);
  try {
    db.exec("DROP TABLE activity; DROP TABLE sessions; DROP TABLE tells; DROP TABLE surveillance");
    reads = 0;
    assert.equal(await countRunningAkuma(root), 1);
    assert.equal(reads, 1);
    db.prepare("INSERT INTO kills(body_sequence, evidence, at) VALUES (?, 'killed', ?)").run(body.sequence, createdAt);
    assert.equal(await countRunningAkuma(root), 0);
    db.exec("DELETE FROM kills");
    await running.leash.recordBodyHung(running.paths, { sequence: body.sequence, diagnostic: "cannot retire", at: createdAt });
    assert.equal(await countRunningAkuma(root), 0);
    db.exec("DROP TABLE bodies");
    await assert.rejects(countRunningAkuma(root), /Cannot classify/);
  } finally { db.close(); }
  writeFileSync(running.paths.heart, "corrupt");
  await assert.rejects(countRunningAkuma(root), /Cannot classify/);
});

test("a large synchronous read pool yields between completed batches", async () => {
  const members = Array.from({ length: 20 * PAGE_POOL_SIZE }, (_, i) => i);
  let finished = 0;
  const progress: number[] = [];
  const result = await boundedMap(members, async i => {
    if (i % PAGE_POOL_SIZE === 0) setImmediate(() => progress.push(finished));
    finished++;
    return i;
  });
  assert.deepEqual(result, members);
  assert.deepEqual(progress, members.filter(i => i > 0 && i % PAGE_POOL_SIZE === 0));
});

test("exact counts observe complete independent owners and isolate corrupt Hearts", async (context) => {
  const repository = makeGitRepository();
  context.after(() => rmSync(repository.path, { recursive: true, force: true }));
  repository.run(["commit", "--allow-empty", "--quiet", "-m", "initial"]);
  const repo = await Repo.at(repository.path);
  const world = await World.at(repository.path);
  const empty = await Kanshi.of({ world, repo }).counts();
  assert.deepEqual([empty.akuma, empty.contracts, empty.debts], [0, 0, 0]);
  const debts = Debts.of(world);
  const ready = accepted(await debts.add({ title: "Pioneer" })).id;
  accepted(await debts.add({ title: "Waiting", needs: [ready] }));
  for (let i = 0; i < 10; i++) accepted(await debts.add({ title: `Open ${i}` }));
  const done = accepted(await debts.add({ title: "Done" })).id;
  const drop = accepted(await debts.add({ title: "Drop" })).id;
  accepted(await debts.debt(done).update({ state: "done" }));
  accepted(await debts.debt(drop).update({ state: "drop" }));
  const active: Extract<BindOutcome, { kind: "accepted" }>[] = [];
  for (let i = 0; i < 11; i++) {
    // Keep the shared Contract target's workspace unchanged for the exact lag witness.
    const target = i < 8 ? "main" : active[2]!.contractId;
    active.push(accepted(await Keis.of(repo).bind({ target, terms: contractMarkdown(`Count ${i}`, {
      Intent: "Observe counts accurately.", Design: "owner", Region: "src/**",
    }), gates: ["reviewed"] })));
  }
  const waiting = active[0]!;
  assert.ok(waiting.worktreePath);
  commitCandidate(repository, waiting.worktreePath);
  accepted(await waiting.kei.deliver());
  const terminal = accepted(await Keis.of(repo).bind({ target: "main", terms: contractMarkdown("Terminal", {
    Intent: "Observe counts accurately.", Design: "owner", Region: "src/**",
  }), gates: [] }));
  await terminal.kei.abandon();
  let runningHeart = "";
  for (let i = 1; i <= 11; i++) {
    const running = await bornDirectAkuma({ root: world, akumaName: "worker", draw: i.toString(16).padStart(8, "0"), createdAt: "2026-08-09T00:00:00.000Z" });
    context.after(() => running.leash.release());
    runningHeart = running.paths.heart;
    await running.leash.recordBody(running.paths, { leashTakenAt: running.soul.createdAt });
  }
  const stopped = await bornDirectAkuma({ root: world, akumaName: "worker", draw: "000000ff", createdAt: "2026-08-09T00:00:00.000Z" });
  const body = await stopped.leash.recordBody(stopped.paths, { leashTakenAt: stopped.soul.createdAt });
  await breakBody(stopped.paths, { sequence: body.sequence, end: "put-down", at: stopped.soul.createdAt });
  stopped.leash.release();
  const sleeping = await bornDirectAkuma({ root: world, akumaName: "worker", draw: "000000fe", createdAt: stopped.soul.createdAt });
  const sleepingBody = await sleeping.leash.recordBody(sleeping.paths, { leashTakenAt: sleeping.soul.createdAt });
  await finishBodyIfIdle(sleeping.paths, { sequence: sleepingBody.sequence, at: sleeping.soul.createdAt });
  sleeping.leash.release();
  const report = await Kanshi.of({ world, repo }).counts();
  assert.deepEqual([report.akuma, report.contracts, report.debts], [11, 11, 12]);

  await context.test("Catalogue avoids physical Git reads and Board observes diff stats without addressed status", async () => {
    const view = Kanshi.of({ world, repo });
    const tracePath = join(repository.path, ".git", "status-trace.jsonl");
    const observed = await traceGit(tracePath, () => view.board());
    const board = observed.value.contracts;
    assert.ok(!("kind" in board), JSON.stringify(board));
    assert.deepEqual(new Set(board.rows?.map((row) => row.id)), new Set(active.map((bound) => bound.contractId)));
    const waitingRow = board.rows?.find((row) => row.id === waiting.contractId);
    assert.equal(waitingRow?.delivered, true);
    assert.deepEqual(waitingRow?.diffStat, { insertions: 1, deletions: 0 });
    assert.ok(board.rows?.every((row) => typeof row.lastActivityAt === "string"));
    const addressedOnly = (commands: string[][]) =>
      commands.filter((args) => args.includes("--porcelain=v2") || args.includes("rev-list"));
    const physical = (commands: string[][]) =>
      commands.filter((args) => args.includes("--porcelain=v2") || args.includes("rev-list") || args[0] === "-C");
    assert.deepEqual(addressedOnly(observed.commands), []);
    const catalogue = await traceGit(tracePath, () => Keis.of(repo).list({ limit: 10 }));
    assert.deepEqual(physical(catalogue.commands), []);
    assert.equal(catalogue.value.more, true);
    assert.equal(catalogue.value.rows?.length, 10);
    assert.deepEqual(catalogue.value.rows?.map((row) => row.id), board.rows?.slice(0, 10).map((row) => row.id));
    const selected = active.at(-1)!;
    const path = selected.worktreePath!;
    const targetPath = active[2]!.worktreePath;
    const exact = await traceGit(tracePath, () => view.contract(selected.contractId));
    const detail = exact.value;
    assert.ok(detail.kind === "contract");
    assert.equal(detail.id, selected.contractId);
    assert.equal(detail.worktreeState, "clean");
    assert.equal(detail.worktree, path);
    assert.equal(detail.targetBehind, 0);
    assert.equal(exact.commands.filter((args) => args.includes("--porcelain=v2")).length, 1);
    assert.ok(exact.commands.filter((args) => args[0] === "-C").every((args) => args[1] === path || args[1] === targetPath));


    renameSync(path, `${path}-missing`);
    try {
      const missingBoard = (await view.board()).contracts;
      assert.ok(!("kind" in missingBoard));
      assert.equal(missingBoard.rows?.length, 11);
      const missingBoardRow = missingBoard.rows?.find((row) => row.id === selected.contractId);
      assert.equal(missingBoardRow?.diffStat, undefined);
      assert.equal(typeof missingBoardRow?.lastActivityAt, "string");
      const missing = await view.contract(selected.contractId);
      assert.ok(missing.kind === "contract" && missing.worktreeState === "unavailable");
      assert.equal(missing.worktree, path);
      assert.equal(missing.targetBehind, "unknown");
      assert.equal((await view.counts()).contracts, 11);
      assert.deepEqual((await Keis.of(repo).list({ limit: 10 })).rows, catalogue.value.rows);
    } finally {
      renameSync(`${path}-missing`, path);
    }
  });

  writeFileSync(stopped.paths.heart, "corrupt");
  const intact = await Kanshi.of({ world, repo }).counts();
  assert.deepEqual([intact.akuma, intact.contracts, intact.debts], [report.akuma, report.contracts, report.debts]);
  const assertOnlyAkumaFailed = async () => {
    const broken = await Kanshi.of({ world, repo }).counts();
    assert.ok(typeof broken.akuma !== "number" && broken.akuma.kind === "failed");
    assert.deepEqual(broken.contracts, report.contracts);
    assert.deepEqual(broken.debts, report.debts);
  };
  const leashBytes = readFileSync(stopped.paths.leash);
  writeFileSync(stopped.paths.leash, "corrupt");
  await assertOnlyAkumaFailed();
  writeFileSync(stopped.paths.leash, leashBytes);
  writeFileSync(runningHeart, "corrupt");
  await assertOnlyAkumaFailed();
});

test("absence, explicit Repo and crossing validation remain independent", async (context) => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "counts-world-")));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const world = await World.prove(directory);
  const absent = await Kanshi.of({ world }).counts();
  assert.deepEqual([absent.akuma, absent.contracts, absent.debts], Array(3).fill({ kind: "absent" }));
  const invocation = Keiyaku.for({ cwd: directory, environment: {} });
  await assert.rejects(invocation.run("status", {}), /no Git world/u);
  const status = await captureOutput(() => main(["-C", directory, "status"]));
  assert.notEqual(status.exit, 0);
  assert.match(status.stderr, /no Git world/u);
  assert.equal(existsSync(join(directory, ".keiyaku")), false);
  const repository = makeGitRepository();
  context.after(() => rmSync(repository.path, { recursive: true, force: true }));
  repository.run(["commit", "--allow-empty", "--quiet", "-m", "initial"]);
  const outsideStatus = await captureOutput(() => main(["-C", repository.path, "status"]));
  assert.equal(outsideStatus.exit, 64);
  assert.match(outsideStatus.stderr, /Contract/u);
  const repo = await Repo.at(repository.path);
  const independent = await Kanshi.of({ world: null, repo }).counts();
  assert.equal(independent.contracts, 0);
  assert.deepEqual(independent.akuma, { kind: "absent" });
  const call = (value: unknown) => Kanshi.of(value as KanshiScopeInput).counts();
  assert.throws(
    () => call({ world: directory, repo: {} }),
    (error: unknown) => error instanceof KeiyakuError && error.category === "invalid-input",
  );
  assert.throws(
    () => call({ world: directory, extra: true }),
    (error: unknown) => error instanceof KeiyakuError && error.category === "invalid-input",
  );
  await assert.rejects(call({ world: `${directory}/.` }));
  assert.deepEqual((await Kanshi.of({ world }).counts()).debts, { kind: "absent" });
  const selection = { akumaCaller: { kind: "external", integration: "pi", id: "S" } } as const;
  assert.deepEqual((await Kanshi.of({ world }).counts(selection)).akuma, { kind: "absent" });
  await assert.rejects(Kanshi.of({ world }).counts({ akumaCaller: {} } as KanshiCountsOptions),
    (error: unknown) => error instanceof KeiyakuError && error.category === "invalid-input");
  await World.at(world);
  const established = await Kanshi.of({ world, repo }).counts();
  assert.deepEqual([established.contracts, established.akuma, established.debts], [0, 0, 0]);
  assert.equal(existsSync(join(repository.path, ".keiyaku")), false);
  mkdirSync(join(world, ".keiyaku", "akuma"), { recursive: true });
  writeFileSync(join(world, ".keiyaku", "akuma", "run"), "not a directory");
  const unavailable = await Kanshi.of({ world }).counts(selection);
  assert.ok(typeof unavailable.akuma !== "number" && unavailable.akuma.kind === "failed");
  assert.equal(unavailable.debts, 0);
});

test("addressed status retains unmerged index evidence after merge metadata is removed and refuses a missing index", async () => {
  const repository = repositoryWithMain({ files: { "shared.txt": "base\n" } });
  const repo = await Repo.at(repository.path);
  const bound = accepted(await Keis.of(repo).bind({ terms: document(), target: "main", gates: ["reviewed"] }));
  const path = bound.worktreePath!;
  writeFileSync(join(path, "shared.txt"), "candidate\n");
  repository.run(["-C", path, "commit", "-qam", "candidate"]);
  writeFileSync(join(repository.path, "shared.txt"), "target\n");
  repository.run(["commit", "-qam", "target"]);
  assert.equal((await bound.kei.deliver({ materializeConflict: true })).kind, "handoff");
  const admin = repository.run(["-C", path, "rev-parse", "--path-format=absolute", "--git-dir"]).trim();
  repository.run(["-c", "worktree.useRelativePaths=true", "worktree", "repair", path]);
  const backlink = join(admin, "gitdir");
  if (isAbsolute(readFileSync(backlink, "utf8").trim())) writeFileSync(backlink, `${relative(admin, join(path, ".git"))}\n`);
  repository.run(["-C", path, "merge", "--quit"]);
  const index = join(admin, "index");
  const unmerged = repository.run(["-C", path, "ls-files", "-u"]);
  assert.notEqual(unmerged, "");
  const view = Kanshi.of({ repo });
  const status = await view.contract(bound.contractId);
  assert.ok(status.kind === "contract");
  assert.equal(status.worktreeState, "dirty");
  assert.deepEqual(status.conflicts, ["shared.txt"]);
  assert.deepEqual(status, { ...await bound.kei.observe(), requiredBy: [] });
  assert.equal(repository.run(["-C", path, "ls-files", "-u"]), unmerged);
  renameSync(index, `${index}.fixture`);
  try {
    const unavailable = await view.contract(bound.contractId);
    assert.ok(unavailable.kind === "contract");
    assert.equal(unavailable.worktree, path);
    assert.equal(unavailable.worktreeState, "unavailable");
    assert.equal(unavailable.conflicts, undefined);
    assert.match(unavailable.warnings?.join("\n") ?? "", /index/u);
    assert.equal((await view.counts()).contracts, 1);
    assert.equal(existsSync(index), false);
  } finally {
    renameSync(`${index}.fixture`, index);
  }
});

test("caller counts open no Heart or leash outside the Attribution fleet", async (t) => {
  const world = await World.at(temporaryDirectory(t, "counts-sparse-"));
  const createdAt = "2026-08-09T00:00:00.000Z";
  const root = await allocatedHeart(world, "worker", "00000001");
  const rootCaller: AkumaCaller = { kind: "akuma", world, akumaId: root.id };
  const parent = await bornDirectAkuma({ root: world, akumaName: "worker", draw: "00000002", createdAt, caller: rootCaller });
  const parentBody = await parent.leash.recordBody(parent.paths, { leashTakenAt: createdAt });
  await finishBodyIfIdle(parent.paths, { sequence: parentBody.sequence, at: createdAt });
  parent.leash.release();
  const child = await bornDirectAkuma({ root: world, akumaName: "worker", draw: "00000003", createdAt,
    caller: { kind: "akuma", world, akumaId: parent.id } });
  t.after(() => child.leash.release());
  await child.leash.recordBody(child.paths, { leashTakenAt: createdAt });
  const unrelated = await bornDirectAkuma({ root: world, akumaName: "worker", draw: "00000004", createdAt });
  unrelated.leash.release();
  const pathToFileURL = url.pathToFileURL;
  const opened: string[] = [];
  const spy = t.mock.method(url, "pathToFileURL", (path: string, options?: { windows?: boolean }) => {
    opened.push(path);
    return pathToFileURL(path, options);
  });
  syncBuiltinESMExports();
  try {
    const counts = () => Kanshi.of({ world }).counts({ akumaCaller: rootCaller });
    assert.equal((await counts()).akuma, 1);
    assert.ok(!opened.includes(parent.paths.heart));
    assert.ok(opened.includes(child.paths.heart));
    assert.ok(!opened.includes(unrelated.paths.heart));
    assert.ok(!opened.includes(unrelated.paths.leash));
    assert.ok(!opened.includes(root.paths.heart));
    assert.ok(!opened.includes(root.paths.leash));
    opened.length = 0;
    const roster = await Akumas.of(world).list({ caller: rootCaller, selection: "all" });
    assert.deepEqual(roster.rows?.map(({ id }) => id).sort(), [parent.id, child.id]);
    assert.ok(!opened.includes(unrelated.paths.heart) && !opened.includes(unrelated.paths.leash));
    child.leash.release();
    opened.length = 0;
    assert.equal((await counts()).akuma, 0);
    assert.ok(!opened.some((path) => path.endsWith("heart.db")));
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
  }
});

test("caller running count preserves readable ancestry beyond the display bound", async (context) => {
  const world = await World.at(temporaryDirectory(context, "counts-caller-"));
  const root: AkumaCaller = { kind: "external", integration: "pi", id: "flagship" };
  const kanshi = Kanshi.of({ world });
  const selected = () => kanshi.counts({ akumaCaller: root });
  assert.equal((await selected()).akuma, 0);
  let draw = 0;
  const born = async (akumaName: string, caller?: AkumaCaller) => {
    const child = await bornDirectAkuma({
      root: world,
      akumaName,
      draw: (++draw).toString(16).padStart(8, "0"),
      createdAt: "2026-08-09T00:00:00.000Z",
      ...(caller === undefined ? {} : { caller }),
    });
    context.after(() => child.leash.release());
    const body = await child.leash.recordBody(child.paths, { leashTakenAt: child.soul.createdAt });
    return { ...child, body, caller: { kind: "akuma", world, akumaId: child.id } as const };
  };
  const ancestor = await born("worker", root);
  await finishBodyIfIdle(ancestor.paths, { sequence: ancestor.body.sequence, at: ancestor.soul.createdAt });
  ancestor.leash.release();
  const branch = await born("child", ancestor.caller);
  await born("grandchild", branch.caller);
  for (let i = 0; i < 9; i++) await born("peer", ancestor.caller);
  const unrelated = await born("outside");
  await recordTell(unrelated.paths, {
    kind: "tell",
    id: "not-a-parent",
    body: "hello",
    recordedAt: unrelated.soul.createdAt,
    initiator: "pi:flagship",
  });
  const hung = await born("hung", ancestor.caller);
  await hung.leash.recordBodyHung(hung.paths, {
    sequence: hung.body.sequence,
    diagnostic: "cannot retire",
    at: hung.soul.createdAt,
  });
  assert.equal((await selected()).akuma, 11);
  assert.equal((await kanshi.counts({ akumaCaller: ancestor.caller })).akuma, 11);
  // A life failure must not erase the recorded caller edge to descendants.
  const database = new DatabaseSync(ancestor.paths.heart);
  try {
    database.exec("DROP TABLE bodies");
  } finally {
    database.close();
  }
  assert.equal((await readSoul(ancestor.paths))?.id, ancestor.id);
  assert.equal((await selected()).akuma, 11);
  assert.equal((await kanshi.counts()).akuma, 12);
  writeFileSync(ancestor.paths.heart, "corrupt");
  unrelated.leash.release();
  writeFileSync(unrelated.paths.heart, "corrupt");
  assert.equal((await selected()).akuma, 11);
  await born("direct", root);
  assert.equal((await selected()).akuma, 12);
  writeFileSync(attributionDbPath(world), "not SQLite");
  const degraded = await selected();
  assert.ok(typeof degraded.akuma === "object" && degraded.akuma.kind === "failed");
  assert.match(degraded.akuma.failure.message, /Attribution/u);
  assert.equal(degraded.debts, 0);
});
