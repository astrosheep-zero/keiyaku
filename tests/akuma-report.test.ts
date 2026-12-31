import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { Akumas, Keiyaku, KeiyakuError, type AkumaReportResult } from "../src/index.js";
import { AkumaOwner } from "../src/akuma/akuma-owner.js";
import { readAkumaWork } from "../src/akuma/akuma-observe.js";
import { moveAlias } from "../src/alias/index.js";
import { parseAkumaAlias } from "../src/identity/selector.js";
import { modelOutputSchemas, projectModelOutput } from "../src/library/model-tools.js";
import { invocationWaitNormalResultSchema } from "../src/library/keiyaku-wait.js";
import { activitySlice, appendActivity, beginTurn, endTurn, finishBodyIfIdle, readHeart, recordReport, recordSurveillance, recordTell } from "../src/akuma/heart/index.js";
import { insertActivityFact } from "../src/akuma/heart/rows.js";
import { withHeartTransaction } from "../src/akuma/heart/storage.js";
import { pruneActivityFacts } from "../src/akuma/heart/timeline.js";
import { parsePublicHistoryId } from "../src/akuma/identity.js";
import { akumaExecutionEnvironment } from "../src/akuma/providers/execution-environment.js";
import { parseArgv } from "../src/cli/parse.js";
import { pluginRuntime } from "../src/plugin/runtime.js";
import { Settings } from "../src/settings.js";
import { World } from "../src/world.js";
import { bornBody, bornDirectAkuma, bornLineageAkuma, allocatedHeart, claudeBodyLaunch, driveWithTell, noBodyLaunch } from "./support/akuma-fixtures.js";
import { createProviderAttempt } from "../src/akuma/provider.js";
import { fixtureAdapter } from "./support/akuma-tell.js";
import { cliJson, runCli } from "./support/cli-fixtures.js";
import { deferred, temporaryDirectory } from "./support/process.js";
import { isolateUserHome } from "./support/user-home.js";

isolateUserHome();

const AT = "2026-10-30T00:00:00.000Z";

async function reportFixture(root: string, suffix: string, initiator?: string) {
  const world = await World.at(root);
  const born = await bornBody(root, suffix, AT);
  const turn = await beginTurn(born.allocated.paths, {
    bodySequence: born.body.sequence, startedAt: AT,
    ...(initiator === undefined ? {} : { initiator }),
  });
  // Own the whole plugin selection rather than inheriting machine user settings.
  writeFileSync(join(world, ".keiyaku", "settings.json"), JSON.stringify({ plugins: {} }));
  await pluginRuntime({ world, settings: await Settings.load({ cwd: world, home: join(root, "empty-home") }) });
  return { ...born, world, turn, execution: { bodySequence: born.body.sequence, turnSequence: turn.sequence } };
}

test("a driven Body supplies exact execution to a real reporting CLI child before its final answer", async (context) => {
  const root = temporaryDirectory(context, "keiyaku-report-driven-");
  const world = await World.at(root);
  writeFileSync(join(world, ".keiyaku", "settings.json"), JSON.stringify({ plugins: {} }));
  const allocated = await allocatedHeart(root, "claude", "feed0007");
  const cli = fileURLToPath(new URL(`../src/cli/index.${import.meta.url.endsWith(".ts") ? "ts" : "js"}`, import.meta.url));
  const adapter = fixtureAdapter(input => createProviderAttempt(input.signal, async (custody) => {
    assert.ok(input.execution, "Body must freeze its exact admitted context before provider work");
    const environment = akumaExecutionEnvironment(process.env, {}, [], input.execution);
    const child = await promisify(execFile)(process.execPath, [
      ...(import.meta.url.endsWith(".ts") ? ["--import", import.meta.resolve("tsx")] : []),
      cli, "report", "milestone from actual child", "--json",
    ], { cwd: root, env: environment });
    const recorded = JSON.parse(child.stdout) as AkumaReportResult;
    assert.equal(recorded.kind, "recorded");
    custody.own({ closed: Promise.resolve(), forceDispose: async () => {} });
    return {
      admission: { fence: "report-child-turn" },
      events: { async *[Symbol.asyncIterator]() {
        yield { type: "session" as const, coordinate: { sessionId: "report-child-native" } };
      } },
      completion: Promise.resolve({ kind: "answered" as const, answer: "final, not the report" }),
    };
  }));
  await driveWithTell(claudeBodyLaunch(allocated, root), "work", adapter, {
    world,
  });
  const akuma = Akumas.of(world).akuma(allocated.id);
  assert.equal((await akuma.status()).life, "asleep");
  const history = await akuma.history();
  assert.ok(history.events.some(row => row.text.includes("milestone from actual child")));
  const latest = await Akumas.of(world).history({ akuma: akuma.id, last: true });
  assert.ok(latest.kind === "akuma-answer");
  assert.equal(latest.answer, "final, not the report");
});

test("native report is a distinct durable history/stream row and does not complete work", async (context) => {
  const root = temporaryDirectory(context, "keiyaku-report-native-");
  const value = await reportFixture(root, "feed0001", "opening-owner");
  const akuma = Akumas.of(value.world).akuma(value.allocated.id);
  try {
    const stream = akuma.stream()[Symbol.asyncIterator]();
    try {
      await stream.next();
      const text = "first milestone\n  exact whitespace\n";
      const recorded = await akuma.report(text);
      assert.equal(recorded.kind, "recorded");
      if (recorded.kind !== "recorded") assert.fail("report refused");
      const changed = await stream.next();
      assert.ok(!changed.done);
      const report = changed.value.rows.find(row => row.kind === "report");
      assert.ok(report?.kind === "report");
      assert.deepEqual(recorded, { kind: "recorded", reportId: `report/${report.sequence}` });
      assert.deepEqual(report, { kind: "report", sequence: report.sequence, bodySequence: value.body.sequence,
        turnSequence: value.turn.sequence, at: report.at, text });
      assert.equal(changed.value.rows.some(row => row.kind === "outcome"), false);
      const history = await akuma.history();
      const item = history.events.find(row => row.id === report.sequence);
      assert.deepEqual(item, { kind: "report", id: report.sequence, address: recorded.reportId, at: report.at, text });
      const status = await akuma.status();
      assert.equal(status.life, "running");
      assert.ok(status.turn);
      assert.deepEqual(status.recent?.at(-1), item);
      const idle = await akuma.wait({ timeoutMs: 0 });
      assert.equal(idle.reason, "deadline");
      await endTurn(value.allocated.paths, {
        turnSequence: value.turn.sequence, completedAt: AT,
        outcome: { kind: "answered", answer: "the final answer", session: { sessionId: "native" } },
      });
      const final = await stream.next();
      assert.ok(!final.done);
      assert.equal(final.value.rows.at(-1)?.kind, "outcome");
      assert.deepEqual(final.value.rows.filter(row => row.kind === "report"), [report]);
    } finally { await stream.return?.(); }
  } finally { value.holder.release(); }
});

test("actual expiry, not an early completion or report wake, returns running Turn timing", async (t) => {
  const root = temporaryDirectory(t, "keiyaku-report-wait-clocks-");
  const { world, holder, turn, allocated: { id, paths } } = await reportFixture(root, "feed0022");
  const peer = await reportFixture(root, "feed0023");
  t.after(() => { holder.release(); peer.holder.release(); });
  const settled = await bornLineageAkuma({ root, akumaName: "claude", draw: "feed0024", createdAt: AT });
  const alias = parseAkumaAlias("@waiter");
  await moveAlias({ world, alias, akumaId: id });
  const facet = Keiyaku.for({ cwd: world, environment: {}, home: join(root, "empty-home") });
  const lastActivityAt = "2026-10-30T00:00:02.000Z";
  await appendActivity(paths, { turnSequence: turn.sequence, at: lastActivityAt, event: { type: "note", text: "doing work" } });
  const selectors = [id, alias, settled.id];
  const snapshot = await facet.wait({ selectors, duration: "0ms" });
  const completed = await facet.wait({ selectors, duration: "5s" });
  for (const observation of [snapshot, completed]) {
    const member = observation.members[0]!;
    assert.ok("akuma" in member && member.state === "running");
    assert.equal(member.turnTiming, undefined);
  }
  const expired = await facet.wait({ selectors, completion: "all", duration: "750ms" });
  invocationWaitNormalResultSchema.parse(JSON.parse(JSON.stringify(expired)));
  const member = expired.members[0]!;
  assert.ok("akuma" in member && member.state === "running");
  assert.equal(member.turn, `turn/${turn.sequence}`);
  assert.equal(member.alias, alias);
  assert.deepEqual(member.turnTiming, { startedAt: AT, lastActivityAt });
  assert.ok(!("turnTiming" in expired.members[1]!));
  const wire = modelOutputSchemas.wait.parse(projectModelOutput("wait", expired)).members[0]!;
  assert.ok(wire.kind === "akuma");
  assert.deepEqual(wire.turnTiming, member.turnTiming);

  const baseline = deferred<void>();
  const prepare = DatabaseSync.prototype.prepare;
  let sampled = 0;
  t.mock.method(DatabaseSync.prototype, "prepare", function(this: DatabaseSync, sql: string) {
    const statement = prepare.call(this, sql);
    if (sql === "SELECT sequence FROM reports ORDER BY sequence DESC LIMIT 1" && ++sampled === 2) baseline.resolve();
    return statement;
  });
  const waiting = facet.wait({ selectors: [alias, peer.allocated.id], completion: "all", duration: "5s" });
  await Promise.race([baseline.promise, waiting.then(() => assert.fail("wait ended before both report baselines"))]);
  const report = await recordReport(peer.allocated.paths, { text: "peer progress", at: lastActivityAt });
  assert.ok(report.kind === "recorded");
  const woke = await waiting;
  assert.ok(woke.members.every(item => "akuma" in item && item.state === "running" && item.turnTiming === undefined));
  const reporter = woke.members[1]!;
  assert.ok("akuma" in reporter);
  assert.equal(reporter.report?.report, `report/${report.report.sequence}`);
});

test("a deadline crossing the completion and report witness retains the exact answer", async (t) => {
  const root = temporaryDirectory(t, "keiyaku-report-completion-edge-");
  const { world, holder, body, turn, allocated: { id, paths } } = await reportFixture(root, "feed0021");
  t.after(() => holder.release());
  const facet = Keiyaku.for({ cwd: world, environment: {}, home: join(root, "empty-home") });
  const baseline = deferred<void>();
  const answer = "final answer\n  preserve exact bytes\n";
  let settled = false;
  let probes = 0;
  let atDeadline = false;
  let baselineClock: number | undefined;
  let expire: (() => void) | undefined;
  const connections = new WeakSet<DatabaseSync>();
  const prepare = DatabaseSync.prototype.prepare;
  const exec = DatabaseSync.prototype.exec;
  const realTimeout = setTimeout;
  const realNow = performance.now.bind(performance);
  t.mock.method(performance, "now", () => settled ? realNow() + (atDeadline ? 10_000 : 0) : baselineClock ?? realNow());
  t.mock.method(globalThis, "setTimeout", (callback: () => void, ms?: number) => {
    if (ms !== undefined && ms > 9_000 && ms <= 10_000) expire = callback;
    return realTimeout(callback, ms);
  });
  t.mock.method(DatabaseSync.prototype, "prepare", function(this: DatabaseSync, sql: string) {
    if (sql === "SELECT sequence FROM reports ORDER BY sequence DESC LIMIT 1") {
      baselineClock = realNow();
      baseline.resolve();
    }
    if (settled && sql.includes("FROM reports WHERE sequence > ?")) connections.add(this);
    return prepare.call(this, sql);
  });
  t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
    exec.call(this, sql);
    // The first probe precedes the free-leash claim. Expire at the end of the read under that claim.
    if (sql === "COMMIT" && connections.delete(this) && ++probes === 2) {
      atDeadline = true;
      assert.ok(expire);
      expire();
    }
  });
  const pending = facet.wait({ selectors: [id], duration: "10s" });
  await Promise.race([baseline.promise, pending.then(() => assert.fail("wait stopped before its report baseline"))]);
  const reportAt = "2026-10-30T00:00:01.000Z";
  assert.equal((await recordReport(paths, { text: "last progress before completion", at: reportAt })).kind, "recorded");
  await endTurn(paths, { turnSequence: turn.sequence, completedAt: AT,
    outcome: { kind: "answered", answer, session: { sessionId: "completion-witness" } } });
  assert.equal((await finishBodyIfIdle(paths, { sequence: body.sequence, at: AT })).kind, "finished");
  holder.release();
  settled = true;
  const result = await pending;
  assert.ok(atDeadline, "the bound expired as the confirming read committed");
  assert.deepEqual(result.members, [{ akuma: id, state: "done", turn: `turn/${turn.sequence}`, at: AT, lastActivityAt: reportAt, answer }]);
});

test("exact report history selects retained identity without observing outcomes", async (context) => {
  const root = temporaryDirectory(context, "keiyaku-report-exact-");
  const value = await reportFixture(root, "feed0008");
  const akuma = Akumas.of(value.world).akuma(value.allocated.id);
  const observed: string[] = [];
  const owner = new AkumaOwner(value.allocated.id, value.world, async (_id, ids) => { observed.push(...ids); });
  try {
    const first = await akuma.report("first");
    const second = await akuma.report(` second\n  ${"complete ".repeat(80)}\n`);
    if (first.kind !== "recorded" || second.kind !== "recorded") assert.fail("report refused");
    const id = second.reportId;
    const exactSecond = await owner.history({ id });
    const exactFirst = await owner.history({ id: first.reportId });
    assert.ok("kind" in exactSecond && exactSecond.kind === "exact-report");
    assert.ok("kind" in exactFirst && exactFirst.kind === "exact-report");
    const secondReport = exactSecond.report;
    assert.equal(secondReport.text, ` second\n  ${"complete ".repeat(80)}\n`);
    assert.equal(exactFirst.report.text, "first");
    const page = await akuma.history();
    const item = page.events.at(-1);
    assert.equal(item?.id, secondReport.sequence);
    assert.equal(item?.address, id);
    assert.ok(item?.text.endsWith("…"));
    const decimal = String(secondReport.sequence);
    const activity = await owner.history({ id: decimal });
    assert.deepEqual(activity, { kind: "exact-activity", row: secondReport });
    assert.equal((await runCli(["history", value.allocated.id, "--id", decimal], { cwd: root })).stdout, `report: ${secondReport.text}`);
    assert.equal(parsePublicHistoryId(id), null);
    assert.deepEqual(await owner.fork({ at: id }, noBodyLaunch), { kind: "unknown-history" });
    assert.deepEqual(await owner.history({ id: `report/${value.turn.sequence}` }), { kind: "unknown-history", id: `report/${value.turn.sequence}` });
    const composed = await Akumas.of(value.world).history({ akuma: value.allocated.id, id });
    assert.equal(composed.kind, "akuma-report");
    if (composed.kind === "akuma-report") {
      const { kind: _kind, ...row } = secondReport;
      assert.deepEqual(composed, { kind: "akuma-report", akumaId: value.allocated.id, ...row });
    }
    const text = await runCli(["history", value.allocated.id, "--id", id], { cwd: root });
    assert.equal(text.exit, 0);
    assert.equal(text.stdout, secondReport.text);
    const json = await cliJson<typeof composed>(["history", value.allocated.id, "--id", id], { cwd: root });
    assert.deepEqual(json.value, composed);
    const missing = await runCli(["history", value.allocated.id, "--id", "report/999999"], { cwd: root });
    assert.notEqual(missing.exit, 0);
    for (const invalid of ["report/0", "report/01", "report/9007199254740992", "report/-1"]) {
      const response = await runCli(["history", value.allocated.id, "--id", invalid], { cwd: root });
      assert.equal(response.exit, 64, invalid);
      await assert.rejects(
        owner.history({ id: invalid }),
        (error: unknown) => error instanceof KeiyakuError && error.category === "invalid-input",
      );
    }
    for (const flag of ["--answer", "--before", "--since", "--limit"]) {
      assert.throws(() => parseArgv(["history", value.allocated.id, "--id", id, flag, ...(flag === "--answer" ? [] : ["1"])]));
    }
    await endTurn(value.allocated.paths, { turnSequence: value.turn.sequence, completedAt: AT,
      outcome: { kind: "answered", answer: "final", session: { sessionId: "native" } } });
    assert.deepEqual(await owner.history({ id }), { kind: "exact-report", report: secondReport });
    assert.deepEqual(observed, []);
    const exact = await owner.history({ id: `turn/${value.turn.sequence}` });
    assert.ok("kind" in exact && exact.kind === "exact");
    assert.deepEqual(observed, [`turn/${value.turn.sequence}`]);
    const last = await Akumas.of(value.world).history({ akuma: value.allocated.id, last: true });
    assert.equal(last.kind, "akuma-answer");
    if (last.kind === "akuma-answer") assert.equal(last.answer, "final");
  } finally { value.holder.release(); }
});

test("current Turn timing and report follow retained worker evidence, not Tell recency", async (t) => {
  const root = temporaryDirectory(t, "keiyaku-report-status-clocks-");
  const { holder, turn, body, world, allocated: { paths, id } } = await reportFixture(root, "feed0025");
  const peer = await bornBody(root, "feed0026", "2026-10-30T00:05:00.000Z");
  t.after(() => { holder.release(); peer.holder.release(); });
  const facet = Keiyaku.for({ cwd: world, environment: {}, home: join(root, "empty-home") });
  const status = async () => {
    const result = await facet.status({ selector: id });
    assert.ok(result.kind === "akuma");
    return result;
  };
  const first = await status();
  assert.deepEqual(first.turnTiming, { startedAt: AT, lastActivityAt: null });
  const reportAt = "2026-10-30T00:04:00.000Z";
  const text = `Geometry integrated!
  ${"👩‍💻".repeat(180)}
`;
  const admission = await recordReport(paths, { text, at: reportAt });
  assert.ok(admission.kind === "recorded");
  const reportId = `report/${admission.report.sequence}`;
  const inTail = await status();
  assert.equal(inTail.turnTiming?.lastActivityAt, reportAt);
  assert.equal(inTail.recent?.at(-1)?.kind, "report");
  const lastActivityAt = "2026-10-30T00:03:00.000Z";
  for (const step of ["reread", "compare", "retest", "edit", "build", "verify"])
    await appendActivity(paths, { turnSequence: turn.sequence, at: lastActivityAt, event: { type: "note", text: step } });
  const before = await status();
  assert.equal(before.turnTiming?.lastActivityAt, lastActivityAt, "latest means durable order, not greatest timestamp");
  assert.ok(!before.recent?.some(({ id }) => id === admission.report.sequence));
  assert.deepEqual(before.latestReport, inTail.latestReport, "the report preview is independent of tail membership");
  assert.equal(before.omitted, undefined, "nothing lies between the report and the tail");
  assert.equal(before.latestReport?.id, reportId);
  assert.equal(before.latestReport?.at, reportAt);
  assert.equal(before.latestReport?.text, `Geometry integrated! ${"👩‍💻".repeat(179)}…`);

  const tell = await recordTell(paths, { kind: "tell", id: "ping", body: "still there?", recordedAt: "2026-10-30T00:08:00.000Z" });
  assert.ok(tell.kind === "recorded");
  const after = await status();
  assert.deepEqual(after.turnTiming, before.turnTiming);
  assert.deepEqual(after.latestReport, before.latestReport);
  assert.deepEqual(after.pending, [{ id: tell.tell.sequence }]);
  assert.equal(after.activity, undefined);
  const roster = (await Akumas.of(world).list()).rows;
  assert.deepEqual(roster?.map(row => row.id), [peer.allocated.id, id], "input recency cannot promote the worker");
  assert.equal(roster?.find(row => row.id === id)?.lastActivityAt, lastActivityAt);
  assert.deepEqual((await readAkumaWork(world, id)).turnTiming, before.turnTiming);
  const wire = modelOutputSchemas.status.parse(projectModelOutput("status", after));
  assert.ok(wire.kind === "akuma");
  assert.deepEqual(wire.turnTiming, before.turnTiming);
  assert.deepEqual(wire.latestReport, before.latestReport);
  const exact = await facet.history({ selector: id, item: reportId });
  assert.ok(exact.kind === "akuma-report");
  assert.equal(exact.text, text);

  const nextAt = "2026-10-30T00:09:00.000Z";
  await endTurn(paths, { turnSequence: turn.sequence, completedAt: nextAt, outcome: { kind: "canceled" } });
  const next = await beginTurn(paths, { bodySequence: body.sequence, startedAt: nextAt });
  const newer = await status();
  assert.equal(newer.turn, `turn/${next.sequence}`);
  assert.deepEqual(newer.turnTiming, { startedAt: nextAt, lastActivityAt: null });
  assert.equal(newer.latestReport, undefined);
  assert.equal(newer.activity, undefined);
  assert.deepEqual((await readAkumaWork(world, id)).turnTiming, newer.turnTiming);

  await appendActivity(paths, { turnSequence: next.sequence, at: nextAt, event: { type: "note", text: "old narration" } });
  await recordTell(paths, { kind: "tell", id: "new-ping", body: "new input", recordedAt: nextAt });
  await withHeartTransaction(paths, database => pruneActivityFacts(database, 1, true));
  const pruned = await status();
  assert.deepEqual(pruned.turnTiming, { startedAt: nextAt }, "lost activity is not known absence");
});

test("answer keeps its exact Turn through later failure, cancellation and reports, including empty bytes", async (context) => {
  const root = temporaryDirectory(context, "keiyaku-history-answer-");
  const value = await reportFixture(root, "feed0020");
  const facet = Keiyaku.for({ cwd: root, environment: {}, home: join(root, "empty-home") });
  const selector = value.allocated.id;
  try {
    assert.deepEqual(await facet.history({ selector, item: "answer" }), { kind: "akuma-no-answer", akumaId: selector });
    await endTurn(value.allocated.paths, { turnSequence: value.turn.sequence, completedAt: AT,
      outcome: { kind: "answered", answer: "old\n  exact answer\n", session: { sessionId: "native" } } });
    const failed = await beginTurn(value.allocated.paths, { bodySequence: value.body.sequence, startedAt: AT });
    await endTurn(value.allocated.paths, { turnSequence: failed.sequence, completedAt: AT,
      outcome: { kind: "failed", diagnostic: "later failure" } });
    const canceled = await beginTurn(value.allocated.paths, { bodySequence: value.body.sequence, startedAt: AT });
    await endTurn(value.allocated.paths, { turnSequence: canceled.sequence, completedAt: AT, outcome: { kind: "canceled" } });
    const next = await beginTurn(value.allocated.paths, { bodySequence: value.body.sequence, startedAt: AT });
    const report = await recordReport(value.allocated.paths, { text: "later report", at: AT });
    assert.ok(report.kind === "recorded");
    const answer = await facet.history({ selector, item: "answer" });
    const outcome = { turn: `turn/${value.turn.sequence}`, state: "done", at: AT, answer: "old\n  exact answer\n" } as const;
    assert.deepEqual(answer, { kind: "akuma-answer", akumaId: selector, ...outcome });
    assert.ok(answer.kind === "akuma-answer");
    const exact = await facet.history({ selector, item: answer.turn });
    assert.ok(exact.kind === "akuma-exact");
    assert.deepEqual(exact.outcome, outcome);
    const latest = await facet.history({ selector, limit: 1 });
    assert.ok(latest.kind === "akuma");
    assert.equal(latest.events[0]?.id, report.report.sequence);
    assert.equal(latest.events[0]?.address, `report/${report.report.sequence}`);
    assert.equal(latest.events[0]?.text, "later report");
    const raw = await runCli(["history", selector, "--answer"], { cwd: root });
    assert.equal(raw.exit, 0, raw.stderr);
    assert.equal(raw.stdout, answer.answer);
    await endTurn(value.allocated.paths, { turnSequence: next.sequence, completedAt: AT,
      outcome: { kind: "answered", answer: "", session: { sessionId: "native" } } });
    assert.deepEqual(await facet.history({ selector, item: "answer" }), {
      kind: "akuma-answer", akumaId: selector, turn: `turn/${next.sequence}`, at: AT, state: "done", answer: "",
    });
    const empty = await runCli(["history", selector, "--answer"], { cwd: root });
    assert.equal(empty.exit, 0, empty.stderr);
    assert.equal(empty.stdout, "");
  } finally { value.holder.release(); }
});

test("report refuses a born Akuma without a Body, Turn, or non-hung execution", async (context) => {
  const root = temporaryDirectory(context, "keiyaku-report-inactive-");
  const world = await World.at(root);
  const born = await bornDirectAkuma({ root: world, akumaName: "claude", draw: "feed0010", createdAt: AT });
  const input = { text: "progress", at: AT };
  try {
    assert.deepEqual(await recordReport(born.paths, input), { kind: "refused", reason: "not-executing" });
    const body = await born.leash.recordBody(born.paths, { leashTakenAt: AT });
    assert.deepEqual(await recordReport(born.paths, input), { kind: "refused", reason: "not-executing" });
    await beginTurn(born.paths, { bodySequence: body.sequence, startedAt: AT });
    await born.leash.recordBodyHung(born.paths, { sequence: body.sequence, diagnostic: "custody live", at: AT });
    assert.deepEqual(await recordReport(born.paths, input), { kind: "refused", reason: "not-executing" });
    const result = await cliJson<AkumaReportResult>(["report", "progress"], {
      cwd: root, environment: { KEIYAKU_ACTOR_ID: born.id, KEIYAKU_ACTOR_WORLD: world },
    });
    assert.equal(result.exit, 1);
    assert.deepEqual(result.value, { kind: "refused", reason: "not-executing" });
  } finally { born.leash.release(); }
});

test("reports use the existing retention sequence and do not acquire a second history store", async (context) => {
  const root = temporaryDirectory(context, "keiyaku-report-retention-");
  const value = await reportFixture(root, "feed0003");
  const akuma = Akumas.of(value.world).akuma(value.allocated.id);
  try {
    const old = await akuma.report("old");
    assert.equal(old.kind, "recorded");
    await endTurn(value.allocated.paths, { turnSequence: value.turn.sequence, completedAt: AT, outcome: { kind: "canceled" } });
    const current = await beginTurn(value.allocated.paths, { bodySequence: value.body.sequence, startedAt: AT });
    await withHeartTransaction(value.allocated.paths, database => {
      for (let i = 0; i < 5_600; i++) insertActivityFact(database, {
        turnSequence: current.sequence, event: { type: "note", text: `detail ${i}` }, at: AT,
      });
      pruneActivityFacts(database, 5_000);
    });
    const latest = await akuma.report("retained", {});
    assert.equal(latest.kind, "recorded");
    if (latest.kind !== "recorded" || old.kind !== "recorded") assert.fail("report refused");
    const retained = await activitySlice(value.allocated.paths);
    assert.equal(retained.rows.some(row => `report/${row.sequence}` === old.reportId), false);
    const owner = new AkumaOwner(value.allocated.id, value.world);
    const id = old.reportId;
    assert.deepEqual(await owner.history({ id }), { kind: "unknown-history", id });
    const decimal = old.reportId.slice("report/".length);
    assert.deepEqual(await owner.history({ id: decimal }), { kind: "unknown-history", id: decimal });
    const report = retained.rows.find(row => `report/${row.sequence}` === latest.reportId);
    assert.ok(report?.kind === "report");
    assert.equal(report.text, "retained");
    const oldSequence = Number(old.reportId.slice("report/".length));
    const history = await akuma.history({ since: oldSequence, limit: 2 });
    assert.equal(history.retentionLost, true);
    assert.ok(history.events.every(row => row.id > oldSequence));
    assert.equal((await readHeart(value.allocated.paths)).latestBody?.end, undefined);
  } finally { value.holder.release(); }
});

test("post-commit signal carries the exact report and its observed audience; handler failure cannot undo it", async (context) => {
  const root = temporaryDirectory(context, "keiyaku-report-signal-");
  const world = await World.at(root);
  const value = await bornBody(root, "feed0004", AT);
  const trace = join(root, "signals.jsonl");
  const plugin = join(root, "observer.mjs");
  writeFileSync(plugin, `import { appendFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
export default { manifest: { id: 'report-test', apiVersion: 1 }, activate() {
  return { signals: { 'akuma.reported'(signal) {
    const heart = new DatabaseSync(${JSON.stringify(value.allocated.paths.heart)}, { readOnly: true });
    try {
      const report = heart.prepare('SELECT text FROM reports WHERE sequence = ?').get(signal.reportSequence);
      if (report?.text !== signal.text) throw new Error('report must already be committed');
    } finally { heart.close(); }
    appendFileSync(${JSON.stringify(trace)}, JSON.stringify(signal) + '\\n');
    throw new Error('notification deliberately failed');
  } } };
} };`);
  writeFileSync(join(world, ".keiyaku", "settings.json"), JSON.stringify({ plugins: {
    "report-test": { package: "./observer.mjs" },
  } }));
  await pluginRuntime({ world, settings: await Settings.load({ cwd: world, home: join(root, "empty-home") }) });
  const diagnostics: string[] = [];
  const akuma = Akumas.of(world, { reportDiagnostic: message => diagnostics.push(message) }).akuma(value.allocated.id);
  try {
    await recordSurveillance(value.allocated.paths, akuma.id, "Alice", false);
    const turn = await beginTurn(value.allocated.paths, { bodySequence: value.body.sequence, startedAt: AT, initiator: "Alice" });
    const recorded = await akuma.report("exact\nreport", {});
    if (recorded.kind !== "recorded") assert.fail("report refused");
    const report = await akuma.history({ id: recorded.reportId });
    assert.ok(report.kind === "akuma-report");
    assert.deepEqual(await Akumas.of(world).history({ akuma: akuma.id, id: recorded.reportId }), report);
    assert.equal(recorded.reportId, `report/${report.sequence}`);
    assert.deepEqual(JSON.parse(readFileSync(trace, "utf8").trim()), {
      kind: "akuma.reported", akumaId: value.allocated.id, bodySequence: value.body.sequence,
      turnSequence: turn.sequence, reportSequence: report.sequence, text: "exact\nreport",
      at: report.at, audience: ["Alice"],
    });
    assert.ok(diagnostics.some(message => message.includes("notification deliberately failed")));
    assert.equal(report.text, "exact\nreport");
    await endTurn(value.allocated.paths, { turnSequence: turn.sequence, completedAt: AT, outcome: { kind: "canceled" } });
    await beginTurn(value.allocated.paths, { bodySequence: value.body.sequence, startedAt: AT });
    const unattributed = await akuma.report("next Turn", {});
    assert.equal(unattributed.kind, "recorded");
    const signals = readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line) as Record<string, unknown>);
    assert.equal(signals.length, 2, "one attempt per committed report; reads do not replay");
    assert.deepEqual(signals[1]!.audience, ["Alice"], "standing continues across Turns");
  } finally { value.holder.release(); }
});

test("an unreadable audience stays diagnostic without discarding native status or the report", async (context) => {
  const root = temporaryDirectory(context, "keiyaku-report-audience-unavailable-");
  const value = await reportFixture(root, "feed0007", "old-initiator");
  const diagnostics: string[] = [];
  const akuma = Akumas.of(value.world, {
    reportDiagnostic(message) {
      diagnostics.push(message);
      throw new Error("host diagnostic failure");
    },
  }).akuma(value.allocated.id);
  try {
    await withHeartTransaction(value.allocated.paths, (db) => db.exec("DROP TABLE surveillance"));
    const status = await akuma.status();
    assert.equal(status.life, "running");
    assert.equal(status.surveillants, undefined);
    assert.match(status.warnings?.join(" ") ?? "", /surveillance unavailable/u);
    assert.equal((await akuma.surveillants()).kind, "unavailable");
    const report = await akuma.report("recorded without audience");
    assert.equal(report.kind, "recorded");
    assert.ok(diagnostics.some((message) => /audience unavailable.*no such table/u.test(message)));
    const retained = await Akumas.of(value.world).history({ akuma: akuma.id, id: report.reportId });
    assert.equal(retained.kind, "akuma-report");
    assert.equal(retained.text, "recorded without audience");
    assert.ok((await akuma.history()).events.some(({ id }) => id === retained.sequence));
  } finally {
    value.holder.release();
  }
});

test("retained report corruption fails observation instead of becoming a partial or fabricated row", async (context) => {
  const root = temporaryDirectory(context, "keiyaku-report-corrupt-");
  const value = await reportFixture(root, "feed0006");
  const akuma = Akumas.of(value.world).akuma(value.allocated.id);
  try {
    assert.equal((await akuma.report("valid")).kind, "recorded");
    await withHeartTransaction(value.allocated.paths, database => {
      database.prepare("UPDATE reports SET at = 'not a timestamp'").run();
    });
    await assert.rejects(akuma.history(), /expected report timestamp/u);
    assert.deepEqual(await akuma.surveillants(), { kind: "known", owners: [] });
  } finally { value.holder.release(); }
});
