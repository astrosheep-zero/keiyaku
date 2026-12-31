import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createHash } from "node:crypto";
import { getEventListeners, once } from "node:events";
import { createServer } from "node:http";
import { createRequire } from "node:module";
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
import { encodeAgentEvent, type DriveInput, type AgentEvent } from "../src/akuma/provider.js";
import { deferred, settlementProbe, temporaryDirectory, expectBodySettles, waitForCondition } from "./support/process.js";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { World } from "../src/world.js";
import { allocatedHeart, recordTell } from "./support/akuma-fixtures.js";
import { driveAkumaBody } from "../src/akuma/body.js";
import type { BodyLaunch, LiveBodyLaunch } from "../src/akuma/body-launch.js";
import { AkumaOwner } from "../src/akuma/akuma-owner.js";
import { readHeart, readLatestTurnForBody, readTell, readTurn, recordReport, activitySlice } from "../src/akuma/heart/index.js";
import { isolateUserHome } from "./support/user-home.js";
isolateUserHome();
type NativeClient = ReturnType<NonNullable<PaseoDependencies["createClient"]>>;
type TimelineHandler = Parameters<DaemonClient["subscribeAgentTimeline"]>[1];
type SendOptions = Parameters<DaemonClient["sendMessage"]>[2];
type TimelineEvent = Extract<AgentStreamEventPayload, { type: "timeline" }>;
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
  readonly calls: string[] = [];
  readonly subscribed = deferred<void>();
  readonly sent = deferred<void>();
  subscriptionReady: Promise<void> = Promise.resolve();
  createInput: Parameters<DaemonClient["createAgent"]>[0] | undefined;
  sendInput: { agentId: string; text: string; options: SendOptions } | undefined;
  cancelFailure: Error | undefined;
  closeFailure: Error | undefined;
  confirmEffort = true;
  echo = true;
  turnId = "own-turn";
  closed = false;
  connection: ConnectionState = { status: "idle" };
  private connectionListener: ((state: ConnectionState) => void) | undefined;
  private timeline: TimelineHandler | undefined;
  constructor(readonly agent = nativeAgent()) {}
  async connect(): Promise<void> {
    this.calls.push("connect");
    this.connection = { status: "connected" };
    this.connectionListener?.(this.connection);
  }
  async createAgent(input: Parameters<DaemonClient["createAgent"]>[0]): Promise<AgentSnapshotPayload> {
    this.calls.push("create");
    this.createInput = input;
    return this.agent;
  }
  async fetchAgent(_input: string | { agentId: string }): ReturnType<DaemonClient["fetchAgent"]> {
    this.calls.push("fetch");
    return { agent: this.agent, project: null };
  }
  async listProviderModels() {
    this.calls.push("catalog");
    const thinkingOptions = [{ id: "low", label: "Low" }, { id: "high", label: "High" }];
    return { provider: "claude",
      models: ["original-model", "native-model"].map((id) => ({ provider: "claude", id, label: id, thinkingOptions })),
      fetchedAt: "2026-10-13T00:00:00.000Z", requestId: "catalog-request" };
  }
  async setAgentModel(_id: string, model: string | null): Promise<void> {
    this.calls.push("model");
    this.agent.model = model;
    this.agent.runtimeInfo!.model = model;
  }
  async setAgentThinkingOption(_id: string, effort: string | null) {
    this.calls.push("effort");
    this.agent.thinkingOptionId = effort;
    if (!this.confirmEffort) return null;
    this.agent.effectiveThinkingOptionId = effort;
    this.agent.runtimeInfo!.thinkingOptionId = effort;
    return null;
  }
  subscribeConnectionStatus(listener: (state: ConnectionState) => void): () => void {
    this.connectionListener = listener;
    listener(this.connection);
    return () => { this.connectionListener = undefined; };
  }
  subscribeAgentTimeline(_id: string, handler: TimelineHandler) {
    this.calls.push("subscribe");
    this.timeline = handler;
    this.subscribed.resolve();
    const release = async () => { this.timeline = undefined; };
    return Object.assign(() => void release(), { ready: this.subscriptionReady, release, subscriptionId: "test-subscription" });
  }
  async sendMessage(agentId: string, text: string, options?: SendOptions): Promise<{ deliveryStatus?: "queued" }> {
    this.calls.push("send");
    this.sendInput = { agentId, text, options };
    this.sent.resolve();
    if (this.echo) this.admit();
    return {};
  }
  admit(): void {
    const clientMessageId = this.sendInput!.options!.messageId!;
    timeline(this, { type: "user_message", text: "submitted", clientMessageId }, undefined, this.turnId);
  }
  event(event: AgentStreamEventPayload, sequence?: number): void {
    const payload = { agentId: this.agent.id, event, timestamp: "2026-10-13T00:00:01.000Z",
      ...(sequence === undefined ? {} : { seq: sequence, epoch: "test-epoch" }) };
    this.timeline?.({ type: "agent_stream", payload });
  }
  async cancelAgent(_id: string): Promise<void> {
    this.calls.push("cancel");
    if (this.cancelFailure !== undefined) throw this.cancelFailure;
    this.event({ type: "turn_canceled", provider: "claude", turnId: this.turnId, reason: "cancelled" });
  }
  invalidate(): void {
    this.timeline?.({ type: "agent.timeline.replacement", payload: { agentId: this.agent.id, epoch: "replacement" } });
  }
  async close(): Promise<void> {
    this.calls.push("close");
    this.closed = true;
    this.timeline = undefined;
    this.connectionListener?.({ status: "disposed" });
    if (this.closeFailure !== undefined) throw this.closeFailure;
  }
}
function drive(signal = new AbortController().signal): DriveInput {
  return { launchTells: [{ id: "opening", text: "debt" }, { id: "tell", text: "launch input" }],
    cwd: "/tmp/paseo-work", options: {}, signal };
}
function provider(fake: NativeFixture, configurations: DaemonClientConfig[] = []) {
  const env = { PASEO_AGENT_ID: "parent", PASEO_PASSWORD: "local-password", API_TOKEN: "native-token" };
  return createPaseoProvider({ name: "paseo", kind: "paseo", env }, {
    createClient: (config) => {
      configurations.push(config);
      return fake;
    },
  });
}
async function narration(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const found: AgentEvent[] = [];
  for await (const event of events) found.push(encodeAgentEvent(event));
  return found;
}
function timeline(fake: NativeFixture, item: TimelineEvent["item"], sequence?: number, turnId = fake.turnId): void {
  fake.event({ type: "timeline", provider: "claude", turnId, item }, sequence);
}
function assistant(fake: NativeFixture, text: string, messageId = "answer-a", turnId = fake.turnId, sequence?: number) {
  timeline(fake, { type: "assistant_message", text, messageId }, sequence, turnId);
}
function complete(fake: NativeFixture, turnId = fake.turnId): void {
  fake.event({ type: "turn_completed", provider: "claude", turnId });
}
function startAdapter(adapter: ReturnType<typeof createPaseoProvider>, options: DriveInput["options"] = {}) {
  return adapter.start({ ...drive(), options, session: { kind: "fresh" } });
}
function fresh(fake: NativeFixture, options: DriveInput["options"] = {}) {
  return startAdapter(provider(fake), options);
}
test("Paseo reports only a confirmed runtime model and refuses busy or unconfirmed selections", async () => {
  for (const [configured, runtime, models] of [
    ["original-model", "original-model", ["original-model"]],
    ["original-model", null, []],
  ] as const) {
    const fake = new NativeFixture();
    fake.agent.model = configured;
    fake.agent.runtimeInfo!.model = runtime;
    const attempt = fresh(fake);
    const session = await attempt.result;
    assistant(fake, "done");
    complete(fake);
    assert.deepEqual(await session.completion, { kind: "answered", answer: "done", historyId: fake.turnId });
    await attempt.closed;
    const observed = (await narration(session.events)).filter((event) => event.type === "model");
    assert.deepEqual(observed, models.map((model) => ({ type: "model", model })));
  }
  const busy = new NativeFixture();
  busy.agent.status = "running";
  busy.agent.activeTurn = { turnId: "human-turn", startedAt: null };
  const blocked = provider(busy).resume!({ ...drive(), options: { model: "new-model" },
    session: { kind: "resume", coordinate: { sessionId: busy.agent.id } } });
  await assert.rejects(blocked.result, /busy.*another native execution/u);
  await blocked.closed;
  assert.deepEqual(busy.calls, ["connect", "fetch", "close"]);
  const unconfirmed = new NativeFixture();
  unconfirmed.confirmEffort = false;
  const rejectedEffort = fresh(unconfirmed, { effort: "high" });
  await assert.rejects(rejectedEffort.result, /effort selection was not confirmed/u);
  await rejectedEffort.closed;
  assert.equal(unconfirmed.sendInput, undefined);
});
test("Paseo start and resume retain native id and complete only the admitted turn", async () => {
  const fake = new NativeFixture();
  fake.echo = false;
  const readiness = deferred<void>();
  fake.subscriptionReady = readiness.promise;
  const configs: DaemonClientConfig[] = [];
  const adapter = provider(fake, configs);
  const attempt = adapter.start({ ...drive(),
    options: { model: "native-model", effort: "high", systemPrompt: "Work precisely.", systemPromptMode: "append" },
    runtimeInstructions: "<keiyaku>own identity</keiyaku>", session: { kind: "fresh" } });
  const admitted = settlementProbe(attempt.result, () => "admitted");
  await fake.subscribed.promise;
  assert.equal(fake.sendInput, undefined, "timeline must be ready before native send");
  readiness.resolve();
  await fake.sent.promise;
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(admitted(), null, "a send acknowledgement is not native admission");
  fake.admit();
  const session = await attempt.result;
  assert.equal(session.admission.fence, "own-turn");
  assert.equal(adapter.fork, undefined);
  assert.deepEqual(fake.calls.slice(0, 8), ["connect", "create", "catalog", "model", "effort", "fetch", "subscribe", "send"]);
  assert.equal(fake.sendInput!.text, "debt\n\nlaunch input");
  assert.equal(fake.sendInput!.options!.activeTurnBehavior, "steer");
  assert.equal(fake.createInput!.initialPrompt, undefined);
  assert.equal(fake.createInput!.autoArchive, false);
  assert.equal(fake.createInput!.systemPrompt, "Work precisely.\n\n<keiyaku>own identity</keiyaku>");
  assert.equal(fake.createInput!.env!.PASEO_AGENT_ID, undefined);
  assert.equal(fake.createInput!.env!.API_TOKEN, "native-token");
  assert.equal(configs[0]!.password, "local-password");
  assert.deepEqual(configs[0]!.reconnect, { enabled: false });
  const finished = settlementProbe(session.completion, () => "finished");
  assistant(fake, "unrelated human response", "human-answer", "human-turn");
  complete(fake, "human-turn");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(finished(), null);
  assistant(fake, "hello ");
  assistant(fake, "second", "answer-b");
  assistant(fake, "world", "answer-a");
  complete(fake);
  assert.deepEqual(await session.completion, { kind: "answered", answer: "hello secondworld", historyId: "own-turn" });
  await attempt.closed;
  assert.equal(fake.calls.includes("cancel"), false, "normal completion must not cancel later human work");
  assert.deepEqual(await narration(session.events), [
    { type: "session", coordinate: { sessionId: "native-agent" } }, { type: "model", model: "native-model" },
    { type: "assistant", text: "hello world" }, { type: "assistant", text: "second" },
  ]);
  const resumed = new NativeFixture(fake.agent);
  const resumeAttempt = provider(resumed).resume!({ ...drive(),
    options: { model: "native-model", effort: "high" }, runtimeInstructions: "<keiyaku>own identity</keiyaku>",
    session: { kind: "resume", coordinate: { sessionId: "native-agent" } } });
  const next = await resumeAttempt.result;
  assert.equal(resumed.createInput, undefined);
  assert.equal(resumed.sendInput!.agentId, "native-agent");
  assert.deepEqual(resumed.calls.slice(0, 8), ["connect", "fetch", "catalog", "model", "effort", "fetch", "subscribe", "send"]);
  assistant(resumed, '{"ok":true}', "final-json");
  complete(resumed);
  assert.deepEqual(await next.completion, { kind: "answered", answer: '{"ok":true}', historyId: "own-turn" });
  await resumeAttempt.closed;
});
test("Paseo correlates edit patches and write results to the admitted Turn and call ID", async () => {
  const fake = new NativeFixture();
  const attempt = fresh(fake);
  const session = await attempt.result;
  const patch = "@@ -1 +1 @@\n-before\n+after";
  const filePath = " src/edited.ts ";
  const edit = { type: "tool_call", callId: "edit-1", name: "edit", error: null } as const;
  const start = { ...edit, status: "running", detail: { type: "edit", filePath } } as const;
  const done = { ...edit, status: "completed", detail: { ...start.detail, unifiedDiff: patch } } as const;
  timeline(fake, { ...start, callId: "foreign" }, 10, "other-turn");
  timeline(fake, start, 11);
  timeline(fake, done, 12);
  timeline(fake, done, 13);
  const write = { type: "tool_call", callId: "write-1", name: "write", error: null } as const;
  const written = { type: "write", filePath: "src/written.ts", content: "written file body" } as const;
  timeline(fake, { ...write, status: "completed", detail: written }, 14);
  const sparse = { ...write, callId: "write-2" };
  timeline(fake, { ...sparse, status: "running", detail: written }, 15);
  timeline(fake, { ...sparse, status: "completed", detail: { type: "write", filePath: written.filePath } }, 16);
  const pending = { ...write, callId: "write-3" };
  timeline(fake, { ...pending, status: "running", detail: { type: "write", filePath: "" } }, 17);
  timeline(fake, { ...pending, status: "completed", detail: written }, 18);
  assistant(fake, "done", "answer", fake.turnId, 19);
  complete(fake);
  assert.deepEqual(await session.completion, { kind: "answered", answer: "done", historyId: "own-turn" });
  await attempt.closed;
  const started = { kind: "fileChange", changes: [{ op: "unspecified", path: filePath }] };
  const writeCall = { kind: "fileChange", changes: [{ op: "unspecified", path: "src/written.ts", content: "written file body" }] };
  assert.deepEqual((await narration(session.events)).filter((event) => event.type === "tool"), [
    { type: "tool", phase: "started", id: "edit-1", name: "edit", call: started },
    {
      type: "tool", phase: "completed", id: "edit-1", name: "edit",
      call: { ...started, changes: [{ ...started.changes[0], patch }] }, result: { status: "ok" },
    },
    { type: "tool", phase: "completed", id: "write-1", name: "write", call: writeCall, result: { status: "ok" } },
    { type: "tool", phase: "started", id: "write-2", name: "write", call: writeCall },
    { type: "tool", phase: "completed", id: "write-2", name: "write", call: writeCall, result: { status: "ok" } },
    { type: "tool", phase: "started", id: "write-3", name: "write", call: { kind: "other", display: "write" } },
    { type: "tool", phase: "completed", id: "write-3", name: "write", call: writeCall, result: { status: "ok" } },
  ]);
});

test("Paseo keeps the installed ACP mapper's ambiguous edits generic", async () => {
  const server = dirname(createRequire(import.meta.url).resolve("@getpaseo/server"));
  const { ACPAgentSession } = await import(pathToFileURL(join(server, "agent/providers/acp-agent.js")).href);
  const title = "src/looks-real.ts";
  function capture(located: boolean, initiallyEdit = false): AgentStreamEventPayload[] {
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
  }
  const projected = capture(false);
  assert.deepEqual(projected, capture(true), "the ACP wire does not distinguish a title from a witnessed path");
  const completion = projected[1];
  assert(completion?.type === "timeline" && completion.item.type === "tool_call");
  assert.deepEqual(completion.item.detail, { type: "edit", filePath: title, unifiedDiff: "Done" });
  const fake = new NativeFixture();
  const attempt = fresh(fake);
  const session = await attempt.result;
  [...projected, ...capture(false, true)].forEach((event, index) => {
    assert.equal(event.type, "timeline");
    fake.event({ ...event, turnId: fake.turnId }, 10 + index);
  });
  complete(fake);
  await attempt.closed;
  const generic = { kind: "other", display: title, input: { json: "{}", truncated: false } };
  const edit = { kind: "other", display: "edit" };
  assert.deepEqual((await narration(session.events)).filter((event) => event.type === "tool"), [
    { type: "tool", phase: "started", id: "late-edit", name: title, call: generic },
    { type: "tool", phase: "completed", id: "late-edit", name: title, call: generic, result: { status: "ok" } },
    { type: "tool", phase: "started", id: "edit-from-start", name: "edit", call: edit },
    { type: "tool", phase: "completed", id: "edit-from-start", name: "edit", call: edit, result: { status: "ok" } },
  ]);
});
test("Paseo scopes outcomes and deduplicates sequenced deliveries", async () => {
  const fake = new NativeFixture();
  const attempt = fresh(fake);
  const session = await attempt.result;
  fake.event({ type: "turn_failed", provider: "claude", turnId: "human", error: "other failure" });
  assistant(fake, "kept", "a", "own-turn", 1);
  assistant(fake, "duplicated", "a", "own-turn", 1);
  fake.event({ type: "turn_failed", provider: "claude", turnId: "own-turn", error: "native own failure" }, 2);
  complete(fake);
  assert.deepEqual(await session.completion, { kind: "failed", diagnostic: "native own failure" });
  await attempt.closed;
  assert.equal(fake.calls.includes("cancel"), false);
  const assistants = (await narration(session.events)).filter((event) => event.type === "assistant");
  assert.deepEqual(assistants, [{ type: "assistant", text: "kept" }]);
  const canceled = new NativeFixture();
  const canceledAttempt = fresh(canceled);
  const canceledSession = await canceledAttempt.result;
  canceled.event({ type: "turn_canceled", provider: "claude", turnId: "own-turn", reason: "native cancellation" });
  assert.deepEqual(await canceledSession.completion, { kind: "failed", diagnostic: "native cancellation" });
  await canceledAttempt.closed;
  assert.equal(canceled.calls.includes("cancel"), false);
});
test("Paseo observation invalidation fails honestly and control failure survives client cleanup failure", async () => {
  const invalidated = new NativeFixture();
  const attempt = fresh(invalidated);
  const session = await attempt.result;
  timeline(invalidated, { type: "assistant_message", text: "not complete" }, 1);
  invalidated.invalidate();
  await assert.rejects(session.completion, /timeline was invalidated/u);
  await attempt.closed;
  const broken = new NativeFixture();
  const cancelError = new Error("native current-execution cancellation failed");
  const closeError = new Error("native client close failed");
  broken.cancelFailure = cancelError;
  broken.closeFailure = closeError;
  const brokenAttempt = fresh(broken);
  const brokenSession = await brokenAttempt.result;
  const outcome = assert.rejects(brokenSession.completion, /client retired/u);
  const failed = (error: unknown) =>
    error instanceof AggregateError && error.errors.includes(cancelError) && error.errors.includes(closeError);
  await assert.rejects(brokenAttempt.abort(), failed);
  await assert.rejects(brokenAttempt.closed, failed);
  await outcome;
  assert.equal(broken.closed, true);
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
    const reportExecution = { at: new Date().toISOString() };
    assert.equal((await recordReport(allocated.paths, { ...reportExecution, text: "First Body progress" })).kind, "recorded");
    assistant(first, "first answer");
    complete(first);
    await expectBodySettles(firstBody, "first Paseo Body did not complete");
    assert.equal((await readLatestTurnForBody(allocated.paths, 2))?.end?.outcome.kind, "answered");
    const waking = await owner.admitTell("more work", { tellId: "ordinary-wake" });
    assert.ok(waking.kind === "recorded");
    const receipt = owner.settleTell(waking, wake);
    const second = await launched[1]!.promise;
    await receipt;
    assert.equal(second.sendInput!.agentId, first.agent.id);
    assert.equal((await recordReport(allocated.paths, { ...reportExecution, text: "Retained creation context" })).kind, "recorded");
    const bodySequence = (await readHeart(allocated.paths)).latestBody!.sequence;
    const queued = await owner.admitTell("pending continuation", { tellId: "queued" });
    assert.ok(queued.kind === "recorded");
    const continuation = owner.settleTell(queued, wake);
    await waitForCondition("retained Tell pending behind native work", async () =>
      (await readTell(allocated.paths, "queued"))?.state === "pending");
    assistant(second, "second answer");
    complete(second);
    const third = await launched[2]!.promise;
    assert.ok((await continuation).turn, "submission confirms this continuation's Turn");
    assert.equal(third.sendInput!.agentId, first.agent.id);
    assert.match(third.sendInput!.text, /pending continuation/u);
    assistant(third, "third answer");
    complete(third);
    await expectBodySettles(Promise.all(bodies), "retained Paseo Body did not settle");
    assert.equal((await readHeart(allocated.paths)).latestBody?.sequence, bodySequence);
    for (const id of ["ordinary-wake", "queued"]) {
      const tell = await readTell(allocated.paths, id);
      assert.ok(tell?.binding);
      const turn = await readTurn(allocated.paths, tell.binding.turnSequence);
      assert.deepEqual([tell?.state, turn?.bodySequence, turn?.end?.outcome.kind], ["told", bodySequence, "answered"]);
    }
    assert.equal(clients.filter((client) => client.createInput !== undefined).length, 1);
    assert.equal((await activitySlice(allocated.paths)).rows.filter((row) => row.kind === "report").length, 2);
    assert.ok(clients.every((client) => client.closed));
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
  readonly agent = nativeAgent();
  private readonly messages = new Set<Parameters<DaemonTransport["onMessage"]>[0]>();
  private readonly opens = new Set<() => void>();
  private readonly closes = new Set<Parameters<DaemonTransport["onClose"]>[0]>();
  private readonly errors = new Set<Parameters<DaemonTransport["onError"]>[0]>();
  cancelError: string | null = null;
  closed = false;
  private sequence = 0;
  private submitted: Extract<SessionInboundMessage, { type: "send_agent_message_request" }> | undefined;
  createClient(config: DaemonClientConfig): DaemonClient {
    const bind = <T>(set: Set<T>, handler: T) => {
      set.add(handler);
      return () => { set.delete(handler); };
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
      onMessage: (handler) => bind(this.messages, handler),
      onOpen: (handler) => bind(this.opens, handler),
      onClose: (handler) => bind(this.closes, handler),
      onError: (handler) => bind(this.errors, handler),
    };
    return new DaemonClient({
      ...config,
      transportFactory: () => {
        queueMicrotask(() => {
          for (const handler of this.opens) handler();
        });
        return transport;
      },
    });
  }
  private reply(message: SessionOutboundMessage): void {
    const admitted = SessionOutboundMessageSchema.parse(message);
    for (const handler of this.messages) handler(JSON.stringify({ type: "session", message: admitted }), false);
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
          models: [{ provider: "claude", id: "native-model", label: "Native model",
            thinkingOptions: [{ id: "high", label: "High" }] }] } });
      case "set_agent_model_request":
        this.agent.model = message.modelId;
        this.agent.runtimeInfo!.model = message.modelId;
        return this.reply({ type: "set_agent_model_response",
          payload: { requestId: message.requestId, agentId: this.agent.id, accepted: true, error: null } });
      case "set_agent_thinking_request":
        this.agent.effectiveThinkingOptionId = message.thinkingOptionId;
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
  event(event: AgentStreamEventPayload): void {
    this.reply({ type: "agent_stream", payload: { subscriptionId: "own-timeline", agentId: this.agent.id,
      timestamp: "2026-10-15T00:00:01.000Z", seq: ++this.sequence, epoch: "wire-epoch", event } });
  }
  listenerCount(): number { return this.messages.size + this.opens.size + this.closes.size + this.errors.size; }
}
function wireTimeline(wire: PinnedProtocolFixture, turnId: string, item: TimelineEvent["item"]): void {
  wire.event({ type: "timeline", provider: "claude", turnId, item });
}
function pinned(wire: PinnedProtocolFixture) {
  return createPaseoProvider({ name: "paseo", kind: "paseo" }, { createClient: (config) => wire.createClient(config) });
}
test("actual pinned RPC and timeline client applies selectors but admits only its canonical own turn",
  { timeout: 10_000 }, async () => {
    const wire = new PinnedProtocolFixture();
    const attempt = startAdapter(pinned(wire), { model: "native-model", effort: "high" });
    const admitted = settlementProbe(attempt.result, () => "admitted");
    await wire.sent.promise;
    wireTimeline(wire, "other-writer", { type: "user_message", text: "human", clientMessageId: "unrelated" });
    wire.event({ type: "turn_completed", provider: "claude", turnId: "other-writer" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(admitted(), null);
    wire.admit();
    const session = await attempt.result;
    assert.equal(session.admission.fence, "wire-own-turn");
    assert.deepEqual(wire.requests.map((request) => request.type), [
      "agent.create.request", "list_provider_models_request", "set_agent_model_request", "set_agent_thinking_request",
      "fetch_agent_request", "agent.timeline.set_subscription.request", "send_agent_message_request"]);
    const creation = wire.requests[0]!;
    if (creation.type !== "agent.create.request") throw new Error("expected agent creation");
    assert.deepEqual([creation.initialPrompt, creation.autoArchive], [undefined, false]);
    wireTimeline(wire, "wire-own-turn", { type: "assistant_message", messageId: "answer", text: "wire answer" });
    wire.event({ type: "turn_completed", provider: "claude", turnId: "wire-own-turn" });
    assert.deepEqual(await session.completion, { kind: "answered", answer: "wire answer", historyId: "wire-own-turn" });
    await attempt.closed;
    assert.equal(wire.requests.some((request) => request.type === "cancel_agent_request"), false);
    assert.deepEqual([wire.closed, wire.listenerCount()], [true, 0]);
  });
test("actual pinned native cancellation failure remains distinct from successful client cleanup",
  { timeout: 10_000 }, async () => {
    const wire = new PinnedProtocolFixture();
    wire.cancelError = "native session-wide cancel refused";
    const attempt = startAdapter(pinned(wire));
    await wire.sent.promise;
    wire.admit();
    const session = await attempt.result;
    const outcome = assert.rejects(session.completion, /client retired/u);
    await assert.rejects(attempt.abort(), /native session-wide cancel refused/u);
    await assert.rejects(attempt.closed, /native session-wide cancel refused/u);
    await outcome;
    const cancel = wire.requests.find((request) => request.type === "cancel_agent_request");
    assert.ok(cancel !== undefined);
    assert.deepEqual(Object.keys(cancel).sort(), ["agentId", "requestId", "type"]);
    assert.deepEqual([wire.closed, wire.listenerCount()], [true, 0]);
  });
// An actual local socket endpoint, not a Paseo daemon. It either holds the
// upgrade open or establishes a WebSocket whose close handshake the test gates.
async function socketEndpoint(context: TestContext, handshake: boolean) {
  const server = createServer();
  const accepted = deferred<Duplex>();
  const peers = new Set<Duplex>();
  let bytes = 0;
  server.on("upgrade", (request, peer) => {
    peers.add(peer);
    peer.on("error", () => undefined);
    peer.on("end", () => peer.end());
    peer.on("data", (chunk: Buffer) => { bytes += chunk.length; });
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
  return { url: `ws://127.0.0.1:${address.port}/ws`, accepted: accepted.promise, bytes: () => bytes };
}
// Observe the real runtime socket used by the actual pinned client without
// changing production injection APIs or depending on a transitive WS package.
function observeSockets(context: TestContext) {
  const NativeWebSocket = globalThis.WebSocket;
  const opened = deferred<void>();
  const sockets: WebSocket[] = [];
  const closeErrors: unknown[] = [];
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
      try {
        super.close(code, reason);
      } catch (error) {
        closeErrors.push(error);
        throw error;
      }
    }
  }
  globalThis.WebSocket = ObservedWebSocket;
  context.after(() => { globalThis.WebSocket = NativeWebSocket; });
  return { sockets, opened: opened.promise, closeErrors, closeCodes };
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
      client.connect = () => {
        const raw = connect();
        const settled = () => { connectSettled = true; };
        void raw.then(settled, settled);
        return raw;
      };
      const close = client.close.bind(client);
      client.close = async () => {
        await close();
        logicalClosed.resolve();
      };
      const send = client.sendMessage.bind(client);
      client.sendMessage = async (...args) => {
        prompts += 1;
        return await send(...args);
      };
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
    assert.equal(observed.sockets[0]!.url, endpoint.url);
    assert.equal(observed.sockets[0]!.readyState, WebSocket.OPEN);
    assert.equal(peer.destroyed, false);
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
    assert.equal(real.prompts(), 0);
    assert.deepEqual(socketListeners(observed.sockets[0]!), { open: 0, close: 0, error: 0, message: 0 });
  });
test("pinned connecting cancellation and timeout retire cleanly without prompts or leaked listeners",
  { timeout: 10_000 }, async (context) => {
    const cancelledObserved = observeSockets(context);
    const cancelledEndpoint = await socketEndpoint(context, false);
    const cancelled = actualSocketProvider(cancelledEndpoint.url);
    const cancelledAttempt = startAdapter(cancelled.adapter);
    const cancelledRejected = assert.rejects(cancelledAttempt.result, /provider attempt retired/u);
    await cancelledEndpoint.accepted;
    await cancelledAttempt.abort();
    await cancelledRejected;
    await cancelledAttempt.closed;
    assert.equal(cancelled.connectSettled(), true, "client.close rejects and settles a pending connect");
    assert.deepEqual([cancelled.prompts(), cancelledEndpoint.bytes()], [0, 0]);
    const noListeners = { open: 0, close: 0, error: 0, message: 0 };
    assert.deepEqual(socketListeners(cancelledObserved.sockets[0]!), noListeners);
    const timedObserved = observeSockets(context);
    const timedEndpoint = await socketEndpoint(context, false);
    const timed = actualSocketProvider(timedEndpoint.url, 100);
    const timedAttempt = startAdapter(timed.adapter);
    await assert.rejects(timedAttempt.result, /Connection timed out/u);
    await timedAttempt.closed;
    assert.deepEqual(timedObserved.closeErrors, []);
    assert.ok(timedObserved.closeCodes.includes(1000));
    assert.equal(timed.prompts(), 0);
    assert.deepEqual(socketListeners(timedObserved.sockets[0]!), noListeners);
  });