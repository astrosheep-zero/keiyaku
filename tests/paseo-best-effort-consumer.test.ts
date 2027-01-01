import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import test, { type TestContext } from "node:test";
import pino from "pino";
import type { AgentTimelineItem, PaseoDaemon } from "@getpaseo/server";
import type { PaseoAgent } from "@getpaseo/client";
import type { PluginHookContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import type { ProviderEvent, ProviderRegistration } from "@getpaseo/plugin/server/provider";
import { directorySubscriptions } from "./support/paseo-directory.js";
import { createProvider } from "../plugins/paseo/plugin/server/provider.js";
import { createRegistrationHandoff, registerRegistrationHooks } from "../plugins/paseo/plugin/server/handoff.js";
import { projectFact } from "../src/akuma/projection.js";
import { akumaId } from "../src/akuma/identity.js";
import { activityFact, turnEndFact } from "./support/akuma-fixtures.js";
import { deferred, expectBodySettles, waitForCondition } from "./support/process.js";
import type { TimelineFact } from "../src/akuma/heart/index.js";
import { historySchema, type History, type Row } from "../plugins/paseo/plugin/server/keiyaku.js";
import type { Tell, TellAdmission } from "../plugins/paseo/plugin/server/message.js";
import { stopAttempt, type Stop } from "../plugins/paseo/plugin/server/stop.js";
import type { AkumaTransport } from "../plugins/paseo/plugin/server/transport.js";
const serverDirectory = dirname(createRequire(import.meta.url).resolve("@getpaseo/server"));
const { PluginAgentClientRegistry } = await import(pathToFileURL(join(serverDirectory, "agent/plugin-provider.js")).href);
const { AgentManager } = await import(pathToFileURL(join(serverDirectory, "agent/agent-manager.js")).href);
const { AgentStorage } = await import(pathToFileURL(join(serverDirectory, "agent/agent-storage.js")).href);
const { createIdleRuntimeCleanup } = await import(pathToFileURL(join(serverDirectory, "agent/idle-runtime-cleanup/index.js")).href);
const { PluginHookHandlers } = await import(pathToFileURL(join(serverDirectory, "plugins/lifecycle/index.js")).href);
const { startAgentRun } = await import(pathToFileURL(join(serverDirectory, "agent/agent-prompt.js")).href);
const { projectTimelineRows } = await import(pathToFileURL(join(serverDirectory, "agent/timeline-projection.js")).href);
type AgentManager = PaseoDaemon["agentManager"];
type AgentSession = NonNullable<NonNullable<ReturnType<AgentManager["getAgent"]>>["session"]>;
type AgentStreamEvent = Parameters<Parameters<AgentSession["subscribe"]>[0]>[0];

const logger = pino({ level: "silent" });
const at = "2026-10-15T00:00:00.000Z";
const AKUMA_ID = akumaId({ akumaName: "test", suffix: "be57eff0" });
const turn = (n: number): Row => ({ kind: "turn", sequence: n, bodySequence: n, at });
const answer = (n: number, sequence: number, text = "done"): Row =>
  ({ kind: "outcome", sequence, turnSequence: n, at, outcome: { kind: "answered", answer: text } });
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const deliveredTell = (sequence: number, turnSequence: number, tellId: string, text: string): Row => ({ kind: "tell",
  sequence, at, tellId, text, state: "told", deliveries: [{ route: "launch", turnSequence, deliveredAt: at }] });
function receipt(id: string, failed = false): TellAdmission {
  const subject = { akumaId: AKUMA_ID, tellId: id };
  return failed ? { kind: "failed", ...subject, errors: ["wake failed: test wake failed"] }
    : { kind: "told", ...subject };
}
/** One bridge mutation as the typed transport sees it; there is no command line left to record. */
type BridgeCall = Readonly<Record<"op" | "world" | "akuId" | "text", string>>;
type MockTransport = Readonly<{
  tell?: Tell;
  stop?: Stop;
  duringRegistration?: Row[];
}>;
type DirectoryListOptions = { filter?: unknown; signal?: AbortSignal };
async function harness(t: TestContext, mock: MockTransport = {}, initialRows: Row[] = []) {
  const root = await mkdtemp(join(tmpdir(), "paseo-best-effort-consumer-"));
  let rows: Row[] = initialRows;
  const calls: BridgeCall[] = [];
  const providerEvents: ProviderEvent[] = [];
  let feed: ReadableStreamDefaultController<History> | undefined;
  const queued: History[] = [];
  const handoff = createRegistrationHandoff();
  const bridge = createProvider({
    stream: (_world, _akuId, signal) => new ReadableStream<History>({
      start(controller) {
        feed = controller;
        controller.enqueue(page(rows));
        for (const frame of queued.splice(0)) controller.enqueue(frame);
        signal.addEventListener("abort", () => {
          if (feed === controller) feed = undefined;
          controller.close();
        }, { once: true });
      },
      cancel() { feed = undefined; },
    }),
    tell: async (world, akuId, signal, text) => {
      calls.push({ op: "tell", world, akuId, text });
      if (mock.tell === undefined) throw new Error("unexpected Tell");
      return await mock.tell(world, akuId, signal, text);
    },
    stop: async (world, akuId, signal) => {
      calls.push({ op: "stop", world, akuId, text: "" });
      if (mock.stop === undefined) throw new Error("unexpected Stop");
      return await mock.stop(world, akuId, signal);
    },
    status: async () => ({}),
    close: async () => {},
  } satisfies AkumaTransport, handoff);
  const registry = new PluginAgentClientRegistry(logger);
  registry.replace([{ ...bridge.provider, async connect(request) {
    const connection = await bridge.provider.connect(request);
    return { ...connection, onEvent: (listener: (event: ProviderEvent) => void) =>
      connection.onEvent(event => { providerEvents.push(event); listener(event); }) };
  } } satisfies ProviderRegistration]);
  let directoryOpens = 0;
  const hooks = new PluginHookHandlers(() => {});
  const directory = directorySubscriptions(async () => ({ requestId: "directory", entries: [],
    pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } }));
  const paseo = {
    agents: {
      async list(options: DirectoryListOptions) {
        directoryOpens++;
        assert.deepEqual(options.filter, { includeArchived: true, includeBackground: true });
        const subscription = directory.observeAgents({ signal: options.signal } as Parameters<typeof directory.observeAgents>[0]);
        return { ...(await subscription.ready), subscription };
      },
    },
  } as unknown as PluginHookContext["paseo"];
  const removeHandoff = registerRegistrationHooks(hooks, handoff);
  const invoke = (name: string, input: unknown) => hooks.invoke("keiyaku-paseo", name, input, paseo);
  const pluginLifecycle = {
    before: (name: string, request: unknown) => invoke(name, request),
    emit: (name: string, event: unknown) => { void invoke(name, event); },
  };
  const pluginSessions = {
    async openSession(request: unknown) {
      const result = await invoke("agent.open.before", request) as Record<string, unknown>;
      return { ...result, mcpServerOwners: new Map() };
    },
    refreshSession: async () => ({ stale: false }), sessionTools: () => [],
    sessionLaunched() {}, sessionLaunchFailed() {}, closeSession() {},
  };
  const storage = new AgentStorage(join(root, "agents"), logger);
  await storage.initialize();
  if (mock.duringRegistration) {
    const next = mock.duringRegistration;
    const applySnapshot = storage.applySnapshot.bind(storage);
    let delivered = false;
    t.mock.method(storage, "applySnapshot", async (...args: Parameters<typeof storage.applySnapshot>) => {
      if (!delivered) {
        delivered = true;
        assert.ok(providerEvents.some(event => event.type === "session.ready"));
        rows = next;
        assert.ok(feed);
        feed.enqueue(page(next));
        await tick();
        assert.deepEqual(providerEvents.filter(event => event.type === "timeline.item"), [],
          "opening and intervening rows stay held while the host installs its subscriber");
      }
      return applySnapshot(...args);
    });
  }
  const manager = new AgentManager({ logger, clients: registry.clients(), providerDefinitions: { keiyaku: { enabled: true } },
    registry: storage, pluginLifecycle, pluginSessions }) as AgentManager;
  manager.subscribe(event => {
    if (event.type !== "agent_state") return;
    const { id, provider, lifecycle } = event.agent;
    // The creation-race case must exercise create.after without the directory
    // readiness hint. Resume still uses the ordinary directory handoff.
    if (mock.duringRegistration && providerEvents.filter(event => event.type === "session.opened").length === 1) return;
    directory.update({ kind: "upsert", agent: { id, provider, status: lifecycle, archivedAt: null } as PaseoAgent });
  }, { replayState: false });
  const agent = await manager.createAgent({ provider: "keiyaku", cwd: root, providerOptions: { world: root, akuId: AKUMA_ID } }, undefined, { workspaceId: undefined });
  const events: AgentStreamEvent[] = [];
  agent.session!.subscribe((event) => events.push(event));
  const drain = async () => {
    await tick();
    await manager.flush();
  };
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    manager.prepareForShutdown();
    await manager.closeAgent(agent.id);
    await handoff.close();
    removeHandoff();
    await registry.shutdown();
    await manager.flushForShutdown();
    await storage.flush();
    await rm(root, { recursive: true, force: true });
  })();
  t.after(close);
  return { agent, manager, storage, calls, events, providerEvents, root, drain, handoff, hookPaseo: paseo,
    setRows(value: Row[]) { rows = value; },
    waitForLifecycle(status: string) {
      return waitForCondition(`agent lifecycle ${status}`, () => manager.getAgent(agent.id)?.lifecycle === status, { budgetMs: 3_000 });
    },
    getDirectoryOpens() { return directoryOpens; },
    getDirectoryListeners() { return directory.listeners(); },
    getDirectoryReleases() { return directory.releases(); },
    push(value: Row[]) {
      if (feed) feed.enqueue(page(value));
      else queued.push(page(value));
    },
    async refresh() {
      await bridge.refresh({ world: root, akuId: AKUMA_ID });
      await drain();
    },
    close,
    send(text: string, id: string) { return startAgentRun(manager, agent.id, text, logger, { activeTurnBehavior: "steer", replaceRunning: true, clearPendingPermissions: true, runOptions: { clientMessageId: id } }); },
  };
}
const page = (rows: Row[]): History => ({ rows, omitted: 0, hasEarlier: false, hasLater: false, historyLost: false,
  lowestRetained: rows[0]?.sequence ?? null, highest: Math.max(0, ...rows.map((row) => row.sequence)) });

const sessionTurn = (h: Record<"providerEvents", readonly ProviderEvent[]>, sequence: number): string => {
  const opened = h.providerEvents.findLast((event) => event.type === "session.opened");
  assert.ok(opened && opened.type === "session.opened", "mirror session must have opened");
  return `${opened.sessionId}:turn/${sequence}`;
};

test("bad records keep observation incomplete until a genuine outcome", async (t) => {
  const h = await harness(t);
  const rows = historySchema.shape.rows.parse([turn(2),
    { kind: "future", sequence: 3, at, payload: "secret" },
    { kind: "outcome", sequence: 4, turnSequence: 2, at, outcome: { kind: "answered", answer: 7 } }]);
  h.push(rows); await h.drain();
  assert.equal(h.manager.getAgent(h.agent.id)!.activeTurnId, sessionTurn(h, 2));
  const notices = () => h.events.filter((event) => event.type === "timeline" && event.item.type === "notification"
    && event.item.message.startsWith("Observation incomplete:"));
  assert.equal(notices().length, 2);
  assert.ok(!JSON.stringify(notices()).includes("secret"));
  h.push(rows); await h.drain();
  assert.equal(notices().length, 2);
  h.push([...rows, answer(2, 5)]);
  await h.drain();
  assert.equal(h.manager.getAgent(h.agent.id)!.lifecycle, "idle");
  assert.ok(h.events.some((event) => event.type === "turn_completed" && event.turnId === sessionTurn(h, 2)));
});

test("installed AgentManager recovers missed registration, survives idle GC, and follows a later Turn", async t => {
  const snapshot = [
    { kind: "tell" as const, sequence: 10, at, tellId: "old", text: "old input", state: "told" as const, deliveries: [] },
    turn(11), answer(11, 12, "old answer"), turn(13),
  ];
  const h = await harness(t, {}, snapshot);
  await h.waitForLifecycle("running");
  await h.drain();
  assert.equal(h.manager.getAgent(h.agent.id)!.activeTurnId, sessionTurn(h, 13));
  const starts = h.providerEvents.filter(event => event.type === "session.turn" && event.turnId === sessionTurn(h, 13) && event.state === "started");
  assert.equal(starts.length, 1, "fresh registration announces the still-open Turn once to the subscribed host");
  const timelineItems = h.providerEvents.filter(event => event.type === "timeline.item");
  assert.equal(new Set(timelineItems.map(event => event.type === "timeline.item" ? event.item.id : "")).size, timelineItems.length,
    "a fresh post-registration observation never duplicates a timeline identity");
  assert.deepEqual(h.calls, [], "registration handoff does not tell or stop the Akuma");
  assert.equal(await h.manager.getAgent(h.agent.id)!.session!.canStopRuntime?.(), false,
    "the real PluginAgentSession refuses runtime collection while the mirror is open");
  const settled = [...snapshot, answer(13, 14)];
  h.setRows(settled);
  h.push(settled);
  await h.drain();
  await h.waitForLifecycle("idle");
  assert.equal(h.getDirectoryOpens(), 1);
  const session = h.manager.getAgent(h.agent.id)!.session;
  const candidates = h.manager.getRuntimeCleanupCandidates();
  assert.equal(candidates.length, 1, "a persisted mirror must actually enter the host's cleanup candidate set");
  assert.equal(candidates[0]!.isEligible(), true, "baseline eligibility must not hide a missing provider veto");
  const probesBefore = h.providerEvents.filter(event => event.type === "session.can_stop_runtime").length;
  const cleanup = createIdleRuntimeCleanup({ enabled: true, runtimes: () => h.manager.getRuntimeCleanupCandidates(),
    now: () => Date.now() + 2 * 60 * 60 * 1000, schedule: () => () => {}, logger });
  const result = await cleanup.sweep();
  assert.equal(h.providerEvents.filter(event => event.type === "session.can_stop_runtime").length, probesBefore + 1,
    "the real collector must reach the provider's safety reply");
  assert.deepEqual([result.failures, result.collected], [[], []]);
  assert.equal(h.manager.getAgent(h.agent.id)!.session, session, "the installed provider veto retains the idle runtime");
  await cleanup.close();
  await h.manager.reloadAgentSession(h.agent.id);
  await h.drain();
  assert.notEqual(h.manager.getAgent(h.agent.id)!.session, session, "explicit reload replaces the retained session");
  assert.equal(h.getDirectoryOpens(), 2, "refresh arms a new registration observation before session open");
  assert.equal(h.manager.getAgent(h.agent.id)!.lifecycle, "idle");
  const storage = h.storage;
  const applySnapshot = storage.applySnapshot.bind(storage);
  const entered = deferred(), gate = deferred();
  let snapshotFinished = false;
  t.mock.method(storage, "applySnapshot", async (...args: Parameters<typeof storage.applySnapshot>) => {
    entered.resolve();
    await gate.promise;
    const result = await applySnapshot(...args);
    snapshotFinished = true;
    return result;
  });
  let closed = false;
  let closing: Promise<void> | undefined;
  try {
    h.push([turn(15)]);
    await h.waitForLifecycle("running");
    await expectBodySettles(entered.promise, "snapshot did not start");
    assert.equal(h.manager.getAgent(h.agent.id)!.activeTurnId, sessionTurn(h, 15));
    assert.deepEqual(h.calls, [], "idle cleanup, refresh and later external execution never interrupt the Akuma");
    closing = h.close().then(() => { closed = true; });
    await tick();
    assert.equal(closed, false, "shutdown waits for the owned persistence");
    assert.equal(existsSync(h.root), true, "the fixture remains until its writer retires");
  } finally { gate.resolve(); }
  await closing;
  assert.equal(snapshotFinished, true, "owned persistence finishes before fixture removal");
  assert.equal(existsSync(h.root), false);
  assert.equal(h.getDirectoryListeners(), 0, "the owned manager subscription is released on shutdown");
});

test("installed AgentManager records opening rows once when the Turn completes during registration", async t => {
  const speech: Row = { kind: "said", sequence: 12, turnSequence: 11, at, text: "working" };
  const tool: Row = { kind: "tool", sequence: 13, turnSequence: 11, at, name: "bash", toolId: "first",
    call: { kind: "run", command: "inspect" }, phase: "completed", result: { status: "ok" } };
  const initial = [deliveredTell(10, 11, "birth", "birth prompt"), turn(11), speech, tool];
  // The latest window no longer contains the opening rows.
  const h = await harness(t, { duringRegistration: [answer(11, 14)] }, initial);
  await waitForCondition("registration handoff released", () => h.getDirectoryListeners() === 0, { budgetMs: 3_000 });
  await h.drain();
  const timeline = await h.manager.getTimeline(h.agent.id);
  assert.deepEqual(timeline.map(item => item.type === "tool_call" ? [item.type, item.callId, item.status]
    : "text" in item ? [item.type, item.text] : [item.type]), [
    ["user_message", "birth prompt"], ["assistant_message", "working"],
    ["tool_call", "tool/11/first", "completed"], ["assistant_message", "done"],
  ]);
  assert.equal(h.providerEvents.filter(event => event.type === "session.turn" && event.state === "started").length, 0);
  assert.equal(h.manager.getAgent(h.agent.id)!.lifecycle, "idle");
  assert.deepEqual(h.calls, []);
  h.setRows([...initial, answer(11, 14)]);
  await h.manager.reloadAgentSession(h.agent.id);
  await waitForCondition("reload handoff released", () => h.getDirectoryListeners() === 0, { budgetMs: 3_000 });
  await h.drain();
  assert.deepEqual(await h.manager.getTimeline(h.agent.id), timeline, "reload preserves the host timeline without duplicate rows");
  assert.equal(h.manager.getAgent(h.agent.id)!.lifecycle, "idle");
});

test("failed wake does not retry a recorded Steer; explicit Stop and later Tell keep the same Akuma", async (t) => {
  const warnings = t.mock.method(console, "warn", () => {});
  let n = 0;
  const h = await harness(t, {
    stop: async () => stopAttempt("killed", AKUMA_ID),
    tell: async (_world, _akuId, _signal, text) => {
      n++;
      if (n === 1) {
        h.setRows([deliveredTell(1, 2, "initial", text), turn(2)]);
        return receipt("initial");
      }
      if (n === 2) return receipt("accepted", true);
      h.setRows([turn(2), deliveredTell(3, 4, "after-stop", text), turn(4)]);
      return receipt("after-stop");
    },
  });
  await h.send("initial", "initial");
  await h.manager.waitForAgentRunStart(h.agent.id);
  assert.deepEqual(await h.send("accepted", "accepted"), { disposition: "steered" });
  assert.deepEqual(h.calls.map((call) => call.op), ["tell", "tell"]);
  assert.equal(warnings.mock.callCount(), 1, "failed wake remains visible without undoing admission");
  assert.equal(h.manager.getAgent(h.agent.id)!.activeTurnId, sessionTurn(h, 2));
  assert.deepEqual(await h.manager.cancelAgentRun(h.agent.id), { status: "settled" });
  await h.send("after stop", "after-stop");
  await h.manager.waitForAgentRunStart(h.agent.id);
  assert.deepEqual(h.calls.map((call) => [call.op, call.akuId]), [["tell", AKUMA_ID], ["tell", AKUMA_ID], ["stop", AKUMA_ID], ["tell", AKUMA_ID]]);
  assert.equal(h.manager.getAgent(h.agent.id)!.activeTurnId, sessionTurn(h, 4));
  assert.equal(h.events.filter((event) => event.type === "turn_canceled" && event.turnId === sessionTurn(h, 2)).length, 1);
  h.setRows([turn(2), turn(4), answer(4, 5)]);
  await h.refresh();
});

test("installed consumer separates speech and outcome and folds tool work by producer identity", async (t) => {
  const h = await harness(t);
  const work = { name: "bash", call: { kind: "run", command: "same command" } } as const;
  const facts: TimelineFact[] = [
    { kind: "turn-start", sequence: 2, bodySequence: 1, startedAt: at },
    activityFact(3, 2, at, { type: "tool", ...work, phase: "started", id: "a" }),
    activityFact(4, 2, at, { type: "tool", ...work, phase: "started", id: "b" }),
    activityFact(5, 2, at, { type: "assistant", text: "final answer" }),
  ];
  const publish = async () => {
    h.setRows(historySchema.shape.rows.parse(facts.map(projectFact)));
    await h.refresh();
  };
  const said = () => h.events.flatMap((event) =>
    event.type === "timeline" && event.item.type === "assistant_message" ? [event.item.messageId] : []);
  await publish();
  assert.deepEqual(said(), ["keiyaku:said/5"], "live speech is visible before outcome");
  facts.push(
    activityFact(6, 2, at, { type: "tool", ...work, phase: "completed", id: "b", result: { status: "error", message: "B" } }),
    activityFact(7, 2, at, { type: "tool", ...work, phase: "completed", id: "a", result: { status: "ok", message: "A" } }),
  );
  await publish();
  const rows = h.events.flatMap((event, index) => event.type === "timeline"
    ? [{ item: event.item, seq: index + 1, timestamp: event.timestamp ?? at,
      ...(event.turnId === undefined ? {} : { turnId: event.turnId }) }] : []);
  const projected: Array<{ item: AgentTimelineItem }> = projectTimelineRows({ rows, mode: "projected" });
  const calls = projected.flatMap(({ item }) => item.type === "tool_call" ? [item] : []);
  assert.deepEqual(calls.map(({ callId, status }) => [callId, status]), [["tool/2/a", "completed"], ["tool/2/b", "failed"]]);
  assert.equal(h.manager.getAgent(h.agent.id)!.lifecycle, "running", "tool failure never fabricates Turn failure");
  facts.push(turnEndFact(8, 2, at, { kind: "answered", answer: "final answer", session: { sessionId: "native" } }));
  await publish();
  assert.deepEqual(said(), ["keiyaku:said/5", "keiyaku:turn/2"]);
  assert.equal(h.events.filter((event) => event.type === "turn_completed").length, 1);
});

test("registration handoff releases pre-aborted, failed, replaced and unloaded attempts", async t => {
  const h = await harness(t);
  await waitForCondition("initial registration handoff released", () => h.getDirectoryListeners() === 0);
  const request = { agentId: "host-agent", provider: "keiyaku" } as PluginSessionOpenRequest;
  const opens = h.getDirectoryOpens(), released = h.getDirectoryReleases();
  await h.handoff.beforeOpen(request, { paseo: h.hookPaseo, signal: AbortSignal.abort() });
  assert.equal(h.getDirectoryOpens(), opens, "an already-aborted hook starts no subscription");
  const warning = t.mock.method(console, "warn", () => {});
  const failing = { agents: { list: async (options: DirectoryListOptions) => {
    assert.deepEqual(options.filter, { includeArchived: true, includeBackground: true });
    throw new Error("directory unavailable");
  } } } as unknown as PluginHookContext["paseo"];
  await h.handoff.beforeOpen(request, { paseo: failing, signal: new AbortController().signal });
  assert.equal(h.getDirectoryReleases(), released, "failed establishment owns nothing to release");
  assert.equal(warning.mock.callCount(), 1, "failed establishment is diagnosed and does not block open");
  const controller = new AbortController();
  const open = () => h.handoff.beforeOpen(request, { paseo: h.hookPaseo, signal: controller.signal });
  await open();
  assert.equal(h.getDirectoryListeners(), 1);
  await open();
  assert.equal(h.getDirectoryReleases(), released + 1, "a later open releases the prior attempt before replacing it");
  assert.equal(h.getDirectoryListeners(), 1);
  await h.handoff.close();
  assert.equal(h.getDirectoryReleases(), released + 2, "plugin teardown awaits release of the current owned subscription");
  assert.equal(h.getDirectoryListeners(), 0, "plugin teardown leaves no owned listener behind");
  await open();
  assert.equal(h.getDirectoryListeners(), 1);
  controller.abort();
  await tick();
  assert.equal(h.getDirectoryReleases(), released + 3, "hook context abort releases the established subscription");
  await h.handoff.close();
  assert.equal(h.getDirectoryReleases(), released + 3, "abort cleanup is idempotent");
});
