import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { AkumaOwner } from "../src/akuma/akuma-owner.js";
import { driveAkumaBody } from "../src/akuma/body.js";
import { spawnAkumaBody } from "../src/akuma/detached-body.js";
import {
  activitySlice, probeLeash, readHeart, readLatestTurnForBody, readTell, readTurn, requestStop,
} from "../src/akuma/heart/index.js";
import {
  AGENT_EVENT_QUEUE_LIMIT, AgentEventChannel, createProviderAttempt,
  type AttemptCustody, type DriveInput, type ProviderAdapter, type Session, type TurnResult,
} from "../src/akuma/provider.js";
import type { PluginSignal } from "../src/plugin/public.js";
import { runProcess } from "../src/runtime/proc/run.js";
import { World } from "../src/world.js";
import { allocatedHeart, claudeBodyLaunch, driveWithTell, recordTell } from "./support/akuma-fixtures.js";
import { agentEvents, controlledAttempt, never } from "./support/akuma-tell.js";
import { deferred, expectBodySettles, settlementProbe, temporaryDirectory, waitForCondition } from "./support/process.js";
import { isolateUserHome } from "./support/user-home.js";

isolateUserHome();

const AT = "2026-08-08T00:00:00.000Z";
const NATIVE = { sessionId: "native-session" };
const ANSWER = { kind: "answered", answer: "done" } as const;
const SESSION = { type: "session", coordinate: NATIVE } as const;

type ObserveSignal = (signal: PluginSignal, participation: AbortSignal) => Promise<void>;

const observerGlobal = globalThis as typeof globalThis & {
  __keiyakuBodyTestObserver?: ObserveSignal;
};

async function bodyFixture(t: TestContext, observe?: ObserveSignal) {
  const world = await World.at(temporaryDirectory(t, "keiyaku-body-"));
  const plugins: Record<string, { enabled?: boolean; package?: string }> = { square: { enabled: false } };
  if (observe !== undefined) {
    observerGlobal.__keiyakuBodyTestObserver = observe;
    t.after(() => { delete observerGlobal.__keiyakuBodyTestObserver; });
    writeFileSync(join(world, "observer.mjs"), `
      export default {
        manifest: { id: "body-test-observer", apiVersion: 1 },
        activate() {
          const observe = (signal, participation) => globalThis.__keiyakuBodyTestObserver(signal, participation);
          return { signals: { "akuma.born": observe, "akuma.turn-started": observe, "akuma.turn-outcome": observe, "akuma.body-ended": observe } };
        },
      };
    `);
    plugins["body-test-observer"] = { package: "./observer.mjs" };
  }
  mkdirSync(join(world, ".keiyaku"), { recursive: true });
  writeFileSync(join(world, ".keiyaku", "settings.json"), JSON.stringify({ plugins }));
  const allocated = await allocatedHeart(world, "claude", "ca1ce105");
  const { paths, id } = allocated;
  return {
    world, paths, id,
    owner: new AkumaOwner(id, world),
    launch: claudeBodyLaunch(allocated, world, { birthInitiator: "Standing" }),
    wake: { paths },
    runtime: { now: () => AT, signal: t.signal },
  };
}

function provider(establish: (input: DriveInput, custody: AttemptCustody) => Promise<Session>): ProviderAdapter {
  const drive = (input: DriveInput) => createProviderAttempt(input.signal, (custody) => establish(input, custody));
  return { admitOptions: (options) => ({ kind: "admitted", options }), start: drive, resume: drive };
}

function answering(observe?: (input: DriveInput) => void): ProviderAdapter {
  return provider(async (input) => {
    observe?.(input);
    return { admission: { fence: "answered" }, events: agentEvents(SESSION), completion: Promise.resolve(ANSWER) };
  });
}

async function terminals(paths: Parameters<typeof activitySlice>[0]) {
  return (await activitySlice(paths)).rows.filter((fact) => fact.kind === "turn-end");
}

async function outcomes(paths: Parameters<typeof activitySlice>[0]) {
  return (await terminals(paths)).map(({ outcome }) => outcome);
}

async function ready(gate: Promise<void>, body: Promise<unknown>, what: string) {
  await expectBodySettles(Promise.race([
    gate,
    body.then(() => assert.fail(`Body settled before ${what}`)),
  ]), `Body never reached ${what}`);
}

test("birth publishes its durable Soul and Body once, without a Turn or provider replay", async (t) => {
  const births: Array<{
    signal: PluginSignal;
    soulId: string | undefined;
    body: Awaited<ReturnType<typeof readHeart>>["latestBody"];
    turn: Awaited<ReturnType<typeof readLatestTurnForBody>>;
  }> = [];
  const { id, paths, launch, wake, runtime } = await bodyFixture(t, async (signal) => {
    if (signal.kind !== "akuma.born") return;
    const heart = await readHeart(paths);
    births.push({
      signal, soulId: heart.soul?.id, body: heart.latestBody,
      turn: await readLatestTurnForBody(paths, signal.bodySequence),
    });
  });
  const unused = t.mock.fn();
  const adapter = answering(unused);
  await driveAkumaBody(launch, adapter, runtime);
  assert.equal(births.length, 1);
  const [birth] = births;
  assert.deepEqual(birth?.signal, {
    kind: "akuma.born", akumaId: id, bodySequence: 1,
    origin: { kind: "direct" }, caller: { kind: "unknown" }, initiator: "Standing",
  });
  assert.equal(birth?.soulId, id);
  assert.equal(birth?.body?.sequence, 1);
  assert.equal(birth?.body?.end, undefined);
  assert.equal(birth?.turn, null);
  assert.equal((await readHeart(paths)).latestBody?.end, "exited");
  await driveAkumaBody(launch, adapter, runtime); // Stale seed is not a second birth.
  await driveAkumaBody(wake, adapter, runtime);
  assert.equal(births.length, 1);
  assert.equal(unused.mock.callCount(), 0);
});

test("Turn hooks see committed outcomes once and finish before the next Turn", { timeout: 10_000 }, async (t) => {
  const enteredHook = deferred<void>();
  const releaseHook = deferred<void>();
  const started = deferred<void>();
  const closure = deferred<void>();
  const completion = deferred<TurnResult>();
  const signals: PluginSignal[] = [];
  const observedTerminals: number[][] = [];
  let firstHookFinished = false;
  const { launch, paths, owner, runtime } = await bodyFixture(t, async (signal) => {
    if (signal.kind !== "akuma.turn-started" && signal.kind !== "akuma.turn-outcome") return;
    signals.push(signal);
    if (signal.kind !== "akuma.turn-outcome") return;
    observedTerminals.push((await terminals(paths)).map(({ turnSequence }) => turnSequence));
    if (observedTerminals.length === 1) {
      await recordTell(paths, { id: "next", body: "continue", recordedAt: AT, initiator: "Bob" });
      enteredHook.resolve();
      await releaseHook.promise;
      firstHookFinished = true;
    }
  });
  const starts: string[][] = [];
  const adapter = provider(async (input, custody) => {
    if (starts.length !== 0) assert.ok(firstHookFinished, "the next Turn cannot overlap the previous outcome hook");
    starts.push(input.launchTells.map(({ id }) => id));
    const first = starts.length === 1;
    if (first) {
      custody.own({ closed: closure.promise, forceDispose: async () => closure.resolve() });
      started.resolve();
    }
    return {
      admission: { fence: first ? "first" : "later" },
      events: agentEvents(SESSION),
      completion: first ? completion.promise : Promise.resolve({ kind: "answered", answer: "done" }),
    };
  });
  const drive = driveWithTell(launch, { id: "first", body: "work", initiator: "Alice" }, adapter, runtime);
  try {
    await ready(started.promise, drive, "the first provider");
    const queued = await owner.admitTell("queued", { tellId: "queued", recordedAt: AT, signal: t.signal });
    assert.ok(queued.kind === "recorded");
    const receipt = await owner.settleTell(queued, {
      async spawn() { throw new Error("a queued ordinary Tell must not launch a successor"); },
    }, { signal: t.signal, mode: "admission" });
    assert.equal(receipt.wake.kind, "pending");
    assert.deepEqual(starts, [["first"]]);
    completion.resolve({ kind: "answered", answer: "done" });
    await ready(enteredHook.promise, drive, "its first outcome hook");
    assert.deepEqual(starts, [["first"]]);
    assert.deepEqual((await readHeart(paths)).pending.map(({ id }) => id), ["queued", "next"]);
    releaseHook.resolve();
    await waitForCondition("the first outcome hook to finish", () => firstHookFinished);
    assert.deepEqual(starts, [["first"]], "held closure keeps the queued input in the same Body");
    closure.resolve();
    await drive;
  } finally {
    releaseHook.resolve();
    closure.resolve();
    await drive;
  }
  assert.deepEqual(starts, [["first"], ["queued", "next"]]);
  const sequences = (await terminals(paths)).map(({ turnSequence }) => turnSequence);
  assert.deepEqual(observedTerminals, [sequences.slice(0, 1), sequences]);
  assert.deepEqual(signals.map(({ kind }) => kind), [
    "akuma.turn-started", "akuma.turn-outcome", "akuma.turn-started", "akuma.turn-outcome",
  ]);
  const outcomes = signals.filter((signal) => signal.kind === "akuma.turn-outcome");
  assert.deepEqual(outcomes.map(({ turnSequence }) => turnSequence), sequences);
  assert.deepEqual(outcomes.map(({ audience }) => audience), [["Alice", "Standing"], ["Alice", "Bob", "Standing"]]);
  const body = (await readHeart(paths)).latestBody;
  assert.equal(body?.end, "exited");
  const [firstTurn, secondTurn] = sequences;
  assert.ok(firstTurn !== undefined && secondTurn !== undefined && secondTurn > firstTurn);
  assert.equal((await readTurn(paths, firstTurn))?.bodySequence, body?.sequence);
  assert.equal((await readTurn(paths, secondTurn))?.bodySequence, body?.sequence);
  for (const id of ["queued", "next"]) {
    const tell = await readTell(paths, id);
    assert.equal(tell?.state, "told");
    assert.equal(tell.deliveries[0]?.turnSequence, secondTurn);
  }
});

test("normal Body end has no audience; a failed wake before a Turn uses standing", async (t) => {
  const ended: Extract<PluginSignal, { kind: "akuma.body-ended" }>[] = [];
  const { launch, wake, paths, runtime } = await bodyFixture(t, async (signal) => {
    if (signal.kind === "akuma.body-ended") ended.push(signal);
  });
  await driveWithTell(launch, { body: "work", initiator: "Alice" }, answering(), runtime);
  const noResume: ProviderAdapter = {
    admitOptions: (options) => ({ kind: "admitted", options }),
    start: () => assert.fail("a retained session cannot silently start fresh"),
  };
  await driveWithTell(wake, { body: "queued", initiator: "Carol" }, noResume, runtime);
  const body = (await readHeart(paths)).latestBody;
  assert.ok(body && body.end === "broke-off");
  assert.equal(await readLatestTurnForBody(paths, body.sequence), null);
  assert.deepEqual(ended.map(({ end, audience }) => ({ end, audience })), [
    { end: "exited", audience: undefined },
    { end: "exited", audience: undefined },
    { end: "broke-off", audience: ["Alice", "Carol", "Standing"] },
  ]);
  assert.equal(ended.at(-1)?.bodySequence, body.sequence);
});

test("rejected provider completion strands the Body despite open narration and a later Tell wakes it", { timeout: 10_000 }, async (t) => {
  const { launch, paths, owner, runtime } = await bodyFixture(t);
  const started = deferred<void>();
  const releaseNarration = deferred<void>();
  const attempt = controlledAttempt({
    fence: "failing",
    events: { async *[Symbol.asyncIterator]() { started.resolve(); await releaseNarration.promise; } },
  });
  const drive = driveWithTell(launch, { id: "opening", body: "work" }, attempt.adapter, runtime);
  const result = { kind: "failed", diagnostic: "native execution refused" } as const;
  try {
    await ready(started.promise, drive, "open provider narration");
    await recordTell(paths, { id: "queued", body: "retain me", recordedAt: AT });
    attempt.completion.reject(new Error(result.diagnostic));
    await expectBodySettles(drive, "the rejected completion waited for open narration");
  } finally {
    releaseNarration.resolve();
    attempt.completion.reject(new Error(result.diagnostic));
    await drive;
  }
  const stranded = await readHeart(paths);
  assert.equal(stranded.latestBody?.end, "broke-off");
  assert.deepEqual(await outcomes(paths), [result]);
  assert.deepEqual(stranded.pending.map(({ id }) => id), ["queued"]);
  assert.equal(stranded.pending[0]?.binding, undefined);

  const submissions: string[][] = [];
  const adapter = answering((input) => submissions.push(input.launchTells.map(({ id }) => id)));
  let successor: ReturnType<typeof driveAkumaBody> | undefined;
  try {
    const admitted = await owner.admitTell("wake", { tellId: "next", recordedAt: AT, signal: t.signal });
    assert.ok(admitted.kind === "recorded");
    await owner.settleTell(admitted, {
      async spawn(paths) {
        const driving = driveAkumaBody({ paths, refuseIfHeld: true }, adapter, runtime);
        successor = driving;
        return {
          completed: driving.then(() => ({ diagnostic: "wake ended" })),
          async cancel() {},
          release() {},
        };
      },
    }, { signal: t.signal });
  } finally {
    await successor;
  }
  assert.deepEqual(submissions, [["queued", "next"]]);
  const settled = await readHeart(paths);
  assert.equal(settled.latestBody?.sequence, stranded.latestBody!.sequence + 1);
  assert.equal(settled.latestBody?.end, "exited");
  assert.deepEqual(settled.pending, []);
  assert.equal((await owner.tellOutcome("queued", { timeoutMs: 0 })).end?.outcome.kind, "answered");
});

test("kill waits for provider closure before publishing one committed cancellation", { timeout: 10_000 }, async (t) => {
  const observed: number[][] = [];
  const { launch, paths, owner, runtime } = await bodyFixture(t, async (signal) => {
    if (signal.kind === "akuma.turn-outcome") {
      assert.deepEqual(signal.outcome, { kind: "canceled" });
      observed.push((await terminals(paths)).map(({ turnSequence }) => turnSequence));
    }
  });
  const started = deferred<void>();
  const closure = deferred<void>();
  const attempt = controlledAttempt({
    fence: "active", closure: closure.promise,
    events: { async *[Symbol.asyncIterator]() { started.resolve(); } },
  });
  const drive = driveWithTell(launch, "work", attempt.adapter, runtime);
  let killing: ReturnType<typeof owner.kill> | undefined;
  try {
    await ready(started.promise, drive, "provider setup");
    await recordTell(paths, { id: "later", body: "leave queued", recordedAt: AT });
    killing = owner.kill({ signal: t.signal });
    await ready(attempt.aborted.promise, drive, "the provider abort request");
    assert.equal(await probeLeash(paths), "held");
    assert.equal((await readHeart(paths)).latestBody?.end, undefined);
    assert.deepEqual(await terminals(paths), [], "abort acknowledgement is not closure proof");
    closure.resolve();
    assert.equal(await killing, "killed");
    await drive;
    const [end] = await terminals(paths);
    assert.deepEqual(end?.outcome, { kind: "canceled" });
    assert.deepEqual(observed, [[end?.turnSequence]]);
    assert.deepEqual((await readHeart(paths)).pending.map(({ id }) => id), ["later"]);
  } finally {
    closure.resolve();
    await Promise.allSettled([killing, drive]);
  }
});

test("kill cancels an outcome observer but cannot replace its answer or skip provider closure", { timeout: 10_000 }, async (t) => {
  const entered = deferred<void>();
  const observerCanceled = deferred<void>();
  const releaseHook = deferred<void>();
  const closure = deferred<void>();
  const { launch, paths, owner, runtime } = await bodyFixture(t, async (signal, participation) => {
    if (signal.kind !== "akuma.turn-outcome") return;
    participation.addEventListener("abort", () => observerCanceled.resolve(), { once: true });
    entered.resolve();
    await releaseHook.promise;
  });
  const attempt = controlledAttempt({
    fence: "answer-before-close", events: agentEvents(SESSION), closure: closure.promise,
  });
  attempt.completion.resolve(ANSWER);
  const drive = driveWithTell(launch, "work", attempt.adapter, runtime);
  let killing: ReturnType<typeof owner.kill> | undefined;
  try {
    await ready(entered.promise, drive, "its held outcome hook");
    const before = await terminals(paths);
    assert.deepEqual(before.map(({ outcome }) => outcome), [{ ...ANSWER, session: NATIVE }]);
    killing = owner.kill({ signal: t.signal });
    const canceling = Promise.all([observerCanceled.promise, attempt.aborted.promise]).then(() => {});
    await ready(canceling, drive, "observer and provider cancellation");
    assert.equal((await readHeart(paths)).latestBody?.end, undefined);
    assert.equal(await probeLeash(paths), "held");
    closure.resolve();
    assert.equal(await killing, "killed");
    await expectBodySettles(drive, "canceling the observer did not unblock settlement");
    assert.equal((await readHeart(paths)).latestBody?.end, "put-down");
    assert.deepEqual(await terminals(paths), before);
    assert.equal(await probeLeash(paths), "free");
  } finally {
    releaseHook.resolve();
    closure.resolve();
    await Promise.allSettled([killing, drive]);
  }
});

test("hung settlement releases the leash before ordered terminal notifications", { timeout: 10_000 }, async (t) => {
  const observing = deferred<void>();
  const releaseHook = deferred<void>();
  const started = deferred<void>();
  const signals: PluginSignal[] = [];
  const { launch, paths, runtime } = await bodyFixture(t, async (signal) => {
    if (signal.kind === "akuma.body-ended" && signal.end === "hung") signals.push(signal);
    if (signal.kind === "akuma.turn-outcome") {
      signals.push(signal);
      observing.resolve();
      await releaseHook.promise;
    }
  });
  const diagnostic = "forced disposal failed";
  const attempt = controlledAttempt({
    fence: "hung", closure: never(),
    events: { async *[Symbol.asyncIterator]() { started.resolve(); } },
    onAbort: () => { throw new Error("graceful disposal failed"); },
    onForceDispose: () => { throw new Error(diagnostic); },
  });
  const drive = driveWithTell(launch, "work", attempt.adapter, runtime);
  try {
    await ready(started.promise, drive, "the hung provider");
    assert.equal((await requestStop(paths, AT)).kind, "requested");
    await ready(observing.promise, drive, "the failure notification");
    const heart = await readHeart(paths);
    assert.deepEqual(heart.latestBody?.hung, { diagnostic, at: AT });
    assert.equal(heart.latestBody?.end, "broke-off");
    assert.equal(await probeLeash(paths), "free");
    assert.deepEqual(await outcomes(paths), [{ kind: "failed", diagnostic }]);
    assert.deepEqual(signals.map(({ kind }) => kind), ["akuma.turn-outcome"]);
    releaseHook.resolve();
    assert.equal(await drive, "hung");
    assert.deepEqual(signals.map(({ kind }) => kind), ["akuma.turn-outcome", "akuma.body-ended"]);
  } finally {
    releaseHook.resolve();
    await drive;
  }
});

test("a detached native answer survives failed provider retirement", { timeout: 30_000 }, async (t) => {
  const { launch, world, paths } = await bodyFixture(t);
  const executable = join(world, "claude.mjs");
  const shutdown = join(world, "shutdown");
  const release = join(world, "release");
  const notifications = join(world, "outcome.jsonl");
  writeFileSync(join(world, "retirement-observer.mjs"), `
    import { appendFileSync } from "node:fs";
    export default {
      manifest: { id: "retirement-observer", apiVersion: 1 },
      activate: () => ({ signals: { "akuma.turn-outcome": ({ outcome }) =>
        appendFileSync(${JSON.stringify(notifications)}, JSON.stringify(outcome) + "\\n") } }),
    };
  `);
  writeFileSync(join(world, ".keiyaku", "settings.json"), JSON.stringify({
    plugins: { square: { enabled: false }, "retirement-observer": { package: "./retirement-observer.mjs" } },
  }));
  writeFileSync(executable, `
    import { existsSync, writeFileSync } from 'node:fs';
    import { createInterface } from 'node:readline';
    const lines = createInterface({ input: process.stdin });
    const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
    lines.on('line', (line) => {
      const message = JSON.parse(line);
      if (message.type === 'control_request') {
        send({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: {} } });
      }
      if (message.type === 'user') {
        send({ type: 'assistant', uuid: 'native-assistant', session_id: 'proof', parent_tool_use_id: null,
          message: { content: [{ type: 'text', text: 'native answer' }] } });
        send({ type: 'result', subtype: 'success', session_id: 'proof', result: 'native answer' });
      }
    });
    lines.on('close', () => {
      writeFileSync(${JSON.stringify(shutdown)}, '');
      const timer = setInterval(() => {
        if (!existsSync(${JSON.stringify(release)})) return;
        clearInterval(timer);
        console.error('native teardown failed');
        process.exitCode = 7;
      }, 5);
    });
  `);
  assert.ok(launch.seed);
  const birth = await spawnAkumaBody({
    ...launch, seed: { ...launch.seed, provider: { ...launch.seed.provider, executable } },
  });
  try {
    assert.equal((await birth.completed).failed, false);
  } finally {
    birth.release();
  }
  await recordTell(paths, { id: "detached", body: "work", recordedAt: AT });
  const child = await spawnAkumaBody({ paths });
  try {
    await waitForCondition("native shutdown with the answer already committed", async () => (
      existsSync(shutdown) && (await terminals(paths)).length === 1
    ), { budgetMs: 15_000, terminalState: settlementProbe(child.completed, () => "detached Body finished before native shutdown") });
    const answer = {
      kind: "answered", answer: "native answer", historyId: "native-assistant", session: { sessionId: "proof" },
    };
    assert.deepEqual(await outcomes(paths), [answer]);
    assert.equal(await probeLeash(paths), "held");
    assert.equal((await readHeart(paths)).latestBody?.end, undefined);
    writeFileSync(release, "");
    const ended = await child.completed;
    assert.equal(ended.failed, true);
    assert.equal(ended.held, false);
    const body = (await readHeart(paths)).latestBody;
    assert.match(body?.hung?.diagnostic ?? "", /code 7.*native teardown failed/su);
    assert.equal(body?.end, "broke-off");
    assert.equal(await probeLeash(paths), "free");
    assert.deepEqual(await outcomes(paths), [answer]);
    const emitted = readFileSync(notifications, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(emitted, [{ kind: "answered", text: answer.answer }]);
  } finally {
    writeFileSync(release, "");
    try {
      await child.completed;
    } finally {
      child.release();
    }
  }
});

test("ordinary wake recovers an interrupt after its admitting caller disappears", { timeout: 10_000 }, async (t) => {
  const { launch, wake, paths, owner, runtime } = await bodyFixture(t);
  const started = deferred<void>();
  const liveTell = t.mock.fn(async () => ({ kind: "accepted", fence: "old" }) as const);
  const attempt = controlledAttempt({
    fence: "old",
    events: { async *[Symbol.asyncIterator]() { yield SESSION; started.resolve(); } },
    session: { tell: liveTell },
  });
  const predecessor = driveWithTell(launch, "work", attempt.adapter, runtime);
  try {
    await ready(started.promise, predecessor, "its original session");
    const admitted = await owner.admitTell("continue", { tellId: "caller-lost", interrupt: true });
    assert.ok(admitted.kind === "recorded");
    // No action observer survives to consume the barrier or start a successor.
    await predecessor;
    assert.equal((await readHeart(paths)).pause?.frontierTellId, admitted.tell.id);
    assert.equal(liveTell.mock.callCount(), 0);
    const submissions: string[][] = [];
    const resumed = answering((input) => submissions.push(input.launchTells.map(({ id }) => id)));
    await driveAkumaBody(wake, {
      ...resumed,
      start: () => assert.fail("recovery must use the retained native session"),
    }, runtime);
    assert.deepEqual(submissions, [[admitted.tell.id]]);
    assert.equal((await readHeart(paths)).pause, null);
    const tell = await readTell(paths, admitted.tell.id);
    assert.equal(tell?.state, "told");
    assert.equal(tell.deliveries.length, 1);
  } finally {
    await predecessor;
  }
});

test("a stalled live Tell is fenced before Body cancellation releases custody", { timeout: 10_000 }, async (t) => {
  const { launch, paths, runtime } = await bodyFixture(t);
  const started = deferred<void>();
  const telling = deferred<void>();
  const returned = deferred<void>();
  const releaseTell = deferred<void>();
  let attempt!: ReturnType<typeof controlledAttempt>;
  const events = { async *[Symbol.asyncIterator]() { started.resolve(); await attempt.aborted.promise; } };
  attempt = controlledAttempt({
    fence: "fenced",
    events,
    session: {
      async tell() {
        telling.resolve();
        await releaseTell.promise;
        returned.resolve();
        return { kind: "accepted", fence: "too-late" };
      },
    },
  });
  const drive = driveWithTell(launch, "work", attempt.adapter, runtime);
  try {
    await ready(started.promise, drive, "its original session");
    await recordTell(paths, { id: "stalled", body: "steer", recordedAt: AT });
    await ready(telling.promise, drive, "the stalled Tell");
    assert.equal((await requestStop(paths, AT)).kind, "requested");
    await drive;
    assert.equal(await probeLeash(paths), "free");
    assert.equal((await readHeart(paths)).latestBody?.end, "put-down");
    releaseTell.resolve();
    await expectBodySettles(returned.promise, "the old Tell callback never returned");
    const tell = await readTell(paths, "stalled");
    assert.equal(tell?.state, "pending");
    assert.deepEqual(tell.deliveries, []);
  } finally {
    releaseTell.resolve();
    await drive;
  }
});

test("the observed runtime model survives narration overflow and configures the next Turn", async (t) => {
  const { launch, wake, paths, runtime } = await bodyFixture(t);
  const selections: Array<string | undefined> = [];
  const adapter = provider(async (input) => {
    selections.push(input.options.model);
    const events = new AgentEventChannel();
    events.emit(SESSION);
    events.emit({ type: "model", model: "claude-native" });
    for (let index = 0; index < AGENT_EVENT_QUEUE_LIMIT + 8; index++) {
      events.emit({ type: "assistant", text: `narration-${index}` });
    }
    events.end();
    return { admission: { fence: "model" }, events, completion: Promise.resolve(ANSWER) };
  });
  assert.ok(launch.seed);
  const seeded = { ...launch, seed: { ...launch.seed, options: { model: "claude-requested" } } };
  await driveWithTell(seeded, "first", adapter, runtime);
  assert.equal((await readHeart(paths)).soul?.options.model, "claude-native");
  assert.ok((await activitySlice(paths)).rows.some((row) => (
    row.kind === "activity" && row.event.type === "note" && row.event.text.includes("queue overflow")
  )));
  await driveWithTell(wake, "second", adapter, runtime);
  assert.deepEqual(selections, ["claude-requested", "claude-native"]);
});

test("proven provider retirement leaves no deadline retaining the subprocess", async (t) => {
  const { world } = await bodyFixture(t);
  const compiled = import.meta.url.endsWith(".js");
  const fixture = new URL("./support/owned-wait-retirement.js", import.meta.url);
  if (!compiled) fixture.pathname = fixture.pathname.replace(/\.js$/u, ".ts");
  const result = await runProcess({
    argv: [process.execPath, ...(compiled ? [] : ["--import", "tsx"]), fileURLToPath(fixture), "retirement", world],
    cwd: process.cwd(),
    timeoutMs: 20_000,
  });
  assert.ok(result.kind === "terminal", JSON.stringify(result));
  assert.equal(result.code, 0, result.stderr);
  const receipt: { departureMs: number; deadlineMs: number } = JSON.parse(result.stdout);
  assert.ok(receipt.departureMs < receipt.deadlineMs * 0.75, JSON.stringify(receipt));
});
