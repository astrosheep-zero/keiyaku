import assert from "node:assert/strict";
import { mkdtemp, readdir, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { akumaId } from "../src/akuma/identity.js";
import test, { type TestContext } from "node:test";
import type { ProviderEvent, ProviderInput, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import type { PluginHookContext, PluginServerContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { createPaseoApi, type PaseoAgent } from "@getpaseo/client";
import { directorySubscriptions } from "./support/paseo-directory.js";
import { deferred, temporaryDirectory, waitForCondition } from "./support/process.js";
import { createCountsHub } from "../plugins/paseo/plugin/server/kanshi.js";
import { kanshiCountsSubscription, type CountsEvent } from "../plugins/paseo/plugin/shared/kanshi-rpc.js";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import contribute from "../plugins/paseo/plugin/index.server.js";
import { createProvider } from "../plugins/paseo/plugin/server/provider.js";
import { createRegistrationHandoff } from "../plugins/paseo/plugin/server/handoff.js";
import { registerModelCorrection } from "../plugins/paseo/plugin/server/model.js";
import type { Tell, TellAdmission, TellImageInput } from "../plugins/paseo/plugin/server/message.js";
import { stopAttempt, type Stop } from "../plugins/paseo/plugin/server/stop.js";
import type { AkumaTransport, StatusReader } from "../plugins/paseo/plugin/server/transport.js";
import { type History, type Row } from "../plugins/paseo/plugin/server/keiyaku.js";

const at = "2026-10-15T00:00:00.000Z";
/** One fixture Turn: its durable sequence is the Turn identity the mirror correlates. */
const turn = (sequence: number): Row => ({ kind: "turn", sequence, bodySequence: sequence, at });
const tell = (sequence: number, state: "pending" | "told" = "told"): Row => ({ kind: "tell", sequence, tellId: `tell/${sequence}`, text: `input ${sequence}`, state, at, deliveries: [] });
const answer = (sequence: number, turnSequence: number, failed = false): Row => ({ kind: "outcome", sequence, turnSequence, at, outcome: failed ? { kind: "failed", diagnostic: "provider broke" } : { kind: "answered", answer: "hello" } });
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const page = (rows: Row[], metadata: Partial<Omit<History, "rows">> = {}): History => ({ rows, omitted: 0, hasEarlier: false, hasLater: false, historyLost: false, lowestRetained: rows[0]?.sequence ?? null, highest: Math.max(0, ...rows.map((row) => row.sequence)), ...metadata });

type MockTransport = Readonly<{
  /** The complete window one observation frame reports; the default is empty. */
  window?: (world: string, akuId: string, signal: AbortSignal) => Promise<Row[] | History>;
  tell?: Tell;
  stop?: Stop;
  status?: StatusReader;
}>;

async function harness(t: TestContext, mock: MockTransport = {}, automatic = true,
  handoff?: ReturnType<typeof createRegistrationHandoff>) {
  const root = await mkdtemp(join(tmpdir(), "paseo-provider-"));
  const calls: { op: "tell" | "stop"; world: string; akuId: string; text?: string; images?: readonly TellImageInput[] }[] = [];
  const queued: (History | Error)[] = [];
  let waiting: ((outcome: History | Error) => void) | undefined;
  const produce = (outcome: History | Error) => { const slot = waiting; waiting = undefined; slot === undefined ? queued.push(outcome) : slot(outcome); };
  const read = async (world: string, akuId: string, signal: AbortSignal): Promise<History> => {
    const value = await (mock.window ?? (async () => []))(world, akuId, signal);
    return Array.isArray(value) ? page(value) : value;
  };
  const checked = (outcome: History | Error): History => outcome instanceof Error ? (() => { throw outcome; })() : outcome;
  const wait = (signal: AbortSignal) => new Promise<History | Error>((resolve, reject) => {
    const abort = () => { waiting = undefined; reject(signal.reason instanceof Error ? signal.reason : new Error("observation released")); };
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    waiting = (outcome) => { signal.removeEventListener("abort", abort); resolve(outcome); };
  });
  // A mirror observes through its one stream; paging history beside it would
  // double the producers it trusts and is never a correct stand-in here.
  async function* frames(world: string, akuId: string, signal: AbortSignal) {
    yield await read(world, akuId, signal);
    for (;;) yield checked(queued.shift() ?? await wait(signal));
  }
  const transport: AkumaTransport = {
    stream: frames,
    tell: async (world, akuId, signal, text, images) => {
      calls.push({ op: "tell", world, akuId, text, ...(images === undefined ? {} : { images }) });
      return mock.tell ? await mock.tell(world, akuId, signal, text, images) : (() => { throw new Error("unexpected Tell"); })();
    },
    stop: async (world, akuId, signal) => {
      calls.push({ op: "stop", world, akuId });
      return mock.stop ? await mock.stop(world, akuId, signal) : (() => { throw new Error("unexpected Stop"); })();
    },
    status: mock.status ?? (async () => ({})),
    close: async () => {},
  };
  const bridge = createProvider(transport, handoff);
  const connection = await bridge.provider.connect({ versions: [1], capabilities: ["session.persistence", "prompt.message", "prompt.steer", "prompt.image", "session.can_stop_runtime", "session.archive"] });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  const config: ProviderSessionConfig = { cwd: root, env: {}, mcpServers: {}, settings: {}, persist: true, providerOptions: { world: root, akuId: "aku/test/1" } };
  const open = (extra: Partial<Extract<ProviderInput, Record<"type", "session.open">>> = {}) => connection.send({ type: "session.open", requestId: "open", sessionId: "session", config, history: "replay", ...extra });
  const close = async (): Promise<void> => { await connection.close(); await bridge.close(); await rm(root, { recursive: true, force: true }); };
  t.after(close);
  if (automatic) await open();
  return { bridge, connection, events, calls, root, config, open,
    /** Publish one change through the live observation, as the real producer does. */
    push(value: Row[] | History) { produce(Array.isArray(value) ? page(value) : value); },
    /** Fail the pull still in flight, as a producer whose read broke does. */
    fail(error: Error) { produce(error); },
    refresh: () => bridge.refresh({ world: root, akuId: "aku/test/1" }),
    sync: () => bridge.sync({ world: root, akuId: "aku/test/1" }),
    close };
}
const items = (events: ProviderEvent[]) => events.filter((e) => e.type === "timeline.item");
const turns = (events: ProviderEvent[]) => events.filter((e) => e.type === "session.turn");
const promptResults = (events: ProviderEvent[]) => events.filter((event) => event.type === "session.prompt_result");
const notices = (events: ProviderEvent[]) => items(events).flatMap((event) => event.item.type === "notification" ? [event.item.message] : []);
type Refreshable = Pick<Awaited<ReturnType<typeof harness>>, "refresh">;
const settle = async (h: Refreshable) => { await h.refresh(); await tick(); };

async function liveRows(t: TestContext, initial: Row[], stop?: Stop) {
  let rows = initial, broken = false, reads = 0;
  const h = await harness(t, {
    window: async () => { reads++; if (broken) throw new Error("unavailable"); return page(rows, { historyLost: rows[0]?.sequence === 9 }); },
    ...(stop === undefined ? {} : { stop }),
  });
  return {
    h, reads: () => reads, setBroken: (value: boolean) => { broken = value; },
    observe: async (next: Row[] | undefined, fail = false) => { rows = next ?? rows; broken = fail; await settle(h); },
  };
}

test("lost execution fails once, before a successor, even when the start left the window", async (t) => {
  const lost = { turnSequence: 2, reason: "untidy" } as const;
  const h = await harness(t, { window: async () => [turn(2)] });
  const next = page([turn(8)], { hasEarlier: true, lostTurns: [lost] });
  h.push(next);
  h.push(next);
  await tick();
  assert.deepEqual(turns(h.events).map(e => [e.turnId, e.state]), [["session:turn/2", "started"], ["session:turn/2", "failed"], ["session:turn/8", "started"]]);
  assert.match(turns(h.events)[1]?.error?.message ?? "", /untidy/u);
  const retained = page([turn(2)], { lostTurns: [lost] });
  const reopened = await harness(t, { window: async () => retained }, false);
  await reopened.open({ history: "skip" });
  assert.deepEqual(turns(reopened.events), []);
  const replay = await harness(t, { window: async () => retained });
  assert.deepEqual(turns(replay.events).map(e => e.state), ["started", "failed"]);
});

test("status.cwd updates the relative image base before replay", async (t) => {
  const h = await harness(t, {
    status: async () => ({ cwd: "/akuma/worktree" }),
    window: async () => [turn(1), { kind: "tool", sequence: 2, turnSequence: 1, at, name: "read", toolId: "diagram", call: { kind: "read", path: "images/diagram.png" }, phase: "completed", result: { status: "ok" } }],
  }, false);
  await h.open({ config: { ...h.config, cwd: "/parent/workspace" } });
  assert.deepEqual(items(h.events).find(({ item }) => item.type === "assistant_message")?.item, { type: "assistant_message", id: "keiyaku:tool-image/1/diagram", text: "\n\n![diagram.png](file:///akuma/worktree/images/diagram.png)\n\n" });
});

test("Stop closing local loss acknowledges the request without inventing cancellation", async (t) => {
  let window = page([turn(2)]);
  const h = await harness(t, { window: async () => window, stop: async () => {
    window = page([turn(2)], { lostTurns: [{ turnSequence: 2, reason: "hung" }] });
    return stopAttempt("closed-hung", "aku/test/1");
  } });
  await h.connection.send({ type: "session.interrupt", requestId: "interrupt", sessionId: "session" });
  assert.deepEqual(turns(h.events).map(e => e.state), ["started", "failed"]);
  assert.ok(h.events.some(e => e.type === "request.completed" && e.requestId === "interrupt"));
});

test("durable cancellation from external control finishes only its Turn and reopens terminal without error", async (t) => {
  const canceled: Row = { kind: "outcome", sequence: 3, turnSequence: 1, at, outcome: { kind: "canceled" } };
  let rows: Row[] = [turn(1)];
  const h = await harness(t, { window: async () => rows });
  rows = [turn(1), canceled, turn(4)];
  h.push(rows);
  await tick();
  assert.deepEqual(turns(h.events).map((event) => [event.turnId, event.state]), [["session:turn/1", "started"], ["session:turn/1", "canceled"], ["session:turn/4", "started"]]);
  assert.equal(items(h.events).some((event) => event.item.type === "error"), false);
  h.push(rows);
  await tick();
  assert.equal(turns(h.events).filter((event) => event.state === "canceled").length, 1);
  const reopened = await harness(t, { window: async () => [turn(1), canceled] }, false);
  await reopened.open({ history: "skip" });
  assert.deepEqual(turns(reopened.events), [], "seed does not restart the already-canceled Turn");
  assert.equal(items(reopened.events).some((event) => event.item.type === "error"), false);
});

test("open, lifecycle-owned refresh, reply mapping, and persisted replay through the same session seam", async (t) => {
  let rows: Row[] = [turn(2), tell(1)];
  let reads = 0;
  const h = await harness(t, { window: async () => { reads++; return rows; } }, false);
  await h.open();
  assert.equal(reads, 1);
  assert.deepEqual(h.connection.capabilities, ["session.persistence", "prompt.message", "prompt.steer", "prompt.image", "session.can_stop_runtime"]);
  assert.deepEqual(turns(h.events).map((e) => [e.turnId, e.state]), [["session:turn/2", "started"]]);
  assert.deepEqual([await h.bridge.refresh({ world: h.root, akuId: "aku/other/1" }), reads], [{ woken: 0 }, 1], "an unrelated World is never woken");
  const alias = join(h.root, "alias");
  await symlink(h.root, alias);
  rows = [answer(3, 2), turn(2), tell(1)];
  assert.deepEqual(await h.bridge.refresh({ world: alias, akuId: "aku/test/1" }), { woken: 1 });
  await tick();
  assert.equal(reads, 2, "a refresh alias-names its World and reopens the one observation");
  assert.deepEqual(items(h.events).map((e) => [e.item.id, e.item.type, e.timestamp]), [["keiyaku:tell/tell/1", "user_message", at], ["keiyaku:turn/2", "assistant_message", at]]);
  assert.deepEqual(turns(h.events).map((e) => e.state), ["started", "completed"]);
  h.push(rows);
  await tick();
  assert.equal(items(h.events).length, 2, "an identical window does not republish");
  const persistence = h.events.find((e) => e.type === "session.opened")!.persistence!;
  assert.deepEqual(persistence, { version: 1, data: { world: await realpath(h.root), akuId: "aku/test/1" } });
  await h.connection.send({ type: "session.close", requestId: "close", sessionId: "session" });
  h.events.length = 0;
  await h.open({ persistence, config: { ...h.config, providerOptions: {} } });
  assert.deepEqual(items(h.events).map((e) => e.item.id), ["keiyaku:tell/tell/1", "keiyaku:turn/2"], "resume replays in sequence order");
  assert.deepEqual(turns(h.events).map((e) => [e.turnId, e.state]), [["session:turn/2", "started"], ["session:turn/2", "completed"]], "retained short turns publish their real start and terminal on replay");
});

test("changed told rows, coverage gaps and read failure recovery stay honest", async (t) => {
  const live = await liveRows(t, [tell(1, "pending"), turn(2)]);
  const { h } = live;
  assert.equal(items(h.events).length, 1, "pending history remains visible as input, not delivery proof");
  await live.observe([tell(1), turn(2)]);
  assert.equal(items(h.events).length, 1, "a pending-to-told change does not duplicate user input");
  await live.observe(undefined, true);
  await live.observe(undefined, true);
  assert.equal(items(h.events).filter((e) => e.item.id.startsWith("keiyaku:unreadable/")).length, 1);
  const gap: Row[] = [{ kind: "note", sequence: 9, turnSequence: 2, at, text: "retained note" }, answer(10, 2), turn(11)];
  await live.observe(gap);
  await settle(h);
  assert.equal(items(h.events).filter((e) => e.item.id === "keiyaku:window/9").length, 1);
  assert.deepEqual(turns(h.events).map((e) => [e.turnId, e.state]), [["session:turn/2", "started"], ["session:turn/2", "completed"], ["session:turn/11", "started"]]);
  await live.observe(undefined, true);
  assert.equal(items(h.events).filter((e) => e.item.id.startsWith("keiyaku:unreadable/")).length, 2, "recovery resets unhealthy");
  await live.observe([...gap, answer(12, 11, true)]);
  assert.equal(turns(h.events).at(-1)?.error?.message, "provider broke");
  assert.deepEqual(h.events.slice(-2).map((e) => e.type), ["timeline.item", "session.turn"], "answer precedes terminal");
  live.setBroken(true);
  await h.connection.send({ type: "session.close", requestId: "close", sessionId: "session" });
  await h.open();
  assert.equal(items(h.events).filter((e) => e.item.id.startsWith("keiyaku:unreadable/")).length, 3);
});

test("Stop seals its Turn, refuses blank input and observation close stays local", async (t) => {
  const live = await liveRows(t, [turn(13)], async () => stopAttempt("killed", "aku/test/1"));
  const { h } = live;
  await h.connection.send({ type: "session.interrupt", requestId: "interrupt", sessionId: "session" });
  assert.match(turns(h.events).at(-1)?.error?.message ?? "", /stopped from Paseo/u);
  assert.deepEqual(h.calls.map((call) => call.op), ["stop"]);
  await live.observe([turn(13)]);
  assert.equal(turns(h.events).filter((e) => e.turnId === "session:turn/13").length, 2, "sealed turn never restarts");
  await h.connection.send({ type: "session.archive", requestId: "archive", persistence: { version: 1, data: {} } });
  await assert.rejects(h.connection.send({ type: "session.prompt", sessionId: "session", prompt: { clientMessageId: "prompt", delivery: "auto", input: { type: "message", content: [{ type: "text", text: " " }] } } }), /nonblank/u);
  const before = live.reads();
  await h.connection.send({ type: "session.close", requestId: "close", sessionId: "session" });
  assert.deepEqual(await h.refresh(), { woken: 0 });
  assert.equal(live.reads(), before);
  assert.equal(h.calls.length, 1, "observation close never stops anything");
  assert.equal(turns(h.events).filter((e) => e.turnId === "session:turn/13").length, 2);
  assert.deepEqual(await readdir(h.root), [], "no World writes");
});

test("an unproven Stop reports the transport's own words and never cancels the observed turn", async (t) => {
  // Four ways a Stop fails to prove itself: a refusal, custody that is not a
  // stop, an unprovable outcome, and a transport that reports its own doubt.
  // Every one keeps the transport's exact words and leaves the Turn running.
  const cases: readonly [string, Stop, string, boolean][] = [
    ["refused", async () => { throw new Error("Akuma aku/test/1 is not born"); }, "Keiyaku could not prove the stop: Akuma aku/test/1 is not born", false],
    ["held custody", async () => stopAttempt("hung", "aku/test/1"), "Keiyaku reported hung for aku/test/1", false],
    ["unprovable", async () => { throw new Error("Keiyaku Stop outcome is uncertain: signal timed out"); }, "Keiyaku could not prove the stop: Keiyaku Stop outcome is uncertain: signal timed out", true],
    ["undecided", async () => ({ kind: "uncertain", message: "Keiyaku could not prove the stop: the receipt was lost" }), "Keiyaku could not prove the stop: the receipt was lost", false],
  ];
  for (const [kind, stop, message, refreshes] of cases) {
    let reads = 0;
    const h = await harness(t, { window: async () => { reads++; return [turn(2)]; }, stop });
    await h.connection.send({ type: "session.interrupt", requestId: "stop", sessionId: "session" });
    assert.deepEqual(h.events.filter((e) => e.type === "request.completed" || e.type === "request.failed"), [{ type: "request.failed", requestId: "stop", error: { message } }], `${kind}: the transport's own words reach the host as the only answer`);
    assert.deepEqual(turns(h.events).map((e) => e.state), ["started"], `${kind}: an unproven stop never cancels the turn`);
    refreshes && assert.equal(reads, 2, `${kind}: a thrown failure still refreshes authoritative history`);
  }
});

test("overlapping Stops share one kill attempt and each request receives one receipt", async (t) => {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  let kills = 0;
  const h = await harness(t, { window: async () => [turn(2)], stop: async () => { kills++; await blocked; return stopAttempt("already-stopped", "aku/test/1"); } });
  const first = h.connection.send({ type: "session.interrupt", requestId: "stop-1", sessionId: "session" });
  const second = h.connection.send({ type: "session.interrupt", requestId: "stop-2", sessionId: "session" });
  assert.equal(kills, 1, "a Stop already in flight is reused");
  release();
  await Promise.all([first, second]);
  assert.equal(kills, 1);
  assert.deepEqual(h.events.filter((e) => e.type === "request.completed").map((e) => e.requestId), ["stop-1", "stop-2"]);
  assert.equal(turns(h.events).filter((e) => e.state === "canceled").length, 1, "one terminal event for one turn");
});

test("a natural outcome held by Tell correlation is not overwritten by concurrent Stop", async (t) => {
  let rows: Row[] = [turn(2)];
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const h = await harness(t, { window: async () => rows, stop: async () => stopAttempt("already-stopped", "aku/test/1"), tell: async () => { await blocked; return tellReceipt(); } });
  const submitting = h.connection.send(promptInput());
  try {
    rows = [turn(2), answer(4, 2)];
    await settle(h);
    await h.connection.send({ type: "session.interrupt", requestId: "stop", sessionId: "session" });
    assert.deepEqual(turns(h.events).map((e) => e.state), ["started"], "the natural outcome is still held, not canceled");
  } finally {
    release();
    await submitting;
  }
  assert.deepEqual(turns(h.events).map((e) => [e.turnId, e.state]), [["session:turn/2", "started"], ["session:turn/2", "completed"]]);
  assert.deepEqual(h.calls.map((call) => call.op), ["tell", "stop"]);
});

test("a proven Stop settles the turn it captured even after a newer Turn replaced it", async (t) => {
  let rows: Row[] = [turn(2)];
  const h = await harness(t, { window: async () => rows, stop: async () => { rows = [turn(2), turn(4)]; return stopAttempt("killed", "aku/test/1"); } });
  await h.connection.send({ type: "session.interrupt", requestId: "stop", sessionId: "session" });
  assert.deepEqual(turns(h.events).map((e) => [e.turnId, e.state]), [["session:turn/2", "started"], ["session:turn/4", "started"], ["session:turn/2", "canceled"]], "the captured turn settles once instead of being dropped");
  assert.equal(turns(h.events).filter((e) => e.turnId === "session:turn/4" && e.state === "canceled").length, 0, "a newer Turn is never closed by an older Stop");
  assert.equal(h.events.filter((e) => e.type === "request.completed").length, 1);
});

test("close during an in-flight Stop retires the owned stop before the session closes", async (t) => {
  let began!: () => void;
  const started = new Promise<void>((resolve) => { began = resolve; });
  let kills = 0, retired = false;
  const h = await harness(t, { window: async () => [turn(2)], stop: async (_world, _akuId, signal) => {
    kills++; began();
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    retired = true;
    throw new Error("Keiyaku Stop outcome is uncertain: observation closed");
  } });
  const stopping = h.connection.send({ type: "session.interrupt", requestId: "stop", sessionId: "session" });
  await started;
  await h.connection.send({ type: "session.close", requestId: "close", sessionId: "session" });
  await stopping;
  assert.deepEqual([kills, retired], [1, true], "the owned kill retired once before the session closed");
  assert.match(h.events.find((e) => e.type === "request.failed")?.error.message ?? "", /could not prove the stop/u);
  assert.ok(h.events.findIndex((e) => e.type === "request.failed") < h.events.findIndex((e) => e.type === "session.closed"), "the Stop answers before the session reports itself closed");
});

test("close during a pull releases the observation and never publishes its late window", async (t) => {
  let reads = 0, retired = false;
  const h = await harness(t, { window: async (_world, _akuId, signal) => {
    reads++;
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    retired = true;
    return [tell(1)];
  } }, false);
  const opening = h.open();
  await waitForCondition("open pull", () => reads > 0);
  await h.refresh();
  assert.equal(reads, 1, "a refresh during an open pull coalesces into the one observation");
  await h.connection.send({ type: "session.close", requestId: "close", sessionId: "session" });
  await opening;
  assert.equal(retired, true, "session close waits for the pull it released");
  assert.equal(reads, 1, "the coalesced refresh never opens a second observation after close");
  assert.deepEqual(items(h.events), [], "no released pull's window is published");
  assert.deepEqual(await h.refresh(), { woken: 0 });
  assert.deepEqual(h.events.map((e) => e.type), ["session.opened", "session.config", "session.closed", "request.completed"]);
});

test("capsule subscribers share one fresh read per canonical cwd and retire with demand", async t => {
  const cwd = temporaryDirectory(t, "paseo-counts-");
  const alias = join(cwd, "alias");
  await symlink(cwd, alias);
  const first = deferred();
  const reads: string[] = [];
  t.mock.timers.enable({ apis: ["setInterval"] });
  const hub = createCountsHub(async path => {
    reads.push(path);
    reads.length === 1 && await first.promise;
    return reads.length === 2 ? Promise.reject(new Error("counts unavailable")) : { present: true, contracts: 0, runningAkumas: reads.length, debts: 0 };
  });
  t.after(() => hub.close());
  const a: CountsEvent[] = [], b: CountsEvent[] = [], c: CountsEvent[] = [], d: CountsEvent[] = [];
  const listener = (events: CountsEvent[], signal = t.signal) => ({ signal, async push(value: CountsEvent) { events.push(kanshiCountsSubscription.event.parse(value)); } });
  const stop = new AbortController();
  const release = await hub.subscribe({ cwd }, listener(a));
  await waitForCondition("first canonical read", () => reads.length === 1);
  await hub.subscribe({ cwd: alias }, listener(b, stop.signal));
  t.mock.timers.tick(20_000);
  assert.deepEqual(reads, [await realpath(cwd)]);
  first.resolve();
  await tick();
  assert.deepEqual(a, [{ present: true, contracts: 0, runningAkumas: 1, debts: 0 }]);
  assert.deepEqual(b, a);
  const releaseC = await hub.subscribe({ cwd }, listener(c));
  await tick();
  assert.equal(reads.length, 1, "concurrent joiner reuses the active producer's latest observation");
  assert.deepEqual(c, a);
  releaseC();
  release();
  t.mock.timers.tick(40_000);
  await waitForCondition("next canonical workspace observation", () => b.length === 2);
  assert.equal(a.length, 1);
  assert.deepEqual(b.at(-1), { error: "counts unavailable" });
  const releaseD = await hub.subscribe({ cwd }, listener(d));
  await tick();
  assert.equal(reads.length, 2, "concurrent joiner after failure receives the live failure without resurrecting success");
  assert.deepEqual(d, [b.at(-1)]);
  releaseD();
  stop.abort();
  t.mock.timers.tick(60_000);
  assert.equal(reads.length, 2);
  await hub.subscribe({ cwd }, listener(a));
  await waitForCondition("fresh read after resubscription", () => a.length === 2);
  assert.deepEqual(a.at(-1), { present: true, contracts: 0, runningAkumas: 3, debts: 0 });
  hub.close();
  t.mock.timers.tick(60_000);
  assert.equal(reads.length, 3);
});

test("registered plugin seam creates one canonical mirror and reuses its snapshot", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "paseo-seam-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const world = await realpath(root), alias = join(root, "alias");
  await symlink(root, alias);
  const akuId = "aku/test/1234abcd";
  const wire: Parameters<DaemonClient["createAgent"]>[0][] = [];
  let created: PaseoAgent | undefined;
  const parent = { id: "parent", cwd: root, archivedAt: null, persistence: { provider: "codex", sessionId: "native-codex", nativeHandle: "native-codex" } };
  const stream = directorySubscriptions(async () => ({ requestId: "subscription", entries: [], pageInfo: { hasMore: true, nextCursor: "partial", prevCursor: null } }));
  const paseo = createPaseoApi({
    observeAgents: stream.observeAgents,
    getProvidersSnapshot: stream.getProvidersSnapshot,
    async fetchAgents() { return { requestId: "list", entries: [{ agent: parent, project: null }], pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } }; },
    async fetchAgent(request: Record<"agentId", string>) { const agent = request.agentId === "parent" ? parent : created?.id === request.agentId ? created : undefined; return agent ? { agent, project: null } : null; },
    getLastServerInfoMessage() { return { serverId: "test-server" }; },
    refreshAgent() { throw new Error("reload must not run"); },
    async createAgent(options: Parameters<DaemonClient["createAgent"]>[0]) {
      wire.push(options);
      created ??= { id: "child", cwd: root, provider: "keiyaku", status: "initializing", archivedAt: null, updatedAt: at, persistence: { provider: "keiyaku", sessionId: "opaque-child", metadata: { pluginProviderPersistence: { version: 1, data: { world, akuId } } } } } as unknown as PaseoAgent;
      return created;
    },
  } as unknown as DaemonClient);
  t.after(() => paseo.dispose());
  const create = t.mock.method(paseo.agents, "create");
  const before = t.mock.fn<PluginServerContext["before"]>(() => () => {});
  const handlers = new Map<string, (input: unknown) => unknown>();
  let providerId = "";
  const cleanup = contribute({
    registerProvider(provider: Parameters<PluginServerContext["registerProvider"]>[0]) { providerId = provider.id; },
    handle(contract: Parameters<PluginServerContext["handle"]>[0], handler: Parameters<PluginServerContext["handle"]>[1]) { handlers.set(contract.name, (input) => (handler as (arg: unknown, ctx: Record<"paseo", typeof paseo>) => unknown)(contract.input.parse(input), { paseo })); },
    before, addHook() { return () => {}; }, on() { return () => {}; },
  } as unknown as PluginServerContext);
  t.after(async () => { await cleanup(); });
  assert.deepEqual([providerId, [...handlers.keys()], before.mock.calls.map((call) => call.arguments[0])], ["keiyaku", ["refresh", "attach", "keiyaku.kanshi.counts", "keiyaku.kanshi.board", "keiyaku.kanshi.counts.watch"], ["agent.create", "agent.session_open"]]);
  const caller = { kind: "external", integration: "codex", id: "native-codex" } as const;
  assert.deepEqual(await handlers.get("attach")!({ world: alias, akuId, caller }), { attached: true });
  assert.deepEqual(create.mock.calls[0]?.arguments[0], { parent: "parent", cwd: root, config: { provider: "keiyaku/mirror", options: { world, akuId } }, idempotencyKey: `keiyaku:${world}:${akuId}` });
  assert.deepEqual(wire, [{ config: { provider: "keiyaku", model: "mirror", cwd: root, providerOptions: { world, akuId } }, callerAgentId: "parent", idempotencyKey: `keiyaku:${world}:${akuId}`, labels: {} }]);
  assert.deepEqual(await handlers.get("attach")!({ world: alias, akuId, caller }), { attached: true });
  assert.equal(wire.length, 1, "the warm repeat does not resubmit create");
});

test("the post-admission hook sets the initial mirror title without requiring a model read", async t => {
  const before = t.mock.fn<PluginServerContext["before"]>(() => () => {});
  const create = before<"agent.create">;
  type Hook = Parameters<typeof create>[1];
  const world = await realpath(temporaryDirectory(t, "paseo-initial-title-"));
  const akuId = "aku/test/1234abcd";
  const request = { config: { provider: "keiyaku", cwd: world, model: "mirror", providerOptions: { world, akuId } },
    workspaceId: null, metadata: {} };
  const context = { signal: t.signal } as Parameters<Hook>[1];
  t.mock.method(console, "warn", () => {});
  let aliasesAvailable = true;
  registerModelCorrection({ before }, async () => { throw new Error("status unavailable"); }, async (root, ids) => {
    if (!aliasesAvailable) throw new Error("aliases unavailable");
    assert.deepEqual([root, ids], [world, [akuId]]);
    return [{ alias: "@reviewer", akumaId: akuId }];
  });
  const hook = before.mock.calls[0]!.arguments[1] as Hook;
  assert.equal((await hook({ request }, context))?.config.title, `@reviewer (${akuId})`);
  aliasesAvailable = false;
  assert.equal((await hook({ request }, context))?.config.title, akuId);
  const explicit = { ...request, config: { ...request.config, title: "caller title" } };
  assert.equal((await hook({ request: explicit }, context))?.config.title, "caller title");
});

const promptInput = (id = "client-1", text = "change direction", delivery: "steer" | "auto" = "steer"): Extract<ProviderInput, Record<"type", "session.prompt">> => ({ type: "session.prompt", sessionId: "session", prompt: { clientMessageId: id, delivery, clearPendingPermissions: true, input: { type: "message", content: [{ type: "text", text }] } } });
const tellReceipt = (tellId = "new-tell"): TellAdmission => ({ kind: "told", akumaId: akumaId({ akumaName: "test", suffix: "00000001" }), tellId });
const png = { type: "image", mimeType: "image/png", data: "AQID" } as const;

test("image-only live steering correlates the optimistic message before racing history and never interrupts", async (t) => {
  let rows: Row[] = [turn(1)];
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const receipt = tellReceipt();
  const h = await harness(t, { window: async () => rows,
    tell: async (_world, _akuId, signal) => {
      await Promise.race([blocked, new Promise<never>((_resolve, reject) => { signal.addEventListener("abort", () => reject(signal.reason), { once: true }); })]);
      return receipt;
    } });
  const prompt = promptInput();
  prompt.prompt.input = { type: "message", content: [{ type: "text", text: " " }, png] };
  const submission = h.connection.send(prompt);
  rows = [turn(1), { kind: "tell", sequence: 3, at, tellId: receipt.tellId, text: "", state: "pending", deliveries: [] }, answer(4, 1)];
  await settle(h);
  assert.equal(items(h.events).length, 0, "a racing snapshot waits for exact Tell identity");
  release();
  await submission;
  assert.deepEqual(h.calls, [{ op: "tell", world: await realpath(h.root), akuId: "aku/test/1",
    text: "", images: [{ mimeType: png.mimeType, data: png.data }] }]);
  assert.deepEqual(promptResults(h.events).map(({ result, clientMessageId }) => ({ result, clientMessageId })), [
    { result: { type: "steer", turnId: "session:turn/1" }, clientMessageId: "client-1" },
  ]);
  assert.deepEqual(items(h.events).filter((event) => event.item.type === "user_message").map((event) => event.item), [{ type: "user_message", id: "keiyaku:tell/new-tell", text: "", clientMessageId: "client-1" }]);
  assert.deepEqual(turns(h.events).map((event) => event.state), ["started", "completed"]);
  assert.ok(h.events.findIndex((event) => event.type === "session.prompt_result") < h.events.findIndex((event) => event.type === "session.turn" && event.state === "completed"));
  await settle(h);
  assert.equal(items(h.events).filter((event) => event.item.type === "user_message").length, 1);
  await h.connection.send({ type: "session.close", requestId: "close", sessionId: "session" });
  h.events.length = 0;
  await h.open();
  assert.equal(h.calls.length, 1, "reopen only reads, never resends");
  assert.deepEqual(items(h.events).filter((event) => event.item.type === "user_message").map((event) => event.item), [
    { type: "user_message", id: "keiyaku:tell/new-tell", text: "" },
  ]);
});

test("auto prompt acknowledgments follow exact Tell delivery without inventing lifecycle", async (t) => {
  let receipt = tellReceipt();
  let rows: Row[] = [];
  const h = await harness(t, { window: async () => rows, tell: async () => receipt });
  t.mock.method(console, "warn", () => {});
  await h.connection.send(promptInput("pending", "work", "auto"));
  receipt = { kind: "failed", akumaId: receipt.akumaId, tellId: "failed-wake", errors: ["wake failed: frozen directory is missing"] };
  await h.connection.send(promptInput("failed", "work", "auto"));
  assert.deepEqual(promptResults(h.events).map((e) => e.result), [{ type: "completed" }, { type: "completed" }]);
  assert.deepEqual(notices(h.events), []);
  assert.equal(turns(h.events).length, 0, "admission does not start or finish an Akuma Turn");
  const delivered = (sequence: number, tellId: string, turnSequence: number): Row => ({ kind: "tell", sequence, at, tellId, text: "work", state: "told", deliveries: [{ route: "launch", turnSequence, deliveredAt: at }] });
  receipt = tellReceipt("launch-tell");
  rows = [turn(303), delivered(438, receipt.tellId, 439), turn(439), delivered(440, "other-tell", 441), turn(441)];
  await h.connection.send(promptInput("launch", "work", "auto"));
  assert.deepEqual(promptResults(h.events).at(-1)?.result, { type: "turn", turnId: "session:turn/439" }, "another Tell's newer Turn is not this submission's execution");
  receipt = tellReceipt("fast-tell");
  rows = [...rows, delivered(442, receipt.tellId, 443), turn(443), answer(446, 443)];
  await h.connection.send(promptInput("fast", "work", "auto"));
  assert.deepEqual(promptResults(h.events).at(-1)?.result, { type: "completed" }, "a terminal delivery cannot leave the host waiting for another completion");
  assert.deepEqual(turns(h.events).slice(-2).map((event) => [event.turnId, event.state]), [["session:turn/443", "started"], ["session:turn/443", "completed"]]);
});

test("text and attachments enter Tell in order without reading uploaded files", async (t) => {
  let nextTell = 0;
  const h = await harness(t, { tell: async () => tellReceipt(`tell/${++nextTell}`) });
  const uploaded = { type: "uploaded_file", id: "upload", fileName: "notes.txt", mimeType: "text/plain",
    size: 42, path: join(h.root, "not-on-disk.txt") } as const;
  const jpeg = { type: "image", mimeType: "image/jpeg", data: "BAUG" } as const;
  const webp = { type: "image", mimeType: "image/webp", data: "BwgJ" } as const;
  const captioned = promptInput("captioned", "", "auto");
  captioned.prompt.input = { type: "message", content: [png, { type: "text", text: "Caption" }] };
  const mixed = promptInput("mixed", "", "auto");
  mixed.prompt.input = { type: "message", content: [
    { type: "text", mimeType: "text/plain", text: "Quoted context" }, jpeg,
    { type: "review", mimeType: "application/paseo-review", mode: "base", cwd: h.root, baseRef: "main", comments: [] }, webp,
    { type: "github_issue", mimeType: "application/github-issue", number: 7, title: "Follow-up", url: "https://example.test/issues/7" },
  ] };
  const fileOnly = promptInput("file-only", "", "auto");
  fileOnly.prompt.input = { type: "message", content: [{ type: "text", text: " " }, uploaded] };
  const prompts = [captioned, mixed, fileOnly];
  for (const prompt of prompts) await h.connection.send(prompt);
  const texts = [
    "Caption",
    ["Quoted context", `Paseo review attachment (base)\nCWD: ${h.root}\nBase: main`,
      "GitHub Issue #7: Follow-up\nhttps://example.test/issues/7"].join("\n\n"),
    `Uploaded file: notes.txt\nPath: ${uploaded.path}\nMIME: text/plain\nSize: 42 bytes`,
  ];
  assert.deepEqual(h.calls.map(({ text, images }) => [text, images]), [
    [texts[0], [{ data: png.data, mimeType: png.mimeType }]],
    [texts[1], [{ data: jpeg.data, mimeType: jpeg.mimeType }, { data: webp.data, mimeType: webp.mimeType }]],
    [texts[2], undefined],
  ]);
  assert.deepEqual(items(h.events).map(({ item }) => item), prompts.map(({ prompt }, i) => ({
    type: "user_message", id: `keiyaku:tell/tell/${i + 1}`, text: texts[i], clientMessageId: prompt.clientMessageId,
  })));
  assert.deepEqual(promptResults(h.events).map(({ clientMessageId, result }) => [clientMessageId, result.type]),
    prompts.map(({ prompt }) => [prompt.clientMessageId, "completed"]));
});

test("unsupported input refuses before Tell admission and ambiguous failure never retries", async (t) => {
  let calls = 0;
  const h = await harness(t, { window: async () => [], tell: async () => { calls++; throw new Error("connection lost after write"); } });
  const base = promptInput();
  for (const [override, diagnostic] of [
    [{ outputSchema: { type: "object" } }, /output schemas/u],
    [{ input: { type: "command", name: "foo", arguments: "" } }, /commands/u],
    [{ input: { type: "message", content: [{ type: "text", text: "still invalid" }, { ...png, mimeType: "image/svg+xml" }] } }, /unsupported image attachment MIME type/iu],
    [{ input: { type: "message", content: [{ ...png, data: "" }] } }, /nonempty data/u],
    [{ input: { type: "message", content: [{ type: "text", text: " " }] } }, /nonblank/u],
  ] satisfies [Partial<typeof base.prompt>, RegExp][]) {
    await assert.rejects(h.connection.send({ ...base, prompt: { ...base.prompt, ...override } }), diagnostic);
    const result = promptResults(h.events).at(-1)?.result;
    assert.ok(result?.type === "failed");
    assert.match(result.error.message, diagnostic);
  }
  assert.equal(calls, 0);
  assert.equal(promptResults(h.events).length, 5);
  await assert.rejects(h.connection.send(promptInput("client-1", "change direction", "auto")), /may already be recorded/u);
  assert.equal(calls, 1);
  assert.equal(promptResults(h.events).length, 6, "exactly one receipt per request");
  const failed = promptResults(h.events).at(-1)?.result;
  assert.equal(failed?.type, "failed");
  if (failed?.type === "failed") assert.match(failed.error.message, /connection lost after write.*may already be recorded.*not retried/u);
  assert.deepEqual(items(h.events), []);
  assert.deepEqual(turns(h.events), []);
});

test("close retires an owned Tell without kill, automatic retry, or late history publication", async (t) => {
  let tells = 0;
  const h = await harness(t, { window: async () => [], tell: async (_world, _akuId, signal) => {
    tells++;
    await new Promise<void>((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("Tell outcome uncertain after observation closed")), { once: true }));
    throw new Error("unreachable");
  } });
  const submitting = assert.rejects(h.connection.send(promptInput("client-1", "change direction", "auto")), /outcome uncertain/u);
  await h.connection.send({ type: "session.close", requestId: "close", sessionId: "session" });
  await submitting;
  assert.equal(tells, 1, "one Tell, never retried");
  assert.equal(promptResults(h.events).length, 1);
  assert.equal(promptResults(h.events)[0]?.result.type, "failed");
  assert.deepEqual(items(h.events), []);
  assert.deepEqual(h.events.slice(-2).map((event) => event.type), ["session.closed", "request.completed"]);
});

test("a fresh opening keeps only the registered session's replay, even without directory observation", async t => {
  const warning = t.mock.method(console, "warn", () => {});
  const handoff = createRegistrationHandoff();
  t.after(() => handoff.close());
  const context = { signal: new AbortController().signal, paseo: {
    agents: { list: async () => { throw new Error("directory unavailable"); } },
  } as unknown as PluginHookContext["paseo"] };
  const arm = () => handoff.beforeOpen({ agentId: "agent", provider: "keiyaku", reason: "create" } as PluginSessionOpenRequest, context);
  let rows: Row[] = [tell(1), turn(2)];
  let gate: Promise<void> | undefined;
  const h = await harness(t, { window: async () => { await gate; return rows; } }, false, handoff);
  const open = (sessionId: string) => h.open({ sessionId, history: "skip", config: { ...h.config, env: { PASEO_AGENT_ID: "agent" } } });
  await arm();
  await open("old");
  assert.ok(h.events.some(event => event.type === "session.ready"));
  assert.deepEqual(items(h.events), []);
  const unblocked = deferred();
  gate = unblocked.promise;
  const retiring = handoff.created("agent");
  await handoff.closed("agent");
  unblocked.resolve();
  await retiring;
  await h.connection.send({ type: "session.close", requestId: "close", sessionId: "old" });
  await handoff.created("agent");
  assert.deepEqual(items(h.events), [], "closing disarms the in-flight pull and any late creation hook");
  await arm();
  await open("current");
  rows = [answer(3, 2)];
  await Promise.all([handoff.created("agent"), handoff.created("agent")]);
  assert.deepEqual(items(h.events).map(event => [event.sessionId, event.item.type]),
    [["current", "user_message"], ["current", "assistant_message"]]);
  assert.deepEqual(turns(h.events), [], "opening replay does not announce a settled Turn as running");
  assert.equal(warning.mock.callCount(), 2, "both unavailable directory observations were diagnosed");
});

test("the live observation publishes intermediate activity, keeps its display through a failure, and reopens only explicitly", async (t) => {
  const warnings = t.mock.method(console, "warn", () => {});
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let rows: Row[] = [turn(2)];
  let reads = 0;
  const h = await harness(t, { window: async () => { reads++; return rows; } });
  const advance = async (ms: number) => { t.mock.timers.tick(ms); await tick(); };
  await advance(60_000);
  assert.equal(reads, 1, "an idle session never reads on a timer");
  rows = [...rows, { kind: "tool", sequence: 3, turnSequence: 2, toolId: "running", at, name: "bash", call: { kind: "run", command: "work" }, phase: "started" }, { kind: "said", sequence: 4, turnSequence: 2, at, text: "still working" }];
  h.push(rows);
  await tick();
  assert.deepEqual(items(h.events).map((event) => event.item.type), ["tool_call", "assistant_message"], "intermediate output arrives before any outcome signal");
  assert.deepEqual(turns(h.events).map((event) => event.state), ["started"], "mid-turn changes never restart the Turn");
  const before = reads;
  h.fail(new Error("temporarily\r\nunreadable\u001b[31m"));
  await tick();
  assert.deepEqual(warnings.mock.calls.map(call => call.arguments),
    [["Keiyaku mirror stream unavailable for aku/test/1: temporarily unreadable"]]);
  assert.match(notices(h.events).at(-1) ?? "", /read surface unavailable/u);
  assert.deepEqual(turns(h.events).map((event) => event.state), ["started"], "a failed frame preserves observed execution");
  await advance(31 * 60_000);
  assert.equal(reads, before, "a failed observation is never retried on a timer");
  rows = [...rows, { kind: "outcome", sequence: 5, turnSequence: 2, at, outcome: { kind: "answered", answer: "still working" } }];
  await settle(h);
  assert.equal(reads, before + 1, "an explicit refresh opens exactly one observation");
  assert.deepEqual(turns(h.events).map((event) => event.state), ["started", "completed"]);
  await advance(60_000);
  assert.equal(reads, before + 1, "an observed terminal ends no observation the caller still holds");
  rows = [...rows, turn(6)];
  await settle(h);
  assert.equal(reads, before + 2, "a real new Turn is observed by the same explicit refresh");
  assert.equal(turns(h.events).filter((event) => event.state === "started").length, 2, "only real Turn identities start");
  await h.connection.send({ type: "session.close", requestId: "close", sessionId: "session" });
  assert.equal(warnings.mock.callCount(), 1, "cancelling an owned pull does not log a failure");
});

test("scrolled-out active Turns seed from status, reannounce on sync, reopen fresh and steer the latest", async (t) => {
  let rows: Row[] = [turn(1)], active = 1;
  const h = await harness(t, {
    window: async () => page(rows, { hasEarlier: rows[0]?.kind !== "turn" }),
    status: async () => ({ activeTurnSequence: active }),
    tell: async () => tellReceipt(),
  }, false);
  await h.open({ history: "skip" });
  h.push([turn(1), answer(2, 1)]);
  await tick();
  rows = [{ kind: "said", sequence: 90, turnSequence: 3, at, text: "working on the next Turn" }];
  h.push(page(rows, { hasEarlier: true }));
  await tick();
  assert.deepEqual(turns(h.events).map((event) => [event.turnId, event.state]), [["session:turn/1", "started"], ["session:turn/1", "completed"], ["session:turn/3", "started"]]);
  await h.connection.send(promptInput());
  assert.deepEqual(promptResults(h.events).at(-1)?.result, { type: "steer", turnId: "session:turn/3" });
  await h.connection.send({ type: "session.close", requestId: "close", sessionId: "session" });
  h.events.length = 0;
  rows = [];
  active = 11085;
  await h.open({ sessionId: "session-a" });
  assert.deepEqual(turns(h.events).map((event) => [event.turnId, event.state]), [["session-a:turn/11085", "started"]], "status seeds the active Turn whose start scrolled out of the window");
  rows = [{ kind: "tool", sequence: 38471, turnSequence: 11085, toolId: "run-1", at, name: "bash", call: { kind: "run", command: "work" }, phase: "started" }];
  await h.connection.send({ type: "session.close", requestId: "close", sessionId: "session-a" });
  h.events.length = 0;
  await h.open({ sessionId: "session-b" });
  await h.sync();
  rows = [...rows, answer(38472, 11085)];
  h.push(rows);
  await tick();
  assert.deepEqual(turns(h.events).map((event) => [event.turnId, event.state]), [["session-b:turn/11085", "started"], ["session-b:turn/11085", "started"], ["session-b:turn/11085", "completed"]]);
});
