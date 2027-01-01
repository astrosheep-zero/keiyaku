import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { EventEmitter, getEventListeners, once } from "node:events";
import { createServer } from "node:http";
import type { Duplex } from "node:stream";
import { pathToFileURL } from "node:url";
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import { DaemonClient, type ConnectionState, type DaemonClientConfig } from "@getpaseo/client/internal/daemon-client";
import type { DaemonTransport } from "@getpaseo/client/internal/daemon-client-transport-types";
import {
  AgentStreamEventPayloadSchema, SessionInboundMessageSchema, SessionOutboundMessageSchema,
  type AgentSnapshotPayload, type AgentStreamEventPayload, type SessionInboundMessage, type SessionOutboundMessage,
} from "@getpaseo/protocol/messages";
import { createPaseoProvider, type PaseoDependencies } from "../src/akuma/providers/paseo/index.js";
import { decodeAgentEvent, encodeAgentEvent, type DriveInput, type AgentEvent } from "../src/akuma/provider.js";
import { deferred, settlementProbe, temporaryDirectory, expectBodySettles, waitForCondition } from "./support/process.js";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { World } from "../src/world.js";
import { allocatedHeart, recordTell } from "./support/akuma-fixtures.js";
import { driveAkumaBody } from "../src/akuma/body.js";
import type { BodyLaunch, LiveBodyLaunch } from "../src/akuma/body-launch.js";
import { AkumaOwner } from "../src/akuma/akuma-owner.js";
import { readHeart, readTell, readTurn } from "../src/akuma/heart/index.js";
import { isolateUserHome } from "./support/user-home.js";
isolateUserHome();
type NativeClient = ReturnType<NonNullable<PaseoDependencies["createClient"]>>;
type TimelineHandler = Parameters<DaemonClient["subscribeAgentTimeline"]>[1];
type SendOptions = Parameters<DaemonClient["sendMessage"]>[2];
type TimelineEvent = Extract<AgentStreamEventPayload, { type: "timeline" }>;
function providerModels() {
  const thinkingOptions = [{ id: "low", label: "Low" }, { id: "high", label: "High" }];
  return ["original-model", "native-model"].map((id) => ({ provider: "claude", id, label: id, thinkingOptions }));
}
function nativeAgent(): AgentSnapshotPayload {
  return {
    id: "native-agent", provider: "claude", cwd: "/tmp/paseo-work", model: "original-model",
    thinkingOptionId: "low", effectiveThinkingOptionId: "low",
    runtimeInfo: { provider: "claude", sessionId: "provider-session", model: "original-model", thinkingOptionId: "low" },
    createdAt: "2026-10-13T00:00:00.000Z", updatedAt: "2026-10-13T00:00:00.000Z",
    lastUserMessageAt: null, status: "idle", activeTurn: null,
    capabilities: { supportsStreaming: true, supportsSessionPersistence: true, supportsDynamicModes: true,
      supportsMcpServers: false, supportsReasoningStream: false, supportsToolInvocations: true },
    currentModeId: null, availableModes: [], pendingPermissions: [], persistence: null, title: null, labels: {},
  };
}
class NativeFixture implements NativeClient {
  readonly sent = deferred<void>();
  createInput: Parameters<DaemonClient["createAgent"]>[0] | undefined;
  sendInput: Parameters<DaemonClient["sendMessage"]> | undefined;
  turnId = "own-turn";
  closed = false;
  private timeline: TimelineHandler | undefined;
  constructor(readonly agent = nativeAgent()) {}
  async connect(): Promise<void> {}
  createAgent = async (input: Parameters<DaemonClient["createAgent"]>[0]): Promise<AgentSnapshotPayload> => {
    this.createInput = input;
    return this.agent;
  };
  async fetchAgent(_input: string | { agentId: string }): ReturnType<DaemonClient["fetchAgent"]> {
    return { agent: this.agent, project: null };
  }
  listProviderModels = async () => ({ provider: "claude", models: providerModels(),
    fetchedAt: "2026-10-13T00:00:00.000Z", requestId: "catalog-request" });
  subscribeConnectionStatus = (listener: (state: ConnectionState) => void): (() => void) => {
    listener({ status: "idle" });
    return () => undefined;
  };
  setAgentModel = async (_id: string, model: string | null): Promise<void> => { this.agent.model = model; };
  setAgentThinkingOption = async (_id: string, effort: string | null) => {
    this.agent.thinkingOptionId = effort;
    return null;
  };
  subscribeAgentTimeline(_id: string, handler: TimelineHandler) {
    this.timeline = handler;
    const release = async () => { this.timeline = undefined; };
    return Object.assign(() => void release(), { ready: Promise.resolve(), release, subscriptionId: "test-subscription" });
  }
  async sendMessage(agentId: string, text: string, options?: SendOptions): ReturnType<DaemonClient["sendMessage"]> {
    this.sendInput = [agentId, text, options];
    this.sent.resolve();
    const clientMessageId = this.sendInput[2]!.messageId!;
    timeline(this, { type: "user_message", text: "submitted", clientMessageId }, undefined, this.turnId);
    return {};
  }
  event(event: AgentStreamEventPayload, sequence?: number): void {
    const payload = { agentId: this.agent.id, event, timestamp: "2026-10-13T00:00:01.000Z",
      ...(sequence === undefined ? {} : { seq: sequence, epoch: "test-epoch" }) };
    this.timeline?.({ type: "agent_stream", payload });
  }
  async cancelAgent(_id: string): Promise<void> {}
  async close(): Promise<void> {
    this.closed = true;
    this.timeline = undefined;
  }
}
function drive(signal = new AbortController().signal): DriveInput {
  return { launchTells: [{ id: "opening", text: "debt" }, { id: "tell", text: "launch input" }],
    cwd: "/tmp/paseo-work", options: {}, signal };
}
function provider(fake: NativeFixture) {
  return createPaseoProvider({ name: "paseo", kind: "paseo" }, { createClient: () => fake });
}
async function narration(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const found: AgentEvent[] = [];
  for await (const event of events) found.push(encodeAgentEvent(event));
  return found;
}
function timeline(fake: NativeFixture, item: TimelineEvent["item"], sequence?: number, turnId = fake.turnId): void {
  fake.event({ type: "timeline", provider: "claude", turnId, item }, sequence);
}
function complete(fake: NativeFixture, turnId = fake.turnId): void {
  fake.event({ type: "turn_completed", provider: "claude", turnId });
}
function startAdapter(adapter: ReturnType<typeof createPaseoProvider>, options: DriveInput["options"] = {}) {
  return adapter.start({ ...drive(), options, session: { kind: "fresh" } });
}
test("pinned Paseo client applies selectors, admits only its own turn, and ignores unrelated outcomes", { timeout: 10_000 }, async () => {
  const wire = new PinnedProtocolFixture();
  const adapter = pinned(wire, { PASEO_AGENT_ID: "parent", PASEO_PASSWORD: "local-password", API_TOKEN: "native-token" });
  const attempt = adapter.start({ ...drive(),
    options: { model: "native-model", effort: "high", systemPrompt: "Work precisely.", systemPromptMode: "append" },
    runtimeInstructions: "<keiyaku>own identity</keiyaku>", session: { kind: "fresh" },
  });
  const admitted = settlementProbe(attempt.result, () => "admitted");
  await wire.sent.promise;
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(admitted(), null, "a send acknowledgement is not native admission");
  const create = wire.requests.find((request) => request.type === "agent.create.request")!;
  assert.deepEqual([create.config.systemPrompt, create.env?.PASEO_AGENT_ID, create.env?.API_TOKEN],
    ["Work precisely.\n\n<keiyaku>own identity</keiyaku>", undefined, "native-token"]);
  assert.deepEqual([create.initialPrompt, create.autoArchive], [undefined, false]);
  assert.deepEqual([wire.config?.password, wire.config?.reconnect, adapter.fork], ["local-password", { enabled: false }, undefined]);
  const send = wire.requests.find((request) => request.type === "send_agent_message_request")!;
  assert.deepEqual([send.text, send.activeTurnBehavior], ["debt\n\nlaunch input", "steer"]);
  wire.admit();
  const session = await attempt.result;
  assert.equal(session.admission.fence, "wire-own-turn");
  assert.deepEqual(wire.requests.map((request) => request.type), [
    "agent.create.request", "list_provider_models_request", "set_agent_model_request", "set_agent_thinking_request",
    "fetch_agent_request", "agent.timeline.set_subscription.request", "send_agent_message_request"]);
  const finished = settlementProbe(session.completion, () => "finished");
  wireTimeline(wire, "other-writer", { type: "assistant_message", messageId: "other", text: "other answer" });
  wire.event({ type: "turn_completed", provider: "claude", turnId: "other-writer" });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(finished(), null);
  const say = (messageId: string, text: string, sequence?: number) =>
    wireTimeline(wire, "wire-own-turn", { type: "assistant_message", messageId, text }, sequence);
  const first = say("answer-a", "hello ");
  say("answer-a", "hello ", first);
  say("answer-b", "second");
  say("answer-a", "world");
  wire.event({ type: "turn_completed", provider: "claude", turnId: "wire-own-turn" });
  assert.deepEqual(await session.completion, { kind: "answered", answer: "hello secondworld", historyId: "wire-own-turn" });
  await attempt.closed;
  assert.equal(wire.requests.some((request) => request.type === "cancel_agent_request"), false);
  assert.deepEqual([wire.closed, wire.listenerCount()], [true, 0]);
  assert.deepEqual(await narration(session.events), [
    { type: "session", coordinate: { sessionId: "native-agent" } }, { type: "model", model: "native-model" },
    { type: "assistant", text: "hello world" }, { type: "assistant", text: "second" },
  ]);
});
test("Paseo reports only a confirmed runtime model and refuses busy or unconfirmed selections", { timeout: 10_000 }, async () => {
  const wire = new PinnedProtocolFixture();
  wire.agent.runtimeInfo!.model = null;
  const { attempt, session } = await openPinned(wire);
  wire.event({ type: "turn_completed", provider: "claude", turnId: "wire-own-turn" });
  await session.completion;
  await attempt.closed;
  assert.equal((await narration(session.events)).some(({ type }) => type === "model"), false);
  const busy = new PinnedProtocolFixture();
  busy.agent.status = "running";
  busy.agent.activeTurn = { turnId: "human-turn", startedAt: null };
  const blocked = pinned(busy).resume!({ ...drive(), options: { model: "new-model" },
    session: { kind: "resume", coordinate: { sessionId: busy.agent.id } } });
  await assert.rejects(blocked.result, /busy.*another native execution/u);
  await blocked.closed;
  assert.deepEqual(busy.requests.map((request) => request.type), ["fetch_agent_request"]);
  assert.deepEqual([busy.closed, busy.listenerCount()], [true, 0]);
  const unconfirmed = new PinnedProtocolFixture();
  unconfirmed.confirmEffort = false;
  const rejectedEffort = startAdapter(pinned(unconfirmed), { effort: "high" });
  await assert.rejects(rejectedEffort.result, /effort selection was not confirmed/u);
  await rejectedEffort.closed;
  assert.equal(unconfirmed.requests.some((request) => request.type === "send_agent_message_request"), false);
});
test("Paseo retains settled Claude MCP arguments and output, not running placeholders or partial input", { timeout: 10_000 }, async () => {
  const server = dirname(createRequire(import.meta.url).resolve("@getpaseo/server"));
  const { mapClaudeRunningToolCall, mapClaudeCompletedToolCall, mapClaudeCanceledToolCall } =
    await import(pathToFileURL(join(server, "agent/providers/claude/tool-call-mapper.js")).href);
  const wire = new PinnedProtocolFixture();
  const { attempt, session } = await openPinned(wire);
  const mcp = { server: "keiyaku", tool: "show" };
  const params = { name: "mcp__keiyaku__show", callId: "lookup", mcpServerNames: [mcp.server], output: null };
  const input = { selector: "kei/example-1234" };
  const partial = { selector: "kei/ex" };
  const output = "Observed contract text";
  for (const item of [
    mapClaudeRunningToolCall({ ...params, input: {} }),
    mapClaudeRunningToolCall({ ...params, input: partial }),
    mapClaudeRunningToolCall({ ...params, input }),
    mapClaudeCompletedToolCall({ ...params, input, output }),
    mapClaudeRunningToolCall({ ...params, callId: "empty", input: {} }),
    mapClaudeCompletedToolCall({ ...params, callId: "empty", input: {} }),
    mapClaudeRunningToolCall({ ...params, callId: "canceled", input: partial }),
    mapClaudeCanceledToolCall({ ...params, callId: "canceled", input: partial }),
    mapClaudeCompletedToolCall({ ...params, callId: "flat", input, output: {
      content: [{ type: "text", text: "" }], structuredContent: { ignored: true },
    } }),
  ]) wireTimeline(wire, "wire-own-turn", item);
  wire.event({ type: "turn_completed", provider: "claude", turnId: "wire-own-turn" });
  await session.completion;
  await attempt.closed;
  const tools = (await narration(session.events)).map(decodeAgentEvent).filter((event) => event.type === "tool");
  const generic = { kind: "other" };
  assert.deepEqual(tools.map(({ id, phase, mcp, call, result }) => [id, phase, mcp, call, result]), [
    ["lookup", "started", mcp, generic, undefined],
    ["lookup", "completed", mcp, { ...generic, input }, { status: "ok", output }],
    ["empty", "started", mcp, generic, undefined],
    ["empty", "completed", mcp, { ...generic, input: {} }, { status: "ok" }],
    ["canceled", "started", mcp, generic, undefined],
    ["canceled", "completed", mcp, generic, { status: "error" }],
    ["flat", "completed", mcp, generic, { status: "ok", output: "" }],
  ]);
});

test("Paseo projection keeps ambiguous installed ACP edits generic and correlates edit/write calls", async () => {
  const server = dirname(createRequire(import.meta.url).resolve("@getpaseo/server"));
  const { ACPAgentSession } = await import(pathToFileURL(join(server, "agent/providers/acp-agent.js")).href);
  const title = "src/looks-real.ts";
  const capture = (located: boolean, initiallyEdit = false): AgentStreamEventPayload[] => {
    const logger = { child: () => logger };
    const producer = new ACPAgentSession({ cwd: drive().cwd }, { provider: "acp", logger, defaultModes: [] });
    const toolCallId = initiallyEdit ? "edit-from-start" : "late-edit";
    const updates: SessionUpdate[] = [
      { sessionUpdate: "tool_call", toolCallId, title, ...(initiallyEdit ? { kind: "edit" } : { rawInput: {} }) },
      { sessionUpdate: "tool_call_update", toolCallId, kind: "edit", status: "completed",
        ...(located ? { locations: [{ path: title }] } : {}),
        content: [{ type: "content", content: { type: "text", text: "Done" } }] },
    ];
    return updates.flatMap((update) => producer.translateSessionUpdate(update).map((event: unknown) =>
      AgentStreamEventPayloadSchema.parse(JSON.parse(JSON.stringify(event)))));
  };
  const projected = capture(false);
  assert.deepEqual(projected, capture(true), "the ACP wire does not distinguish a title from a witnessed path");
  const completion = projected[1];
  assert(completion?.type === "timeline" && completion.item.type === "tool_call");
  assert.deepEqual(completion.item.detail, { type: "edit", filePath: title, unifiedDiff: "Done" });
  const fake = new NativeFixture();
  const attempt = startAdapter(provider(fake));
  const session = await attempt.result;
  [...projected, ...capture(false, true)].forEach((event, index) => {
    assert.equal(event.type, "timeline");
    fake.event({ ...event, turnId: fake.turnId }, 10 + index);
  });
  const patch = "@@ -1 +1 @@\n-before\n+after";
  const filePath = " src/edited.ts ";
  const edit = { type: "tool_call", callId: "edit-1", name: "edit", error: null } as const;
  const start = { ...edit, status: "running", detail: { type: "edit", filePath, oldString: "before", newString: "after" } } as const;
  const done = { ...edit, status: "completed", detail: { type: "edit", filePath, unifiedDiff: patch } } as const;
  timeline(fake, { ...start, callId: "foreign" }, 14, "other-turn");
  timeline(fake, start, 15);
  timeline(fake, done, 16);
  timeline(fake, done, 17);
  const write = { type: "tool_call", callId: "write-1", name: "write", error: null } as const;
  const written = { type: "write", filePath: "src/written.ts", content: "written file body" } as const;
  timeline(fake, { ...write, status: "completed", detail: written }, 18);
  const sparse = { ...write, callId: "write-2" };
  timeline(fake, { ...sparse, status: "running", detail: written }, 19);
  timeline(fake, { ...sparse, status: "completed", detail: { type: "write", filePath: written.filePath } }, 20);
  timeline(fake, { type: "assistant_message", text: "done", messageId: "answer" }, 21);
  complete(fake);
  assert.deepEqual(await session.completion, { kind: "answered", answer: "done", historyId: "own-turn" });
  await attempt.closed;
  const generic = { kind: "other", input: {} };
  const ambiguous = { kind: "other" };
  const editCall = (unifiedDiff?: string) => ({ kind: "fileChange", changes: [
    { op: "unspecified", path: filePath, ...(unifiedDiff === undefined ? { oldText: "before", newText: "after" } : { patch: unifiedDiff }) },
  ] });
  const writeCall = { kind: "fileChange", changes: [{ op: "unspecified", path: written.filePath, content: written.content }] };
  const tools = (await narration(session.events)).filter((event) => event.type === "tool");
  const ok = { status: "ok" };
  assert.deepEqual(tools.map(({ id, name, phase, call, result }) => [id, name, phase, call, result]), [
    ["late-edit", title, "started", generic, undefined],
    ["late-edit", title, "completed", generic, ok],
    ["edit-from-start", "edit", "started", ambiguous, undefined],
    ["edit-from-start", "edit", "completed", ambiguous, ok],
    ["edit-1", "edit", "started", editCall(), undefined],
    ["edit-1", "edit", "completed", editCall(patch), ok],
    ["write-1", "write", "completed", writeCall, ok],
    ["write-2", "write", "started", writeCall, undefined], ["write-2", "write", "completed", writeCall, ok],
  ]);
});
test("Paseo narrates fetch results, glob scope, and a witnessed shell exit", async () => {
  const wire = new PinnedProtocolFixture();
  const { attempt, session } = await openPinned(wire);
  const details = [
    { type: "fetch", url: "https://example.com", prompt: "Extract links", result: "page" },
    { type: "search", toolName: "glob", query: "src/**/*.ts" },
    { type: "shell", command: "npm test", exitCode: 2, output: "failed" },
  ] as const;
  for (const detail of details) {
    const item = { type: "tool_call", callId: detail.type, name: detail.type, detail, error: null } as const;
    wireTimeline(wire, "wire-own-turn", { ...item, status: "running" });
    wireTimeline(wire, "wire-own-turn", { ...item, status: "completed" });
  }
  wire.event({ type: "turn_completed", provider: "claude", turnId: "wire-own-turn" });
  await session.completion;
  await attempt.closed;
  const tools = (await narration(session.events)).filter((event) => event.type === "tool" && event.phase === "completed");
  assert.deepEqual(tools.map(({ call, result }) => [call, result]), [
    [{ kind: "fetch", url: "https://example.com", prompt: "Extract links" }, { status: "ok", output: "page" }],
    [{ kind: "search", query: "src/**/*.ts", scope: "files" }, { status: "ok" }],
    [{ kind: "run", command: "npm test" }, { status: "error", exitCode: 2, output: "failed" }],
  ]);
});

test("Paseo fails only for its own outcome or loss of its observation", { timeout: 10_000 }, async () => {
  for (const replaced of [false, true]) {
    const wire = new PinnedProtocolFixture();
    const { attempt, session } = await openPinned(wire);
    wire.event({ type: "turn_failed", provider: "claude", turnId: "human", error: "other failure" });
    if (replaced) {
      wire.replace();
      await assert.rejects(session.completion, /timeline was invalidated/u);
    } else {
      wire.event({ type: "turn_failed", provider: "claude", turnId: "wire-own-turn", error: "native own failure" });
      assert.deepEqual(await session.completion, { kind: "failed", diagnostic: "native own failure" });
    }
    await attempt.closed;
  }
});
test("retained Paseo execution reports through wake and ordinary queued Turns", { timeout: 15_000 }, async (context) => {
  const root = await World.at(temporaryDirectory(context, "keiyaku-paseo-retained-"));
  await mkdir(join(root, ".keiyaku"), { recursive: true });
  await writeFile(join(root, ".keiyaku", "settings.json"), JSON.stringify({ plugins: { square: { enabled: false } } }));
  const allocated = await allocatedHeart(root, "paseo", "1234abcd");
  const native = nativeAgent();
  native.cwd = root;
  const launched = [deferred<NativeFixture>(), deferred<NativeFixture>(), deferred<NativeFixture>()];
  const clients: NativeFixture[] = [];
  const bodies: Array<Promise<unknown>> = [];
  let cleaning = false;
  const adapter = createPaseoProvider(
    { name: "paseo", kind: "paseo", env: { KEIYAKU_EXTERNAL_CALLER: "never inherited" } },
    { createClient: () => {
      const fake = new NativeFixture(native);
      const index = clients.push(fake) - 1;
      fake.turnId = `native-turn-${index + 1}`;
      void fake.sent.promise.then(() => {
        launched[index]?.resolve(fake);
        if (cleaning) complete(fake);
      });
      return fake;
    } },
  );
  const owned = (body: ReturnType<typeof driveAkumaBody>): LiveBodyLaunch => ({
    completed: body.then(
      (result) => ({ diagnostic: "fixture Body completed", held: result === "held" }),
      (error: unknown) => ({ diagnostic: error instanceof Error ? error.message : String(error) }),
    ),
    cancel: async () => undefined, release: () => undefined, });
  const startBody = (launch: BodyLaunch) => {
    const body = driveAkumaBody(launch, adapter);
    bodies.push(body);
    return body;
  };
  const wake = { spawn: async () => owned(startBody({ paths: allocated.paths, refuseIfHeld: true })) };
  const owner = new AkumaOwner(allocated.id, root);
  try {
    await expectBodySettles(startBody({ paths: allocated.paths, seed: {
      id: allocated.id, akumaName: "paseo", provider: { name: "paseo", kind: "paseo" }, options: {}, cwd: root,
      origin: { kind: "direct" } } }), "prompt-free Paseo birth did not complete");
    assert.equal((await readHeart(allocated.paths)).latestBody?.end, "exited");
    assert.equal((await recordTell(allocated.paths, { id: "first", body: "first native turn",
      recordedAt: new Date().toISOString() })).kind, "recorded");
    const firstBody = startBody({ paths: allocated.paths });
    const first = await launched[0]!.promise;
    const retained = first.createInput!.env!;
    assert.deepEqual([retained.KEIYAKU_ACTOR_ID, retained.KEIYAKU_ACTOR_WORLD, retained.KEIYAKU_EXTERNAL_CALLER],
      [allocated.id, root, undefined]);
    timeline(first, { type: "assistant_message", text: "first answer" });
    complete(first);
    await expectBodySettles(firstBody, "first Paseo Body did not complete");
    const waking = await owner.admitTell("more work", { tellId: "ordinary-wake" });
    assert.ok(waking.kind === "recorded");
    const receipt = owner.settleTell(waking, wake);
    const second = await launched[1]!.promise;
    await receipt;
    const bodySequence = (await readHeart(allocated.paths)).latestBody!.sequence;
    const queued = await owner.admitTell("pending continuation", { tellId: "queued" });
    assert.ok(queued.kind === "recorded");
    const continuation = owner.settleTell(queued, wake);
    await waitForCondition("retained Tell pending behind native work", async () =>
      (await readTell(allocated.paths, "queued"))?.state === "pending");
    timeline(second, { type: "assistant_message", text: "second answer" });
    complete(second);
    const third = await launched[2]!.promise;
    assert.ok((await continuation).turn, "submission confirms this continuation's Turn");
    assert.equal(third.sendInput![0], first.agent.id);
    assert.match(third.sendInput![1], /pending continuation/u);
    timeline(third, { type: "assistant_message", text: "third answer" });
    complete(third);
    await expectBodySettles(Promise.all(bodies), "retained Paseo Body did not settle");
    assert.equal((await readHeart(allocated.paths)).latestBody?.sequence, bodySequence);
    for (const id of ["ordinary-wake", "queued"]) {
      const tell = await readTell(allocated.paths, id);
      const turn = await readTurn(allocated.paths, tell!.binding!.turnSequence);
      assert.deepEqual([tell?.state, turn?.bodySequence, turn?.end?.outcome.kind], ["told", bodySequence, "answered"]);
    }
    assert.equal(clients.filter((client) => client.createInput !== undefined).length, 1);
  } finally {
    cleaning = true;
    for (const client of clients) complete(client);
    await Promise.allSettled(bodies);
  }
});
// A typed in-process protocol endpoint exercises the ACTUAL pinned client RPC,
// selector, canonical admission and timeline implementation, without any model.
class PinnedProtocolFixture {
  readonly requests: SessionInboundMessage[] = [];
  readonly sent = deferred<void>();
  cancelError: string | null = null;
  closeFailure?: Error;
  confirmEffort = true;
  closed = false;
  private readonly listeners = new EventEmitter();
  private sequence = 0;
  private submitted: Extract<SessionInboundMessage, { type: "send_agent_message_request" }> | undefined;
  constructor(readonly agent = nativeAgent()) {}
  config?: DaemonClientConfig;
  createClient(config: DaemonClientConfig): DaemonClient {
    this.config = config;
    const listen = (name: string, handler: Parameters<EventEmitter["on"]>[1]) => {
      this.listeners.on(name, handler);
      return () => { this.listeners.off(name, handler); };
    };
    const transport: DaemonTransport = {
      send: (frame) => {
        assert.equal(typeof frame, "string");
        const envelope = JSON.parse(frame as string) as { type: string; message?: unknown };
        if (envelope.type === "hello") return this.reply({ type: "status", payload: { status: "server_info",
          serverId: "isolated-fixture", features: { ownedSubscriptions: true, creationLifecycle: true } } });
        assert.equal(envelope.type, "session");
        const message = SessionInboundMessageSchema.parse(envelope.message);
        this.requests.push(message);
        this.request(message);
      },
      close: () => { this.closed = true; },
      onMessage: (handler) => listen("message", handler),
      onOpen: (handler) => listen("open", handler),
      onClose: (handler) => listen("closed", handler),
      onError: (handler) => listen("failure", handler),
    };
    const client = new DaemonClient({
      ...config,
      transportFactory: () => {
        queueMicrotask(() => this.listeners.emit("open"));
        return transport;
      },
    });
    const failure = this.closeFailure;
    if (failure !== undefined) {
      const close = client.close.bind(client);
      client.close = async () => { await close(); throw failure; };
    }
    return client;
  }
  private reply(message: SessionOutboundMessage): void {
    const admitted = SessionOutboundMessageSchema.parse(message);
    this.listeners.emit("message", JSON.stringify({ type: "session", message: admitted }), false);
  }
  private request(message: SessionInboundMessage): void {
    switch (message.type) {
      case "agent.create.request":
        return this.reply({ type: "agent.create.response", payload: { requestId: message.requestId, agent: this.agent, error: null } });
      case "fetch_agent_request":
        return this.reply({ type: "fetch_agent_response",
          payload: { requestId: message.requestId, agent: this.agent, project: null, error: null } });
      case "list_provider_models_request":
        return this.reply({ type: "list_provider_models_response", payload: {
          provider: "claude", requestId: message.requestId, fetchedAt: "2026-10-15T00:00:00.000Z",
          models: providerModels() } });
      case "set_agent_model_request":
        this.agent.model = message.modelId;
        this.agent.runtimeInfo!.model = message.modelId;
        return this.reply({ type: "set_agent_model_response",
          payload: { requestId: message.requestId, agentId: this.agent.id, accepted: true, error: null } });
      case "set_agent_thinking_request":
        this.agent.thinkingOptionId = message.thinkingOptionId;
        if (this.confirmEffort) {
          this.agent.effectiveThinkingOptionId = message.thinkingOptionId;
          this.agent.runtimeInfo!.thinkingOptionId = message.thinkingOptionId;
        }
        return this.reply({ type: "set_agent_thinking_response",
          payload: { requestId: message.requestId, agentId: this.agent.id, accepted: true, error: null } });
      case "agent.timeline.set_subscription.request":
        return this.reply({ type: "agent.timeline.set_subscription.response", payload: {
          requestId: message.requestId, subscriptionId: "own-timeline", agentIds: message.agentIds } });
      case "send_agent_message_request":
        this.submitted = message;
        this.reply({ type: "send_agent_message_response",
          payload: { requestId: message.requestId, agentId: this.agent.id, accepted: true, error: null } });
        return this.sent.resolve();
      case "cancel_agent_request":
        assert.ok(message.requestId !== undefined);
        return this.reply({ type: "cancel_agent_response", payload: {
          requestId: message.requestId, agentId: message.agentId, agent: this.agent, error: this.cancelError } });
      default:
        throw new Error(`unexpected pinned-client fixture request: ${message.type}`);
    }
  }
  admit(): void {
    this.event({ type: "timeline", provider: "claude", turnId: "wire-own-turn",
      item: { type: "user_message", text: this.submitted!.text, clientMessageId: this.submitted!.messageId! } });
  }
  replace(): void {
    this.reply({ type: "agent.timeline.replacement",
      payload: { subscriptionId: "own-timeline", agentId: this.agent.id, epoch: "replacement" } });
  }
  event(event: AgentStreamEventPayload, sequence?: number): number {
    const seq = sequence ?? this.sequence + 1;
    this.sequence = Math.max(this.sequence, seq);
    this.reply({ type: "agent_stream", payload: { subscriptionId: "own-timeline", agentId: this.agent.id,
      timestamp: "2026-10-15T00:00:01.000Z", seq, epoch: "wire-epoch", event } });
    return seq;
  }
  listenerCount(): number { return this.listeners.eventNames().reduce((n, name) => n + this.listeners.listenerCount(name), 0); }
}
function wireTimeline(wire: PinnedProtocolFixture, turnId: string, item: TimelineEvent["item"], sequence?: number): number {
  return wire.event({ type: "timeline", provider: "claude", turnId, item }, sequence);
}
function pinned(wire: PinnedProtocolFixture, env?: Record<string, string>) {
  return createPaseoProvider({ name: "paseo", kind: "paseo", ...(env ? { env } : {}) },
    { createClient: (config) => wire.createClient(config) });
}
async function openPinned(wire: PinnedProtocolFixture) {
  const attempt = startAdapter(pinned(wire));
  await wire.sent.promise;
  wire.admit();
  return { attempt, session: await attempt.result };
}
test("pinned runtime cancellation failure stays separate from retirement and client cleanup failure",
  { timeout: 10_000 }, async () => {
    for (const closeFailure of [undefined, new Error("native client close failed")]) {
      const wire = new PinnedProtocolFixture();
      wire.cancelError = "native current-execution cancellation failed";
      if (closeFailure) wire.closeFailure = closeFailure;
      const { attempt, session } = await openPinned(wire);
      const outcome = assert.rejects(session.completion, /client retired/u);
      const failed = closeFailure ? (error: unknown) => error instanceof AggregateError && error.errors.length === 2 &&
        error.errors.includes(closeFailure) && error.errors.some((entry) => String(entry).includes(wire.cancelError!))
        : /native current-execution cancellation failed/u;
      await assert.rejects(attempt.abort(), failed);
      await assert.rejects(attempt.closed, failed);
      await outcome;
      const cancel = wire.requests.find((request) => request.type === "cancel_agent_request")!;
      assert.deepEqual(Object.keys(cancel).sort(), ["agentId", "requestId", "type"]);
      assert.deepEqual([wire.closed, wire.listenerCount()], [true, 0]);
    }
  });
// An actual local socket endpoint, not a Paseo daemon. It either holds the
// upgrade open or establishes a WebSocket whose close handshake the test gates.
async function socketEndpoint(context: TestContext, handshake: boolean) {
  const server = createServer();
  const accepted = deferred<Duplex>();
  const peers = new Set<Duplex>();
  server.on("upgrade", (request, peer) => {
    peers.add(peer);
    if (handshake) {
      const key = request.headers["sec-websocket-key"]!;
      const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
      const protocol = request.headers["sec-websocket-protocol"];
      const negotiation = protocol === undefined ? "" : `Sec-WebSocket-Protocol: ${protocol.split(",")[0]!.trim()}\r\n`;
      peer.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
        `Sec-WebSocket-Accept: ${accept}\r\n${negotiation}\r\n`);
    }
    accepted.resolve(peer);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(async () => {
    for (const peer of peers) peer.destroy();
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  });
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  return { url: `ws://127.0.0.1:${address.port}/ws`, accepted: accepted.promise };
}
// Observe the real runtime socket used by the actual pinned client without
// changing production injection APIs or depending on a transitive WS package.
function observeSockets(context: TestContext) {
  const NativeWebSocket = globalThis.WebSocket;
  const opened = deferred<void>();
  const sockets: WebSocket[] = [];
  const closeCodes: Array<number | undefined> = [];
  class ObservedWebSocket extends NativeWebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      sockets.push(this);
      const onOpen = () => opened.resolve();
      this.addEventListener("open", onOpen, { once: true });
      this.addEventListener("close", () => this.removeEventListener("open", onOpen), { once: true });
    }
    override close(code?: number, reason?: string): void {
      closeCodes.push(code);
      super.close(code, reason);
    }
  }
  globalThis.WebSocket = ObservedWebSocket;
  context.after(() => { globalThis.WebSocket = NativeWebSocket; });
  return { sockets, opened: opened.promise, closeCodes };
}
function socketListeners(socket: WebSocket) { return Object.fromEntries(
  ["open", "close", "error", "message"].map((kind) => [kind, getEventListeners(socket, kind).length])); }
function actualSocketProvider(url: string, connectTimeoutMs = 10_000) {
  const logicalClosed = deferred<void>();
  let connectSettled = false;
  let prompts = 0;
  const adapter = createPaseoProvider({ name: "paseo", kind: "paseo", config: { url } }, {
    createClient: (config) => {
      const client = new DaemonClient({ ...config, connectTimeoutMs });
      const connect = client.connect.bind(client);
      client.connect = () => connect().finally(() => { connectSettled = true; });
      const close = client.close.bind(client);
      client.close = () => close().then(() => { logicalClosed.resolve(); });
      const send = client.sendMessage.bind(client);
      client.sendMessage = (...args) => { prompts += 1; return send(...args); };
      return client;
    },
  });
  return { adapter, logicalClosed: logicalClosed.promise, connectSettled: () => connectSettled, prompts: () => prompts };
}
// These native regressions exercise the adapter's real socket owner, not merely
// a fake close promise. Each endpoint is isolated, bounded by the test watchdog.
test("pinned client closure waits for actual socket close after logical disposal",
  { timeout: 10_000 }, async (context) => {
    const observed = observeSockets(context);
    const endpoint = await socketEndpoint(context, true);
    const real = actualSocketProvider(endpoint.url);
    const attempt = startAdapter(real.adapter);
    const rejected = assert.rejects(attempt.result, /provider attempt retired/u);
    const peer = await endpoint.accepted;
    await observed.opened;
    assert.equal(observed.sockets.length, 1);
    const closing = attempt.abort();
    await rejected;
    await real.logicalClosed;
    const closure = settlementProbe(attempt.closed, () => "closed");
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(closure(), null, "native logical disposal must not prove physical closure");
    peer.destroy();
    await closing;
    await attempt.closed;
    assert.equal(real.connectSettled(), true, "client.close rejects and settles a pending connect");
    assert.deepEqual(socketListeners(observed.sockets[0]!), { open: 0, close: 0, error: 0, message: 0 });
  });
test("pinned connecting cancellation and timeout retire cleanly without prompts or leaked listeners",
  { timeout: 10_000 }, async (context) => {
    for (const timeout of [false, true]) await context.test(timeout ? "timeout" : "cancel", async (t) => {
      const observed = observeSockets(t);
      const endpoint = await socketEndpoint(t, false);
      const real = actualSocketProvider(endpoint.url, timeout ? 100 : undefined);
      const attempt = startAdapter(real.adapter);
      const rejected = assert.rejects(attempt.result, timeout ? /Connection timed out/u : /provider attempt retired/u);
      if (!timeout) {
        await endpoint.accepted;
        await attempt.abort();
      }
      await rejected;
      await attempt.closed;
      assert.equal(real.connectSettled(), true);
      assert.equal(real.prompts(), 0);
      if (timeout) assert.ok(observed.closeCodes.includes(1000));
      assert.deepEqual(socketListeners(observed.sockets[0]!), { open: 0, close: 0, error: 0, message: 0 });
    });
  });
