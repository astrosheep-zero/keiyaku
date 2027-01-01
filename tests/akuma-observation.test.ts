import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { AkumaOwner } from "../src/akuma/akuma-owner.js";
import { createLiveStatusReader } from "../src/akuma/akuma-observe.js";
import {
  HeldAkumaLeash,
  activitySlice,
  appendActivity,
  beginTurn,
  bindTellsToTurn,
  breakBody,
  endTurn,
  finishBodyIfIdle,
  recordCurrentModel,
  recordTellDeliveries,
  recordTellReceipt,
  readTell,
} from "../src/akuma/heart/index.js";
import { akumaObservationSchema } from "../src/akuma/selection-observation.js";
import { Akumas, Keiyaku, World } from "../src/index.js";
import { bornBody, recordTell } from "./support/akuma-fixtures.js";
import { temporaryDirectory } from "./support/process.js";
import { isolateUserHome } from "./support/user-home.js";

isolateUserHome();

const AT = "2026-08-08T00:00:00.000Z";
const ACTIVE = "2026-08-08T00:00:01.000Z";
const END = "2026-08-08T00:00:02.000Z";

async function observation(t: TestContext) {
  const world = await World.at(temporaryDirectory(t, "keiyaku-akuma-observation-"));
  const { allocated: { id, paths }, body, holder } = await bornBody(world, "1234abcd", AT);
  t.after(() => holder.release());
  const api = Akumas.of(world);
  const handle = api.akuma(id);
  const owner = new AkumaOwner(id, world);
  const open = () => beginTurn(paths, { bodySequence: body.sequence, startedAt: AT });
  const finish = async () => {
    await finishBodyIfIdle(paths, { sequence: body.sequence, at: END });
    holder.release();
  };
  return { world, api, handle, owner, id, paths, body, holder, open, finish };
}

test("status retains current work outside its bounded signal tail and reports confirmed model changes", async (t) => {
  const { api, handle, owner, id, paths, body, open, finish } = await observation(t);
  const turn = await open();
  const status = () => api.status({ akuma: id });
  assert.equal((await status()).lastActivityAt, undefined, "opening a Turn is not worker activity");
  const append = (event: Parameters<typeof appendActivity>[1]["event"]) =>
    appendActivity(paths, { turnSequence: turn.sequence, at: ACTIVE, event });
  const activeId = await append({
    type: "tool", phase: "started", id: "native-long-tool", name: "Bash",
    call: { kind: "run", command: `npm test ${"\u{1F642}".repeat(400)}` },
  });
  for (let index = 0; index < 12; index++) await append({ type: "note", text: `intent ${index}` });
  const view = akumaObservationSchema.parse(JSON.parse(JSON.stringify(await status())));
  const active = await handle.status();
  assert.deepEqual(active, await owner.status(), "standalone status serves one direct current-work observation");
  assert.equal(view.lastActivityAt, ACTIVE);
  assert.equal(view.turn, `turn/${turn.sequence}`);
  assert.equal(view.outcome, undefined);
  assert.deepEqual(active.recent, [{ kind: "gap", count: 5 }, ...(await handle.history({ limit: 8 })).events]);
  assert.match(active.activity!, /^run \$ npm test \u{1F642}+\u2026$/u);
  assert.equal(Array.from(active.activity!).length, 120);
  assert.equal(active.activityId, activeId);
  const exact = await handle.history({ id: String(activeId) });
  assert.ok(exact.kind === "akuma-activity" && exact.row.kind === "tool");
  assert.equal(exact.row.toolId, "native-long-tool");

  await recordCurrentModel(paths, { bodySequence: body.sequence, model: "claude-native" });
  assert.equal((await status()).model, "claude-native");
  await recordCurrentModel(paths, { bodySequence: body.sequence, model: undefined });
  const unknown = await status();
  assert.equal(unknown.model, undefined);
  assert.equal(unknown.provider, "claude");

  const resource = `/outside/${"nested/".repeat(28)}target.txt`;
  const request = { id: "per_read", action: "external_directory", tool: "read", resources: [resource] };
  const approval = await append({ type: "permission", requests: [request] });
  const pending = await status();
  assert.deepEqual(pending.awaiting?.requests, [request]);
  const preview = pending.recent?.at(-1);
  assert.ok(preview?.kind === "pending" && preview.id === approval);
  assert.match(preview.text, /Awaiting approval:.*external_directory.*read.*\u2026$/u);
  assert.ok(!preview.text.includes(resource));
  const exactApproval = await handle.history({ id: String(approval) });
  assert.ok(exactApproval.kind === "akuma-activity" && exactApproval.row.kind === "permission");
  assert.deepEqual(exactApproval.row.requests, [request]);

  const admitted = await recordTell(paths, { id: "steer", body: "continue", recordedAt: AT });
  assert.ok(admitted.kind === "recorded");
  const reader = createLiveStatusReader(paths, id);
  t.after(reader.clear);
  const before = (await activitySlice(paths)).highest;
  const read = async () => (await reader.tellOutcome("steer", true)).live!();
  const first = await read();
  await bindTellsToTurn(paths, { turnSequence: turn.sequence, tellIds: ["steer"], boundAt: AT });
  assert.deepEqual(await read(), first, "binding alone does not prove delivery");
  await recordTellDeliveries(paths, [{
    tellId: "steer", route: "live", receipt: "required", turnSequence: turn.sequence, fence: "steer", deliveredAt: AT,
  }]);
  const delivered = await read();
  assert.notDeepEqual(delivered, first);
  assert.ok(delivered.status.pending?.some(row => row.id === admitted.tell.sequence));
  await recordTellReceipt(paths, {
    evidence: "fence", turnSequence: turn.sequence, fence: "steer", kind: "consumed", receivedAt: AT,
  });
  const settled = await read();
  assert.ok(settled.rows.some(row => row.id === admitted.tell.sequence && row.kind === "input"));
  assert.equal((await activitySlice(paths)).highest, before);

  const running = await handle.wait({ timeoutMs: 0 });
  assert.equal(running.reason, "deadline");
  assert.ok(running.status.state === "running");
  assert.equal(running.status.turn, `turn/${turn.sequence}`);

  await endTurn(paths, {
    turnSequence: turn.sequence,
    completedAt: END,
    outcome: { kind: "answered", answer: "intent 7", session: { sessionId: "fixture" } },
  });
  const outcome = { state: "done", turn: `turn/${turn.sequence}`, at: END, answer: "intent 7" };
  const betweenTurns = (await handle.wait({ timeoutMs: 0 })).status;
  assert.ok(betweenTurns.state === "running");
  assert.equal(betweenTurns.akuma, id);
  assert.equal(betweenTurns.turn, undefined);
  assert.deepEqual(betweenTurns.last, outcome);

  await finish();
  const asleep = await status();
  assert.equal(asleep.life, "asleep");
  assert.equal(asleep.lastActivityAt, ACTIVE);
  assert.deepEqual(asleep.outcome, outcome);
  const idle = await handle.status();
  assert.equal(idle.turn, undefined);
  assert.deepEqual(idle.outcome, outcome);
  const row = (await api.list({ selection: "settled" })).rows?.[0];
  assert.equal(row?.lastActivityAt, ACTIVE);
  assert.equal(row?.lifeAt, END);
  const page = await handle.history();
  const matching = page.events.flatMap(row => row.kind !== "gap" && row.text === "intent 7" ? [row.id] : []);
  assert.equal(new Set(matching).size, 2, "equal text retains separate identities");
  const stream = handle.stream()[Symbol.asyncIterator]();
  try {
    const next = await stream.next();
    assert.ok(next.done === false);
    assert.ok(next.value.rows.some(row => row.kind === "tool" && row.toolId === "native-long-tool"));
    assert.ok(next.value.rows.some(row =>
      row.kind === "outcome" && row.outcome.kind === "answered" && row.outcome.answer === "intent 7"));
  } finally {
    await stream.return?.();
  }
});

test("compact pages collapse tools by Turn and running waits expose the same logical window", async (t) => {
  const directory = temporaryDirectory(t, "akuma-compact-pages-");
  const world = await World.at(directory);
  writeFileSync(join(world, ".keiyaku", "settings.json"), JSON.stringify({ plugins: {} }));
  const at = "2026-10-30T00:00:00.000Z";
  const { allocated: { paths, id }, body, holder } = await bornBody(directory, "feed0021", at);
  t.after(() => holder.release());
  const aku = Akumas.of(world).akuma(id);
  const first = await beginTurn(paths, { bodySequence: body.sequence, startedAt: at });
  const tool = { type: "tool", name: "bash", id: "same", call: { kind: "run", command: "set -e\nnpm test" } } as const;
  const start = await appendActivity(paths, { turnSequence: first.sequence, at, event: { ...tool, phase: "started" } });
  const thought = await appendActivity(paths, { turnSequence: first.sequence, at, event: { type: "thought", text: "**A**\n\n**B**" } });
  const finished = "2026-10-30T00:01:00.000Z";
  const finish = await appendActivity(paths, { turnSequence: first.sequence, at: finished,
    event: { ...tool, phase: "completed", result: { status: "ok", exitCode: 0, output: "passed" } } });
  const page = await aku.history({ since: first.sequence, limit: 1 });
  assert.deepEqual(page.events, [{ id: thought, at, kind: "thought", text: "**A**\n\n**B**" }]);
  assert.equal(page.retentionLost, undefined);
  assert.equal(page.omitted, 1);
  assert.deepEqual((await aku.history({ before: finish })).events, page.events, "older pages cannot revive the start");
  const toolsOnly = await aku.history({ since: thought });
  assert.deepEqual(toolsOnly.events, [{ kind: "gap", count: 1 }]);
  assert.equal(toolsOnly.omitted, undefined);
  assert.deepEqual((await aku.history({ since: thought, full: true })).events, [
    { id: finish, at: finished, kind: "tool", text: "$ npm test" },
  ]);
  const exact = await aku.history({ id: String(start) });
  assert.ok(exact.kind === "akuma-activity" && exact.row.kind === "tool");
  assert.deepEqual(exact.row.call, tool.call);
  await endTurn(paths, { turnSequence: first.sequence, completedAt: finished, outcome: { kind: "canceled" } });
  const turn = await beginTurn(paths, { bodySequence: body.sequence, startedAt: finished });
  const append = (event: Parameters<typeof appendActivity>[1]["event"]) =>
    appendActivity(paths, { turnSequence: turn.sequence, at: finished, event });
  const completed = async (id: string, failed = false) => {
    const call = { ...tool, id };
    await append({ ...call, phase: "started" });
    return append({ ...call, phase: "completed", result: failed ? { status: "error", exitCode: 2 } : { status: "ok" } });
  };
  await completed("leading");
  const said = await append({ type: "assistant", text: "checking" });
  const active = await append({ ...tool, phase: "started" });
  await completed("interior-1");
  await completed("interior-2");
  const reasoning = await append({ type: "thought", text: "keep reasoning" });
  const report = await aku.report("keep progress");
  assert.ok(report.kind === "recorded");
  const failed = await completed("failed", true);
  await completed("trailing");
  const status = await aku.status();
  assert.equal(status.activityId, active);
  assert.equal(status.activity, "run $ npm test");
  assert.deepEqual(status.recent, [
    { kind: "gap", count: 1 },
    { kind: "said", id: said, at: finished, text: "checking" },
    { kind: "running", id: active, at: finished, text: "$ npm test" },
    { kind: "gap", count: 2 },
    { kind: "thought", id: reasoning, at: finished, text: "keep reasoning" },
    { kind: "report", id: Number(report.reportId.split("/")[1]), at: status.latestReport?.at, address: report.reportId, text: "keep progress" },
    { kind: "failed", id: failed, at: finished, text: "$ npm test \u2014 exit 2" },
    { kind: "gap", count: 1 },
  ]);
  const invocation = Keiyaku.for({ cwd: world, environment: {}, home: join(directory, "home") });
  const latest = await invocation.history({ selector: id, limit: 5 });
  assert.ok(latest.kind === "akuma");
  assert.deepEqual(latest.events, status.recent?.slice(1));
  assert.equal(latest.omitted, 4, "counts older signals and tools beyond the page boundary");
  const newer = await aku.history({ since: turn.sequence, limit: 2 });
  assert.deepEqual(newer.events, status.recent?.slice(0, 3));
  assert.equal(newer.omitted, 6, "counts the remaining logical events after the final selected signal");
  const full = await invocation.history({ selector: id, since: turn.sequence, limit: 2, full: true });
  assert.ok(full.kind === "akuma");
  assert.deepEqual(full.events.map((event) => event.kind), ["tool", "said"]);
  assert.deepEqual(await Akumas.of(world).history({ akuma: id, since: turn.sequence, limit: 2, full: true }), full);
  const [member] = (await invocation.wait({ selectors: [id], duration: "0ms" })).members;
  assert.ok(member?.state === "running");
  assert.deepEqual(member.events, status.recent);
  assert.equal(member.quiet, undefined);
  const corrupt = new DatabaseSync(paths.heart);
  try {
    corrupt.exec("INSERT INTO timeline(kind) VALUES ('activity')");
  } finally {
    corrupt.close();
  }
  await assert.rejects(activitySlice(paths), /missing activity/u);
});

test("free-seat Wait refreshes stale life evidence when a Tell arrives", async (t) => {
  const { api, id, paths, finish } = await observation(t);
  await finish();
  const original = HeldAkumaLeash.try;
  let admitted = false;
  const probe = t.mock.method(HeldAkumaLeash, "try", async (...args: Parameters<typeof original>) => {
    const claim = await original(...args);
    if (claim && !admitted) {
      await recordTell(paths, { id: "late", body: "new work", recordedAt: END });
      admitted = true;
    }
    return claim;
  });
  const result = await api.akuma(id).wait({ timeoutMs: 0 });
  assert.ok(admitted);
  assert.equal(result.reason, "deadline");
  assert.deepEqual(result.status, { akuma: id, state: "waiting", pending: true });
  probe.mock.restore();
  const free = await HeldAkumaLeash.try(paths);
  assert.ok(free, "the observer does not retain the execution seat");
  free.release();
});

test("open Turn input and stranded Wait keep preceding and pending evidence separate", async (t) => {
  const { api, handle, id, paths, body, holder, open } = await observation(t);
  async function deliver(turn: Awaited<ReturnType<typeof open>>, tellId: string) {
    const admitted = await recordTell(paths, { id: tellId, body: tellId, recordedAt: AT });
    assert.ok(admitted.kind === "recorded");
    await recordTellDeliveries(paths, [{ tellId, route: "launch", turnSequence: turn.sequence, fence: tellId, deliveredAt: AT }]);
    return admitted.tell.sequence;
  }
  const earlier = await open();
  await deliver(earlier, "earlier");
  await endTurn(paths, { turnSequence: earlier.sequence, outcome: { kind: "canceled" }, completedAt: AT });
  const frontier = await open();
  const input = await deliver(frontier, "frontier");
  const status = await api.status({ akuma: id });
  assert.equal(status.turn, `turn/${frontier.sequence}`);
  assert.equal(status.outcome?.turn, `turn/${earlier.sequence}`);
  assert.deepEqual(status.recent?.map(row => row.kind === "gap" ? row : row.id), [input]);
  assert.equal(status.activityId, undefined, "a delivered Tell is not a worker preview");
  assert.equal(status.turnTiming?.lastActivityAt, null);

  const queued = await recordTell(paths, { id: "queued", body: "later", recordedAt: AT });
  assert.ok(queued.kind === "recorded");
  await endTurn(paths, { turnSequence: frontier.sequence, outcome: { kind: "failed", diagnostic: "provider failed" }, completedAt: END });
  await breakBody(paths, { sequence: body.sequence, end: "put-down", at: END });
  holder.release();
  const result = await handle.wait({ timeoutMs: 0 });
  assert.equal(result.reason, "completed");
  const item = result.status;
  assert.ok(item.state === "failed" && "last" in item);
  assert.equal(item.reason, "stranded");
  assert.equal(item.pending, true);
  assert.deepEqual(item.last, { turn: `turn/${frontier.sequence}`, state: "failed", at: END, reason: "provider failed" });
  assert.deepEqual((await handle.status()).outcome, item.last);
  assert.equal((await readTell(paths, "queued"))?.state, "pending");
});
