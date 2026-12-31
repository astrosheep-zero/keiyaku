import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { BodySupervisor } from "../src/akuma/body-supervisor.js";
import { activitySlice, heartExists, readHeart, recordTell, requestStop } from "../src/akuma/heart/index.js";
import { createProviderAttempt, type AgentEvent, type TurnResult } from "../src/akuma/provider.js";
import { driveTurn } from "../src/akuma/turn-drive.js";
import { World } from "../src/index.js";
import { bornDirectAkuma } from "./support/akuma-fixtures.js";
import { fixtureAdapter } from "./support/akuma-tell.js";
import { deferred, settlementProbe, temporaryDirectory, waitForCondition } from "./support/process.js";

const AT = "2026-10-01T00:00:00.000Z";

async function turnFixture(t: TestContext) {
  const world = await World.at(temporaryDirectory(t, "kei-turn-wait-"));
  const { paths, soul, leash } = await bornDirectAkuma({ root: world, akumaName: "claude", draw: "f8930001", createdAt: AT });
  t.after(() => leash.release());
  const body = await leash.recordBody(paths, { leashTakenAt: AT });
  await recordTell(paths, { kind: "tell", id: "opening", body: "work", recordedAt: AT });
  const snapshot = await readHeart(paths);
  return {
    paths, soul, snapshot, world,
    bodySequence: body.sequence,
    launchTells: snapshot.pending,
    turnStarted: { emit: async () => undefined },
    turnOutcome: { emit: async () => undefined },
    now: () => AT,
    async open() {
      return BodySupervisor.open(paths, body.sequence, leash);
    },
  };
}

function provider(events: AsyncIterable<AgentEvent>, closure?: Promise<void>) {
  const completion = deferred<TurnResult>();
  const retired = deferred<void>();
  const aborted = deferred<void>();
  const close = () => retired.resolve();
  void completion.promise.then(close, close);
  const adapter = fixtureAdapter(() => createProviderAttempt(undefined, async custody => {
    custody.own({
      closed: closure ?? retired.promise,
      async abort() {
        aborted.resolve();
        close();
      },
      async forceDispose() { close(); },
    });
    return { admission: { fence: "fixture" }, events, completion: completion.promise };
  }));
  return { adapter, completion, aborted };
}

function stalledPull(t: TestContext) {
  const pull = deferred<IteratorResult<AgentEvent>>();
  const watched = t.mock.method(pull.promise, "then");
  return {
    pull,
    registrations: () => watched.mock.callCount(),
    armed: () => waitForCondition("provider pull registration", () => watched.mock.callCount() > 0),
    events: { [Symbol.asyncIterator]: () => ({ next: () => pull.promise }) },
  };
}

test("a stalled provider pull gets one registration while control snapshots change", async (t) => {
  const fixture = await turnFixture(t);
  const pull = stalledPull(t);
  const { adapter } = provider(pull.events);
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
  const { adapter, completion } = provider({ async *[Symbol.asyncIterator]() { yield* events; } }, closure.promise);
  const settling = driveTurn({ ...fixture, adapter, supervisor });
  try {
    completion.resolve({ kind: "answered", answer: "done" });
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
    assert.deepEqual(narration, events);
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
  const { adapter, completion, aborted } = provider(pull.events, closure.promise);
  const settling = driveTurn({ ...fixture, adapter, supervisor });
  try {
    await pull.armed();
    const diagnostic = "provider failed before control";
    completion.reject(new Error(diagnostic));
    await aborted.promise;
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
    const { adapter, aborted } = provider(pull.events);
    const settling = driveTurn({ ...fixture, adapter, supervisor });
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
      await aborted.promise;
      assert.equal(pull.registrations(), 1);
    } finally {
      supervisor.cancel("control");
      await settling.catch(() => undefined);
      await supervisor.close();
    }
  });
}
