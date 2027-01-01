import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { AkumaOwner } from "../src/akuma/akuma-owner.js";
import { akumaKillError } from "../src/akuma/akuma-errors.js";
import { driveAkumaBody } from "../src/akuma/body.js";
import {
  activitySlice, beginTurn, bindTellsToTurn, cancelBodyTurns, HeldAkumaLeash, readTell, readTurn,
} from "../src/akuma/heart/index.js";
import { createProviderAttempt, type DriveInput } from "../src/akuma/provider.js";
import { executeTellAkuma } from "../src/akuma/akuma-selection-execution.js";
import { Akumas, KeiyakuError, World } from "../src/index.js";
import { akumasWithLauncher } from "../src/library/akumas.js";
import { classifyVerb } from "../src/library/keiyaku-verbs.js";
import { bornLineageAkuma, noBodyLaunch, recordTell } from "./support/akuma-fixtures.js";
import { agentEvents, answering, bornWorld, fixtureAdapter, fixtureHost } from "./support/akuma-tell.js";
import { debtAuthorityFile } from "./support/debt.js";
import { deferred, temporaryDirectory, waitForCondition } from "./support/process.js";
import { isolateUserHome } from "./support/user-home.js";

isolateUserHome();

const AT = "2026-08-10T00:00:01.000Z";

async function tellFixture(t: TestContext, adapter = answering("standalone answer")) {
  const { spawn } = fixtureHost(t, adapter, AT);
  return { ...(await bornWorld(temporaryDirectory(t, "keiyaku-akuma-api-"), "a1000015", spawn)), spawn };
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
  assert.deepEqual(await selected.history({ id: "answer" }), { kind: "akuma-answer", akumaId: selected.id, ...asked.outcome });
  const input = (await selected.history()).events.find(row => row.kind !== "gap" && row.text === "standalone");
  assert.ok(input && input.kind !== "gap");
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
        events: { async *[Symbol.asyncIterator]() { yield { type: "session", coordinate: { sessionId: "waited-fixture" } }; } },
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
  const leash = (await HeldAkumaLeash.try(paths))!;
  t.after(() => leash.release());
  await leash.recordBody(paths, { leashTakenAt: AT });
  const result = await akuma.tell("bounded interrupt", { interrupt: true, wait: true, timeoutMs: 0 });
  assert.ok(result.kind === "told");
  assert.equal(result.observation, "deadline");
  assert.ok(result.warnings?.includes("interrupt pending"));
  assert.equal((await readTell(paths, result.tellId))?.state, "pending");
});

test("observed Tell keeps its canceled Turn even after the same input binds a live successor", async (t) => {
  const { allocated: { id, paths }, world } = await bornWorld(temporaryDirectory(t, "keiyaku-tell-canceled-"), "ca1ce103");
  const tellId = "exact";
  await recordTell(paths, { id: tellId, body: "original", recordedAt: AT });
  const bind = async (leash: HeldAkumaLeash) => {
    const body = await leash.recordBody(paths, { leashTakenAt: AT });
    const turn = await beginTurn(paths, { bodySequence: body.sequence, startedAt: AT });
    await bindTellsToTurn(paths, { turnSequence: turn.sequence, tellIds: [tellId], boundAt: AT });
    return turn;
  };
  const predecessor = (await HeldAkumaLeash.try(paths))!;
  t.after(() => predecessor.release());
  const canceled = await bind(predecessor);
  await cancelBodyTurns(paths, { bodySequence: canceled.bodySequence, at: AT });
  predecessor.release();
  const successor = (await HeldAkumaLeash.try(paths))!;
  t.after(() => successor.release());
  const running = await bind(successor);
  const observed: string[][] = [];
  const result = await executeTellAkuma({
    spawn: noBodyLaunch, path: world, id, body: "original", tellId, recordedAt: AT, wait: true, timeoutMs: 0,
    outcomeObserved: async (_id, identities) => { observed.push([...identities]); },
  });
  const turn = `turn/${canceled.sequence}`;
  assert.equal(result.kind, "told");
  assert.deepEqual(result.outcome, { state: "canceled", turn, at: AT });
  assert.deepEqual(observed, [[turn]]);
  assert.equal((await readTurn(paths, running.sequence))?.end, undefined);
});

test("a Tell deadline or caller cancellation releases only its wake observer", { timeout: 10_000 }, async (t) => {
  for (const stop of ["deadline", "cancel"] as const) {
    await t.test(stop, async (t) => {
      const started = deferred<void>();
      const completed = deferred<{ diagnostic: string }>();
      const cancel = t.mock.fn(async () => {});
      const release = t.mock.fn();
      const root = temporaryDirectory(t, "keiyaku-tell-wake-");
      const { akuma, allocated: { paths } } = await bornWorld(root, "a1000009", async () => {
        started.resolve();
        return { completed: completed.promise, cancel, release };
      });
      const controller = new AbortController();
      const signal = AbortSignal.any([t.signal, controller.signal]);
      const pending = akuma.tell("remain admitted", stop === "deadline" ? { wait: true, timeoutMs: 1000, signal } : { signal });
      try {
        await Promise.race([started.promise, pending.then(() => assert.fail("Tell settled before wake"))]);
        let tellId: string;
        if (stop === "cancel") {
          const reason = new Error("cancel pending wake");
          controller.abort(reason);
          const error = await pending.catch((failure: unknown) => failure);
          assert.ok(error instanceof KeiyakuError && error.tell);
          assert.equal(error.cause, reason);
          tellId = error.tell.tellId;
        } else {
          const result = await pending;
          assert.ok(result.kind === "told" && result.observation === "deadline");
          tellId = result.tellId;
        }
        await waitForCondition("wake observer release", () => release.mock.callCount() !== 0);
        assert.equal(release.mock.callCount(), 1);
        assert.equal(cancel.mock.callCount(), 0);
        assert.equal((await readTell(paths, tellId))?.state, "pending");
        await driveAkumaBody({ paths }, answering("still works"));
        assert.equal((await readTell(paths, tellId))?.state, "told");
      } finally {
        completed.resolve({ diagnostic: "fixture exited" });
        await pending.catch(() => undefined);
      }
    });
  }
});

test("plural Kill preserves unreadable members and every witnessed stop", async (t) => {
  const world = await World.at(temporaryDirectory(t, "plural-kill-failures-"));
  const births = await Promise.all(["11111111", "22222222", "33333333"].map(draw =>
    bornLineageAkuma({ root: world, akumaName: "worker", draw, createdAt: AT }),
  ));
  const [first, healthy, third] = births;
  assert.ok(first && healthy && third);
  const firstFailure = new Error("stop admitted but not confirmed");
  const kill = AkumaOwner.prototype.kill;
  t.mock.method(AkumaOwner.prototype, "kill", function (this: AkumaOwner, ...args: Parameters<typeof kill>) {
    if (this.id === first.id) throw akumaKillError(firstFailure, [{ id: first.id, outcome: "stop-admitted" }]);
    if (this.id === third.id) writeFileSync(third.paths.heart, "not a database\n");
    return kill.apply(this, args);
  });
  const api = akumasWithLauncher(world, async () => assert.fail("Kill must not launch"));
  await assert.rejects(api.kill({ akuma: "aku/worker/*" }), (error: unknown) => {
    assert.ok(error instanceof KeiyakuError && error.cause instanceof AggregateError);
    assert.equal(error.cause.errors.length, 2);
    assert.ok(error.cause.errors.includes(firstFailure));
    assert.deepEqual(error.kill, [{ id: first.id, outcome: "stop-admitted" }, { id: healthy.id, outcome: "already-stopped" }]);
    assert.ok(error.message.includes(first.id) && error.message.includes(third.id));
    return true;
  });
});

test("Tell keeps its exact answer alongside wake and observation failures", { timeout: 10_000 }, async (t) => {
  const start = (input: DriveInput) => createProviderAttempt(input.signal, async () => ({
    admission: { fence: "exact-input" },
    events: agentEvents({ type: "session", coordinate: { sessionId: "exact" } }),
    completion: Promise.resolve({ kind: "answered" as const, answer: input.launchTells[0]!.text }),
  }));
  const { akuma, world, allocated: { id, paths }, spawn } = await tellFixture(t, { ...fixtureAdapter(start), resume: start });
  const prior = await akuma.tell("earlier", { wait: true, signal: t.signal });
  assert.ok(prior.outcome?.state === "done");
  await akuma.wait({ signal: t.signal });

  const diagnostic = "launcher failed before acquiring custody";
  const wakeError = "wake failed: " + diagnostic + "; log " + paths.log;
  const failure = new Error("could not observe retained delivery");
  let precedingTurn = prior.outcome.turn;
  for (const callbackFails of [false, true]) {
    const released = deferred<void>();
    const prompt = callbackFails ? "second exact answer" : "first exact answer";
    const api = akumasWithLauncher(world, async (launch) => {
      // The failed launch owns no work. An independent Body consumes this exact Tell.
      try {
        const independent = await (await spawn(launch)).completed;
        assert.equal(independent.diagnostic, "fixture Body completed");
        assert.equal(independent.held, false);
      } catch (error) {
        released.resolve();
        throw error;
      }
      return {
        completed: Promise.resolve({ failed: true, diagnostic, child: { log: { path: paths.log } } }),
        async cancel() { assert.fail("observer must only release its launch"); },
        release: released.resolve,
      };
    });
    const result = api.tell({
      akuma: id, prompt, wait: true, signal: t.signal,
      observe: {
        admitted: () => released.promise,
        ...(callbackFails ? { observe() { throw failure; } } : {}),
      },
    });
    const told = callbackFails ? await result.catch((error: unknown) => {
      assert.ok(error instanceof KeiyakuError && error.tell?.kind === "failed");
      assert.equal(error.cause, failure);
      return error.tell;
    }) : await result;
    assert.ok(told.kind === "failed" && told.outcome?.state === "done", JSON.stringify(told));
    assert.deepEqual(told.errors, callbackFails ? [wakeError, "observation failed: " + failure.message] : [wakeError]);
    assert.equal(told.outcome.answer, prompt);
    assert.equal(told.outcome.at, AT);
    const fact = await readTell(paths, told.tellId);
    assert.ok(fact?.binding);
    assert.equal(told.outcome.turn, "turn/" + fact.binding.turnSequence);
    assert.notEqual(told.outcome.turn, precedingTurn);
    precedingTurn = told.outcome.turn;
    assert.equal(classifyVerb("tell", { kind: "returned", value: told }), "failed");
  }
});

test("a shared frozen native failure does not share Tell admission receipts", async (t) => {
  const root = temporaryDirectory(t, "shared-tell-failure-");
  const reason = Object.freeze(new KeiyakuError("invalid-input", "shared caller reason", { cause: new TypeError("native cause") }));
  let controller = new AbortController();
  const { akuma, allocated } = await bornWorld(root, "feeda111", async () => {
    controller.abort(reason);
    throw reason;
  });
  const errors: KeiyakuError[] = [];
  for (const body of ["first", "second"]) {
    controller = new AbortController();
    await assert.rejects(akuma.tell(body, { signal: controller.signal }), (error: unknown) => {
      assert.ok(error instanceof KeiyakuError && error.tell);
      assert.equal(error.category, reason.category);
      assert.equal(error.cause, reason);
      errors.push(error);
      return true;
    });
    assert.equal((await readTell(allocated.paths, errors.at(-1)!.tell!.tellId))?.body, body);
  }
  assert.notEqual(errors[0], errors[1]);
  assert.notEqual(errors[0]!.tell?.tellId, errors[1]!.tell?.tellId);
});
