import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { Akumas, Keis, Keiyaku, Repo, World } from "../src/index.js";
import type { InvocationWaitResult } from "../src/library/keiyaku-wait.js";
import { appendActivity, beginTurn, endTurn, finishBodyIfIdle } from "../src/akuma/heart/index.js";
import { GIT_REF } from "../src/git/read-observation.js";
import { publishDispatch } from "../src/dispatch/index.js";
import { repositoryAt } from "../src/git/repository.js";
import { moveAlias } from "../src/alias/index.js";
import { parseAkumaAlias } from "../src/identity/selector.js";
import { classifyVerb } from "../src/library/keiyaku-verbs.js";
import { renderVerb } from "../src/cli/render/verbs.js";
import { KeiyakuError } from "../src/errors.js";
import { bornBody, bornLineageAkuma } from "./support/akuma-fixtures.js";
import { withWaitDriver } from "./support/contract-wait.js";
import { withGitShim } from "./support/git.js";
import { accepted, document, repositoryWithMain } from "./support/library-verbs.js";
import { temporaryDirectory } from "./support/process.js";
import { modelOutputSchemas, projectModelOutput } from "../src/library/model-tools.js";
import { assertWireConformance } from "./support/schema-parity.js";

const AT = "2026-11-16T00:00:00.000Z";
const BASELINE = "SELECT sequence FROM reports ORDER BY sequence DESC LIMIT 1";
const AFTER = "FROM reports WHERE sequence > ? ORDER BY sequence DESC LIMIT 1";

async function fixture(t: TestContext) {
  const repository = repositoryWithMain();
  const world = await World.at(repository.path);
  const home = temporaryDirectory(t, "mixed-wait-home-");
  writeFileSync(join(world, ".keiyaku", "settings.json"), JSON.stringify({ plugins: {} }));
  const environment = { HOME: home, USERPROFILE: home, KEIYAKU_HOME: home };
  const repo = await Repo.at(repository.path);
  const bound = accepted(await Keis.of(repo).bind({ terms: document(), target: null, gates: ["reviewed"] }));
  const worker = await bornBody(world, "abcd0001", AT);
  t.after(() => worker.holder.release());
  const facet = (gitPath?: string) => Keiyaku.for({ cwd: world, home, environment: {
    ...environment, ...(gitPath === undefined ? {} : { KEIYAKU_GIT_PATH: gitPath }),
  } });
  const finish = async () => {
    assert.equal((await finishBodyIfIdle(worker.allocated.paths, { sequence: worker.body.sequence, at: AT })).kind, "finished");
    worker.holder.release();
  };
  const amend = async () =>
    accepted(
      await bound.kei.amend({
        edits: [{ old: "Keep the CLI from owning a second lifecycle.", new: "Witness this journal change." }],
      }),
    );
  return { repository, world, bound, worker, facet, finish, amend };
}

function subjects(value: InvocationWaitResult) {
  return value.members.map(member => "akuma" in member ? member.akuma : member.contract);
}

/** Explicit barrier on the retained-Heart statements a wait itself prepares. */
function watchSql(t: TestContext) {
  const statements: string[] = [];
  const waiting: { fragment: string; count: number; hit: () => void }[] = [];
  const prepare = DatabaseSync.prototype.prepare;
  const mock = t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    statements.push(sql);
    for (const entry of waiting)
      if (statements.filter(statement => statement.includes(entry.fragment)).length >= entry.count) entry.hit();
    return prepare.call(this, sql);
  });
  const seen = (fragment: string) => statements.filter(statement => statement.includes(fragment)).length;
  return {
    seen,
    until: (fragment: string, count: number) => seen(fragment) >= count
      ? Promise.resolve()
      : new Promise<void>(done => waiting.push({ fragment, count, hit: done })),
    restore: () => mock.mock.restore(),
  };
}

/** A wait that settles before its explicit barrier is broken. */
const barrier = (pending: Promise<unknown>, awaited: Promise<unknown>, message: string) =>
  Promise.race([awaited, pending.then(() => assert.fail(message))]);

test("mixed any wakes from either native owner; all retains its original Contract baseline", async t => {
  const f = await fixture(t);
  const selectors = [f.bound.contractId, f.worker.allocated.id];
  const paths = f.worker.allocated.paths;
  const sql = watchSql(t);
  try {
    await withWaitDriver(t, f.world, 10_000, async ({ gitPath, reads, reset, within, expire }) => {
      const facet = f.facet(gitPath);
      const turn = await beginTurn(paths, { bodySequence: f.worker.body.sequence, startedAt: AT });
      const append = (event: Parameters<typeof appendActivity>[1]["event"]) =>
        appendActivity(paths, { turnSequence: turn.sequence, at: AT, event });
      await append({ type: "assistant", text: "working before the wait" });
      const tool = { type: "tool", name: "bash", id: "active", call: { kind: "run", command: "npm test" } } as const;
      const active = await append({ ...tool, phase: "started" });
      const anchor = { kind: "running", id: active, at: AT, text: "$ npm test" };

      const first = within(() => facet.wait({ selectors, duration: "10s" }));
      await barrier(first, Promise.all([reads(), sql.until(AFTER, sql.seen(AFTER) + 1)]),
        "mixed wait stopped before both native observations");
      const dispatch = await publishDispatch({
        repository: await repositoryAt(f.world), akumaId: f.worker.allocated.id, contractId: f.bound.contractId,
      });
      assert.equal(dispatch.kind, "dispatched");
      await f.amend();
      const changed = await first;
      assert.deepEqual(subjects(changed), selectors);
      const contract = changed.members[0];
      assert.ok(contract && "contract" in contract);
      assert.equal(contract.state, "changed");
      assert.equal(contract.title, "Library verbs");
      assert.equal(contract.phase, "bound");
      assert.deepEqual(contract.gates, [{ gate: "reviewed", current: "missing" }]);
      const running = changed.members[1];
      assert.ok(running?.state === "running" && !("contract" in running));
      assert.equal(running.turn, `turn/${turn.sequence}`);
      assert.equal(running.quiet, true);
      assert.deepEqual(running.events, [anchor]);

      const api = Akumas.of(f.world);
      const worker = api.akuma(f.worker.allocated.id);
      const unrelated = await bornBody(f.world, "abcd0002", AT);
      t.after(() => unrelated.holder.release());
      await beginTurn(unrelated.allocated.paths, { bodySequence: unrelated.body.sequence, startedAt: AT });
      assert.equal((await worker.report("old report")).kind, "recorded");

      const reportInput = { selectors, completion: "all" as const };
      const baseline = () => sql.until(BASELINE, sql.seen(BASELINE) + 1);
      const reportedWait = within(() => facet.wait({ ...reportInput, duration: "10s" }));
      await barrier(reportedWait, baseline(), "wait stopped before its report baseline");
      const head = "a new milestone\n  details ";
      const marker = "\u{1f642}";
      const tail = "\nline three\nline four\nline five, past the ordinary preview";
      const reportText = head + marker.repeat(400) + tail;
      const received = [];
      for (let i = 0; i < 31; i++) {
        const text = `wait step ${i}`;
        received.push({ kind: "thought", id: await append({ type: "thought", text }), at: AT, text });
      }
      const done = { ...tool, id: "quiet-tool" };
      await append({ ...done, phase: "started" });
      await append({ ...done, phase: "completed", result: { status: "ok" } });
      const admitted = await worker.report(reportText);
      assert.ok(admitted.kind === "recorded");
      const reported = await reportedWait;
      assert.equal(reported.elapsedMs, 0, "the report woke the wait while its deadline stayed unexpired");
      assert.equal(reported.members[0]?.state, "waiting");
      const member = reported.members[1];
      assert.ok(member?.state === "running" && "akuma" in member);
      assert.deepEqual(member.report, { report: admitted.reportId, text: reportText });
      assert.equal(member.quiet, undefined);
      assert.ok(member.events !== undefined && !("reason" in member.events));
      assert.deepEqual(member.events.slice(0, -1), [
        { kind: "gap", count: 2 }, ...received.slice(2), { kind: "gap", count: 1 },
      ]);
      const activity = member.events.at(-1);
      assert.ok(activity?.kind === "report");
      assert.equal(activity.address, admitted.reportId);
      assert.ok(activity.text.endsWith("\u2026"));
      assert.ok(!activity.text.includes("line five"));
      const completion = { kind: "returned", value: reported } as const;
      assert.equal(classifyVerb("wait", completion), "incomplete");
      const rendered = renderVerb("wait", reportInput, completion, { columns: 100, color: false });
      assert.equal(rendered.split(admitted.reportId).length - 1, 1, rendered);
      assert.equal(rendered.split("a new milestone").length - 1, 1, rendered);
      assert.match(rendered, /line five, past the ordinary preview/u);

      const laterWait = within(() => facet.wait({ ...reportInput, duration: "10s" }));
      await barrier(laterWait, baseline(), "wait stopped before its second report baseline");
      assert.equal((await api.akuma(unrelated.allocated.id).report("not a selected member")).kind, "recorded");
      await append({ ...tool, phase: "completed", result: { status: "ok" } });
      await barrier(laterWait, sql.until(AFTER, sql.seen(AFTER) + 1), "wait never reached another report round");
      expire();
      const later = await laterWait;
      assert.ok(later.members.every(member => !("report" in member)),
        "the next invocation does not replay a retained report and does not wake on an unrelated report");
      assert.equal(later.elapsedMs, 10_000);
      const omitted = later.members[1];
      assert.ok(omitted?.state === "running");
      assert.equal(omitted.quiet, undefined, "a completion across the baseline is still new activity");
      assert.deepEqual(omitted.events, [{ kind: "gap", count: 1 }]);

      const missingInput = { selectors: ["kei/not-present", f.worker.allocated.id], duration: "0ms" };
      const incomplete = await facet.wait(missingInput);
      assert.deepEqual(incomplete.members[0], { contract: "kei/not-present", state: "missing" });
      assert.equal(incomplete.members[1]?.state, "running");
      assert.equal(classifyVerb("wait", { kind: "returned", value: incomplete }), "incomplete");

      reset();
      const second = within(() => facet.wait({ selectors, duration: "10s" }));
      await reads();
      await endTurn(paths, {
        turnSequence: turn.sequence,
        completedAt: AT,
        outcome: { kind: "answered", answer: "finished", session: { sessionId: "worker" } },
      });
      await f.finish();
      const completed = await second;
      const terminal = completed.members[1];
      assert.ok(terminal?.state === "done");
      assert.equal(terminal.turn, `turn/${turn.sequence}`);
      assert.equal(terminal.answer, "finished");
      assert.notEqual(completed.members[0]?.state, "changed");
      assertWireConformance(modelOutputSchemas.wait, projectModelOutput("wait", completed));

      const failed = await facet.wait(missingInput);
      assert.equal(failed.members[0]?.state, "missing");
      assert.equal(failed.members[1]?.state, "done");
      assert.equal(classifyVerb("wait", { kind: "returned", value: failed }), "failed");
    });
  } finally {
    sql.restore();
  }
});

test("an unbounded mixed wait reports only activity since its first observation", { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const { id, paths } = f.worker.allocated;
  const turn = await beginTurn(paths, { bodySequence: f.worker.body.sequence, startedAt: AT });
  const append = (text: string) =>
    appendActivity(paths, { turnSequence: turn.sequence, at: AT, event: { type: "assistant", text } });
  await append("before wait");
  const sql = watchSql(t);
  t.after(sql.restore);

  const waiting = f.facet().wait({ selectors: [f.bound.contractId, id] }, { signal: t.signal });
  await barrier(waiting, sql.until(BASELINE, 1), "unbounded wait exited before sampling its baseline");
  const text = "during wait";
  const said = await append(text);
  const grapheme = "e\u0301";
  const report = await Akumas.of(f.world).akuma(id).report(grapheme.repeat(4_001));
  assert.ok(report.kind === "recorded");
  const [contract, worker] = (await waiting).members;
  assert.equal(contract?.state, "waiting");
  assert.ok(worker?.state === "running");
  assert.equal(worker.turnTiming, undefined);
  assert.ok(worker.events !== undefined && !("reason" in worker.events));
  assert.deepEqual(worker.events.slice(0, -1), [{ kind: "said", id: said, at: AT, text }]);
  const last = worker.events.at(-1);
  assert.ok(last?.kind === "report" && last.address === report.reportId);
  assert.deepEqual(worker.report, { report: report.reportId, text: `${grapheme.repeat(3_999)}\u2026` });
});

test("mixed all waits for both members, freezing aliases/globs and first-seen order", async t => {
  const f = await fixture(t);
  await moveAlias({ world: f.world, alias: parseAkumaAlias("@worker"), akumaId: f.worker.allocated.id });
  await withWaitDriver(t, f.world, 10_000, async ({ gitPath, reads, reset, within }) => {
    const pending = within(() => f.facet(gitPath).wait({
      selectors: ["@worker", f.bound.contractId, "aku/claude/*", f.bound.contractId], completion: "all", duration: "10s",
    }));
    await reads();
    const peer = await bornLineageAkuma({ root: f.world, akumaName: "claude", draw: "abcd0002", createdAt: AT });
    await moveAlias({ world: f.world, alias: parseAkumaAlias("@worker"), akumaId: peer.id });
    await f.amend();
    reset();
    await reads(2);
    await f.finish();
    const result = await pending;
    assert.deepEqual(subjects(result), [f.worker.allocated.id, f.bound.contractId]);
    assert.deepEqual(result.members.map(({ state }) => state), ["idle", "changed"]);
    assert.equal("akuma" in result.members[0]! ? result.members[0].alias : undefined, "@worker");
    assertWireConformance(modelOutputSchemas.wait, projectModelOutput("wait", result));
  });
});

test("a failed peer observation remains identified failure, not group completion", async t => {
  const f = await fixture(t);
  // Drive the failed peer through real owner reads before expiring the deadline.
  await withWaitDriver(t, f.world, 1400, async ({ gitPath, reads, reset, within, expire }) => {
    const teardown = new AbortController();
    const pending = within(() => f.facet(gitPath).wait(
      { selectors: [f.bound.contractId, f.worker.allocated.id], completion: "all", duration: "1400ms" },
      { signal: AbortSignal.any([AbortSignal.timeout(30_000), teardown.signal]) },
    ));
    let result: InvocationWaitResult;
    try {
      await reads();
      const baseline = f.repository.run(["rev-parse", GIT_REF]).trim();
      renameSync(f.worker.allocated.paths.heart, `${f.worker.allocated.paths.heart}.retained`);
      writeFileSync(f.worker.allocated.paths.heart, "not a Heart database\n");
      accepted(await f.bound.kei.abandon());
      assert.notEqual(f.repository.run(["rev-parse", GIT_REF]).trim(), baseline,
        "the abandoned journal moved the epoch the wait reads");
      reset();
      await reads(2);
      expire();
      result = await pending;
    } finally {
      teardown.abort();
      await pending.catch(() => {});
    }
    assert.equal(result.members[0]?.state, "abandoned");
    const peer = result.members[1];
    assert.ok(peer?.state === "unavailable" && "akuma" in peer);
    assert.equal(peer.akuma, f.worker.allocated.id);
    assert.match(peer.reason ?? "", /not a database/u);
    assert.equal(classifyVerb("wait", { kind: "returned", value: result }), "failed");
  });
});

test("a zero-bound mixed wait reports missing and unreadable peers beside an active Contract", async t => {
  const f = await fixture(t);
  const ghost = "aku/ghost/00000000";
  const unreadable = await bornBody(f.world, "abcd0003", AT);
  unreadable.holder.release();
  renameSync(unreadable.allocated.paths.heart, `${unreadable.allocated.paths.heart}.retained`);
  writeFileSync(unreadable.allocated.paths.heart, "not a Heart database\n");

  const selectors = [f.bound.contractId, ghost, unreadable.allocated.id];
  const result = await f.facet().wait({ selectors, duration: "0ms" });
  assert.deepEqual(subjects(result), selectors);
  assert.equal(result.members[0]?.state, "waiting");
  assert.deepEqual(result.members[1], { akuma: ghost, state: "missing" });
  const heart = result.members[2];
  assert.ok(heart?.state === "unavailable" && "akuma" in heart);
  assert.equal(heart.akuma, unreadable.allocated.id);
  assert.match(heart.reason ?? "", /not a database/u);
});

test("caller cancellation retains independent owner failures and stops no work", async t => {
  const f = await fixture(t);
  const selectors = [f.bound.contractId, f.worker.allocated.id];
  const expectAborted = (callerReason: Error, other: Error | RegExp) => (error: unknown) => {
    assert.ok(error instanceof KeiyakuError && error.category === "aborted");
    assert.ok(error.cause instanceof AggregateError);
    assert.equal(error.cause.cause, callerReason);
    assert.equal(error.cause.errors[0], callerReason);
    assert.equal(error.cause.errors.length, 2);
    if (other instanceof Error) assert.equal(error.cause.errors[1], other);
    else assert.match((error.cause.errors[1] as Error).message, other);
    return true;
  };

  const reason = new Error("caller stopped observing");
  const controller = new AbortController();
  const emit = ChildProcess.prototype.emit;
  t.mock.method(ChildProcess.prototype, "emit", function (this: ChildProcess, event: string, ...args: unknown[]) {
    const emitted = emit.call(this, event, ...args);
    if (event === "close" && args[0] === 73) controller.abort(reason);
    return emitted;
  });
  await withGitShim('if [ "$1 $2" = "cat-file --batch" ]; then echo independent Git failure >&2; exit 73; fi\nexec "$KEIYAKU_REAL_GIT" "$@"', {}, async gitPath => {
    await assert.rejects(f.facet(gitPath).wait({ selectors, completion: "all" }, { signal: controller.signal }),
      expectAborted(reason, /independent Git failure/u));
  });
  t.mock.restoreAll();
  assert.equal((await Akumas.of(f.world).status({ akuma: f.worker.allocated.id })).life, "running");

  await f.finish();
  const heartReason = new Error("caller stopped at the free-leash release");
  const failure = new Error("independent native leash close failure");
  const heartController = new AbortController();
  const close = DatabaseSync.prototype.close;
  let retired = 0;
  let cancel = false;
  t.mock.method(DatabaseSync.prototype, "close", function (this: DatabaseSync) {
    const ownLeash = this.location() === f.worker.allocated.paths.leash;
    close.call(this);
    if (ownLeash) {
      retired++;
      if (cancel) heartController.abort(heartReason);
      throw failure;
    }
  });
  const input = { selectors, completion: "all" as const };
  const observed = await f.facet().wait({ ...input, duration: "0ms" });
  assert.deepEqual(observed.members[1], { akuma: f.worker.allocated.id, state: "unavailable", reason: failure.message });
  assert.equal(retired, 1);
  cancel = true;
  await assert.rejects(f.facet().wait(input, { signal: heartController.signal }), expectAborted(heartReason, failure));
  assert.equal(retired, 2);
});
