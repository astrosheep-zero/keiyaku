import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  appendActivity, beginTurn, endTurn, HeldAkumaLeash, insertActivityFact, readHeart, readLatestTurnForBody,
  recordReport, recordSurveillance, recordTell,
} from "../src/akuma/heart/index.js";
import { withHeartTransaction } from "../src/akuma/heart/storage.js";
import { pruneActivityFacts } from "../src/akuma/heart/timeline.js";
import { createProviderAttempt, type DriveInput } from "../src/akuma/provider.js";
import { akumaExecutionEnvironment } from "../src/akuma/providers/execution-environment.js";
import { Akumas, Keiyaku, type AkumaReportResult } from "../src/index.js";
import { pluginRuntime } from "../src/plugin/runtime.js";
import { Settings } from "../src/settings.js";
import { World } from "../src/world.js";
import { allocatedHeart, bornBody, bornDirectAkuma, claudeBodyLaunch, driveWithTell } from "./support/akuma-fixtures.js";
import { agentEvents, fixtureAdapter } from "./support/akuma-tell.js";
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
  return { world, id, paths, body, holder, turn, start, handle: Akumas.of(world).akuma(id) };
}

test("one live CLI report reaches history and waiting observers before normal retention removes it", { timeout: 30_000 }, async (t) => {
  const world = await reportWorld(t);
  const allocated = await allocatedHeart(world, "claude", "feed0007");
  const { paths, id } = allocated;
  const actor = deferred<NonNullable<DriveInput["execution"]>>();
  const answer = deferred<typeof ANSWER>();
  const adapter = fixtureAdapter((input) => createProviderAttempt(input.signal, async () => {
    assert.ok(input.execution, "the provider receives its admitted execution identity");
    actor.resolve(input.execution);
    return {
      admission: { fence: "report-child-turn" },
      events: agentEvents({ type: "session", coordinate: ANSWER.session }),
      completion: answer.promise,
    };
  }));
  const running = driveWithTell(claudeBodyLaunch(allocated, world), "work", adapter, { world, now: () => AT, signal: t.signal });
  const handle = Akumas.of(world).akuma(id);
  const stream = handle.stream({ signal: t.signal })[Symbol.asyncIterator]();
  const text = `first milestone\n  ${"retained ".repeat(100)}\n`;
  let reportId: string;
  let cursor: number;
  try {
    const execution = await Promise.race([actor.promise, running.then(() => assert.fail("Body ended before provider start"))]);
    const body = (await readHeart(paths)).latestBody;
    assert.ok(body);
    const turn = await readLatestTurnForBody(paths, body.sequence);
    assert.ok(turn && turn.end === undefined);
    const address = `turn/${turn.sequence}`;
    assert.equal((await stream.next()).done, false);

    const facet = Keiyaku.for({ cwd: world, environment: {}, home: join(world, "empty-home") });
    const sampled = deferred<void>();
    const prepare = DatabaseSync.prototype.prepare;
    const probe = t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
      if (sql === "SELECT sequence FROM reports ORDER BY sequence DESC LIMIT 1") sampled.resolve();
      return prepare.call(this, sql);
    });
    const observing = facet.wait({ selectors: [id], duration: "15s" });
    await Promise.race([sampled.promise, observing.then(() => assert.fail("wait ended before sampling reports"))]);
    probe.mock.restore();
    const source = import.meta.url.endsWith(".ts");
    const cli = fileURLToPath(new URL(`../src/cli/index.${source ? "ts" : "js"}`, import.meta.url));
    const child = await promisify(execFile)(process.execPath, [
      ...(source ? ["--import", import.meta.resolve("tsx")] : []), cli, "report", text, "--json",
    ], { cwd: world, env: akumaExecutionEnvironment(process.env, {}, [], execution), timeout: 10_000 });
    const recorded = JSON.parse(child.stdout) as AkumaReportResult;
    assert.ok(recorded.kind === "recorded");
    reportId = recorded.reportId;
    const woke = (await observing).members[0];
    assert.ok(woke && "akuma" in woke && woke.state === "running");
    assert.deepEqual(woke.report, { report: reportId, text });
    assert.equal(woke.turnTiming, undefined);

    const changed = await stream.next();
    assert.ok(!changed.done);
    const row = changed.value.rows.at(-1);
    assert.ok(row?.kind === "report");
    cursor = row.sequence;
    assert.equal(reportId, `report/${cursor}`);
    assert.equal(row.text, text);
    assert.equal(row.bodySequence, body.sequence);
    assert.equal(row.turnSequence, turn.sequence);
    assert.equal(changed.value.rows.some((item) => item.kind === "outcome"), false);
    const preview = (await handle.history()).events.at(-1);
    assert.ok(preview?.kind === "report");
    assert.equal(preview.address, reportId);
    assert.deepEqual(woke.events, [preview]);
    assert.ok(preview?.text.endsWith("\u2026") && preview.text.length < text.length);
    const { kind: _kind, ...reportFields } = row;
    assert.deepEqual(await handle.history({ id: reportId }), { kind: "akuma-report", akumaId: id, ...reportFields });
    const cliOut = await runCli(["history", id, "--id", reportId], { cwd: world });
    assert.equal(cliOut.exit, 0, cliOut.stderr);
    assert.equal(cliOut.stdout, text);
    assert.equal((await handle.status()).turn, address);
    assert.equal((await handle.wait({ timeoutMs: 0 })).reason, "deadline");
    const deadline = (await facet.wait({ selectors: [id], duration: "750ms" })).members[0];
    assert.ok(deadline && "akuma" in deadline && deadline.state === "running");
    assert.equal(deadline.turn, address);
    assert.deepEqual(deadline.turnTiming, { startedAt: AT, lastActivityAt: row.at });
    assert.equal(deadline.quiet, true);
    assert.deepEqual(deadline.events, [preview]);

    answer.resolve(ANSWER);
    await running;
    assert.equal((await handle.status()).life, "asleep");
    assert.deepEqual(await Akumas.of(world).history({ akuma: id, last: true }), {
      kind: "akuma-answer", akumaId: id, turn: address, at: AT, state: "done", answer: ANSWER.answer,
    });
    const final = await stream.next();
    assert.ok(!final.done);
    assert.equal(final.value.rows.at(-1)?.kind, "outcome");
    assert.deepEqual(final.value.rows.filter((item) => item.kind === "report"), [row]);
  } finally {
    answer.resolve(ANSWER);
    await stream.return?.();
    await running;
  }

  const leash = await HeldAkumaLeash.try(paths);
  assert.ok(leash);
  t.after(() => leash.release());
  const nextBody = await leash.recordBody(paths, { leashTakenAt: AT });
  const current = await beginTurn(paths, { bodySequence: nextBody.sequence, startedAt: AT });
  await withHeartTransaction(paths, (db) => {
    insertActivityFact(db, { turnSequence: current.sequence, event: { type: "note", text: "current" }, at: AT });
    pruneActivityFacts(db, 1, true);
  });
  const retained = await handle.report("retained");
  assert.ok(retained.kind === "recorded");
  assert.deepEqual(await handle.history({ id: reportId }), { kind: "akuma-unknown-history", akumaId: id });
  const history = await handle.history({ since: cursor, limit: 2 });
  assert.equal(history.retentionLost, true);
  const latest = history.events.at(-1);
  assert.ok(latest && latest.kind !== "gap");
  assert.equal(latest.address, retained.reportId);
  assert.ok(history.events.every((item) => item.kind !== "gap" && item.id > cursor));
});

test("current Turn timing follows worker order and later reports or failures cannot replace the exact answer", async (t) => {
  const { world, id, paths, handle, holder, turn, start } = await reportFixture(t);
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
    for (const step of ["read", "compare", "edit", "build", "retest", "review", "clean up", "verify", "summarize"]) {
      await appendActivity(paths, { turnSequence: turn.sequence, at: earlier, event: { type: "note", text: step } });
    }
    await recordTell(paths, { kind: "tell", id: "ping", body: "still there?", recordedAt: "2026-10-30T00:08:00.000Z" });
    const latest = await status();
    assert.deepEqual(latest.turnTiming, { startedAt: AT, lastActivityAt: earlier });
    assert.equal(latest.latestReport?.id, `report/${recorded.report.sequence}`);
    assert.deepEqual(latest.recent?.slice(0, 2), [first.recent?.[0], { kind: "gap", count: 1 }]);
    assert.deepEqual(latest.latestReport, first.latestReport, "the preview is pinned outside the tail");
    const preview = latest.latestReport?.text;
    assert.ok(preview?.endsWith("\u2026") && preview.length < text.length);
    const nextAt = "2026-10-30T00:09:00.000Z";
    const answer = "finished\n  keep exact bytes\n";
    await endTurn(paths, { turnSequence: turn.sequence, completedAt: nextAt, outcome: { ...ANSWER, answer } });
    const next = await start(nextAt);
    const newer = await status();
    assert.equal(newer.turn, `turn/${next.sequence}`);
    assert.deepEqual(newer.turnTiming, { startedAt: nextAt, lastActivityAt: null });
    assert.equal(newer.latestReport, undefined);

    const latestAnswer = () => Akumas.of(world).history({ akuma: id, last: true });
    const retainedAnswer = { kind: "akuma-answer", akumaId: id, turn: `turn/${turn.sequence}`, at: nextAt, state: "done", answer };
    assert.deepEqual(await latestAnswer(), retainedAnswer);
    await endTurn(paths, { turnSequence: next.sequence, completedAt: AT, outcome: { kind: "failed", diagnostic: "later failure" } });
    const last = await start();
    const more = await handle.report("more progress, not an outcome");
    assert.ok(more.kind === "recorded");
    assert.deepEqual(await latestAnswer(), retainedAnswer);
    await endTurn(paths, { turnSequence: last.sequence, completedAt: AT, outcome: { ...ANSWER, answer: "" } });
    assert.deepEqual(await latestAnswer(), {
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

test("report signals observe committed text and audience; missing standing stays diagnostic", async (t) => {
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

    await withHeartTransaction(paths, (db) => db.exec("DROP TABLE surveillance"));
    const status = await handle.status();
    assert.equal(status.life, "running");
    assert.equal(status.surveillants, undefined);
    assert.match(status.warnings?.join(" ") ?? "", /surveillance unavailable/u);
    const noAudience = await handle.report("retain without audience");
    assert.ok(noAudience.kind === "recorded");
    const retained = await handle.history({ id: noAudience.reportId });
    assert.ok(retained.kind === "akuma-report");
    assert.equal(retained.text, "retain without audience");
    assert.ok(diagnostics.some((message) => /audience unavailable.*no such table/u.test(message)));
  } finally {
    holder.release();
  }
});
