import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { AkumaOwner } from "../src/akuma/akuma-owner.js";
import {
  appendActivity, beginTurn, endTurn, insertActivityFact, recordReport, recordSurveillance, recordTell,
} from "../src/akuma/heart/index.js";
import { withHeartTransaction } from "../src/akuma/heart/storage.js";
import { pruneActivityFacts } from "../src/akuma/heart/timeline.js";
import { createProviderAttempt } from "../src/akuma/provider.js";
import { akumaExecutionEnvironment } from "../src/akuma/providers/execution-environment.js";
import { Akumas, Keiyaku, type AkumaReportResult } from "../src/index.js";
import { pluginRuntime } from "../src/plugin/runtime.js";
import { Settings } from "../src/settings.js";
import { World } from "../src/world.js";
import { allocatedHeart, bornBody, bornDirectAkuma, claudeBodyLaunch, driveWithTell } from "./support/akuma-fixtures.js";
import { fixtureAdapter } from "./support/akuma-tell.js";
import { runCli } from "./support/cli-fixtures.js";
import { deferred, temporaryDirectory } from "./support/process.js";
import { isolateUserHome } from "./support/user-home.js";

isolateUserHome();

const AT = "2026-10-30T00:00:00.000Z";
const ANSWER = { kind: "answered", answer: "final, not the report", session: { sessionId: "native" } } as const;

async function reportWorld(t: TestContext) {
  const world = await World.at(temporaryDirectory(t, "keiyaku-report-"));
  writeFileSync(join(world, ".keiyaku", "settings.json"), JSON.stringify({ plugins: { square: { enabled: false } } }));
  return world;
}

async function reportFixture(t: TestContext) {
  const world = await reportWorld(t);
  const { allocated: { id, paths }, body, holder } = await bornBody(world, "feed0001", AT);
  const start = (startedAt = AT) => beginTurn(paths, { bodySequence: body.sequence, startedAt });
  const turn = await start();
  return {
    world, id, paths, body, holder, turn, start,
    handle: Akumas.of(world).akuma(id),
    owner: new AkumaOwner(id, world),
  };
}

test("a running Body supplies its exact execution to a real reporting CLI child", async (t) => {
  const world = await reportWorld(t);
  const allocated = await allocatedHeart(world, "claude", "feed0007");
  const source = import.meta.url.endsWith(".ts");
  const cli = fileURLToPath(new URL(`../src/cli/index.${source ? "ts" : "js"}`, import.meta.url));
  const childReport: { result?: AkumaReportResult } = {};
  const text = "milestone from actual child";
  const adapter = fixtureAdapter((input) => createProviderAttempt(input.signal, async () => {
    assert.ok(input.execution, "the attempt needs its admitted execution before provider work");
    const env = akumaExecutionEnvironment(process.env, {}, [], input.execution);
    const child = await promisify(execFile)(process.execPath, [
      ...(source ? ["--import", import.meta.resolve("tsx")] : []), cli, "report", text, "--json",
    ], { cwd: world, env, timeout: 10_000 });
    childReport.result = JSON.parse(child.stdout) as AkumaReportResult;
    return {
      admission: { fence: "report-child-turn" },
      events: {
        async *[Symbol.asyncIterator]() {
          yield { type: "session" as const, coordinate: ANSWER.session };
        },
      },
      completion: Promise.resolve(ANSWER),
    };
  }));
  await driveWithTell(claudeBodyLaunch(allocated, world), "work", adapter, { world });
  const reported = childReport.result;
  assert.ok(reported?.kind === "recorded");
  const handle = Akumas.of(world).akuma(allocated.id);
  assert.equal((await handle.status()).life, "asleep");
  const report = await handle.history({ id: reported.reportId });
  assert.ok(report.kind === "akuma-report");
  assert.equal(report.text, text);
  const latest = await Akumas.of(world).history({ akuma: allocated.id, last: true });
  assert.ok(latest.kind === "akuma-answer");
  assert.equal(latest.turn, `turn/${report.turnSequence}`);
  assert.equal(latest.answer, ANSWER.answer);
});

test("reports keep exact text and identity while compact history truncates without ending the Turn", { timeout: 10_000 }, async (t) => {
  const { handle, owner, world, id, paths, body, holder, turn } = await reportFixture(t);
  const stream = handle.stream({ signal: t.signal })[Symbol.asyncIterator]();
  try {
    const initial = await stream.next();
    assert.ok(!initial.done);
    const text = `first milestone\n  ${"retained ".repeat(100)}\n`;
    const recorded = await handle.report(text);
    assert.ok(recorded.kind === "recorded");
    const changed = await stream.next();
    assert.ok(!changed.done);
    const row = changed.value.rows.at(-1);
    assert.ok(row?.kind === "report");
    assert.equal(recorded.reportId, `report/${row.sequence}`);
    assert.equal(row.text, text);
    assert.equal(row.bodySequence, body.sequence);
    assert.equal(row.turnSequence, turn.sequence);
    assert.equal(changed.value.rows.some(({ kind }) => kind === "outcome"), false);
    const page = await handle.history();
    const preview = page.events.at(-1);
    assert.equal(preview?.address, recorded.reportId);
    assert.ok(preview?.text.endsWith("\u2026") && preview.text.length < text.length);
    const { kind: _kind, ...report } = row;
    assert.deepEqual(await owner.historyResult({ id: recorded.reportId }), { kind: "akuma-report", akumaId: id, ...report });
    const cli = await runCli(["history", id, "--id", recorded.reportId], { cwd: world });
    assert.equal(cli.exit, 0, cli.stderr);
    assert.equal(cli.stdout, text);
    assert.equal((await handle.status()).turn, `turn/${turn.sequence}`);
    assert.equal((await handle.wait({ timeoutMs: 0 })).reason, "deadline");

    await endTurn(paths, { turnSequence: turn.sequence, completedAt: AT, outcome: ANSWER });
    const final = await stream.next();
    assert.ok(!final.done);
    assert.equal(final.value.rows.at(-1)?.kind, "outcome");
    assert.deepEqual(final.value.rows.filter(({ kind }) => kind === "report"), [row]);
  } finally {
    try {
      await stream.return?.();
    } finally {
      holder.release();
    }
  }
});

test("a report wakes an observer without settling work or supplying deadline timing", { timeout: 10_000 }, async (t) => {
  const { world, id, paths, holder, turn } = await reportFixture(t);
  const facet = Keiyaku.for({ cwd: world, environment: {}, home: join(world, "empty-home") });
  const baseline = deferred<void>();
  const prepare = DatabaseSync.prototype.prepare;
  const probe = t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    if (sql === "SELECT sequence FROM reports ORDER BY sequence DESC LIMIT 1") baseline.resolve();
    return prepare.call(this, sql);
  });
  try {
    const observing = facet.wait({ selectors: [id], duration: "5s" });
    await Promise.race([baseline.promise, observing.then(() => assert.fail("wait ended before sampling reports"))]);
    const at = "2026-10-30T00:00:02.000Z";
    const recorded = await recordReport(paths, { text: "working", at });
    assert.ok(recorded.kind === "recorded");
    const woke = (await observing).members[0];
    assert.ok(woke && "akuma" in woke && woke.state === "running");
    assert.equal(woke.report?.report, `report/${recorded.report.sequence}`);
    assert.equal(woke.turnTiming, undefined);

    const deadline = (await facet.wait({ selectors: [id], duration: "750ms" })).members[0];
    assert.ok(deadline && "akuma" in deadline && deadline.state === "running");
    assert.equal(deadline.turn, `turn/${turn.sequence}`);
    assert.deepEqual(deadline.turnTiming, { startedAt: AT, lastActivityAt: at });
  } finally {
    probe.mock.restore();
    holder.release();
  }
});

test("current Turn timing follows retained worker order, not Tell recency or wall time", async (t) => {
  const { world, id, paths, holder, turn, start } = await reportFixture(t);
  const facet = Keiyaku.for({ cwd: world, environment: {}, home: join(world, "empty-home") });
  const status = async () => {
    const value = await facet.status({ selector: id });
    assert.ok(value.kind === "akuma");
    return value;
  };
  try {
    assert.deepEqual((await status()).turnTiming, { startedAt: AT, lastActivityAt: null });
    const at = "2026-10-30T00:04:00.000Z";
    const text = "detail ".repeat(250);
    const recorded = await recordReport(paths, { text, at });
    assert.ok(recorded.kind === "recorded");
    const first = await status();
    assert.equal(first.turnTiming?.lastActivityAt, at);
    assert.equal(first.recent?.at(-1)?.kind, "report");
    const earlier = "2026-10-30T00:03:00.000Z";
    for (const step of ["read", "compare", "edit", "build", "retest", "verify"]) {
      await appendActivity(paths, { turnSequence: turn.sequence, at: earlier, event: { type: "note", text: step } });
    }
    await recordTell(paths, { kind: "tell", id: "ping", body: "still there?", recordedAt: "2026-10-30T00:08:00.000Z" });
    const latest = await status();
    assert.deepEqual(latest.turnTiming, { startedAt: AT, lastActivityAt: earlier });
    assert.equal(latest.latestReport?.id, `report/${recorded.report.sequence}`);
    assert.ok(!latest.recent?.some(({ id }) => id === recorded.report.sequence));
    assert.deepEqual(latest.latestReport, first.latestReport, "the preview is pinned outside the tail");
    const preview = latest.latestReport?.text;
    assert.ok(preview?.endsWith("\u2026") && preview.length < text.length);
    const nextAt = "2026-10-30T00:09:00.000Z";
    await endTurn(paths, { turnSequence: turn.sequence, completedAt: nextAt, outcome: ANSWER });
    const next = await start(nextAt);
    const newer = await status();
    assert.equal(newer.turn, `turn/${next.sequence}`);
    assert.deepEqual(newer.turnTiming, { startedAt: nextAt, lastActivityAt: null });
    assert.equal(newer.latestReport, undefined);
  } finally {
    holder.release();
  }
});

test("a later report or failure cannot replace the exact retained answer", async (t) => {
  const { world, id, paths, handle, holder, turn, start } = await reportFixture(t);
  const answer = "finished\n  keep exact bytes\n";
  try {
    await endTurn(paths, { turnSequence: turn.sequence, completedAt: AT, outcome: { ...ANSWER, answer } });
    const failed = await start();
    await endTurn(paths, {
      turnSequence: failed.sequence, completedAt: AT, outcome: { kind: "failed", diagnostic: "later failure" },
    });
    const last = await start();
    const recorded = await handle.report("more progress, not an outcome");
    assert.ok(recorded.kind === "recorded");
    const latest = () => Akumas.of(world).history({ akuma: id, last: true });
    assert.deepEqual(await latest(), {
      kind: "akuma-answer", akumaId: id, turn: `turn/${turn.sequence}`, at: AT, state: "done", answer,
    });
    await endTurn(paths, { turnSequence: last.sequence, completedAt: AT, outcome: { ...ANSWER, answer: "" } });
    assert.deepEqual(await latest(), {
      kind: "akuma-answer", akumaId: id, turn: `turn/${last.sequence}`, at: AT, state: "done", answer: "",
    });
  } finally {
    holder.release();
  }
});

test("report admission requires a live Body and open non-hung Turn", async (t) => {
  const world = await reportWorld(t);
  const { paths, leash } = await bornDirectAkuma({ root: world, akumaName: "claude", draw: "feed0010", createdAt: AT });
  const attempt = () => recordReport(paths, { text: "progress", at: AT });
  const refused = { kind: "refused", reason: "not-executing" };
  try {
    assert.deepEqual(await attempt(), refused);
    const body = await leash.recordBody(paths, { leashTakenAt: AT });
    assert.deepEqual(await attempt(), refused);
    await beginTurn(paths, { bodySequence: body.sequence, startedAt: AT });
    await leash.recordBodyHung(paths, { sequence: body.sequence, diagnostic: "custody live", at: AT });
    assert.deepEqual(await attempt(), refused);
  } finally {
    leash.release();
  }
});

test("ordinary compaction removes report evidence and exposes loss at the same cursor", async (t) => {
  const { paths, handle, owner, holder, turn, start } = await reportFixture(t);
  try {
    const old = await recordReport(paths, { text: "old", at: AT });
    assert.ok(old.kind === "recorded");
    await endTurn(paths, { turnSequence: turn.sequence, completedAt: AT, outcome: ANSWER });
    const current = await start();
    await withHeartTransaction(paths, (db) => {
      insertActivityFact(db, { turnSequence: current.sequence, event: { type: "note", text: "current" }, at: AT });
      pruneActivityFacts(db, 1, true);
    });
    const latest = await handle.report("retained");
    assert.ok(latest.kind === "recorded");
    const id = `report/${old.report.sequence}`;
    assert.deepEqual(await owner.historyResult({ id }), { kind: "akuma-unknown-history", akumaId: handle.id });
    const history = await handle.history({ since: old.report.sequence, limit: 2 });
    assert.equal(history.retentionLost, true);
    assert.equal(history.events.at(-1)?.address, latest.reportId);
    assert.ok(history.events.every(({ id }) => id > old.report.sequence));
  } finally {
    holder.release();
  }
});

test("unreadable standing is diagnostic and does not refuse a report", async (t) => {
  const { world, id, paths, holder } = await reportFixture(t);
  const diagnostics: string[] = [];
  const handle = Akumas.of(world, { reportDiagnostic: (message) => diagnostics.push(message) }).akuma(id);
  try {
    await withHeartTransaction(paths, (db) => db.exec("DROP TABLE surveillance"));
    const status = await handle.status();
    assert.equal(status.life, "running");
    assert.equal(status.surveillants, undefined);
    assert.match(status.warnings?.join(" ") ?? "", /surveillance unavailable/u);
    const result = await handle.report("retain without audience");
    assert.ok(result.kind === "recorded");
    const report = await handle.history({ id: result.reportId });
    assert.ok(report.kind === "akuma-report");
    assert.equal(report.text, "retain without audience");
    assert.ok(diagnostics.some((message) => /audience unavailable.*no such table/u.test(message)));
  } finally {
    holder.release();
  }
});

test("report signals observe committed text and audience; hook failure cannot undo the report", async (t) => {
  const { world, id, paths, body, turn, holder } = await reportFixture(t);
  const trace = join(world, "signal.json");
  try {
    writeFileSync(join(world, "observer.mjs"), `
      import { writeFileSync } from 'node:fs';
      import { DatabaseSync } from 'node:sqlite';
      export default { manifest: { id: 'report-test', apiVersion: 1 }, activate() {
        return { signals: { 'akuma.reported'(signal) {
          const heart = new DatabaseSync(${JSON.stringify(paths.heart)}, { readOnly: true });
          try {
            const row = heart.prepare('SELECT text FROM reports WHERE sequence = ?').get(signal.reportSequence);
            if (row?.text !== signal.text) throw new Error('report must already be committed');
          } finally { heart.close(); }
          writeFileSync(${JSON.stringify(trace)}, JSON.stringify(signal));
          throw new Error('notification deliberately failed');
        } } };
      } };
    `);
    writeFileSync(join(world, ".keiyaku", "settings.json"), JSON.stringify({ plugins: {
      square: { enabled: false }, "report-test": { package: "./observer.mjs" },
    } }));
    await pluginRuntime({ world, settings: await Settings.load({ cwd: world, home: join(world, "empty-home") }) });
    const diagnostics: string[] = [];
    const handle = Akumas.of(world, { reportDiagnostic: (message) => diagnostics.push(message) }).akuma(id);
    await recordSurveillance(paths, id, "Alice", false);
    const text = "exact\nreport";
    const recorded = await handle.report(text);
    assert.ok(recorded.kind === "recorded");
    const report = await handle.history({ id: recorded.reportId });
    assert.ok(report.kind === "akuma-report");
    assert.deepEqual(JSON.parse(readFileSync(trace, "utf8")), {
      kind: "akuma.reported", akumaId: id, bodySequence: body.sequence, turnSequence: turn.sequence,
      reportSequence: report.sequence, at: report.at, text, audience: ["Alice"],
    });
    assert.ok(diagnostics.some((message) => message.includes("notification deliberately failed")));
    assert.equal(report.text, text);
  } finally {
    holder.release();
  }
});
