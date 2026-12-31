import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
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
import { Akumas, World } from "../src/index.js";
import { bornBody, recordTell } from "./support/akuma-fixtures.js";
import { temporaryDirectory } from "./support/process.js";

const AT = "2026-08-08T00:00:00.000Z";
const ACTIVE = "2026-08-08T00:00:01.000Z";
const END = "2026-08-08T00:00:02.000Z";

async function observation(t: TestContext) {
  const world = await World.at(temporaryDirectory(t, "keiyaku-akuma-observation-"));
  const { allocated: { id, paths }, body, holder } = await bornBody(world, "1234abcd", AT);
  t.after(() => holder.release());
  const api = Akumas.of(world);
  const open = () => beginTurn(paths, { bodySequence: body.sequence, startedAt: AT });
  const finish = async () => {
    await finishBodyIfIdle(paths, { sequence: body.sequence, at: END });
    holder.release();
  };
  return { world, api, id, paths, body, holder, open, finish };
}

test("status retains the current tool outside its six-event tail and does not borrow life time", async (t) => {
  const { api, id, paths, open, finish } = await observation(t);
  const turn = await open();
  const status = () => api.status({ akuma: id });
  assert.equal((await status()).lastActivityAt, undefined, "opening a Turn is not worker activity");
  const append = (event: Parameters<typeof appendActivity>[1]["event"]) =>
    appendActivity(paths, { turnSequence: turn.sequence, at: ACTIVE, event });
  await append({ type: "tool", phase: "started", id: "active", name: "Bash", call: { kind: "run", command: "watch work" } });
  for (let index = 0; index < 8; index++) {
    await append({ type: "assistant", text: `intent ${index}` });
  }
  const view = akumaObservationSchema.parse(JSON.parse(JSON.stringify(await status())));
  assert.equal(view.lastActivityAt, ACTIVE);
  assert.equal(view.turn, `turn/${turn.sequence}`);
  assert.equal(view.outcome, undefined);
  assert.deepEqual(view.recent?.map(row => row.text), Array.from({ length: 6 }, (_, index) => `intent ${index + 2}`));
  assert.equal(view.activity, "run $ watch work");
  await endTurn(paths, {
    turnSequence: turn.sequence,
    completedAt: END,
    outcome: { kind: "answered", answer: "intent 7", session: { sessionId: "fixture" } },
  });
  await finish();
  const asleep = await status();
  assert.equal(asleep.life, "asleep");
  assert.equal(asleep.lastActivityAt, ACTIVE);
  const row = (await api.list({ selection: "settled" })).rows?.[0];
  assert.equal(row?.lastActivityAt, ACTIVE);
  assert.equal(row?.lifeAt, END);
  const page = await api.akuma(id).history();
  const matching = page.events.filter(row => row.text === "intent 7");
  assert.equal(new Set(matching.map(row => row.id)).size, 2, "equal narration and answer retain separate identities");
});

test("status tracks confirmed model changes and reports an unnamed replacement as unknown", async (t) => {
  const { api, id, paths, body } = await observation(t);
  const status = () => api.status({ akuma: id });
  await recordCurrentModel(paths, { bodySequence: body.sequence, model: "claude-native" });
  assert.equal((await status()).model, "claude-native");
  await recordCurrentModel(paths, { bodySequence: body.sequence, model: undefined });
  const unknown = await status();
  assert.equal(unknown.model, undefined);
  assert.equal(unknown.provider, "claude");
});

test("the live projection follows exact Tell delivery and receipt without writing timeline rows", async (t) => {
  const { paths, id, open } = await observation(t);
  const turn = await open();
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

test("stranded Wait keeps a failed Turn and pending input as separate evidence", async (t) => {
  const { api, id, paths, body, holder, open } = await observation(t);
  const turn = await open();
  await recordTell(paths, { id: "queued", body: "later", recordedAt: AT });
  await endTurn(paths, { turnSequence: turn.sequence, outcome: { kind: "failed", diagnostic: "provider failed" }, completedAt: END });
  await breakBody(paths, { sequence: body.sequence, end: "put-down", at: END });
  holder.release();
  const handle = api.akuma(id);
  const result = await handle.wait({ timeoutMs: 0 });
  assert.equal(result.reason, "completed");
  const item = result.status;
  assert.ok(item.state === "failed" && "last" in item);
  assert.equal(item.reason, "stranded");
  assert.equal(item.pending, true);
  assert.deepEqual(item.last, { turn: `turn/${turn.sequence}`, state: "failed", at: END, reason: "provider failed" });
  assert.deepEqual((await handle.status()).outcome, item.last);
  assert.equal((await readTell(paths, "queued"))?.state, "pending");
});

test("status history uses the open Turn's delivered input, not the previous Turn's", async (t) => {
  const { api, id, paths, open } = await observation(t);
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
  assert.deepEqual(status.recent?.map(row => row.id), [input]);
  assert.equal(status.activityId, undefined, "a delivered Tell is not a worker preview");
  assert.equal(status.turnTiming?.lastActivityAt, null);
});

test("an incomplete retained timeline fails instead of losing a row silently", async (t) => {
  const { paths } = await observation(t);
  const corrupt = new DatabaseSync(paths.heart);
  try {
    corrupt.exec("INSERT INTO timeline(kind) VALUES ('activity')");
  } finally {
    corrupt.close();
  }
  await assert.rejects(activitySlice(paths), /missing activity/u);
});
