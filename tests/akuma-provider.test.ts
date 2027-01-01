import { failDispatcherRetirement, nativeEndpoint, opencodeFixture, ownedOpenCode } from "./support/opencode-v2.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import test, { type TestContext } from "node:test";
import type { Query, SDKMessage, SDKUserMessage, SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import * as acp from "@agentclientprotocol/sdk";
import { acpStdioAgent } from "./support/acp-host-fixture.js";
import {
  AGENT_EVENT_QUEUE_LIMIT,
  createProviderAttempt,
  otherToolCall,
  decodeAgentEvent,
  encodeAgentEvent,
  AgentEventChannel,
  noteEvent,
  type AgentEvent,
  type AttemptCustody,
  type DriveInput,
  type ProviderAttempt,
  type ResumeCoordinate,
  type Session,
} from "../src/akuma/provider.js";
import { decodeTellImages } from "../src/akuma/heart/facts.js";
import { KeiyakuError } from "../src/errors.js";
import { createClaudeProvider } from "../src/akuma/providers/claude/index.js";
import { createCodexAppServerProvider } from "../src/akuma/providers/codex-app-server/index.js";
import { createOpencodeProvider } from "../src/akuma/providers/opencode-sdk/index.js";
import { composeHeadlessPermissionConfig } from "../src/akuma/providers/opencode-sdk/session.js";
import * as pi from "@earendil-works/pi-coding-agent";
import { bornWorld, fixtureHost } from "./support/akuma-tell.js";
import { readTell, recordTell } from "../src/akuma/heart/index.js";
import { createPiProvider, type PiSdk } from "../src/akuma/providers/pi/index.js";
import { createAcpProvider, decodeAcpConfig } from "../src/akuma/providers/acp/index.js";
import { createAcpEventState, emitAcpUpdate } from "../src/akuma/providers/acp/events.js";
import { emitClaudeMessage } from "../src/akuma/providers/claude/events.js";
import {
  codexNotificationResult,
  type CodexTurnState,
} from "../src/akuma/providers/codex-app-server/events.js";
import type { LineRpcNotification } from "../src/runtime/proc/line-rpc.js";
import { translatePiEvent, type PiEventState } from "../src/akuma/providers/pi/events.js";
import { ToolObservations } from "../src/akuma/providers/tool-observations.js";
import { providerTurn } from "../src/akuma/providers/turn.js";
import type { StdioProcessExit } from "../src/runtime/proc/stdio.js";
import {
  deferred as promiseBarrier,
  expectBodySettles,
  processExists,
  settlementProbe,
  temporaryDirectory,
  waitForFixtureFile,
  waitForProcessExit,
} from "./support/process.js";

function freshInput(
  text: string | readonly string[],
  extra: Partial<Omit<DriveInput, "launchTells" | "session">> = {},
): DriveInput & { session: { kind: "fresh" } } {
  const launchTells = (typeof text === "string" ? [text] : text)
    .map((text, index) => ({ id: `launch-${index}`, text }));
  return { signal: new AbortController().signal, cwd: "/tmp", options: {}, ...extra, launchTells, session: { kind: "fresh" } };
}

const [png, jpeg, gif, webp] = decodeTellImages([
  { mimeType: "image/png", data: "AQ==" },
  { mimeType: "image/jpeg", data: "Ag==" },
  { mimeType: "image/gif", data: "Aw==" },
  { mimeType: "image/webp", data: "BA==" },
])!;
const nativePng = { type: "image", mimeType: "image/png", data: "AQ==" };
const nativeWebp = { type: "image", mimeType: "image/webp", data: "BA==" };

async function collectEvents(events: AsyncIterable<AgentEvent>, observe?: (event: AgentEvent) => void) {
  const collected: AgentEvent[] = [];
  for await (const event of events) {
    collected.push(event);
    observe?.(event);
  }
  return collected;
}

async function completedAttempt(attempt: ProviderAttempt<Session>, observe?: (event: AgentEvent) => void) {
  const turn = await attempt.result;
  const events = await collectEvents(turn.events, observe);
  const outcome = await turn.completion;
  await attempt.closed;
  return { turn, events, outcome };
}

function drainChannel(channel: AgentEventChannel) {
  channel.end();
  return collectEvents(channel);
}

function eventSink() {
  const channel = new AgentEventChannel();
  const tools = new ToolObservations((event) => channel.emit(event));
  return { channel, tools, drain: () => drainChannel(channel) };
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const PATCH = "@@ -1 +1 @@\n-old\n+new";
const ASTRAL = "\u{1f600}";
const sameError = (expected: Error) => (actual: unknown) => actual === expected;

test("tool observation bounds preserve Unicode and distinguish empty content from absence", () => {
  const edit = (value?: string): AgentEvent => ({
    type: "tool",
    phase: "completed",
    id: "edit",
    name: "edit",
    call: {
      kind: "fileChange",
      changes: [{ op: "update", path: "a.ts", ...(value === undefined ? {} : { patch: value }) }],
    },
    result: { status: "ok", ...(value === undefined ? {} : { output: value }) },
  });
  for (const value of [undefined, "", PATCH]) {
    const event = edit(value);
    assert.deepEqual(decodeAgentEvent(encodeAgentEvent(event)), event);
  }
  const bounded = encodeAgentEvent(edit(ASTRAL.repeat(20_000)));
  assert.ok(bounded.type === "tool" && bounded.phase === "completed" && bounded.call.kind === "fileChange");
  assert.equal(bounded.truncated, true);
  for (const value of [bounded.call.changes[0]?.patch, bounded.result.output]) {
    assert.ok(value !== undefined && value.length <= 16_384 && value.endsWith("\n\u2026[truncated]"));
    assert.doesNotThrow(() => encodeURIComponent(value));
  }
  assert.deepEqual(encodeAgentEvent(bounded), bounded);
});

test("written file content alone marks truncation and preserves empty versus absent", () => {
  const write = (content?: string): AgentEvent => ({
    type: "tool", phase: "completed", id: "write", name: "write",
    call: { kind: "fileChange", changes: [{ op: "add", path: "a.ts", ...(content === undefined ? {} : { content }) }] },
    result: { status: "ok" },
  });
  for (const event of [write(), write("")]) assert.deepEqual(decodeAgentEvent(encodeAgentEvent(event)), event);
  const bounded = encodeAgentEvent(write("a" + ASTRAL.repeat(20_000)));
  assert.ok(bounded.type === "tool" && bounded.call.kind === "fileChange");
  assert.equal(bounded.truncated, true);
  const content = bounded.call.changes[0]?.content;
  assert.equal(content, "a" + ASTRAL.repeat(8_185) + "\n\u2026[truncated]");
  assert.equal(content.length, 16_384);
  assert.deepEqual(encodeAgentEvent(bounded), bounded);
});

test("generic tool arguments stay valid JSON within the byte bound and keep short siblings", () => {
  const start = { type: "tool", phase: "started", id: "bind", name: "bind" } as const;
  const input = { nested: [{ body: (ASTRAL + '"\\\n').repeat(9_000), mode: "ready" }], target: "main", gates: [true, null] };
  for (const call of [otherToolCall(input), { kind: "other", input } as const]) {
    const encoded = encodeAgentEvent({ ...start, call });
    assert.ok(encoded.type === "tool" && encoded.call.kind === "other" && encoded.truncated);
    const json = JSON.stringify(encoded.call.input);
    assert.ok(Buffer.byteLength(json) <= 16_384);
    const { nested, ...siblings } = JSON.parse(json) as typeof input;
    assert.ok(nested[0]);
    const { body, mode } = nested[0];
    assert.ok(body.length > 0 && body.length < input.nested[0]!.body.length);
    assert.doesNotThrow(() => encodeURIComponent(body));
    assert.equal(mode, "ready");
    assert.deepEqual(siblings, { target: "main", gates: [true, null] });
    assert.deepEqual(decodeAgentEvent(encoded), encoded);
  }
  const canonical = { ...start, call: { kind: "other", input: { json: "42", truncated: true } } } as const;
  assert.deepEqual(decodeAgentEvent(encodeAgentEvent(canonical)), canonical);
  const cyclic: { self?: unknown } = {};
  cyclic.self = cyclic;
  assert.deepEqual(otherToolCall(cyclic), { kind: "other" });
});

test("bounded generic arguments keep an exact prefix of numeric IDs", () => {
  const ids = Array.from({ length: 3_000 }, (_, index) => 100_000 + index);
  const event = encodeAgentEvent({ type: "tool", phase: "started", id: "lookup", name: "lookup",
    call: otherToolCall({ ids, mode: "exact" }) });
  assert.ok(event.type === "tool" && event.call.kind === "other" && event.truncated);
  const input = event.call.input;
  assert.ok(input && typeof input === "object" && !Array.isArray(input) && Array.isArray(input.ids));
  assert.ok(input.ids.length > 0 && input.ids.length < ids.length);
  assert.deepEqual(input, { ids: ids.slice(0, input.ids.length), mode: "exact" });
  assert.ok(Buffer.byteLength(JSON.stringify(input)) <= 16_384);
});

test("event overflow preserves current state, FIFO narration, and a resettable loss count", async () => {
  const channel = new AgentEventChannel();
  channel.emit({ type: "session", coordinate: { sessionId: "old" } });
  channel.emit({ type: "model", model: "old" });
  channel.emit({ type: "permission", requests: [{ id: "ask", action: "write", resources: ["file"] }] });
  const state: AgentEvent[] = [
    { type: "session", coordinate: { sessionId: "new" } },
    { type: "model" },
  ];
  const clear = { type: "permission", requests: [] } as const;
  const limit = AGENT_EVENT_QUEUE_LIMIT;
  const narration = Array.from({ length: limit * 2 + 2 }, (_, i) => noteEvent(`note-${i}`));
  for (const event of [...state, { type: "unknown", kind: "terminal_error" } as const, ...narration.slice(0, limit), clear, ...narration.slice(limit)]) {
    channel.emit(event);
  }
  const iterator = channel[Symbol.asyncIterator]();
  for (const event of [...state, noteEvent(`Agent event queue overflow: ${limit + 3} ordinary narration events dropped`), clear]) {
    assert.deepEqual(await iterator.next(), { done: false, value: event });
  }
  const incoming = noteEvent("next loss");
  channel.emit(incoming);
  assert.deepEqual(await drainChannel(channel), [
    ...narration.slice(-limit + 1),
    noteEvent("Agent event queue overflow: 1 ordinary narration events dropped"),
    incoming,
  ]);
});

test("forced retirement reaches resources owned after disposal was requested", async () => {
  const setup = promiseBarrier<void>();
  let custody!: AttemptCustody;
  const attempt = createProviderAttempt(undefined, async (received) => {
    custody = received;
    await setup.promise;
    received.signal.throwIfAborted();
  });
  const result = assert.rejects(attempt.result, /retired/u);
  await Promise.resolve();
  await attempt.forceDispose();
  const calls: string[] = [];
  custody.own({
    closed: Promise.resolve(),
    abort: async () => { calls.push("abort"); },
    forceDispose: async () => { calls.push("force"); },
  });
  setup.resolve();
  await result;
  await attempt.closed;
  assert.deepEqual(calls, ["force"]);
});

test("parent cancellation retains a failed retirement separately from the cancelled result", async () => {
  const parent = new AbortController();
  const ready = promiseBarrier<void>();
  const failure = new Error("physical cleanup failed");
  const attempt = createProviderAttempt(parent.signal, async (custody) => {
    custody.own({
      closed: Promise.resolve(),
      forceDispose: async () => { throw failure; },
    });
    await new Promise<void>((_resolve, reject) => {
      custody.signal.addEventListener("abort", () => reject(custody.signal.reason), { once: true });
      ready.resolve();
    });
  });
  await ready.promise;
  const reason = new Error("parent cancelled");
  parent.abort(reason);
  await assert.rejects(attempt.result, (error) => error === reason);
  await assert.rejects(attempt.closed, (error) => error === failure);
});

test("a throwing terminal flush fences duplicates, ends narration, and still wins retirement", async () => {
  const failure = new Error("terminal flush failed");
  const turn = providerTurn(() => {
    turn.events.emit({ type: "assistant", text: "final narration" });
    throw failure;
  });
  assert.equal(turn.finish({ kind: "answered", answer: "final narration" }), true);
  assert.equal(turn.fail(new Error("late failure")), false);
  await assert.rejects(turn.completion, (error) => error === failure);
  assert.deepEqual(await drainChannel(turn.events), [{ type: "assistant", text: "final narration" }]);
});

function fakeAcp(root: string, mode: "arguments" | "config" | "cancel" | "images") {
  const executable = join(root, "fake-acp.mjs");
  const path = join(root, "acp-log.jsonl");
  writeFileSync(executable, acpStdioAgent({
    prelude: `
import { appendFileSync } from "node:fs";
import { spawn } from "node:child_process";
const mode = process.env.ACP_TEST_MODE;
const log = (event) => appendFileSync(process.env.ACP_TEST_LOG, JSON.stringify(event) + "\\n");
const selected = { model: "default", thinking: "max" };
const select = (id, values) => ({
  type: "select", id, name: id, currentValue: selected[id],
  options: values.map((value) => ({ value, name: value })),
});
const configOptions = () => [
  select("model", ["default", "k28"]),
  select("thinking", selected.model === "k28" ? ["low", "max"] : ["max"]),
];`,
    initialize: `({ params }) => {
      if (mode === "cancel") {
        const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
        log({ kind: "descendant", pid: child.pid });
      }
      return { protocolVersion: params.protocolVersion, agentCapabilities: {
        loadSession: true, ...(mode === "images" ? { promptCapabilities: { image: true } } : {}),
      } };
    }`,
    sessionNew: '() => ({ sessionId: "fresh-session" })',
    sessionLoad: `({ params }) => {
      log({ kind: "load", params });
      return { configOptions: configOptions() };
    }`,
    extraHandlers: `.onRequest(acp.methods.agent.session.setConfigOption, ({ params }) => {
      log({ kind: "config", params });
      const option = configOptions().find((entry) => entry.id === params.configId);
      if (!option?.options.some(({ value }) => value === params.value)) throw new Error("invalid session option");
      selected[params.configId] = params.value;
      return { configOptions: configOptions() };
    })`,
    prompt: `async ({ params, client }) => {
      log({ kind: "prompt", params, argv: process.argv.slice(2) });
      if (mode === "cancel") return await new Promise(() => {});
      const update = (text, sessionId = params.sessionId) => client.notify(acp.methods.client.session.update, {
        sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
      });
      await update("wrong answer", "foreign");
      await update("complete ");
      await update("answer");
      return { stopReason: "end_turn" };
    }`,
  }));
  const config = mode === "config"
    ? { modelConfigId: "model", effortConfigId: "thinking" }
    : { modelArg: "--model", effortArg: "--effort", systemPromptArg: "--system-prompt" };
  const provider = createAcpProvider({
    name: "test-acp", kind: "acp", executable: process.execPath,
    config: { argvBefore: [executable], argvAfter: ["stdio"], ...config },
    env: { ACP_TEST_LOG: path, ACP_TEST_MODE: mode },
  });
  return { provider, records: () => (existsSync(path) ? readWireLog(path) : []) };
}

function readWireLog(path: string): Record<string, unknown>[] {
  return readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line));
}

const acpAnswer = { kind: "answered", answer: "complete answer" };

test("ACP stdio preserves fresh arguments, exact resume, and model-before-effort", async (t) => {
  const cwd = temporaryDirectory(t, "keiyaku-acp-");
  const fresh = fakeAcp(cwd, "arguments");
  const { events, outcome } = await completedAttempt(fresh.provider.start(freshInput(["build", "test"], {
    cwd, options: { model: "grok-4", effort: "high", systemPrompt: "Be precise." },
  })));
  assert.deepEqual(outcome, acpAnswer);
  assert.deepEqual(events.find((event) => event.type === "session")?.coordinate, { sessionId: "fresh-session" });
  assert.deepEqual(events.filter((event) => event.type === "assistant"), [{ type: "assistant", text: "complete answer" }]);
  const records = [{
    kind: "prompt", params: { sessionId: "fresh-session", prompt: [{ type: "text", text: "build\n\ntest" }] },
    argv: ["--model", "grok-4", "--effort", "high", "--system-prompt", "Be precise.", "stdio"],
  }];
  assert.deepEqual(fresh.records(), records);
  const unsupported = fresh.provider.start(freshInput("build", { runtimeInstructions: "current actor" }));
  await assert.rejects(unsupported.result, /no verified native runtime-instruction channel/u);
  await unsupported.closed;
  assert.deepEqual(fresh.records(), records);

  const resumed = fakeAcp(temporaryDirectory(t, "keiyaku-acp-resume-"), "config");
  const sessionId = "retained-session";
  assert.equal(resumed.provider.fork, undefined);
  const result = await completedAttempt(resumed.provider.resume!({
    ...freshInput("continue", { cwd, options: { model: "k28", effort: "low" } }),
    session: { kind: "resume", coordinate: { sessionId } },
  }));
  assert.deepEqual(result.outcome, acpAnswer);
  assert.deepEqual(resumed.records().map((entry) => entry.kind), ["load", "config", "config", "prompt"]);
  assert.deepEqual(resumed.records().slice(1, 3).map((entry) => entry.params), [
    { sessionId, configId: "model", value: "k28" }, { sessionId, configId: "thinking", value: "low" },
  ]);
  assert.equal((resumed.records()[0]?.params as { sessionId: string }).sessionId, sessionId);
});

test("ACP gates image launch on advertised prompt capability", async (t) => {
  const cwd = temporaryDirectory(t, "keiyaku-acp-images-");
  const input = {
    ...freshInput("", { cwd }),
    launchTells: [{ id: "one", text: "compare", images: [png!] }, { id: "two", text: "", images: [webp!] }],
  };
  const supported = fakeAcp(cwd, "images");
  const { turn, outcome } = await completedAttempt(supported.provider.start(input));
  assert.equal(turn.tell, undefined);
  assert.deepEqual(outcome, acpAnswer);
  assert.deepEqual(supported.records().map((entry) => entry.params), [{
    sessionId: "fresh-session", prompt: [{ type: "text", text: "compare" }, nativePng, nativeWebp],
  }]);

  const unsupported = fakeAcp(temporaryDirectory(t, "keiyaku-acp-no-images-"), "arguments");
  const refused = unsupported.provider.start(input);
  await assert.rejects(refused.result, /ACP session does not support image attachments/u);
  await refused.closed;
  assert.deepEqual(unsupported.records(), []);
});

test("ACP preserves invocation input across completion replay and refuses conflicting selection", () => {
  const config = { argvBefore: ["serve"], argvAfter: ["stdio"], modelConfigId: "model" };
  assert.throws(() => decodeAcpConfig({ ...config, modelArg: "--model" }), KeiyakuError);
  const events: AgentEvent[] = [];
  const emit = (event: AgentEvent) => void events.push(event);
  const state = createAcpEventState(emit);
  const update = (value: acp.SessionUpdate) => emitAcpUpdate(value, state, emit);
  update({ sessionUpdate: "tool_call", toolCallId: "call", title: "future", kind: "other", rawInput: null });
  const done = { sessionUpdate: "tool_call_update", toolCallId: "call", status: "completed", rawInput: {} } as const;
  update(done);
  update(done);
  assert.deepEqual(events.map((event) => event.type === "tool" && [event.phase, event.id, event.call]), [
    ["started", "call", { kind: "other", input: null }], ["completed", "call", { kind: "other", input: null }],
  ]);
});

test("ACP keeps witnessed edit and delete text alongside fetch targets", () => {
  const events: AgentEvent[] = [];
  const emit = (event: AgentEvent) => void events.push(event);
  const state = createAcpEventState(emit);
  const update = (value: acp.SessionUpdate) => emitAcpUpdate(value, state, emit);
  update({ sessionUpdate: "tool_call", toolCallId: "edit", title: "edit", kind: "edit", locations: [{ path: "a.ts" }] });
  update({ sessionUpdate: "tool_call_update", toolCallId: "edit", status: "completed",
    content: [{ type: "diff", path: "a.ts", oldText: "before", newText: "" }] });
  update({ sessionUpdate: "tool_call", toolCallId: "delete", title: "delete", kind: "delete", status: "completed",
    rawInput: { filePath: "b.ts", oldString: "gone" } });
  update({ sessionUpdate: "tool_call", toolCallId: "fetch", title: "fetch", kind: "fetch", status: "completed",
    rawInput: { url: "https://example.com", prompt: "Extract links" } });
  assert.deepEqual(events.filter((event) => event.type === "tool" && event.phase === "completed").map(({ call }) => call), [
    { kind: "fileChange", changes: [{ op: "update", path: "a.ts", oldText: "before", newText: "" }] },
    { kind: "fileChange", changes: [{ op: "delete", path: "b.ts", oldText: "gone" }] },
    { kind: "fetch", url: "https://example.com", prompt: "Extract links" },
  ]);
});

test("ACP forced disposal retires the owned process tree", async (t) => {
  const cwd = temporaryDirectory(t, "keiyaku-acp-cancel-");
  const fake = fakeAcp(cwd, "cancel");
  const attempt = fake.provider.start(freshInput("wait", { cwd }));
  t.after(() => attempt.forceDispose());
  const turn = await attempt.result;
  const pid = Number(fake.records().find((record) => record.kind === "descendant")?.pid);
  assert.ok(pid > 0 && processExists(pid));
  await attempt.forceDispose();
  assert.equal((await turn.completion).kind, "failed");
  await attempt.closed;
  await waitForProcessExit(pid);
});

test("ACP retains a failed cancel write in custody when a native answer wins", { timeout: 5_000 }, async () => {
  const inbound = new PassThrough();
  const output = new PassThrough();
  const prompt = promiseBarrier<void>();
  const exited = promiseBarrier<StdioProcessExit>();
  const cancelWrite = promiseBarrier<(error: Error) => void>();
  const sessionId = "controlled-session";
  const app = acp.agent({ name: "controlled-acp" })
    .onRequest(acp.methods.agent.initialize, ({ params }) => ({ protocolVersion: params.protocolVersion }))
    .onRequest(acp.methods.agent.session.new, () => ({ sessionId }))
    .onRequest(acp.methods.agent.session.prompt, async ({ client }) => {
      await client.notify(acp.methods.client.session.update, {
        sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer" } },
      });
      await prompt.promise;
      return { stopReason: "end_turn" };
    });
  app.connect(acp.ndJsonStream(Writable.toWeb(output), Readable.toWeb(inbound) as ReadableStream<Uint8Array>));
  const input = new Writable({
    highWaterMark: 1,
    write(chunk: Buffer, _encoding, done) {
      const message = JSON.parse(chunk.toString());
      if (message.method === "session/cancel") {
        assert.deepEqual(message.params, { sessionId });
        cancelWrite.resolve(done);
      } else inbound.write(chunk, done);
    },
  });
  const retire = async () => exited.resolve({ code: 0, signal: null, stderr: "" });
  const attempt = createAcpProvider({
    name: "controlled", kind: "acp", executable: "controlled", config: { argvBefore: [], argvAfter: [] },
  }, {
    spawnProcess: () => ({ input, output, exited: exited.promise, endInputAndDrain: retire, close: retire }),
  }).start(freshInput("build"));
  const turn = await attempt.result;
  const error = new Error("ACP cancel transport rejected the write");
  const abort = assert.rejects(attempt.abort(), sameError(error));
  const closed = assert.rejects(attempt.closed, sameError(error));
  const failWrite = await cancelWrite.promise;
  prompt.resolve();
  assert.deepEqual(await turn.completion, { kind: "answered", answer: "answer" });
  failWrite(error);
  await Promise.all([abort, closed, exited.promise]);
});

test("OpenCode retains its native answer boundary and file changes", async (t) => {
  const native = opencodeFixture(t);
  native.controls.onPrompt = (id) => {
    native.started(id);
    for (const [id, name, input, metadata] of [
      ["bare.ts", "write", { filePath: "bare.ts", content: "bare body" }, {}],
      ["new.ts", "write", { path: "new.ts", content: "" }, { files: [{ file: "new.ts", status: "added", additions: 0, deletions: 0 }] }],
      ["old.ts", "write", { filePath: "old.ts", content: "updated body" }, { files: [{ file: "old.ts", status: "modified", patch: PATCH }] }],
      ["edit", "edit", { filePath: "edit.ts", oldString: "before", newString: "after" },
        { files: [{ file: "edit.ts", status: "modified" }] }],
      ["fetch", "webfetch", { url: "https://example.com" }, {}],
    ] as const) {
      const item = { assistantMessageID: "msg_assistant", id };
      native.push("session.tool.input.started", { ...item, name });
      native.push("session.tool.called", { ...item, input, executed: false });
      native.push("session.tool.success", { ...item, metadata, content: [], executed: false });
    }
    native.complete();
  };
  const attempt = createOpencodeProvider(undefined, native.open).start(freshInput(["build", "check"]));
  const { turn, outcome, events } = await completedAttempt(attempt);
  await native.retired();
  assert.equal(turn.admission.fence, native.prompts[0]?.body.id);
  assert.equal(native.prompts[0]?.body.text, "build\n\ncheck");
  assert.deepEqual(outcome, { kind: "answered", answer: "answer", historyId: "msg_terminal" });
  assert.deepEqual(events.filter((event) => event.type === "model"), [{ type: "model", model: "vendor/model" }]);
  const completed = events.filter((event) => event.type === "tool" && event.phase === "completed");
  assert.deepEqual(completed.map(({ call }) => call), [
    { kind: "fileChange", changes: [{ op: "unspecified", path: "bare.ts", content: "bare body" }] },
    { kind: "fileChange", changes: [{ op: "add", path: "new.ts", diffstat: { added: 0, removed: 0 }, content: "" }] },
    { kind: "fileChange", changes: [{ op: "update", path: "old.ts", patch: PATCH }] },
    { kind: "fileChange", changes: [{ op: "update", path: "edit.ts", oldText: "before", newText: "after" }] },
    { kind: "fetch", url: "https://example.com" },
  ]);
});

test("an OpenCode image refusal does not poison co-batched or later text Tells", async (t) => {
  for (const coBatched of [false, true]) await t.test(coBatched ? "co-batched text" : "later text wake", async (t) => {
    const native = opencodeFixture(t);
    native.controls.onPrompt = (id) => {
      native.started(id);
      native.complete();
    };
    const adapter = createOpencodeProvider(undefined, native.open);
    const now = "2026-10-01T00:00:00.000Z";
    const { spawn, bodies } = fixtureHost(t, adapter, now);
    const { akuma, allocated: { paths } } = await bornWorld(temporaryDirectory(t, "kei-image-refusal-"), "1a6e0003", async (launch) => {
      if (coBatched) await recordTell(launch.paths, { kind: "tell", id: "text", body: "keep working", recordedAt: now });
      return await spawn(launch);
    });
    const gif = { mimeType: "image/gif", data: "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" } as const;
    const image = await akuma.tell("", { images: [gif], wait: true, timeoutMs: 5_000 });
    assert.deepEqual(image, {
      kind: "failed", akumaId: akuma.id, tellId: image.tellId, undelivered: true,
      errors: ["opencode-sdk does not support image attachments"],
    });
    await Promise.all(bodies);
    assert.deepEqual((await readTell(paths, image.tellId))?.deliveries, []);
    if (!coBatched) {
      assert.equal(native.prompts.length, 0);
      const text = await akuma.tell("keep working", { wait: true, timeoutMs: 5_000 });
      assert.equal(text.kind, "told");
      assert.equal(text.outcome?.state, "done");
      await Promise.all(bodies);
    }
    assert.deepEqual(native.prompts.map(({ body }) => body.text), ["keep working"]);
    const idle = await akuma.wait({ timeoutMs: 0 });
    assert.equal(idle.status.state, "done");
    assert.ok(!("pending" in idle.status));
  });
});

test("OpenCode v2 composes headless permission rules below caller actions", () => {
  const base = composeHeadlessPermissionConfig();
  assert.deepEqual(base, { permissions: [
    { action: "external_directory", resource: "*", effect: "allow" },
    { action: "read", resource: "*", effect: "allow" },
    { action: "question", resource: "*", effect: "deny" },
  ] });
  const caller = { model: "vendor/model", permissions: [{ action: "question", resource: "*", effect: "allow" }] };
  assert.deepEqual(composeHeadlessPermissionConfig(caller), {
    model: "vendor/model", permissions: [
      { action: "external_directory", resource: "*", effect: "allow" },
      { action: "read", resource: "*", effect: "allow" },
      ...caller.permissions,
    ],
  });
  assert.equal(caller.permissions.length, 1);
  assert.throws(() => composeHeadlessPermissionConfig({ permissions: "allow" }), /ruleset/u);
});

test("OpenCode cancellation before readiness proves the actor-scoped child exited", async (t) => {
  const cwd = temporaryDirectory(t, "keiyaku-opencode-headless-");
  const owned = ownedOpenCode(t, cwd);
  const controller = new AbortController();
  const attempt = createOpencodeProvider({
    name: "opencode-sdk", kind: "opencode-sdk", executable: owned.executable,
    env: { OPEN_CODE_FIXTURE_STALL: "readiness" },
  }).start(freshInput("never submit", {
    cwd, signal: controller.signal, execution: { akumaId: "aku/worker/4321abcd", world: cwd },
  }));
  const refused = assert.rejects(attempt.result, /aborted/u);
  const { pid, env } = await owned.child();
  controller.abort();
  await refused;
  await attempt.closed;
  assert.equal(processExists(pid), false);
  assert.deepEqual(JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? "null"), composeHeadlessPermissionConfig());
  assert.equal(env.KEIYAKU_ACTOR_WORLD, cwd);
  assert.equal(env.KEIYAKU_ACTOR_ID, "aku/worker/4321abcd");
});

test("OpenCode surface keeps native fork evidence and reports connection retirement failure", async (t) => {
  const failure = /dispatcher close failed/u;
  const destroyed = failDispatcherRetirement(t, "OpenCode dispatcher close failed");
  const waiting = promiseBarrier<void>();
  const pending = nativeEndpoint(t, (request) => {
    assert.equal(request.url, "/api/info");
    waiting.resolve();
  });
  const resume = createOpencodeProvider(undefined, pending.open).resume!({
    ...freshInput("wait"), session: { kind: "resume", coordinate: { sessionId: "session-resume" } },
  });
  const resumeFailure = Promise.all([assert.rejects(resume.result, failure), assert.rejects(resume.closed, failure)]);
  await waiting.promise;
  await assert.rejects(resume.forceDispose(), failure);
  await resumeFailure;
  await pending.retired();
  assert.equal(destroyed.mock.callCount(), 1);

  const native = opencodeFixture(t);
  const boundary = "msg_terminal";
  native.messages.set(boundary, { id: boundary, type: "idle", outcome: "succeeded", time: { created: 2 } });
  const fork = createOpencodeProvider(undefined, native.open).fork!({
    session: { sessionId: native.id }, at: boundary, cwd: "/tmp",
  });
  const forkRetired = assert.rejects(fork.closed, failure);
  assert.deepEqual(await fork.result, { session: { sessionId: "ses_child" } });
  await forkRetired;
  await native.retired();
  assert.equal(destroyed.mock.callCount(), 2);
});

type PiEvent = Parameters<typeof translatePiEvent>[0];
type NativePiEvent = Record<string, unknown>;

const piAnswer = { type: "message_end", message: {
  role: "assistant", provider: "vendor", model: "actual", content: [{ type: "text", text: "done" }],
} };

function fakePi(events: NativePiEvent[] = [], hold = false, imageModel = false) {
  const settingsManager = pi.SettingsManager.inMemory({});
  const prompt = promiseBarrier<void>();
  const prompts: unknown[][] = [];
  const steered: NativePiEvent[] = [];
  const listeners = new Set<(event: NativePiEvent) => void>();
  const calls: string[] = [];
  const subscribe = (listener: (event: NativePiEvent) => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const manager = {
    getLeafId: () => "entry-final",
    createBranchedSession: (id: string) => {
      calls.push("fork " + id);
      return "/sessions/child.jsonl";
    },
  };
  const session = {
    sessionFile: "/sessions/pi.jsonl",
    sessionId: "pi-session",
    sessionManager: manager,
    settingsManager,
    ...(imageModel ? { model: { id: "vision", provider: "vendor", input: ["text", "image"] } } : {}),
    extensionRunner: { emit: async () => {}, onError: () => () => {} },
    bindExtensions: async () => {},
    abort: async () => {},
    dispose: () => { calls.push("disposed"); },
    agent: { steeringMode: "one-at-a-time", steer: (message: NativePiEvent) => steered.push(message), subscribe },
    subscribe,
    async prompt(...args: unknown[]) {
      prompts.push(args);
      if (hold) await prompt.promise;
      for (const event of events) for (const listener of listeners) listener(event);
    },
  };
  const services = {
    modelRuntime: {
      getModel(provider: string, id: string) {
        calls.push(provider + "/" + id);
        return id === "missing" ? undefined : { provider, id };
      },
    },
    resourceLoader: {
      getExtensions: () => ({ errors: [], runtime: { invalidate: () => calls.push("invalidated") } }),
    },
  };
  const sdk: PiSdk = {
    createEventBus: pi.createEventBus,
    createBashToolDefinition: () => ({ name: "fixture-bash" }) as ReturnType<PiSdk["createBashToolDefinition"]>,
    createAgentSessionFromServices: async (options) => {
      assert.equal(options.services, services);
      return { session } as never;
    },
    createAgentSessionServices: async () => services as never,
    getAgentDir: () => "/agent",
    SessionManager: {
      create: () => manager,
      open(path: string) {
        calls.push("open " + path);
        return manager;
      },
    } as never,
  };
  return {
    provider: createPiProvider(undefined, async () => sdk),
    calls, prompts, steered, finish: prompt.resolve, listeners, settingsManager,
    emit: (event: NativePiEvent) => { for (const listener of listeners) listener(event); },
  };
}

test("Pi uses exact session-file coordinates and reports the native model, not the selection", async () => {
  const { provider, calls, listeners, prompts } = fakePi([
    { type: "summarization_retry_scheduled", errorMessage: "temporarily unavailable" },
    { type: "compaction_end", result: { summary: "private summary" }, aborted: false },
    piAnswer,
  ]);
  const answer = { kind: "answered", answer: "done", historyId: "entry-final" };
  const model = "dot-router/dots-dot";
  const result = await completedAttempt(provider.start(freshInput("work", { options: { model } })));
  assert.deepEqual(result.outcome, answer);
  assert.deepEqual(result.events, [
    { type: "session", coordinate: { sessionId: "pi-session", sessionFile: "/sessions/pi.jsonl" } },
    noteEvent("temporarily unavailable"), noteEvent("Context compacted"),
    { type: "model", model: "vendor/actual" }, { type: "assistant", text: "done" },
  ]);
  const session = { sessionFile: "/sessions/source.jsonl" };
  const resume = (coordinate: ResumeCoordinate) =>
    provider.resume!({ ...freshInput("continue"), session: { kind: "resume", coordinate } });
  assert.deepEqual((await completedAttempt(resume(session))).outcome, answer);
  const fork = provider.fork!({ session, at: "entry-exact", cwd: "/work" });
  assert.deepEqual(await fork.result, { session: { sessionFile: "/sessions/child.jsonl" } });
  await fork.closed;
  const wrong = { sessionId: "pi-session" };
  const refused = resume(wrong);
  await assert.rejects(refused.result, /requires sessionFile/u);
  await refused.closed;
  const wrongFork = provider.fork!({ session: wrong, at: "entry-exact", cwd: "/work" });
  await assert.rejects(wrongFork.result, /requires sessionFile/u);
  await wrongFork.closed;
  const unavailable = provider.start(freshInput("work", { options: { model: "vendor/missing" } }));
  await assert.rejects(unavailable.result, /Pi model .* is unavailable/u);
  await unavailable.closed;
  assert.equal(listeners.size, 0);
  assert.deepEqual(prompts, [["work"], ["continue"]]);
  assert.deepEqual(calls, [model, "disposed", "open /sessions/source.jsonl", "disposed", "open /sessions/source.jsonl",
    "fork entry-exact", "vendor/missing", "invalidated"]);
});

test("Pi submits native launch and live images without weakening receipt identity", async () => {
  for (const text of ["/literal", ""]) {
    const fake = fakePi([piAnswer], true, true);
    const tell = { id: "vision", text, images: [png!, webp!] };
    const attempt = fake.provider.start({ ...freshInput(""), launchTells: [tell] });
    try {
      const turn = await attempt.result;
      assert.deepEqual(fake.prompts, [[text, { images: [nativePng, nativeWebp], expandPromptTemplates: false }]]);
      const receipt = turn.tell!(tell);
      const settled = settlementProbe(receipt, ({ kind }) => kind);
      const message = fake.steered[0]!;
      assert.deepEqual(message.content, [...(text ? [{ type: "text", text }] : []), nativePng, nativeWebp]);
      fake.emit({ type: "message_end", message: { ...message } });
      await tick();
      assert.equal(settled(), null);
      fake.emit({ type: "message_end", message });
      assert.deepEqual(await receipt, { kind: "accepted", fence: "pi-session:vision" });
    } finally {
      fake.finish();
      await attempt.closed;
    }
  }
});

test("Pi's effective model and image policy refuse launch and live images before admission", async (t) => {
  for (const blocked of [false, true]) await t.test(blocked ? "images blocked" : "text-only model", async (t) => {
    const root = temporaryDirectory(t, "keiyaku-pi-image-capability-");
    const settingsManager = pi.SettingsManager.inMemory({ images: { blockImages: blocked } });
    const modelRuntime = await pi.ModelRuntime.create({
      credentials: {
        read: async () => undefined, list: async () => [],
        modify: async () => assert.fail("offline fixture must not write credentials"),
        delete: async () => assert.fail("offline fixture must not delete credentials"),
      },
      modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
    });
    const started = promiseBarrier<void>();
    const finish = promiseBarrier<void>();
    let requests = 0;
    const modelId = blocked ? "vision" : "text";
    const provider = createPiProvider(undefined, async () => ({
      ...pi,
      getAgentDir: () => root,
      SessionManager: { create: (cwd: string) => pi.SessionManager.create(cwd, root) } as typeof pi.SessionManager,
      createAgentSessionServices: (options) => pi.createAgentSessionServices({
        ...options, settingsManager, modelRuntime,
        resourceLoaderOptions: {
          ...options.resourceLoaderOptions,
          noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
          extensionFactories: [(api: pi.ExtensionAPI) => api.registerProvider("image-policy-fixture", {
            api: "image-policy-fixture", apiKey: "offline", baseUrl: "https://unused.invalid",
            models: [{ id: modelId, name: modelId, input: blocked ? ["text", "image"] : ["text"],
              reasoning: false, contextWindow: 100_000, maxTokens: 128, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
            streamSimple(model) {
              requests++;
              const message = {
                role: "assistant" as const, api: model.api, provider: model.provider, model: model.id,
                content: [{ type: "text" as const, text: "done" }], stopReason: "stop" as const, timestamp: Date.now(),
                usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
              };
              return {
                async *[Symbol.asyncIterator]() {
                  started.resolve();
                  await finish.promise;
                  yield { type: "done", reason: "stop", message };
                },
                result: async () => message,
              } as never;
            },
          })],
        },
      }),
    }));
    const model = `image-policy-fixture/${modelId}`;
    const diagnostic = blocked ? "Pi settings block image attachments" : "Pi session model does not support image attachments";
    const tell = { id: "vision", text: "", images: [png!] };
    const launch = provider.start({ ...freshInput("", { cwd: root, options: { model } }), launchTells: [tell] });
    try {
      await assert.rejects(launch.result, { message: diagnostic, tellIds: [tell.id] });
      await launch.closed;
      assert.equal(requests, 0);

      settingsManager.setBlockImages(false);
      const adapter = { ...provider, start: (input: Parameters<typeof provider.start>[0]) =>
        provider.start({ ...input, options: { ...input.options, model } }) };
      const { spawn, bodies } = fixtureHost(t, adapter, "2026-10-01T00:00:00.000Z");
      const { akuma, allocated: { paths } } = await bornWorld(root, "1a6e0004", spawn);
      const working = akuma.tell("keep working", { wait: true, timeoutMs: 5_000 });
      try {
        await Promise.race([started.promise, working.then(() => assert.fail("Pi settled before native request"))]);
        settingsManager.setBlockImages(blocked);
        const image = await akuma.tell("", {
          images: [{ mimeType: "image/png", data: nativePng.data }], wait: true, timeoutMs: 5_000,
        });
        assert.deepEqual(image, { kind: "failed", akumaId: akuma.id, tellId: image.tellId, undelivered: true, errors: [diagnostic] });
        assert.deepEqual((await readTell(paths, image.tellId))?.deliveries, []);
        assert.equal((await akuma.wait({ timeoutMs: 0 })).status.state, "running");
      } finally {
        finish.resolve();
        await Promise.all(bodies);
      }
      const result = await working;
      assert.equal(result.outcome?.state, "done");
      assert.equal(requests, 1);
    } finally {
      finish.resolve();
      await launch.forceDispose();
    }
  });
});

test("Pi live tells need the exact native message; logical disposal is not native retirement", async () => {
  for (const force of [false, true]) {
    const fake = fakePi([piAnswer], true);
    const attempt = fake.provider.start(freshInput("work"));
    const turn = await attempt.result;
    const unmatched = turn.tell!({ id: "one", text: "same" });
    const settled = settlementProbe(unmatched, ({ kind }) => kind);
    const closed = settlementProbe(attempt.closed, () => "retired");
    let disposing: Promise<void> | undefined;
    try {
      if (force) {
        disposing = attempt.forceDispose();
        assert.deepEqual(await unmatched, { kind: "turn-ended" });
      } else {
        const matched = turn.tell!({ id: "two", text: "same" });
        fake.emit({ type: "message_end", message: { ...fake.steered[0] } });
        fake.emit({ type: "message_end", message: fake.steered[1] });
        assert.deepEqual(await matched, { kind: "accepted", fence: "pi-session:two" });
        fake.emit({ type: "agent_end", messages: [], willRetry: false });
      }
      await tick();
      assert.equal(settled(), force ? "turn-ended" : null);
      assert.equal(closed(), null);
    } finally {
      fake.finish();
      await disposing;
      await attempt.closed;
    }
    assert.deepEqual(await unmatched, { kind: "turn-ended" });
    if (!force) assert.equal((await turn.completion).kind, "answered");
    assert.deepEqual(fake.calls, ["disposed"]);
    assert.equal(fake.listeners.size, 0);
  }
});

test("Pi emits correlated edit evidence once and never treats writes as patches", () => {
  const events: AgentEvent[] = [];
  const emit = (event: AgentEvent) => void events.push(event);
  const state: PiEventState = { answer: "", assistantSeen: false, tools: new ToolObservations(emit) };
  const observe = (event: NativePiEvent) => translatePiEvent(event as PiEvent, state, emit);
  const replacement = { oldText: "old", newText: "" };
  for (const [id, name, args, isError, patch] of [
    ["patched", "edit", { edits: [replacement] }, false, PATCH],
    ["failed", "edit", { edits: [replacement] }, true, undefined],
    ["multiple", "edit", { edits: [replacement, { oldText: "also old", newText: "different" }] }, false, undefined],
    ["written", "write", { content: "not a patch" }, false, undefined],
  ] as const) {
    const call = { toolCallId: id, toolName: name };
    observe({ type: "tool_execution_start", ...call, args: { path: "a.ts", ...args } });
    const end = {
      type: "tool_execution_end", ...call, isError,
      result: { content: [{ type: "text", text: "done" }], ...(patch === undefined ? {} : { details: { patch } }) },
    };
    observe(end);
    observe(end);
  }
  const change = { op: "update", path: "a.ts" };
  const edit = { kind: "fileChange", changes: [{ ...change, ...replacement }] };
  const multiple = { kind: "fileChange", changes: [change] };
  const write = { kind: "fileChange", changes: [{ ...change, content: "not a patch" }] };
  const starts = events.filter((event) => event.type === "tool" && event.phase === "started");
  assert.deepEqual(starts.map(({ call }) => call), [edit, edit, multiple, write]);
  const completions = events.filter((event) => event.type === "tool" && event.phase === "completed");
  assert.deepEqual(completions.map(({ call, result }) => [call, result]), [
    [{ kind: "fileChange", changes: [{ op: "update", path: "a.ts", diffstat: { added: 1, removed: 1 }, patch: PATCH }] },
      { status: "ok", output: "done" }],
    [edit, { status: "error", output: "done" }],
    [multiple, { status: "ok", output: "done" }],
    [write, { status: "ok", output: "done" }],
  ]);
});

const CLAUDE_SESSION = "session-live";
const claudeInit = { type: "system", subtype: "init", session_id: CLAUDE_SESSION } as SDKMessage;
const claudeDone = { type: "result", subtype: "success", session_id: CLAUDE_SESSION, result: "done" } as SDKMessage;

function controlledClaude(tail?: () => Promise<void>) {
  const attached = promiseBarrier<{ opening: SDKUserMessage | undefined; first: Promise<IteratorResult<SDKUserMessage>>; pull: () => Promise<IteratorResult<SDKUserMessage>> }>();
  let receive = promiseBarrier<readonly SDKMessage[] | undefined>();
  const provider = createClaudeProvider(async () => ({
    query({ prompt }) {
      const input = (prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
      const query = (async function* () {
        const { value: opening } = await input.next();
        attached.resolve({ opening, first: input.next(), pull: () => input.next() });
        yield claudeInit;
        for (;;) {
          const batch = await receive.promise;
          if (batch === undefined) break;
          receive = promiseBarrier<readonly SDKMessage[] | undefined>();
          yield* batch;
        }
        await tail?.();
      })() as unknown as Query;
      query.close = () => receive.resolve(undefined);
      return query;
    },
  }));
  return {
    start: (launchTells = freshInput("launch").launchTells) => provider.start({ ...freshInput(""), launchTells }),
    input: attached.promise,
    output: (...messages: SDKMessage[]) => receive.resolve(messages),
  };
}

test("Claude sends Anthropic image blocks on launch and live Tell", async () => {
  const images = [png!, webp!];
  const blocks = [nativePng, nativeWebp].map(({ data, mimeType }) => ({
    type: "image", source: { type: "base64", media_type: mimeType, data },
  }));
  for (const text of ["inspect", ""]) {
    const fake = controlledClaude();
    const tell = { id: "vision", text, images };
    const attempt = fake.start([tell]);
    try {
      const turn = await attempt.result;
      const input = await fake.input;
      const expected = [...(text ? [{ type: "text", text }] : []), ...blocks];
      assert.deepEqual(input.opening?.message.content, expected);
      const receipt = turn.tell!(tell);
      assert.deepEqual((await input.first).value?.message.content, expected);
      const next = input.pull();
      assert.equal((await receipt).kind, "accepted");
      fake.output(claudeDone);
      assert.equal((await next).done, true);
    } finally {
      await attempt.forceDispose();
      await attempt.closed;
    }
  }
});

test("Claude Tell admission requires a post-yield pull, and native failure fences pending Tells", async () => {
  const ended = { kind: "turn-ended" };
  for (const success of [true, false]) {
    const fake = controlledClaude();
    const attempt = fake.start();
    const turn = await attempt.result;
    const input = await fake.input;
    assert.equal(input.opening?.message.content, "launch");
    const submitted = turn.tell!({ id: "one", text: "steer" });
    const settled = settlementProbe(submitted, ({ kind }) => kind);
    assert.equal((await input.first).value?.message.content, "steer");
    await tick();
    assert.equal(settled(), null);
    if (success) {
      fake.output(claudeDone);
      const next = input.pull();
      assert.equal((await submitted).kind, "accepted");
      assert.deepEqual(await turn.completion, { kind: "answered", answer: "done" });
      assert.equal((await next).done, true);
    } else {
      const queued = turn.tell!({ id: "two", text: "queued" });
      fake.output({ type: "result", subtype: "error_during_execution", session_id: CLAUDE_SESSION, errors: ["native failure"] } as SDKMessage);
      assert.deepEqual(await turn.completion, { kind: "failed", diagnostic: "native failure" });
      assert.deepEqual(await Promise.all([submitted, queued, turn.tell!({ id: "three", text: "later" })]), [ended, ended, ended]);
    }
    await attempt.closed;
  }
});

test("Claude settles the native result before Query retirement can fail", { timeout: 5_000 }, async (t) => {
  const tail = promiseBarrier<void>();
  const closing = promiseBarrier<void>();
  const failure = new Error("native Query tail failed");
  t.after(() => tail.resolve());
  const fake = controlledClaude(async () => {
    closing.resolve();
    await tail.promise;
    throw failure;
  });
  const attempt = fake.start();
  const closed = settlementProbe(attempt.closed, () => "retired");
  const retired = assert.rejects(attempt.closed, sameError(failure));
  const turn = await attempt.result;
  fake.output({
    type: "assistant", uuid: "assistant-final", session_id: CLAUDE_SESSION, parent_tool_use_id: null,
    message: { content: [{ type: "text", text: "answer" }] },
  } as unknown as SDKMessage, claudeDone);
  assert.deepEqual(await turn.completion, { kind: "answered", answer: "done", historyId: "assistant-final" });
  await closing.promise;
  assert.equal(closed(), null);
  tail.resolve();
  await retired;
});

test("Claude retains a delegated native spawn that arrives after setup cancellation", { timeout: 10_000 }, async (context) => {
  const cwd = temporaryDirectory(context, "keiyaku-claude-late-child-");
  const started = promiseBarrier<void>();
  const closing = promiseBarrier<void>();
  const request = {
    command: process.execPath,
    args: ["-e", "process.stdin.resume()"],
    cwd,
    env: { ...process.env },
    signal: new AbortController().signal,
  };
  let child: SpawnedProcess | undefined;
  const provider = createClaudeProvider(async () => ({
    query(input) {
      const query = (async function* () {
        started.resolve();
        await closing.promise;
        const handedBack = input.options!.spawnClaudeCodeProcess!(request);
        assert.equal(handedBack, child, "the SDK gets the original delegated process handle");
      })() as unknown as Query;
      query.close = closing.resolve;
      return query;
    },
  }), { config: { spawnClaudeCodeProcess: (actual: typeof request) => {
    assert.equal(actual, request, "the hook receives the SDK's unchanged spawn request");
    child = spawn(actual.command, actual.args, { cwd: actual.cwd, env: actual.env, stdio: "pipe" });
    return child;
  } } });
  const attempt = provider.start(freshInput("work", { cwd }));
  const rejected = assert.rejects(attempt.result, /provider attempt retired/u);
  await started.promise;
  await attempt.forceDispose();
  await rejected;
  await attempt.closed;
  assert.equal(child?.signalCode, "SIGKILL");
});

test("Claude reports named native model evidence, not local retries or guessed replacements", async () => {
  const fallback = { type: "system", subtype: "model_refusal_fallback", direction: "retry" };
  for (const [message, expected] of [
    [{ ...claudeInit, model: "startup" }, [{ type: "model", model: "startup" }]],
    [{ type: "assistant", message: { model: "response", content: [] } }, [{ type: "model", model: "response" }]],
    [{ ...fallback, scope: "local", fallback_model: "local" }, []],
    [{ ...fallback, scope: "session", fallback_model: "replacement" }, [{ type: "model", model: "replacement" }]],
    [{ ...fallback, scope: "session" }, [{ type: "model" }]],
  ] as const) {
    const { channel, tools, drain } = eventSink();
    emitClaudeMessage(message as SDKMessage, channel, tools);
    assert.deepEqual((await drain()).filter((event) => event.type === "model"), expected);
  }
});

test("Claude edits retain observed text unless a native patch supersedes it, and fetch keeps its target", async () => {
  const { channel, tools, drain } = eventSink();
  const invocation = { type: "tool_use", id: "edit", name: "Edit", input: { file_path: "a.ts", old_string: "old", new_string: "new" } };
  const fetch = { type: "tool_use", id: "fetch", name: "WebFetch", input: { url: "https://example.com", prompt: "Extract links" } };
  const result = { type: "tool_result", tool_use_id: "edit", content: "edited" };
  emitClaudeMessage({ type: "assistant", message: { content: [invocation, invocation,
    { ...invocation, id: "patchless" }, fetch] } } as SDKMessage, channel, tools);
  emitClaudeMessage({
    type: "user",
    message: { content: [result, result] },
    tool_use_result: { filePath: "a.ts", gitDiff: { status: "modified", additions: 1, deletions: 1, patch: PATCH } },
  } as SDKMessage, channel, tools);
  emitClaudeMessage({ type: "user", message: { content: [{ ...result, tool_use_id: "patchless" }] },
    tool_use_result: { filePath: "a.ts" } } as SDKMessage, channel, tools);
  const events = (await drain()).filter((event) => event.type === "tool");
  assert.deepEqual(events.map(({ id, phase }) => [id, phase]), [
    ["edit", "started"], ["patchless", "started"], ["fetch", "started"], ["edit", "completed"], ["patchless", "completed"],
  ]);
  const observedEdit = { kind: "fileChange", changes: [{ op: "update", path: "a.ts", oldText: "old", newText: "new" }] };
  assert.deepEqual(events[0]?.call, observedEdit);
  assert.deepEqual(events[2]?.call, { kind: "fetch", url: "https://example.com", prompt: "Extract links" });
  assert.deepEqual(events[4]?.call, observedEdit);
  assert.deepEqual(events[3], {
    type: "tool", phase: "completed", id: "edit", name: "Edit",
    call: { kind: "fileChange", changes: [{ op: "update", path: "a.ts", diffstat: { added: 1, removed: 1 }, patch: PATCH }] },
    result: { status: "ok", output: "edited" },
  });
});

test("Claude native Write results retain content for patchless changes and prefer verified patches", async () => {
  const { channel, tools, drain } = eventSink();
  for (const result of [
    { filePath: "new.ts", type: "create", content: "new file", userModified: true },
    { filePath: "empty.ts", type: "update", content: "" },
    { filePath: "edited.ts", type: "update", content: "replacement", gitDiff: { additions: 1, deletions: 1, patch: PATCH } },
    { filePath: "staged.ts", type: "create", content: "awaiting review", staged: true },
  ]) {
    const id = result.filePath;
    const invocation = { type: "tool_use", id, name: "Write", input: { file_path: id, content: "proposed write" } };
    emitClaudeMessage({ type: "assistant", message: { content: [invocation] } } as SDKMessage, channel, tools);
    emitClaudeMessage({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] },
      tool_use_result: result,
    } as SDKMessage, channel, tools);
  }
  const events = (await drain()).filter((event) => event.type === "tool");
  const started = events.filter((event) => event.phase === "started");
  assert.deepEqual(started[0]?.call, { kind: "fileChange", changes: [{ op: "add", path: "new.ts", content: "proposed write" }] });
  const completed = events.filter((event) => event.phase === "completed");
  assert.deepEqual(completed.map(({ call }) => call), [
    { kind: "fileChange", changes: [{ op: "add", path: "new.ts", content: "new file" }] },
    { kind: "fileChange", changes: [{ op: "update", path: "empty.ts", content: "" }] },
    { kind: "fileChange", changes: [{ op: "update", path: "edited.ts", diffstat: { added: 1, removed: 1 }, patch: PATCH }] },
    { kind: "fileChange", changes: [{ op: "add", path: "staged.ts" }] },
  ]);
});

function fakeCodex(t: TestContext) {
  const cwd = temporaryDirectory(t, "keiyaku-codex-");
  const executable = join(cwd, "codex");
  const log = join(cwd, "requests.jsonl");
  const environment = join(cwd, "environment.json");
  const release = join(cwd, "release");
  const terminalEof = join(cwd, "terminal-eof");
  const forkRequested = join(cwd, "fork-requested");
  writeFileSync(executable, `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
const files = ${JSON.stringify({ log, environment, release, terminalEof, forkRequested })};
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const notify = (method, params) => send({ method, params });
let keepAlive;
fs.writeFileSync(files.environment, JSON.stringify({ ...process.env, fixturePid: process.pid }));
const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on("close", () => {
  if (keepAlive) fs.writeFileSync(files.terminalEof, "");
  else process.exit(0);
});
lines.on("line", (line) => {
  const { method, id, params } = JSON.parse(line);
  fs.appendFileSync(files.log, line + "\\n");
  const reply = (result) => send({ id, result });
  const terminal = (status) => notify("turn/completed", {
    threadId: params.threadId, turn: { id: "turn-1", status },
  });
  switch (method) {
    case "initialize": return reply({ userAgent: "codex-cli/0.146.0" });
    case "config/read": return reply({ config: { mcp_servers: {
      square: { command: "square", env_vars: ["EXISTING"] },
    } } });
    case "thread/start": return reply({ thread: { id: "thread-fresh" }, model: "loaded" });
    case "thread/fork":
      if (params.lastTurnId === "stall-fork") return fs.writeFileSync(files.forkRequested, "");
      return reply({ thread: { id: "thread-child" } });
    case "thread/resume": return reply({ thread: { id: params.threadId } });
    case "turn/start": {
      const scenario = params.input[0].text;
      if (scenario === "refuse launch") return send({ id, error: { message: "native launch refused" } });
      reply({ turn: { id: "turn-1" } });
      if (scenario === "steer") return;
      if (scenario === "hang") {
        keepAlive = setInterval(() => {}, 1000);
        return terminal("completed");
      }
      const complete = () => {
        notify("item/completed", { threadId: "foreign", item: { id: "child", type: "agentMessage", text: "wrong" } });
        notify("item/completed", { item: { id: "answer", type: "agentMessage", text: "codex answer" } });
        terminal("completed");
      };
      if (scenario !== "reroute") return complete();
      const waiting = setInterval(() => {
        if (!fs.existsSync(files.release)) return;
        clearInterval(waiting);
        notify("model/rerouted", { threadId: params.threadId, turnId: "turn-1", toModel: "replacement" });
        complete();
      }, 5);
      return;
    }
    case "turn/steer":
      if (params.input[0].text === "no acknowledgement") return terminal("completed");
      if (params.input[0].text === "exit before reply") return process.exit(42);
      if (params.input[0].text === "refused") return send({ id, error: { message: "native steer refused" } });
      return reply({ turnId: params.expectedTurnId });
  }
});
`, { mode: 0o755 });
  return {
    cwd, executable, terminalEof, forkRequested,
    release: () => writeFileSync(release, ""),
    environment: () => JSON.parse(readFileSync(environment, "utf8")) as NodeJS.ProcessEnv,
    params(method: string) {
      return readWireLog(log).filter((entry) => entry.method === method).map((entry) => entry.params);
    },
  };
}

test("Codex start, fork and resume keep exact native coordinates and separate execution context", { timeout: 10_000 }, async (t) => {
  const fake = fakeCodex(t);
  const options = { model: "requested", effort: "high", systemPrompt: "Be precise.", systemPromptMode: "append" as const };
  const execution = { akumaId: "aku/worker/1234abcd", world: "/world" };
  const authored = { KEIYAKU_ACTOR_ID: "authored" };
  const provider = createCodexAppServerProvider({
    name: "configured", kind: "codex-app-server", executable: fake.executable,
    config: { mcp_servers: { square: { env: authored } } },
  });
  assert.deepEqual(provider.admitOptions(options), { kind: "admitted", options });
  const runtime = "<keiyaku>current</keiyaku>";
  const attempt = provider.start(freshInput("reroute", {
    cwd: fake.cwd, signal: t.signal, execution, runtimeInstructions: runtime, options,
  }));
  t.after(() => attempt.forceDispose());
  const { events, outcome: answered } = await completedAttempt(attempt, (event) => {
    if (event.type === "model" && event.model === "loaded") fake.release();
  });
  assert.deepEqual(answered, { kind: "answered", answer: "codex answer", historyId: "turn-1" });
  const session = events.find((event) => event.type === "session")?.coordinate;
  assert.deepEqual(session, { sessionId: "thread-fresh" });
  assert.deepEqual(events.filter((event) => event.type === "model" || event.type === "assistant"), [
    { type: "model", model: "loaded" }, { type: "model", model: "replacement" }, { type: "assistant", text: "codex answer" },
  ]);
  const env = fake.environment();
  assert.equal(env.KEIYAKU_ACTOR_ID, execution.akumaId);
  assert.equal(env.KEIYAKU_ACTOR_WORLD, execution.world);
  assert.ok(session && answered.kind === "answered" && answered.historyId);
  const fork = provider.fork!({ session, at: answered.historyId, cwd: fake.cwd });
  const child = await fork.result;
  await fork.closed;
  assert.equal(fake.environment().KEIYAKU_ACTOR_ID, undefined);
  assert.equal(fake.environment().KEIYAKU_ACTOR_WORLD, undefined);
  const bare = "Any inherited Keiyaku execution context is inactive for this execution.";
  const resumed = provider.resume!({
    ...freshInput("continue", { cwd: fake.cwd, execution, options, runtimeInstructions: bare }),
    session: { kind: "resume", coordinate: child.session },
  });
  assert.deepEqual(await (await resumed.result).completion, answered);
  await resumed.closed;
  const thread = {
    cwd: fake.cwd, model: "requested", developerInstructions: "Be precise.",
    config: { mcp_servers: { square: { env: authored, env_vars: ["EXISTING", "KEIYAKU_ACTOR_ID", "KEIYAKU_ACTOR_WORLD"] } } },
  };
  assert.deepEqual(fake.params("thread/start"), [thread]);
  assert.deepEqual(fake.params("thread/fork"), [{ threadId: "thread-fresh", lastTurnId: "turn-1" }]);
  assert.deepEqual(fake.params("thread/resume"), [{ ...thread, threadId: "thread-child" }]);
  assert.deepEqual(fake.params("turn/start"), [
    ["thread-fresh", "reroute", runtime], ["thread-child", "continue", bare],
  ].map(([threadId, text, value]) => ({
    threadId, input: [{ type: "text", text }], model: "requested", effort: "high", approvalPolicy: "never",
    additionalContext: { keiyaku_execution: { kind: "application", value } },
  })));
});

test("Codex materializes ordered private images for launch and steer, then retires the directory", async (t) => {
  const fake = fakeCodex(t);
  const attempt = createCodexAppServerProvider(fake.executable).start({
    ...freshInput("", { cwd: fake.cwd }),
    launchTells: [{ id: "one", text: "steer", images: [png!] }, { id: "two", text: "", images: [jpeg!] }],
  });
  t.after(() => attempt.forceDispose());
  const turn = await attempt.result;
  assert.deepEqual(await turn.tell!({ id: "live", text: "", images: [gif!, webp!] }), {
    kind: "accepted", fence: "turn-1:live",
  });
  const [launch] = fake.params("turn/start") as { input: unknown[] }[];
  const [steer] = fake.params("turn/steer") as { clientUserMessageId: string; input: unknown[] }[];
  assert.deepEqual(launch!.input[0], { type: "text", text: "steer" });
  assert.equal(steer!.clientUserMessageId, "live");
  const items = [...launch!.input.slice(1), ...steer!.input] as { type: string; path: string }[];
  assert.deepEqual(items.map(({ type, path }) => [type, basename(path)]), [
    ["localImage", "0.png"], ["localImage", "1.jpg"], ["localImage", "2.gif"], ["localImage", "3.webp"],
  ]);
  const directory = dirname(items[0]!.path);
  for (const [index, { path }] of items.entries()) {
    assert.equal(dirname(path), directory);
    assert.deepEqual(readFileSync(path), Buffer.from([index + 1]));
    assert.equal(statSync(path).mode & 0o777, 0o600);
  }
  assert.deepEqual(await turn.tell!({ id: "done", text: "no acknowledgement" }), { kind: "turn-ended" });
  assert.equal((await turn.completion).kind, "answered");
  await attempt.closed;
  assert.equal(existsSync(directory), false);
});

test("Codex retires image files on abort and on refused launch", async (t) => {
  const fake = fakeCodex(t);
  const provider = createCodexAppServerProvider(fake.executable);
  for (const [i, text] of ["steer", "refuse launch"].entries()) {
    const attempt = provider.start({ ...freshInput("", { cwd: fake.cwd }), launchTells: [{ id: "one", text, images: [png!] }] });
    t.after(() => attempt.forceDispose());
    if (text === "steer") await attempt.result;
    else await assert.rejects(attempt.result, /native launch refused/u);
    const { input } = fake.params("turn/start")[i] as { input: [unknown, { path: string }] };
    const directory = dirname(input[1].path);
    if (text === "steer") {
      assert.equal(existsSync(directory), true);
      await attempt.abort();
    }
    await attempt.closed;
    assert.equal(existsSync(directory), false);
  }
});

test("Codex correlates steers to the admitted Turn and fences them at cancellation or native terminal", async (t) => {
  const fake = fakeCodex(t);
  const provider = createCodexAppServerProvider(fake.executable);
  for (const [text, outcome] of [
    ["interrupt", { kind: "failed", diagnostic: "codex app-server interrupted" }],
    ["no acknowledgement", { kind: "answered", answer: "", historyId: "turn-1" }],
    ["exit before reply", { kind: "failed", diagnostic: "codex app-server exited before completion (42)" }],
  ] as const) {
    const attempt = provider.start(freshInput("steer", { cwd: fake.cwd }));
    t.after(() => attempt.forceDispose());
    const turn = await attempt.result;
    const pid = Number(fake.environment().fixturePid);
    if (text === "interrupt") {
      assert.deepEqual(await turn.tell!({ id: "one", text: "steer" }), { kind: "accepted", fence: "turn-1:one" });
      await assert.rejects(turn.tell!({ id: "rejected", text: "refused" }), /native steer refused/u);
      await attempt.abort();
    } else {
      assert.deepEqual(await turn.tell!({ id: "two", text }), { kind: "turn-ended" });
    }
    assert.deepEqual(await turn.completion, outcome);
    await attempt.closed;
    assert.equal(processExists(pid), false);
  }
  assert.deepEqual(fake.params("turn/steer")[0], {
    threadId: "thread-fresh", expectedTurnId: "turn-1", clientUserMessageId: "one", input: [{ type: "text", text: "steer" }],
  });
});

test("Codex Fork cancellation retires the app-server without a native reply", { timeout: 10_000 }, async (t) => {
  const fake = fakeCodex(t);
  const controller = new AbortController();
  const attempt = createCodexAppServerProvider(fake.executable).fork!({
    cwd: fake.cwd, at: "stall-fork", session: { sessionId: "thread-fresh" }, signal: controller.signal,
  });
  t.after(() => attempt.forceDispose());
  await waitForFixtureFile(fake.forkRequested);
  const pid = Number(fake.environment().fixturePid);
  const reason = new Error("cancel fork request");
  controller.abort(reason);
  await assert.rejects(attempt.result, (error) => error === reason);
  await attempt.closed;
  assert.equal(processExists(pid), false);
});

test("Codex force disposal retires a child hung after the native terminal", { timeout: 5_000 }, async (t) => {
  const fake = fakeCodex(t);
  const attempt = createCodexAppServerProvider(fake.executable).start({
    ...freshInput("", { cwd: fake.cwd }), launchTells: [{ id: "one", text: "hang", images: [png!] }],
  });
  try {
    const turn = await attempt.result;
    assert.deepEqual(await turn.completion, { kind: "answered", answer: "", historyId: "turn-1" });
    await waitForFixtureFile(fake.terminalEof);
    const pid = Number(fake.environment().fixturePid);
    const { input } = fake.params("turn/start")[0] as { input: [unknown, { path: string }] };
    assert.equal(processExists(pid), true);
    assert.equal(existsSync(input[1].path), true);
    await expectBodySettles(attempt.forceDispose(), "force disposal waited for the terminal drain fallback", 750);
    await attempt.closed;
    assert.equal(existsSync(dirname(input[1].path)), false);
    await waitForProcessExit(pid);
  } finally {
    await attempt.forceDispose();
  }
});

function codexSink() {
  const { channel, tools, drain } = eventSink();
  const state: CodexTurnState = { settled: false, tools };
  return {
    drain,
    observe: (method: string, params: NonNullable<LineRpcNotification["params"]>) =>
      codexNotificationResult({ method, params }, state, channel),
  };
}

test("Codex keeps witnessed MCP identity across sparse completion but not on dynamic tools", async () => {
  const { observe, drain } = codexSink();
  const mcp = { server: "docs", tool: "lookup" };
  const native = { id: "mcp", type: "mcpToolCall" };
  observe("item/started", { item: { ...native, ...mcp } });
  observe("item/completed", { item: native });
  observe("item/completed", { item: { ...mcp, id: "dynamic", type: "dynamicToolCall", namespace: mcp.server } });
  observe("item/completed", { item: { ...native, id: "blank", ...mcp, server: " " } });
  const tools = (await drain()).filter((event) => event.type === "tool");
  assert.deepEqual(tools.map((event) => [event.id, event.phase, event.name, event.mcp]), [
    ["mcp", "started", "docs/lookup", mcp],
    ["mcp", "completed", "docs/lookup", mcp],
    ["dynamic", "completed", "docs/lookup", undefined],
    ["blank", "completed", "unknown/lookup", undefined],
  ]);
});

test("Codex uses completed output and all reported patches without retaining stale diff counts", async () => {
  const { observe, drain } = codexSink();
  const file = { id: "edit", type: "fileChange" };
  const change = (path: string, diff: string) => ({ path, kind: { type: "update" }, diff });
  observe("item/started", { item: { ...file, changes: [change("a.ts", PATCH)] } });
  const done = { item: { ...file, changes: [change("a.ts", ""), change("b.ts", PATCH)] } };
  observe("item/completed", done);
  observe("item/completed", done);
  observe("item/completed", { item: {
    id: "cmd", type: "commandExecution", command: "npm test", status: "failed", exitCode: 1, aggregatedOutput: "1 failing",
  } });
  const completed = (await drain()).filter((event) => event.type === "tool" && event.phase === "completed");
  assert.deepEqual(completed.map(({ id, call, result }) => [id, call, result]), [
    ["edit", { kind: "fileChange", changes: [
      { op: "update", path: "a.ts", patch: "" },
      { op: "update", path: "b.ts", diffstat: { added: 1, removed: 1 }, patch: PATCH },
    ] }, { status: "ok" }],
    ["cmd", { kind: "run", command: "npm test" }, { status: "error", output: "1 failing", exitCode: 1 }],
  ]);
});

test("Codex summarizes command executions from native actions without losing fallback commands", async () => {
  const { observe, drain } = codexSink();
  const command = "/bin/zsh -lc 'fallback'";
  const cases = [
    [[{ type: "read", path: "/work/file.ts", command: "cat file.ts" }], { kind: "read", path: "/work/file.ts" }],
    [[{ type: "search", query: "needle", command: "rg needle", path: "src" }],
      { kind: "search", scope: "content", query: "needle", path: "src" }],
    [[{ type: "search", query: null, command: "rg -i needle", path: null }],
      { kind: "search", scope: "content", query: "rg -i needle" }],
    [[{ type: "listFiles", command: "rg --files", path: null }],
      { kind: "search", scope: "files", query: "rg --files" }],
    [[{ type: "unknown", command: "npm test" }], { kind: "run", command: "npm test" }],
    [[{ type: "read", path: "file.ts", command: "cat file.ts" }, null, { type: "unknown", command: "npm test" }],
      { kind: "run", command: "cat file.ts && npm test" }],
    [[{ type: "read", path: " " }], { kind: "run", command }],
    [[], { kind: "run", command }],
  ] as const;
  for (const [index, [commandActions]] of cases.entries()) {
    const item = { id: String(index), type: "commandExecution", command, commandActions };
    observe("item/started", { item });
    observe("item/completed", { item });
  }
  const events = (await drain()).filter((event) => event.type === "tool");
  assert.deepEqual(events.map(({ phase, call }) => [phase, call]), cases.flatMap(([, call]) => [
    ["started", call], ["completed", call],
  ]));
});

test("Codex keeps the native hook cause, coalesces repeats, and clears an unnamed reroute", async () => {
  const { observe, drain } = codexSink();
  const run = {
    sourcePath: "/plugins/square/hooks.json", status: "failed", statusMessage: "Square",
    entries: [{ kind: "error", text: "hook approval required" }],
  };
  for (const eventName of ["sessionStart", "postToolUse"]) {
    observe("hook/completed", { threadId: "t1", turnId: "u1", run: { ...run, eventName } });
  }
  observe("model/rerouted", { reason: "unnamed replacement" });
  assert.deepEqual(await drain(), [noteEvent("Square: hook approval required"), { type: "model" }]);
});
