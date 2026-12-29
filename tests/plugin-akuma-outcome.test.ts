import { akumaWithLauncher } from "../src/akuma/akuma-instance.js";
import { akumasWithLauncher } from "../src/library/akumas.js";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DeliveryLedger, deliveryKeyPrefix, harnessOwner } from "@astrosheep/square";
import type { KeiyakuPlugin } from "../src/plugin/public.js";
import test, { type TestContext } from "node:test";
import { Akumas, World, type AkumaTellResult, type WorldRoot } from "../src/index.js";
import { cliJson, runCli } from "./support/cli-fixtures.js";
import { driveAkumaBody } from "../src/akuma/body.js";
import { readAkumaWork } from "../src/akuma/akuma.js";
import { beginTurn, endTurn, finishBodyIfIdle, readHeart, readTell, recordTell } from "../src/akuma/heart/index.js";
import { createProviderAttempt } from "../src/akuma/provider.js";
import { bornBody, driveWithTell } from "./support/akuma-fixtures.js";
import { answering, bornWorld, fixtureAdapter, fixtureLauncher, settleFixtureBodies } from "./support/akuma-tell.js";
import { deferred, restoreEnvironmentValues, temporaryDirectory } from "./support/process.js";
import { isolateUserHome } from "./support/user-home.js";

const AT = "2026-10-14T00:00:00.000Z";
type Signal = Readonly<{ kind: "akuma.outcome-observed"; akumaId: string; historyId: string; observer?: string }>;

/**
 * A World resolves user Settings through the process home, so the plugins configured for
 * the developer or machine running this file would activate inside every fixture below and
 * their diagnostics would be counted as this file's own fixtures. This file therefore owns
 * one empty user coordinate and only each fixture's project plugins stay selected.
 */
const isolatedUserHome = isolateUserHome();

function recordingPlugin(world: WorldRoot, fail = false) {
  const output = join(world, "observations.jsonl");
  mkdirSync(join(world, "plugins"), { recursive: true });
  writeFileSync(
    join(world, "plugins", "record.mjs"),
    `
    import { appendFileSync } from "node:fs";
    export default {
      manifest: { id: "record", apiVersion: 1 },
      activate(context) { return { signals: {
        "akuma.outcome-observed": (signal) => {
          appendFileSync(context.config.output, JSON.stringify(signal) + "\\n");
          ${fail ? 'throw new Error("observer deliberately failed");' : ""}
        }
      } }; }
    };
  `,
  );
  writeFileSync(
    join(world, ".keiyaku", "settings.json"),
    JSON.stringify({
      plugins: {
        square: { package: "@astrosheep/square/keiyaku", enabled: false },
        record: { package: "./plugins/record.mjs", config: { output } },
      },
    }),
  );
  return {
    signals: (): Signal[] =>
      existsSync(output)
        ? readFileSync(output, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as Signal)
        : [],
    reset: () => writeFileSync(output, ""),
  };
}

test(
  "Terminal audiences use opening and steered input independently of the producing environment",
  { timeout: 15_000 },
  async (t) => {
    const source = await bornWorld(temporaryDirectory(t, "keiyaku-outcome-tell-ids-"), "0b500017");
    const output = join(source.world, "outcomes.jsonl");
    mkdirSync(join(source.world, "plugins"), { recursive: true });
    writeFileSync(
      join(source.world, "plugins", "outcomes.mjs"),
      `
    import { appendFileSync } from "node:fs";
    export default { manifest: { id: "outcomes", apiVersion: 1 }, activate(context) {
      return { signals: { "akuma.turn-outcome": signal => appendFileSync(context.config.output, JSON.stringify(signal) + "\\n") } };
    } };
  `,
    );
    writeFileSync(
      join(source.world, ".keiyaku", "settings.json"),
      JSON.stringify({
        plugins: { outcomes: { package: "./plugins/outcomes.mjs", config: { output } } },
      }),
    );
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let received!: () => void;
    const bothReceived = new Promise<void>((resolve) => {
      received = resolve;
    });
    const steers: string[] = [];
    const adapter = fixtureAdapter(input => createProviderAttempt(input.signal, async (custody) => {
      const abort = async () => { release(); };
      custody.own({ closed: released, abort, forceDispose: abort });
      return {
        admission: { fence: "live-turn" },
        events: {
          async *[Symbol.asyncIterator]() {
            yield { type: "session" as const, coordinate: { sessionId: "live-session" } };
            started();
            await released;
          },
        },
        completion: released.then(() => ({ kind: "answered" as const, answer: "done", historyId: "answer" })),
        async tell(input) {
          steers.push(input.id);
          if (steers.length === 2) received();
          return { kind: "accepted" as const, fence: input.id };
        },
      };
    }));
    const runtime = { now: () => AT };
    const opening = harnessOwner({ channel: "pi", session: "opening" });
    const steering = harnessOwner({ channel: "codex", session: "steering" });
    const body = driveWithTell(
      { paths: source.allocated.paths },
      { body: "work", initiator: opening },
      adapter,
      runtime,
    );
    try {
      await ready;
      await recordTell(source.allocated.paths, {
        kind: "tell",
        id: "live-one",
        body: "one",
        recordedAt: AT,
        initiator: steering,
      });
      await recordTell(source.allocated.paths, {
        kind: "tell",
        id: "live-two",
        body: "two",
        recordedAt: AT,
        initiator: opening,
      });
      await bothReceived;
    } finally {
      release();
      await body;
    }
    const empty = await bornWorld(temporaryDirectory(t, "keiyaku-outcome-empty-ids-"), "0b500018");
    mkdirSync(join(empty.world, "plugins"), { recursive: true });
    writeFileSync(
      join(empty.world, "plugins", "outcomes.mjs"),
      readFileSync(join(source.world, "plugins", "outcomes.mjs")),
    );
    writeFileSync(
      join(empty.world, ".keiyaku", "settings.json"),
      JSON.stringify({
        plugins: { outcomes: { package: "./plugins/outcomes.mjs", config: { output } } },
      }),
    );
    await driveWithTell({ paths: empty.allocated.paths }, "no attributed input", answering("second"), runtime);
    const canceled = await bornWorld(temporaryDirectory(t, "keiyaku-outcome-canceled-ids-"), "0b500021");
    mkdirSync(join(canceled.world, "plugins"), { recursive: true });
    writeFileSync(
      join(canceled.world, "plugins", "outcomes.mjs"),
      readFileSync(join(source.world, "plugins", "outcomes.mjs")),
    );
    writeFileSync(
      join(canceled.world, ".keiyaku", "settings.json"),
      JSON.stringify({
        plugins: { outcomes: { package: "./plugins/outcomes.mjs", config: { output } } },
      }),
    );
    const canceledStarted = deferred<void>();
    const bound = deferred<void>();
    const closed = deferred<void>();
    const canceledBody = driveWithTell(
      { paths: canceled.allocated.paths },
      { body: "cancel me", initiator: opening },
      fixtureAdapter(input => createProviderAttempt(input.signal, async (custody) => {
        const abort = async () => { closed.resolve(); };
        custody.own({ closed: closed.promise, abort, forceDispose: abort });
        return {
          admission: { fence: "canceled-turn" },
          events: {
            async *[Symbol.asyncIterator]() {
              canceledStarted.resolve();
              await closed.promise;
            },
          },
          completion: new Promise<never>(() => {}),
          async tell(input) {
            bound.resolve();
            return { kind: "accepted" as const, fence: input.id };
          },
        };
      })),
      runtime,
    );
    try {
      await canceledStarted.promise;
      await recordTell(canceled.allocated.paths, { kind: "tell", id: "canceled-tell", body: "steer", recordedAt: AT });
      await bound.promise;
      assert.equal(await Akumas.of(canceled.world).akuma(canceled.allocated.id).kill({ signal: t.signal }), "killed");
    } finally {
      closed.resolve();
      await canceledBody;
    }
    const outcomes = readFileSync(output, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(outcomes.length, 3);
    assert.deepEqual(outcomes[0].audience, [opening, steering].sort());
    assert.deepEqual(outcomes[1].audience, []);
    assert.equal(outcomes[0].akumaId, source.allocated.id);
    assert.equal(outcomes[1].akumaId, empty.allocated.id);
    assert.deepEqual(outcomes[2].audience, [opening]);
    assert.deepEqual(outcomes[2].outcome, { kind: "canceled" });
    assert.equal((await readTell(source.allocated.paths, "live-one"))?.binding?.turnSequence, outcomes[0].turnSequence);
    assert.equal((await readTell(source.allocated.paths, "live-two"))?.binding?.turnSequence, outcomes[0].turnSequence);
  },
);

test("public hosts capture independent immutable sinks for native and plural observations", async (t) => {
  const world = await World.at(temporaryDirectory(t, "keiyaku-host-diagnostics-"));
  const recorded = recordingPlugin(world, true);
  const value = await bornBody(world, "0b500011", AT);
  const turn = await outcome(value, "host answer");
  await finish(value);
  const first: string[] = [];
  const second: string[] = [];
  const host = {
    reportDiagnostic: (message: string) => {
      first.push(message);
    },
  };
  const plural = Akumas.of(world, host);
  const native = Akumas.of(world, host).akuma(value.allocated.id);
  host.reportDiagnostic = (message) => {
    second.push(message);
  };
  const peer = Akumas.of(world, host);

  assert.equal((await plural.status({ akuma: value.allocated.id })).life, "asleep");
  await plural.history({ akuma: value.allocated.id });
  assert.equal((await plural.wait({ akuma: [value.allocated.id], timeoutMs: 0 })).reason, "completed");
  await native.status();
  await native.history();
  assert.equal((await native.wait({ timeoutMs: 0 })).reason, "completed");
  assert.equal(first.length, 6);
  assert.deepEqual(second, []);
  await peer.status({ akuma: value.allocated.id });
  assert.equal(first.length, 6);
  assert.equal(second.length, 1);
  assert.ok([...first, ...second].every((message) => message.includes("observer deliberately failed")));
  assert.deepEqual(
    recorded.signals(),
    Array.from({ length: 7 }, () => signal(value.allocated.id, turn.sequence)),
    "changing destinations never duplicates semantic emission",
  );
});

test("host callback throws and async rejections cannot alter observation results", async (t) => {
  const world = await World.at(temporaryDirectory(t, "keiyaku-host-faults-"));
  recordingPlugin(world, true);
  const value = await bornBody(world, "0b500012", AT);
  await outcome(value, "unchanged answer");
  await finish(value);
  let thrown = 0;
  const native = Akumas.of(world, {
    reportDiagnostic: () => {
      thrown += 1;
      throw new Error("broken host callback");
    },
  }).akuma(value.allocated.id);
  assert.equal((await native.status()).life, "asleep");
  let rejected = 0;
  const plural = Akumas.of(world, {
    reportDiagnostic: async () => {
      rejected += 1;
      throw new Error("rejected host callback");
    },
  });
  const result = await plural.history({ akuma: value.allocated.id, last: true });
  assert.equal(result.kind, "akuma-answer");
  assert.ok(result.kind === "akuma-answer");
  assert.equal(result.answer, "unchanged answer");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(thrown, 1);
  assert.equal(rejected, 1);
});

test("local observations without a host keep the line-oriented stderr default", async (t) => {
  const world = await World.at(temporaryDirectory(t, "keiyaku-host-default-"));
  recordingPlugin(world, true);
  const value = await bornBody(world, "0b500013", AT);
  await outcome(value, "answer");
  await finish(value);
  const diagnostics: string[] = [];
  t.mock.method(console, "error", (message: string) => {
    diagnostics.push(message);
  });
  await Akumas.of(world).status({ akuma: value.allocated.id });
  await Akumas.of(world).akuma(value.allocated.id).history();
  assert.equal(diagnostics.length, 2);
  assert.ok(diagnostics.every((message) => message === "plugin record signal: observer deliberately failed"));
});

test("activation diagnostics belong to the initiating host and are never replayed", async (t) => {
  const world = await World.at(temporaryDirectory(t, "keiyaku-host-activation-"));
  recordingPlugin(world);
  writeFileSync(
    join(world, "plugins", "record.mjs"),
    `export default {
    manifest: { id: "record", apiVersion: 1 },
    activate() { throw new Error("activation failed"); }
  };`,
  );
  const value = await bornBody(world, "0b500014", AT);
  await outcome(value, "answer");
  await finish(value);
  const first: string[] = [];
  const later: string[] = [];
  await Akumas.of(world, {
    reportDiagnostic: (message) => {
      first.push(message);
    },
  }).status({ akuma: value.allocated.id });
  await Akumas.of(world, {
    reportDiagnostic: (message) => {
      later.push(message);
    },
  }).akuma(value.allocated.id).status();
  assert.deepEqual(first, ["plugin record activation: activation failed"]);
  assert.deepEqual(later, []);
});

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

test("public status observes committed identity, not idle or incidental internal reads", async (t) => {
  const world = await World.at(temporaryDirectory(t, "keiyaku-outcome-status-"));
  const recorded = recordingPlugin(world);
  const value = await bornBody(world, "0b500001", AT);
  t.after(() => value.holder.release());
  const empty = await bornBody(world, "0b500002", AT);
  await finish(empty);
  const answered = await outcome(value, "");
  const api = Akumas.of(world);
  await api.list();
  await readAkumaWork(world, value.allocated.id);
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
});

test("history page, exact and last use the identity of the actual retained result", async (t) => {
  const world = await World.at(temporaryDirectory(t, "keiyaku-outcome-history-"));
  const recorded = recordingPlugin(world);
  const value = await bornBody(world, "0b500003", AT);
  t.after(() => value.holder.release());
  const answered = await outcome(value, "answer before failure");
  const failed = await outcome(value);
  const api = Akumas.of(world);
  const last = await api.history({ akuma: value.allocated.id, last: true });
  assert.equal(last.kind, "akuma-answer");
  assert.ok(last.kind === "akuma-answer");
  assert.equal(last.turn, `turn/${answered.sequence}`);
  assert.deepEqual(
    recorded.signals(),
    [signal(value.allocated.id, answered.sequence)],
    "last must not guess the newer failed Turn",
  );
  recorded.reset();
  const exact = await api.history({ akuma: value.allocated.id, id: `turn/${failed.sequence}` });
  assert.equal(exact.kind, "akuma-exact");
  assert.deepEqual(recorded.signals(), [signal(value.allocated.id, failed.sequence)]);
  recorded.reset();
  await api.history({ akuma: value.allocated.id });
  assert.deepEqual(recorded.signals(), [
    signal(value.allocated.id, answered.sequence),
    signal(value.allocated.id, failed.sequence),
  ]);

});

test("all-wait observes final snapshot outcomes once per operation", { timeout: 10_000 }, async (t) => {
  const world = await World.at(temporaryDirectory(t, "keiyaku-outcome-wait-"));
  const recorded = recordingPlugin(world);
  const first = await bornBody(world, "0b500004", AT);
  const peer = await bornBody(world, "0b500005", AT);
  t.after(() => {
    first.holder.release();
    peer.holder.release();
  });
  const turn = await outcome(first, "already committed");
  await finish(first);
  const result = await Akumas.of(world).wait({
    akuma: [first.allocated.id, peer.allocated.id],
    completion: "all",
    timeoutMs: 0,
    signal: t.signal,
  });
  assert.equal(result.reason, "deadline");
  assert.deepEqual(recorded.signals(), [signal(first.allocated.id, turn.sequence)]);

});

async function squareObserver(t: TestContext, world: WorldRoot, additional: readonly ReturnType<typeof harnessOwner>[] = []) {
  const variables = [
    "CLAUDE_CODE_SESSION_ID",
    "CODEX_THREAD_ID",
    "OPENCODE_SESSION_ID",
    "PI_SESSION_ID",
    "PASEO_AGENT_ID",
    "CLAUDE_CODE_CHILD_SESSION",
    "KEIYAKU_INITIATOR",
    "SQUARE_DELIVERY",
  ];
  const prior = Object.fromEntries(variables.map((key) => [key, process.env[key]]));
  variables.forEach((key) => {
    delete process.env[key];
  });
  process.env.PI_SESSION_ID = "requester-session";
  process.env.SQUARE_DELIVERY = join(world, "delivery.sqlite");
  t.after(() => restoreEnvironmentValues(prior));
  const owner = harnessOwner({ channel: "pi", session: "requester-session" });
  const other = harnessOwner({ channel: "pi", session: "other-session" });
  const ledger = await DeliveryLedger.open({ location: process.env.SQUARE_DELIVERY });
  for (const recipient of [owner, other, ...additional])
    assert.ok(await ledger.attach({ owner: recipient, expectedGeneration: null, routes: [] }));
  t.after(async () => {
    await ledger.close();
  });
  mkdirSync(join(world, "plugins"), { recursive: true });
  const squareModule = import.meta.resolve("@astrosheep/square");
  const observerFile = join(world, "plugins", "square.mjs");
  writeFileSync(
    observerFile,
    `
    import { DeliveryLedger, deliveryLedgerLocation, harnessOwner, requireOwner } from ${JSON.stringify(squareModule)};
    const localOwner = (env) => env.KEIYAKU_INITIATOR?.trim() ? requireOwner(env.KEIYAKU_INITIATOR.trim())
      : env.PI_SESSION_ID?.trim() ? harnessOwner({ channel: "pi", session: env.PI_SESSION_ID.trim() }) : undefined;
    export default {
      manifest: { id: "square", apiVersion: 1 },
      activate() {
        const env = { ...process.env };
        const location = deliveryLedgerLocation(env);
        const post = async (akumaId, kind, seq, text, audience) => {
          if (!audience?.length) return;
          const ledger = await DeliveryLedger.open({ location });
          try {
            for (const recipient of audience) {
              await ledger.post({ owner: requireOwner(recipient), key: ["keiyaku", akumaId, kind, String(seq)], text: \`\${text}\\n\${kind}/\${seq}\` });
            }
          } finally { await ledger.close(); }
        };
        return {
          async waitDeferral(input) {
            const owner = localOwner(env);
            if (!owner || input.akumaIds.length === 0) return undefined;
            const ledger = await DeliveryLedger.open({ location });
            const ids = [];
            for (const id of [...new Set(input.akumaIds)]) {
              ids.push((await ledger.suppress({ owner, key: ["keiyaku", id, "turn"], scope: "prefix", expiresAt: Date.now() + 60_000 })).id);
            }
            return { async close() {
              try { for (const id of ids) await ledger.releaseSuppression({ owner, id }); }
              finally { await ledger.close(); }
            } };
          },
          signals: {
            "akuma.reported": (s) => post(s.akumaId, "report", s.reportSequence, s.text, s.audience),
            "akuma.turn-outcome": (s) => post(s.akumaId, "turn", s.turnSequence, s.outcome.kind === "answered" ? s.outcome.text : s.outcome.kind, s.audience),
            "akuma.body-ended": (s) => (s.end === "exited" || s.end === "put-down") ? undefined : post(s.akumaId, "body", s.bodySequence, \`interrupted\\n\${s.end}\`, s.audience),
            "akuma.outcome-observed": async (s) => {
              if (!/^turn\\/[1-9]\\d*$/u.test(s.historyId)) return;
              const owner = s.observer === undefined ? localOwner(env) : requireOwner(s.observer);
              if (!owner) return;
              const ledger = await DeliveryLedger.open({ location });
              try { await ledger.suppress({ owner, key: ["keiyaku", s.akumaId, "turn", s.historyId.slice(5)], scope: "exact" }); }
              finally { await ledger.close(); }
            },
          },
        };
      },
    };
  `,
  );
  writeFileSync(
    join(world, ".keiyaku", "settings.json"),
    JSON.stringify({ plugins: { square: { package: "./plugins/square.mjs" } } }),
  );
  const loaded = (await import(pathToFileURL(observerFile).href)) as { default: KeiyakuPlugin };
  const plugin = await loaded.default.activate({ world, config: undefined, writablePath: () => join(world, ".square") });
  return {
    owner,
    plugin,
    async cards(recipient = owner) {
      const session = await ledger.session(recipient);
      assert.ok(session);
      return await ledger.pending(recipient, { generation: session.generation });
    },
    other,
  };
}

test("coalesced Tell and standing Owners receive reports and outcomes through one revocable Square audience", { timeout: 15_000 }, async (t) => {
  const world = await World.at(temporaryDirectory(t, "keiyaku-cli-ledger-"));
  const target = await bornBody(world, "0b500023", AT);
  t.after(() => target.holder.release());
  const standingOnly = harnessOwner({ channel: "pi", session: "standing-only" });
  const observed = await squareObserver(t, world, [standingOnly]);
  process.env.PI_SESSION_ID = "producing-body";
  process.env.KEIYAKU_INITIATOR = "producing-body-owner";
  const id = target.allocated.id;
  for (const owner of [observed.owner, standingOnly]) {
    const added = await cliJson(["-C", world, "surveil", id], { environment: { KEIYAKU_INITIATOR: owner } });
    assert.equal(added.exit, 0, added.stderr);
  }
  const receipts = [];
  for (const [session, owner] of [
    ["requester-session", observed.owner],
    ["other-session", observed.other],
  ] as const) {
    const prompt = `input ${session}`;
    const result = await cliJson<AkumaTellResult>(["-C", world, "tell", id, prompt], {
      environment: { PI_SESSION_ID: session, SQUARE_DELIVERY: process.env.SQUARE_DELIVERY },
    });
    assert.equal(result.exit, 0, result.stderr);
    assert.ok("kind" in result.value && result.value.kind === "told");
    const fact = await readTell(target.allocated.paths, result.value.tellId);
    assert.equal(fact?.state, "pending");
    assert.equal(fact.body, prompt);
    assert.equal(fact.initiator, owner);
    receipts.push(result.value.tellId);
  }
  const asOther = { environment: { KEIYAKU_INITIATOR: observed.other } };
  for (const query of [["status", id], ["ls", "aku/*/*"], ["kanshi"]]) {
    const result = await runCli(["-C", world, ...query], asOther);
    assert.match(result.stdout, /(?<!not )watching \(3\)/u);
  }
  assert.equal((await runCli(["-C", world, "surveil", id], asOther)).stdout.trim(), `already surveilled ${id}`);
  target.holder.release();
  const ready = deferred<void>();
  const release = deferred<void>();
  const body = driveAkumaBody({ paths: target.allocated.paths }, fixtureAdapter((input) =>
    createProviderAttempt(input.signal, async (custody) => {
      const stop = async () => { release.resolve(); };
      custody.own({ closed: release.promise, abort: stop, forceDispose: stop });
      return {
        admission: { fence: "launch" },
        events: {
          async *[Symbol.asyncIterator]() {
            yield { type: "session" as const, coordinate: { sessionId: "audience-session" } };
            ready.resolve();
            await release.promise;
          },
        },
        completion: release.promise.then(() => ({ kind: "answered" as const, answer: "coalesced result" })),
      };
    }),
  ), { now: () => AT });
  try {
    await Promise.race([ready.promise, body.then(() => assert.fail("Body stopped before the report"))]);
    const akuma = Akumas.of(world).akuma(id);
    assert.equal((await akuma.report("before withdrawal")).kind, "recorded");
    for (const owner of [observed.owner, observed.other, standingOnly]) {
      const cards = await observed.cards(owner);
      assert.equal(cards.length, 1);
      assert.match(cards[0]!.text, /before withdrawal/u);
    }
    const off = await cliJson(["-C", world, "unsurveil", id], { environment: { KEIYAKU_INITIATOR: observed.other } });
    assert.deepEqual(off.value, { id, kind: "recorded" });
    assert.equal((await runCli(["-C", world, "unsurveil", id], asOther)).stdout.trim(), `not surveilled ${id}`);
    assert.match((await runCli(["-C", world, "kanshi"], asOther)).stdout, /not watching \(2\)/u);
    assert.equal((await akuma.report("after withdrawal")).kind, "recorded");
  } finally {
    release.resolve();
    await body;
  }
  for (const owner of [observed.owner, standingOnly]) {
    const cards = await observed.cards(owner);
    assert.equal(cards.length, 3);
    assert.ok(cards.some((card) => card.text.includes("after withdrawal")));
    assert.ok(cards.some((card) => card.text.includes("coalesced result")));
  }
  assert.equal((await observed.cards(observed.other)).length, 1);
  const turns = await Promise.all(receipts.map(async (tellId) => (await readTell(target.allocated.paths, tellId))?.binding?.turnSequence));
  assert.ok(turns[0] !== undefined);
  assert.equal(turns[0], turns[1], "withdrawal does not change the original binding");
  const retained = await cliJson(["-C", world, "history", id, "--answer"], { environment: { KEIYAKU_INITIATOR: observed.other } });
  assert.ok(retained.value && typeof retained.value === "object");
  assert.ok("kind" in retained.value && retained.value.kind === "akuma-answer");
  assert.ok("turn" in retained.value && "answer" in retained.value);
  assert.equal(retained.value.turn, `turn/${turns[0]}`);
  assert.equal(retained.value.answer, "coalesced result");

  const { paths } = target.allocated;
  await recordTell(paths, { kind: "tell", id: "queued-after-withdrawal", body: "try to resume", initiator: observed.other, recordedAt: AT });
  await driveAkumaBody({ paths }, fixtureAdapter(() => assert.fail("resume-less adapter started a new provider")), { now: () => AT });
  const ended = (await readHeart(paths)).latestBody;
  assert.equal(ended?.end, "broke-off");
  assert.equal((await readTell(paths, "queued-after-withdrawal"))?.state, "pending");
  for (const owner of [observed.owner, standingOnly]) {
    const cards = await observed.cards(owner);
    assert.equal(cards.length, 4);
    const abnormal = cards.find((card) => card.text.includes(`body/${ended!.sequence}`));
    assert.match(abnormal?.text ?? "", /interrupted\nbroke-off/u);
  }
  const rejoined = await observed.cards(observed.other);
  assert.equal(rejoined.length, 2, "new Tell restores standing before binding");
  assert.ok(rejoined.some(card => card.text.includes(`body/${ended!.sequence}`)));
});

for (const route of ["wait", "idle"] as const) {
  test(`${route} suppresses the exact outcome before its direct ledger card is posted`, async (t) => {
    const world = await World.at(temporaryDirectory(t, "keiyaku-outcome-square-wait-"));
    const target = await bornBody(world, "0b500009", AT);
    t.after(() => target.holder.release());
    const turn = await outcome(target, "known answer");
    await finish(target);
    const observed = await squareObserver(t, world);
    const api = Akumas.of(world);
    const result =
      route === "idle"
        ? await Akumas.of(world).akuma(target.allocated.id).wait({ timeoutMs: 0 })
        : await api.wait({ akuma: [target.allocated.id], timeoutMs: 0, signal: t.signal });
    assert.equal(result.reason, "completed");
    const signal = {
      kind: "akuma.turn-outcome" as const,
      akumaId: target.allocated.id,
      bodySequence: target.body.sequence,
      turnSequence: turn.sequence,
      audience: [observed.owner, observed.other],
      outcome: { kind: "answered" as const, text: "known answer" },
    };
    await observed.plugin.signals?.["akuma.turn-outcome"]?.(signal);
    assert.deepEqual(await observed.cards(), []);
    assert.equal((await observed.cards(observed.other)).length, 1, "other recipient still posts");
    await observed.plugin.signals?.["akuma.turn-outcome"]?.({ ...signal, turnSequence: turn.sequence + 1 });
    assert.equal((await observed.cards()).length, 1, "another Turn remains deliverable");
  });
}

test("a deadline without an established outcome releases deferral without consuming a later notice", async (t) => {
  const world = await World.at(temporaryDirectory(t, "keiyaku-outcome-square-deadline-"));
  const target = await bornBody(world, "0b500022", AT);
  t.after(() => target.holder.release());
  const observed = await squareObserver(t, world);
  const result = await Akumas.of(world).akuma(target.allocated.id).wait({ timeoutMs: 0, signal: t.signal });
  assert.equal(result.reason, "deadline");
  const turn = await outcome(target, "after deadline");
  await finish(target);
  await observed.plugin.signals?.["akuma.turn-outcome"]?.({
    kind: "akuma.turn-outcome",
    akumaId: target.allocated.id,
    bodySequence: target.body.sequence,
    turnSequence: turn.sequence,
    audience: [observed.owner],
    outcome: { kind: "answered", text: "after deadline" },
  });
  assert.equal((await observed.cards()).length, 1);
});

for (const route of ["tell", "standalone-tell"] as const) {
  test(`${route} observes the exact answer before its delayed real notice is inserted`, { timeout: 15_000 }, async (t) => {
    const source = await bornWorld(temporaryDirectory(t, "keiyaku-outcome-square-tell-"), "0b500019");
    const observed = await squareObserver(t, source.world);
    const bodies: Promise<unknown>[] = [];
    const spawn = fixtureLauncher(
      bodies,
      new Map([[source.allocated.paths.directory, { adapter: answering('{"ok":true}'), now: AT }]]),
    );
    const post = DeliveryLedger.prototype.post;
    let entered!: () => void;
    const sending = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    t.mock.method(
      DeliveryLedger.prototype,
      "post",
      async function (this: DeliveryLedger, ...args: Parameters<typeof post>) {
        if (deliveryKeyPrefix(["keiyaku", source.allocated.id, "turn"], args[0].key)) {
          entered();
          await released;
        }
        return await post.apply(this, args);
      },
    );
    try {
      const options = { wait: true, initiator: observed.owner, signal: t.signal };
      const result =
        route === "standalone-tell"
          ? await akumaWithLauncher(source.world, source.allocated.id, spawn).tell("work", options)
          : await akumasWithLauncher(source.world, spawn).tell({
              akuma: source.allocated.id,
              prompt: "work",
              ...options,
            });
      assert.ok(result.kind === "told" && result.outcome?.state === "done");
      await sending;
      release();
      await settleFixtureBodies(bodies);
      assert.deepEqual(
        await observed.cards(),
        [],
        "exact early ACK survives scope release",
      );
    } finally {
      release();
      await settleFixtureBodies(bodies);
    }
  });
}

test(
  "observed Tell retains the outcome through plugin failure using its host sink",
  { timeout: 15_000 },
  async (t) => {
    const source = await bornWorld(temporaryDirectory(t, "keiyaku-outcome-tell-"), "0b500008");
    const peer = await bornWorld(temporaryDirectory(t, "keiyaku-outcome-plural-tell-"), "0b500016");
    const recorded = recordingPlugin(source.world, true);
    const peerRecorded = recordingPlugin(peer.world, true);
    const diagnostics: string[] = [];
    const bodies: Promise<unknown>[] = [];
    const spawn = fixtureLauncher(
      bodies,
      new Map([
        [source.allocated.paths.directory, { adapter: answering('{"ok":true}'), now: AT }],
        [peer.allocated.paths.directory, { adapter: answering('{"ok":true}'), now: AT }],
      ]),
    );
    try {
      const result = await akumaWithLauncher(source.world, source.allocated.id, spawn, {
        reportDiagnostic: (message) => {
          diagnostics.push(message);
        },
      }).tell("work", { wait: true, signal: t.signal });
      assert.ok(result.kind === "told" && result.outcome?.state === "done");
      const tell = await readTell(source.allocated.paths, result.tellId);
      assert.ok(tell?.binding);
      assert.deepEqual(recorded.signals(), [signal(source.allocated.id, tell.binding.turnSequence)]);
      const pluralResult = await akumasWithLauncher(peer.world, spawn, {
        reportDiagnostic: (message) => {
          diagnostics.push(message);
        },
      }).tell({ akuma: peer.allocated.id, prompt: "work", wait: true, signal: t.signal });
      assert.ok(pluralResult.kind === "told" && pluralResult.outcome?.state === "done");
      const peerTell = await readTell(peer.allocated.paths, pluralResult.tellId);
      assert.ok(peerTell?.binding);
      assert.deepEqual(peerRecorded.signals(), [signal(peer.allocated.id, peerTell.binding.turnSequence)]);
      assert.equal(diagnostics.filter((message) => message.includes("observer deliberately failed")).length, 2);
    } finally {
      await settleFixtureBodies(bodies);
    }
  },
);

test("the isolated user home reaches an executed Body as user-scope plugin settings", async (t) => {
  const target = await bornWorld(temporaryDirectory(t, "keiyaku-outcome-user-home-"), "0b500024");
  const output = join(target.world, "user-scope.jsonl");
  mkdirSync(join(target.world, "plugins"), { recursive: true });
  writeFileSync(
    join(target.world, "plugins", "user-scope.mjs"),
    `
    import { appendFileSync } from "node:fs";
    export default {
      manifest: { id: "user-scope", apiVersion: 1 },
      activate(context) { return { signals: {
        "akuma.turn-outcome": (signal) => appendFileSync(context.config.output, JSON.stringify(signal) + "\\n")
      } }; }
    };
  `,
  );
  const settingsDirectory = join(isolatedUserHome, ".keiyaku");
  mkdirSync(settingsDirectory, { recursive: true });
  writeFileSync(
    join(settingsDirectory, "settings.json"),
    JSON.stringify({
      plugins: { "user-scope": { package: "./plugins/user-scope.mjs", config: { output } } },
    }),
  );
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
  const outcomes = readFileSync(output, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].kind, "akuma.turn-outcome");
  assert.deepEqual(outcomes[0].outcome, { kind: "answered", text: "from the user home" });
});
