import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { DeliveryLedger, harnessOwner } from "@astrosheep/square";
import { Akumas, World, type WorldRoot } from "../src/index.js";
import { akumaWithLauncher } from "../src/akuma/akuma-instance.js";
import { driveAkumaBody } from "../src/akuma/body.js";
import { observeAkumaBoard } from "../src/akuma/akuma.js";
import { beginTurn, endTurn, finishBodyIfIdle, readTell, recordSurveillance, recordTell } from "../src/akuma/heart/index.js";
import { createProviderAttempt } from "../src/akuma/provider.js";
import { emitPluginSignal, stderrPluginDiagnostic } from "../src/plugin/akuma-signals.js";
import { bornBody, driveWithTell } from "./support/akuma-fixtures.js";
import { answering, bornWorld, fixtureAdapter, fixtureLauncher, settleFixtureBodies } from "./support/akuma-tell.js";
import { deferred, restoreEnvironmentValues, temporaryDirectory } from "./support/process.js";
import { isolateUserHome } from "./support/user-home.js";

const AT = "2026-10-14T00:00:00.000Z";
const isolatedUserHome = isolateUserHome();
type Signal = Readonly<{ kind: "akuma.outcome-observed"; akumaId: string; historyId: string }>;

function recordingPlugin(world: WorldRoot, failures = false) {
  const output = join(world, "observations.jsonl");
  mkdirSync(join(world, "plugins"), { recursive: true });
  writeFileSync(join(world, "plugins", "record.mjs"),
    `import { appendFileSync } from "node:fs";
export default { manifest: { id: "record", apiVersion: 1 }, activate(context) { return { signals: {
  "akuma.outcome-observed": (signal) => {
    appendFileSync(context.config.output, JSON.stringify(signal) + "\\n");
    ${failures ? 'throw new Error("observer deliberately failed");' : ""}
  },
} }; } };`);
  if (failures) {
    writeFileSync(join(world, "plugins", "broken.mjs"),
      'export default { manifest: { id: "broken", apiVersion: 1 }, activate() { throw new Error("activation failed"); } };');
  }
  writeFileSync(join(world, ".keiyaku", "settings.json"), JSON.stringify({
    plugins: {
      ...(failures ? { broken: { package: "./plugins/broken.mjs" } } : {}),
      record: { package: "./plugins/record.mjs", config: { output } },
    },
  }));
  return {
    signals: (): Signal[] => existsSync(output)
      ? readFileSync(output, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Signal)
      : [],
    reset: () => writeFileSync(output, ""),
  };
}

function signal(akumaId: string, sequence: number): Signal {
  return { kind: "akuma.outcome-observed", akumaId, historyId: `turn/${sequence}` };
}

async function outcome(value: Awaited<ReturnType<typeof bornBody>>, answer?: string) {
  const turn = await beginTurn(value.allocated.paths, { bodySequence: value.body.sequence, startedAt: AT });
  await endTurn(value.allocated.paths, {
    turnSequence: turn.sequence,
    completedAt: AT,
    outcome:
      answer === undefined
        ? { kind: "failed", diagnostic: "provider failed" }
        : { kind: "answered", answer, session: { sessionId: "fixture-session" } },
  });
  return turn;
}

async function finish(value: Awaited<ReturnType<typeof bornBody>>) {
  await finishBodyIfIdle(value.allocated.paths, { sequence: value.body.sequence, at: AT });
  value.holder.release();
}

test("Tell, exact history, status, and Wait share a retained Turn and keep host sinks independent", async (t) => {
  const source = await bornWorld(temporaryDirectory(t, "keiyaku-host-diagnostics-"), "0b500011");
  const { world, allocated: { id, paths } } = source;
  const recorded = recordingPlugin(world, true);
  const first: string[] = [];
  const second: string[] = [];
  const host = {
    reportDiagnostic: async (message: string): Promise<void> => {
      first.push(message);
      throw new Error("host rejects diagnostic");
    },
  };
  const bodies: Promise<unknown>[] = [];
  t.after(() => settleFixtureBodies(bodies));
  const launch = fixtureLauncher(bodies, new Map([[paths.directory, { adapter: answering("host answer"), now: AT }]]));
  const native = akumaWithLauncher(world, id, launch, host);
  host.reportDiagnostic = async (message) => { second.push(message); };
  const plural = Akumas.of(world, host);
  const told = await native.tell("work", { wait: true, signal: t.signal });
  assert.ok(told.kind === "told" && told.outcome?.state === "done");
  assert.equal(told.outcome.answer, "host answer");
  const binding = (await readTell(paths, told.tellId))?.binding;
  assert.ok(binding);
  const observed = signal(id, binding.turnSequence);
  assert.deepEqual(recorded.signals(), [observed]);
  assert.equal((await native.history({ id: observed.historyId })).kind, "akuma-exact");
  assert.deepEqual(second, []);
  assert.equal((await plural.status({ akuma: id })).outcome?.turn, observed.historyId);
  const peer = await bornBody(world, "0b500005", AT);
  t.after(() => peer.holder.release());
  const waited = await plural.wait({ akuma: [id, peer.allocated.id], completion: "all", timeoutMs: 0, signal: t.signal });
  assert.equal(waited.reason, "deadline");
  const diagnostic = "plugin record signal: observer deliberately failed";
  assert.deepEqual(first.toSorted(), ["plugin broken activation: activation failed", diagnostic, diagnostic]);
  assert.deepEqual(second, [diagnostic, diagnostic]);
  assert.deepEqual(recorded.signals(), [observed, observed, observed, observed]);
});

test("public observations share retained outcomes without incidental signals", { timeout: 10_000 }, async (t) => {
  const world = await World.at(temporaryDirectory(t, "keiyaku-outcome-shared-"));
  const recorded = recordingPlugin(world);
  const value = await bornBody(world, "0b500001", AT);
  const empty = await bornBody(world, "0b500002", AT);
  t.after(() => value.holder.release());
  await finish(empty);
  const answered = await outcome(value, "");
  const api = Akumas.of(world);
  await api.list();
  await observeAkumaBoard(world, 12);
  assert.deepEqual(recorded.signals(), [], "lifecycle production, roster and internal reads are not observers");
  assert.equal((await Akumas.of(world).akuma(empty.allocated.id).wait({ timeoutMs: 0 })).reason, "completed");
  await api.status({ akuma: empty.allocated.id });
  await api.history({ akuma: value.allocated.id, id: "turn/9999" });
  assert.deepEqual(recorded.signals(), [], "idle and missing history have no invented result");
  const observed = await api.status({ akuma: value.allocated.id });
  assert.equal(observed.life, "running");
  assert.deepEqual(recorded.signals(), [signal(value.allocated.id, answered.sequence)]);
  recorded.reset();
  const failed = await outcome(value);
  await beginTurn(value.allocated.paths, { bodySequence: value.body.sequence, startedAt: AT });
  const open = await api.status({ akuma: value.allocated.id });
  assert.ok(open.turn);
  assert.equal(open.outcome?.turn, `turn/${failed.sequence}`);
  assert.equal(open.outcome?.state, "failed");
  assert.deepEqual(recorded.signals(), [signal(value.allocated.id, failed.sequence)],
    "status exposes its latest retained outcome even while a newer Turn is open");

  const id = value.allocated.id;
  recorded.reset();
  const last = await api.history({ akuma: id, last: true });
  assert.ok(last.kind === "akuma-answer");
  assert.equal(last.turn, `turn/${answered.sequence}`);
  assert.deepEqual(recorded.signals(), [signal(id, answered.sequence)], "last must not guess the newer failed Turn");
  recorded.reset();
  const exact = await api.history({ akuma: id, id: `turn/${failed.sequence}` });
  assert.equal(exact.kind, "akuma-exact");
  assert.deepEqual(recorded.signals(), [signal(id, failed.sequence)]);
  recorded.reset();
  await api.history({ akuma: id });
  assert.deepEqual(recorded.signals(), [signal(id, answered.sequence), signal(id, failed.sequence)]);
});

async function squareObserver(t: TestContext, world: WorldRoot, sessions: readonly string[]) {
  const variables = ["PI_SESSION_ID", "KEIYAKU_INITIATOR", "SQUARE_DELIVERY", "SQUARE_KEIYAKU_SDK"] as const;
  const previous = Object.fromEntries(variables.map((key) => [key, process.env[key]]));
  t.after(() => restoreEnvironmentValues(previous));
  const location = join(world, "delivery.sqlite");
  process.env.SQUARE_DELIVERY = location;
  process.env.SQUARE_KEIYAKU_SDK = fileURLToPath(new URL(
    import.meta.url.endsWith(".js") ? "../src/index.js" : "../src/index.ts", import.meta.url));
  process.env.PI_SESSION_ID = sessions[0]!;
  delete process.env.KEIYAKU_INITIATOR;
  const recipients = sessions.map((session) => harnessOwner({ channel: "pi", session }));
  const ledger = await DeliveryLedger.open({ location });
  t.after(() => ledger.close());
  for (const owner of recipients) assert.ok(await ledger.attach({ owner, expectedGeneration: null, routes: [] }));

  // Mount the installed observer itself, not a second implementation of receipt suppression.
  mkdirSync(join(world, "plugins"));
  symlinkSync(fileURLToPath(import.meta.resolve("@astrosheep/square/keiyaku")), join(world, "plugins", "square.mjs"));
  writeFileSync(join(world, ".keiyaku", "settings.json"), JSON.stringify({
    plugins: { square: { package: "./plugins/square.mjs" } },
  }));
  return {
    recipients,
    async cards(owner: ReturnType<typeof harnessOwner>) {
      const session = await ledger.session(owner);
      assert.ok(session);
      return (await ledger.pending(owner, { generation: session.generation })).map(({ text }) => text);
    },
  };
}

test("Square receives coalesced input and standing audiences, not the producing Body's Owner", { timeout: 45_000 }, async (t) => {
  const world = await World.at(temporaryDirectory(t, "keiyaku-square-audience-"));
  const { recipients: [first, second, standing], cards } = await squareObserver(t, world, ["first", "second", "standing"]);
  assert.ok(first && second && standing);
  process.env.PI_SESSION_ID = "producer";
  const { allocated, holder } = await bornBody(world, "0b500023", AT);
  const { paths, id } = allocated;
  holder.release();
  for (const [tellId, initiator] of [["one", first], ["two", second]] as const) {
    const admission = await recordTell(paths, { kind: "tell", id: tellId, body: tellId, recordedAt: AT, initiator });
    assert.equal(admission.kind, "recorded");
  }
  await recordSurveillance(paths, id, standing, false);
  const ready = deferred();
  const release = deferred();
  const body = driveAkumaBody({ paths }, fixtureAdapter((input) => createProviderAttempt(input.signal, async (custody) => {
    const stop = async () => release.resolve();
    custody.own({ closed: release.promise, abort: stop, forceDispose: stop });
    return {
      admission: { fence: "coalesced-input" },
      events: {
        async *[Symbol.asyncIterator]() {
          yield { type: "session" as const, coordinate: { sessionId: "audience-session" } };
          ready.resolve();
          await release.promise;
        },
      },
      completion: release.promise.then(() => ({ kind: "answered" as const, answer: "coalesced result" })),
    };
  })), { now: () => AT });
  try {
    await Promise.race([ready.promise, body.then(() => assert.fail("Body stopped before the report"))]);
    const akuma = Akumas.of(world).akuma(id);
    assert.equal((await akuma.report("before withdrawal")).kind, "recorded");
    for (const owner of [first, second, standing]) assert.match((await cards(owner)).join("\n"), /before withdrawal/u);
    await recordSurveillance(paths, id, second, true);
    assert.equal((await akuma.report("after withdrawal")).kind, "recorded");
  } finally {
    release.resolve();
    await body;
  }
  for (const owner of [first, standing]) {
    const notices = await cards(owner);
    assert.equal(notices.length, 3);
    assert.ok(notices.some((notice) => notice.includes("after withdrawal")));
    assert.ok(notices.some((notice) => notice.includes("coalesced result")));
  }
  assert.equal((await cards(second)).length, 1);
  const firstBinding = (await readTell(paths, "one"))?.binding;
  assert.ok(firstBinding);
  assert.equal((await readTell(paths, "two"))?.binding?.turnSequence, firstBinding.turnSequence);
});

test("Square suppresses only an observed Turn for its observer, not another Owner or a deadline", async (t) => {
  const world = await World.at(temporaryDirectory(t, "keiyaku-square-observation-"));
  const { recipients: [observer, peer], cards } = await squareObserver(t, world, ["observer", "peer"]);
  assert.ok(observer && peer);
  const api = Akumas.of(world);
  for (const completed of [true, false]) {
    const value = await bornBody(world, completed ? "0b500009" : "0b500022", AT);
    t.after(() => value.holder.release());
    const id = value.allocated.id;
    const answer = completed ? "already observed" : "after deadline";
    const complete = async () => {
      const turn = await outcome(value, answer);
      await finish(value);
      return turn;
    };
    let turn = completed ? await complete() : undefined;
    const result = await api.wait({ akuma: [id], timeoutMs: 0 });
    assert.equal(result.reason, completed ? "completed" : "deadline");
    turn ??= await complete();
    const delivery = {
      kind: "akuma.turn-outcome",
      akumaId: id,
      bodySequence: value.body.sequence,
      turnSequence: turn.sequence,
      audience: [observer, peer],
      outcome: { kind: "answered", text: answer },
    } as const;
    await emitPluginSignal({ world, reportDiagnostic: stderrPluginDiagnostic }, delivery);
    assert.ok((await cards(peer)).some((notice) => notice.includes(answer)));
    assert.equal((await cards(observer)).some((notice) => notice.includes(answer)), !completed);
  }
});

test("the isolated user home reaches an executed Body as user-scope plugin settings", async (t) => {
  const target = await bornWorld(temporaryDirectory(t, "keiyaku-outcome-user-home-"), "0b500024");
  const output = join(target.world, "user-scope.jsonl");
  mkdirSync(join(target.world, "plugins"), { recursive: true });
  writeFileSync(join(target.world, "plugins", "user-scope.mjs"),
    `import { appendFileSync } from "node:fs";
export default { manifest: { id: "user-scope", apiVersion: 1 }, activate(context) { return { signals: {
  "akuma.turn-outcome": (signal) => appendFileSync(context.config.output, JSON.stringify(signal) + "\\n"),
} }; } };`);
  const settingsDirectory = join(isolatedUserHome, ".keiyaku");
  mkdirSync(settingsDirectory, { recursive: true });
  writeFileSync(join(settingsDirectory, "settings.json"),
    JSON.stringify({ plugins: { "user-scope": { package: "./plugins/user-scope.mjs", config: { output } } } }));
  try {
    await driveWithTell(
      { paths: target.allocated.paths },
      "user scope",
      answering("from the user home"),
      { now: () => AT },
    );
  } finally {
    rmSync(settingsDirectory, { recursive: true, force: true });
  }
  const outcomes = readFileSync(output, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].kind, "akuma.turn-outcome");
  assert.deepEqual(outcomes[0].outcome, { kind: "answered", text: "from the user home" });
});
