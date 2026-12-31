import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { BodyLauncher } from "../src/akuma/body-launch.js";
import {
  activitySlice,
  beginTurn,
  bindTellsToTurn,
  cancelBodyTurns,
  HeldAkumaLeash,
  readTell,
  readTurn,
  recordTellDeliveries,
} from "../src/akuma/heart/index.js";
import { createProviderAttempt } from "../src/akuma/provider.js";
import { executeTellAkuma } from "../src/akuma/akuma-selection-execution.js";
import { Akumas, KeiyakuError } from "../src/index.js";
import { noBodyLaunch, recordTell } from "./support/akuma-fixtures.js";
import { answering, bornWorld, fixtureAdapter, fixtureLauncher, settleFixtureBodies } from "./support/akuma-tell.js";
import { debtAuthorityFile } from "./support/debt.js";
import { deferred, temporaryDirectory, waitForCondition } from "./support/process.js";
import { isolateUserHome } from "./support/user-home.js";

isolateUserHome();

const AT = "2026-08-10T00:00:01.000Z";

async function tellFixture(t: TestContext, adapter = answering("standalone answer")) {
  const root = temporaryDirectory(t, "keiyaku-akuma-api-");
  const bodies: Promise<unknown>[] = [];
  const spawn: BodyLauncher = (launch) =>
    fixtureLauncher(bodies, new Map([[launch.paths.directory, { adapter, now: AT }]]))(launch);
  t.after(() => settleFixtureBodies(bodies));
  return bornWorld(root, "a1000015", spawn);
}

test("standalone handle selection and operations do not depend on Alias or Debt authority", async (t) => {
  const { allocated, world, akuma } = await tellFixture(t);
  writeFileSync(join(world, ".keiyaku", "akuma", "alias.json"), "not json\n");
  mkdirSync(join(world, ".keiyaku", "debts"));
  writeFileSync(debtAuthorityFile(world, "debt/corrupt-authority"), "not a debt document\n");
  const selected = Akumas.of(world).akuma(akuma.id);
  assert.equal(selected.id, allocated.id, "selection returns a handle synchronously");
  assert.deepEqual(Object.keys(selected), ["id"]);
  assert.equal((await selected.status()).id, allocated.id);
  assert.deepEqual(await selected.surveillants(), { kind: "known", owners: [] });
  assert.equal((await selected.wait({ timeoutMs: 0 })).status.akuma, allocated.id);

  const asked = await akuma.tell("standalone", { wait: true, signal: t.signal });
  assert.ok(asked.kind === "told" && asked.outcome?.state === "done");
  assert.equal(asked.outcome.answer, "standalone answer");
  assert.equal(asked.outcome.at, AT);
  assert.deepEqual(await selected.history({ id: "answer" }), {
    kind: "akuma-answer", akumaId: selected.id, ...asked.outcome,
  });
  const input = (await selected.history()).events.find(row => row.text === "standalone");
  assert.ok(input);
  assert.equal((await selected.history({ id: String(input.id) })).kind, "akuma-activity");
  assert.equal((await selected.wait()).reason, "completed");
  assert.equal(await selected.kill(), "already-stopped");
});

test("canceling a waited Tell preserves its exact admission and does not stop the answer", { timeout: 15_000 }, async (t) => {
  const finish = deferred<string>();
  const { akuma, allocated: { paths } } = await tellFixture(t, fixtureAdapter(input =>
    createProviderAttempt(input.signal, async custody => {
      custody.own({ closed: finish.promise.then(() => undefined), forceDispose: async () => {} });
      return {
        admission: { fence: "waited-fixture" },
        events: {
          async *[Symbol.asyncIterator]() {
            yield { type: "session", coordinate: { sessionId: "waited-fixture" } };
          },
        },
        completion: finish.promise.then(answer => ({ kind: "answered", answer, historyId: "waited-fixture" })),
      };
    }),
  ));
  const controller = new AbortController();
  const reason = Object.freeze(new Error("stop observing the admitted Tell"));
  const pending = akuma.tell("finish later", { wait: true, signal: controller.signal });
  let tellId: string | undefined;
  const stopped = assert.rejects(pending, (error: unknown) => {
    assert.ok(error instanceof KeiyakuError && error.tell);
    assert.equal(error.cause, reason);
    assert.equal(error.category, "aborted");
    assert.equal(error.tell.akumaId, akuma.id);
    assert.ok(Object.isFrozen(error.tell));
    assert.equal(error.tell.tellId, tellId);
    return true;
  });
  void stopped.catch(() => undefined);
  try {
    await waitForCondition("Tell to be bound", async () => {
      const { rows } = await activitySlice(paths);
      const tell = rows.find(row => row.kind === "tell" && row.body === "finish later");
      if (tell?.kind !== "tell" || tell.binding === undefined) return false;
      tellId = tell.id;
      return true;
    });
    controller.abort(reason);
    await stopped;
    assert.ok(tellId && (await readTell(paths, tellId))?.binding);
  } finally {
    finish.resolve("late answer");
    await pending.catch(() => undefined);
  }
  const settled = await akuma.wait({ signal: t.signal });
  assert.equal(settled.status.state, "done", JSON.stringify(settled.status));
});

test("bounded interrupt Tell confirms admission without awaiting predecessor settlement", async (t) => {
  const { akuma, allocated: { paths } } = await tellFixture(t);
  const leash = await HeldAkumaLeash.try(paths);
  assert.ok(leash);
  try {
    await leash.recordBody(paths, { leashTakenAt: AT });
    const result = await akuma.tell("bounded interrupt", { interrupt: true, wait: true, timeoutMs: 0 });
    assert.ok(result.kind === "told");
    assert.equal(result.observation, "deadline");
    assert.ok(result.warnings?.includes("interrupt pending"));
    assert.equal((await readTell(paths, result.tellId))?.state, "pending");
  } finally {
    leash.release();
  }
});

test("waited Tell exposes a Turn only once its delivery is witnessed", async (t) => {
  const { world: path, allocated: { id, paths } } = await tellFixture(t);
  const tellId = "bound-only";
  await recordTell(paths, { id: tellId, body: "still pending", recordedAt: AT });
  const leash = await HeldAkumaLeash.try(paths);
  assert.ok(leash);
  t.after(() => leash.release());
  const body = await leash.recordBody(paths, { leashTakenAt: AT });
  const { sequence: turnSequence } = await beginTurn(paths, { bodySequence: body.sequence, startedAt: AT });
  await bindTellsToTurn(paths, { turnSequence, tellIds: [tellId], boundAt: AT });
  const observe = () => executeTellAkuma({
    path, id, spawn: noBodyLaunch, body: "still pending", tellId, recordedAt: AT, wait: true, timeoutMs: 0,
  });
  const pending = await observe();
  assert.ok(pending.kind === "told");
  assert.equal(pending.observation, "deadline");
  assert.equal(pending.turn, undefined);
  await recordTellDeliveries(paths, [{ tellId, turnSequence, route: "launch", fence: "native", deliveredAt: AT }]);
  assert.equal((await observe()).turn, `turn/${turnSequence}`);
});

test("observed Tell keeps its canceled Turn even after the same input binds a live successor", async (t) => {
  const root = temporaryDirectory(t, "keiyaku-tell-canceled-");
  const { allocated: { id, paths }, world } = await bornWorld(root, "ca1ce103");
  const tellId = "exact";
  await recordTell(paths, { id: tellId, body: "original", recordedAt: AT });
  const bind = async (leash: HeldAkumaLeash) => {
    const body = await leash.recordBody(paths, { leashTakenAt: AT });
    const turn = await beginTurn(paths, { bodySequence: body.sequence, startedAt: AT });
    await bindTellsToTurn(paths, { turnSequence: turn.sequence, tellIds: [tellId], boundAt: AT });
    return turn;
  };
  const predecessor = await HeldAkumaLeash.try(paths);
  assert.ok(predecessor);
  t.after(() => predecessor.release());
  const canceled = await bind(predecessor);
  await cancelBodyTurns(paths, { bodySequence: canceled.bodySequence, at: AT });
  predecessor.release();
  const successor = await HeldAkumaLeash.try(paths);
  assert.ok(successor);
  t.after(() => successor.release());
  const running = await bind(successor);
  const observed: string[][] = [];
  const result = await executeTellAkuma({
    spawn: noBodyLaunch,
    path: world,
    id,
    body: "original",
    tellId,
    recordedAt: AT,
    wait: true,
    timeoutMs: 0,
    outcomeObserved: async (_id, identities) => { observed.push([...identities]); },
  });
  const turn = `turn/${canceled.sequence}`;
  assert.equal(result.kind, "told");
  assert.deepEqual(result.outcome, { state: "canceled", turn, at: AT });
  assert.deepEqual(observed, [[turn]]);
  assert.equal((await readTurn(paths, running.sequence))?.end, undefined);
});

test("ordinary Tell cancellation releases wake observation but leaves pending input", { timeout: 10_000 }, async (t) => {
  const started = deferred<void>();
  const released = deferred<void>();
  const root = temporaryDirectory(t, "keiyaku-tell-wake-cancel-");
  const { akuma, allocated: { paths } } = await bornWorld(root, "a1000009", async () => {
    started.resolve();
    return {
      completed: new Promise(() => undefined),
      async cancel() { assert.fail("caller cancellation is not a Body stop"); },
      release: released.resolve,
    };
  });
  const controller = new AbortController();
  const reason = new Error("cancel pending wake");
  const pending = akuma.tell("remain admitted", { signal: controller.signal });
  let tellId: string | undefined;
  const stopped = assert.rejects(pending, (error: unknown) => {
    assert.ok(error instanceof KeiyakuError && error.tell);
    assert.equal(error.cause, reason);
    tellId = error.tell.tellId;
    return true;
  });
  void stopped.catch(() => undefined);
  await started.promise;
  controller.abort(reason);
  await stopped;
  await released.promise;
  assert.ok(tellId);
  assert.equal((await readTell(paths, tellId))?.state, "pending");
});
