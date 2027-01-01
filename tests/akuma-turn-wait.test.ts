import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { BodySupervisor } from "../src/akuma/body-supervisor.js";
import { AkumaOwner } from "../src/akuma/akuma-owner.js";
import { decodeTellImages } from "../src/akuma/heart/facts.js";
import { activitySlice, heartExists, readHeart, readTell, readTellAction, recordTell, requestStop } from "../src/akuma/heart/index.js";
import type { AgentEvent, LaunchTell } from "../src/akuma/provider.js";
import { createOpencodeProvider } from "../src/akuma/providers/opencode-sdk/index.js";
import { driveTurn } from "../src/akuma/turn-drive.js";
import { World } from "../src/index.js";
import { bornDirectAkuma } from "./support/akuma-fixtures.js";
import { agentEvents, controlledAttempt } from "./support/akuma-tell.js";
import { deferred, settlementProbe, temporaryDirectory, waitForCondition } from "./support/process.js";

const AT = "2026-10-01T00:00:00.000Z";
const openingImages = decodeTellImages([{ mimeType: "image/png", data: "AwE=" }])!;

async function turnFixture(t: TestContext, withImage = false) {
  const world = await World.at(temporaryDirectory(t, "kei-turn-wait-"));
  const { paths, soul, leash } = await bornDirectAkuma({ root: world, akumaName: "claude", draw: "f8930001", createdAt: AT });
  t.after(() => leash.release());
  const body = await leash.recordBody(paths, { leashTakenAt: AT });
  await recordTell(paths, {
    kind: "tell", id: "opening", body: "work", recordedAt: AT, ...(withImage ? { images: openingImages } : {}),
  });
  const snapshot = await readHeart(paths);
  return {
    paths, soul, snapshot, world, bodySequence: body.sequence, launchTells: snapshot.pending,
    turnStarted: async () => undefined,
    turnOutcome: async () => undefined,
    now: () => AT,
    open: () => BodySupervisor.open(paths, body.sequence, leash),
  };
}

function stalledPull(t: TestContext) {
  const pull = deferred<IteratorResult<AgentEvent>>();
  const watched = t.mock.method(pull.promise, "then");
  return {
    pull,
    registrations: () => watched.mock.callCount(),
    armed: () => waitForCondition("provider pull registration", () => watched.mock.callCount() > 0),
    events: { [Symbol.asyncIterator]: () => ({ next: () => pull.promise }) } as AsyncIterable<AgentEvent>,
  };
}

test("Body loads bound image bytes for launch and live submission, not for pending polls", async (t) => {
  const fixture = await turnFixture(t, true);
  const supervisor = await fixture.open();
  assert.ok(!("images" in supervisor.current().pending[0]!));
  const launches: LaunchTell[] = [];
  const steers: LaunchTell[] = [];
  const attempt = controlledAttempt({
    events: agentEvents({ type: "session", coordinate: { sessionId: "vision" } }),
    session: { async tell(tell) {
      steers.push(tell);
      return { kind: "accepted", fence: "image-steer" };
    } },
  });
  const adapter = { ...attempt.adapter, start: (input: Parameters<typeof attempt.adapter.start>[0]) => {
    launches.push(...input.launchTells);
    return attempt.adapter.start(input);
  } };
  const settling = driveTurn({ ...fixture, adapter, supervisor });
  try {
    const liveImages = decodeTellImages([{ mimeType: "image/gif", data: "AQID" }])!;
    await recordTell(fixture.paths, { kind: "tell", id: "live", body: "", recordedAt: AT, images: liveImages });
    await waitForCondition("live image Tell delivery", async () => (await readTell(fixture.paths, "live"))?.deliveries.length === 1);
    assert.deepEqual(launches, [{ id: "opening", text: "work", images: openingImages }]);
    assert.deepEqual(steers, [{ id: "live", text: "", images: liveImages }]);
    attempt.completion.resolve({ kind: "answered", answer: "done" });
    await waitForCondition("committed outcome", async () => (await activitySlice(fixture.paths)).rows.some(row => row.kind === "turn-end"));
    attempt.retired.resolve();
    assert.deepEqual(await settling, { kind: "continue" });
  } finally {
    supervisor.cancel("control");
    await settling.catch(() => undefined);
    await supervisor.close();
  }
});

test("a refused image launch settles only that input, not co-batched text", async (t) => {
  const fixture = await turnFixture(t, true);
  await recordTell(fixture.paths, { kind: "tell", id: "co-batched-text", body: "text", recordedAt: AT });
  const supervisor = await fixture.open();
  const adapter = createOpencodeProvider(undefined, () => assert.fail("image refusal must precede runtime setup"));
  try {
    assert.deepEqual(await driveTurn({ ...fixture, launchTells: supervisor.current().pending, adapter, supervisor }), { kind: "continue" });
    assert.deepEqual(await readTellAction(fixture.paths, "opening"), {
      kind: "image-refused", undelivered: true, diagnostic: "opencode-sdk does not support image attachments",
    });
    assert.deepEqual((await readTell(fixture.paths, "opening"))?.deliveries, []);
    assert.deepEqual((await readHeart(fixture.paths)).pending.map(({ id }) => id), ["co-batched-text"]);
    assert.equal((await readTellAction(fixture.paths, "co-batched-text")).kind, "pending");
    const owner = new AkumaOwner(fixture.soul.id, fixture.world);
    assert.equal((await owner.tellOutcome("co-batched-text", { timeoutMs: 0 })).end, undefined);
  } finally {
    await supervisor.close();
  }
});

test("a stalled provider pull gets one registration while control snapshots change", async (t) => {
  const fixture = await turnFixture(t);
  const pull = stalledPull(t);
  const { adapter } = controlledAttempt({ events: pull.events });
  const controller = new AbortController();
  const budget = 200_000;
  let seen = 0;
  let snapshot = fixture.snapshot;
  // Drive the existing control seam deterministically, without real sleeps between snapshots.
  const supervisor = {
    signal: controller.signal,
    current: () => snapshot,
    async next() {
      if (++seen === budget) controller.abort(new Error("control observation budget reached"));
      snapshot = { ...snapshot };
      return snapshot;
    },
    cancel: () => controller.abort(),
    recordHung: async () => undefined,
  } as unknown as BodySupervisor;
  assert.deepEqual(await driveTurn({ ...fixture, adapter, supervisor }), { kind: "stopped" });
  assert.equal(seen, budget);
  assert.equal(pull.registrations(), 1);
});

test("a committed ordered outcome is observable before retirement, but the driver still awaits closure", async (t) => {
  const fixture = await turnFixture(t);
  const supervisor = await fixture.open();
  const closure = deferred<void>();
  const lastSession = { sessionId: "last" };
  const events: AgentEvent[] = [
    { type: "session", coordinate: { sessionId: "first" } },
    { type: "assistant", text: "work" },
    { type: "session", coordinate: lastSession },
  ];
  const attempt = controlledAttempt({ events: agentEvents(...events), closure: closure.promise });
  const settling = driveTurn({ ...fixture, adapter: attempt.adapter, supervisor });
  try {
    attempt.completion.resolve({ kind: "answered", answer: "done" });
    const rows = async () => (await activitySlice(fixture.paths)).rows;
    const premature = settlementProbe(settling, () => "driver settled before provider closure");
    await waitForCondition("committed outcome", async () => (await rows()).some(row => row.kind === "turn-end"), {
      terminalState: premature,
    });
    assert.equal(await premature(), null);
    const trace = await rows();
    const end = trace.find(row => row.kind === "turn-end");
    assert.deepEqual(end?.outcome, { kind: "answered", answer: "done", session: lastSession });
    const narration = trace.flatMap(row => row.kind === "activity" && row.sequence < end!.sequence ? [row.event] : []);
    assert.deepEqual(narration, [{ type: "assistant", text: "work" }]);
    closure.resolve();
    assert.equal((await settling).kind, "continue");
  } finally {
    closure.resolve();
    supervisor.cancel("control");
    await settling.catch(() => undefined);
    await supervisor.close();
  }
});

test("control during retirement does not erase an already observed provider failure", async (t) => {
  const fixture = await turnFixture(t);
  const supervisor = await fixture.open();
  const closure = deferred<void>();
  const pull = stalledPull(t);
  const attempt = controlledAttempt({ events: pull.events, closure: closure.promise });
  const settling = driveTurn({ ...fixture, adapter: attempt.adapter, supervisor });
  try {
    await pull.armed();
    const diagnostic = "provider failed before control";
    attempt.completion.reject(new Error(diagnostic));
    await attempt.aborted.promise;
    assert.equal((await requestStop(fixture.paths, AT)).kind, "requested");
    await waitForCondition("BodySupervisor to observe stop", () => supervisor.signal.aborted);
    closure.resolve();
    assert.deepEqual(await settling, { kind: "failed", diagnostic });
  } finally {
    closure.resolve();
    supervisor.cancel("control");
    await settling.catch(() => undefined);
    await supervisor.close();
  }
});

for (const lost of [false, true]) {
  test(`${lost ? "missing" : "unreadable"} Heart retires a stalled provider without inventing a Turn outcome`, async (t) => {
    const fixture = await turnFixture(t);
    const supervisor = await fixture.open();
    const pull = stalledPull(t);
    const attempt = controlledAttempt({ events: pull.events });
    const settling = driveTurn({ ...fixture, adapter: attempt.adapter, supervisor });
    void settling.catch(() => undefined);
    try {
      await pull.armed();
      if (lost) {
        rmSync(fixture.paths.heart);
        assert.deepEqual(await settling, { kind: "stopped" });
        pull.pull.resolve({ done: false, value: { type: "note", text: "late provider event" } });
        await supervisor.refresh();
        assert.equal(await heartExists(fixture.paths), false);
      } else {
        const db = new DatabaseSync(fixture.paths.heart);
        try {
          db.exec("PRAGMA ignore_check_constraints=ON; UPDATE akuma_schema SET version = -1");
        } finally {
          db.close();
        }
        const failure = await readHeart(fixture.paths).catch((error: unknown) => error);
        assert.ok(failure instanceof Error);
        await assert.rejects(settling, { message: failure.message });
        assert.equal(supervisor.signal.aborted, false, "read failure is not a control request");
        assert.throws(() => supervisor.current(), { message: failure.message });
      }
      await attempt.aborted.promise;
      assert.equal(pull.registrations(), 1);
    } finally {
      supervisor.cancel("control");
      await settling.catch(() => undefined);
      await supervisor.close();
    }
  });
}
