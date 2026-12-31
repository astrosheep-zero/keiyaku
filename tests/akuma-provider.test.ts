import { failDispatcherRetirement, nativeEndpoint, opencodeFixture, ownedOpenCode } from "./support/opencode-v2.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import test, { type TestContext } from "node:test";
import type { Query, SDKMessage, SDKUserMessage, SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import * as acp from "@agentclientprotocol/sdk";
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
} from "../src/akuma/provider.js";
import { KeiyakuError } from "../src/errors.js";
import { createClaudeProvider } from "../src/akuma/providers/claude/index.js";
import { createCodexAppServerProvider } from "../src/akuma/providers/codex-app-server/index.js";
import { createOpencodeProvider } from "../src/akuma/providers/opencode-sdk/index.js";
import { composeHeadlessPermissionConfig } from "../src/akuma/providers/opencode-sdk/session.js";
import { createEventBus } from "@earendil-works/pi-coding-agent";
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
import type { StdioProcess } from "../src/runtime/proc/stdio.js";
import {
  deferred as promiseBarrier,
  expectBodySettles,
  processExists,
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

async function collectEvents(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const collected: AgentEvent[] = [];
  for await (const event of events) collected.push(event);
  return collected;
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
  const bounded = encodeAgentEvent(edit("😀".repeat(20_000)));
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
  const bounded = encodeAgentEvent(write("a" + "😀".repeat(20_000)));
  assert.ok(bounded.type === "tool" && bounded.call.kind === "fileChange");
  assert.equal(bounded.truncated, true);
  const content = bounded.call.changes[0]?.content;
  assert.equal(content, "a" + "😀".repeat(8_185) + "\n\u2026[truncated]");
  assert.equal(content.length, 16_384);
  assert.deepEqual(encodeAgentEvent(bounded), bounded);
});

test("event overflow preserves current state, FIFO narration, and a resettable loss count", async () => {
  const channel = new AgentEventChannel();
  channel.emit({ type: "session", coordinate: { sessionId: "old" } });
  channel.emit({ type: "model", model: "old" });
  channel.emit({ type: "permission", requests: [{ id: "ask", action: "write", resources: ["file"] }] });
  const state: AgentEvent[] = [
    { type: "session", coordinate: { sessionId: "new" } },
    { type: "model" },
    { type: "permission", requests: [] },
  ];
  const limit = AGENT_EVENT_QUEUE_LIMIT;
  const narration = Array.from({ length: limit * 2 + 2 }, (_, i) => noteEvent(`note-${i}`));
  for (const event of [...state, { type: "unknown", kind: "terminal_error" } as const, ...narration]) {
    channel.emit(event);
  }
  const iterator = channel[Symbol.asyncIterator]();
  for (const event of [...state, noteEvent(`Agent event queue overflow: ${limit + 3} ordinary narration events dropped`)]) {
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

function fakeAcp(
  root: string,
  mode: "complete" | "cancel" | "config" = "complete",
) {
  const executable = join(root, "fake-acp.mjs");
  const log = join(root, "acp-log.jsonl");
  const sdk = import.meta.resolve("@agentclientprotocol/sdk");
  writeFileSync(
    executable,
    `
import { appendFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import * as acp from ${JSON.stringify(sdk)};
const log = (event) => appendFileSync(process.env.ACP_TEST_LOG, JSON.stringify(event) + "\\n");
let selectedModel = "default";
let selectedEffort = "max";
const select = (id, currentValue, values) => ({
  type: "select", id, name: id, currentValue,
  options: values.map((value) => ({ value, name: value })),
});
const configOptions = () => [
  select("model", selectedModel, ["default", "k28"]),
  select("thinking", selectedEffort, selectedModel === "k28" ? ["low", "max"] : ["max"]),
];
const sessionOptions = () => process.env.ACP_TEST_MODE === "config" ? { configOptions: configOptions() } : {};
const app = acp.agent({ name: "fake-acp" })
  .onRequest(acp.methods.agent.initialize, ({ params }) => {
    log({ kind: "initialize", params });
    if (process.env.ACP_TEST_MODE === "cancel") {
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      log({ kind: "descendant", pid: child.pid });
    }
    return { protocolVersion: params.protocolVersion, agentCapabilities: { loadSession: true } };
  })
  .onRequest(acp.methods.agent.session.new, ({ params }) => {
    log({ kind: "new", params });
    return { sessionId: "fresh-session", ...sessionOptions() };
  })
  .onRequest(acp.methods.agent.session.load, ({ params }) => {
    log({ kind: "load", params });
    return sessionOptions();
  })
  .onRequest(acp.methods.agent.session.setConfigOption, ({ params }) => {
    log({ kind: "set-config", params });
    if (process.env.ACP_TEST_MODE !== "config") throw new Error("session options unavailable");
    const option = configOptions().find((entry) => entry.id === params.configId);
    if (!option?.options.some((value) => value.value === params.value)) throw new Error("invalid session option");
    if (params.configId === "model") selectedModel = params.value;
    else selectedEffort = params.value;
    return { configOptions: configOptions() };
  })
  .onRequest(acp.methods.agent.session.prompt, async ({ params, client }) => {
    log({ kind: "prompt", params, argv: process.argv.slice(2) });
    if (process.env.ACP_TEST_MODE === "cancel") return await new Promise(() => {});
    const update = (update, sessionId = params.sessionId) =>
      client.notify(acp.methods.client.session.update, { sessionId, update });
    await update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "wrong answer" } }, "foreign");
    for (const text of ["complete ", "answer"]) {
      await update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
    }
    await update({
      sessionUpdate: "tool_call", toolCallId: "tool-1", title: "Run tests", kind: "execute", status: "in_progress",
    });
    await update({ sessionUpdate: "tool_call_update", toolCallId: "tool-1", status: "completed" });
    return { stopReason: "end_turn" };
  })
  .onNotification(acp.methods.agent.session.cancel, ({ params }) => {
    log({ kind: "cancel", params });
  });
app.connect(acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
`,
  );
  return {
    log,
    execution: {
      name: "test-acp",
      kind: "acp" as const,
      executable: process.execPath,
      config: {
        argvBefore: [executable],
        argvAfter: ["stdio"],
        modelArg: "--model",
        effortArg: "--effort",
        systemPromptArg: "--system-prompt",
      },
      env: { ACP_TEST_LOG: log, ACP_TEST_MODE: mode },
    },
  };
}

function readWireLog(path: string): readonly Record<string, unknown>[] {
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

test("ACP fresh admission preserves profile arguments and native prompt evidence", async (t) => {
  const root = temporaryDirectory(t, "keiyaku-acp-");
  const fake = fakeAcp(root);
  const provider = createAcpProvider(fake.execution);
  const attempt = provider.start(freshInput(["build", "test"], {
    cwd: root, options: { model: "grok-4", effort: "high", systemPrompt: "Be precise." },
  }));
  const turn = await attempt.result;
  const events = await collectEvents(turn.events);
  assert.deepEqual(await turn.completion, { kind: "answered", answer: "complete answer" });
  await attempt.closed;
  assert.deepEqual(events.map((event) => event.type), ["session", "assistant", "tool", "tool"]);
  assert.deepEqual(events[0], { type: "session", coordinate: { sessionId: "fresh-session" } });
  const finished = events[3];
  assert.ok(finished?.type === "tool" && finished.phase === "completed");
  assert.equal(finished.id, "tool-1");
  assert.deepEqual(finished.result, { status: "ok" });
  const records = readWireLog(fake.log);
  assert.deepEqual(records.map((entry) => entry.kind), ["initialize", "new", "prompt"]);
  assert.deepEqual(records[2]?.params, {
    sessionId: "fresh-session", prompt: [{ type: "text", text: "build\n\ntest" }],
  });
  assert.deepEqual(records[2]?.argv, ["--model", "grok-4", "--effort", "high", "--system-prompt", "Be precise.", "stdio"]);
  const unsupported = provider.start(freshInput("build", { runtimeInstructions: "current actor" }));
  await assert.rejects(unsupported.result, /no verified native runtime-instruction channel/u);
  await unsupported.closed;
  assert.deepEqual(readWireLog(fake.log), records);
});

test("ACP resume loads the exact session and applies model before effort", async (t) => {
  const root = temporaryDirectory(t, "keiyaku-acp-config-");
  const fake = fakeAcp(root, "config");
  const provider = createAcpProvider({ ...fake.execution, config: {
    argvBefore: fake.execution.config.argvBefore, argvAfter: [], modelConfigId: "model", effortConfigId: "thinking",
  } });
  assert.equal(provider.fork, undefined);
  const attempt = provider.resume!({
    ...freshInput("continue", { cwd: root, options: { model: "k28", effort: "low" } }),
    session: { kind: "resume", coordinate: { sessionId: "retained-session" } },
  });
  const turn = await attempt.result;
  assert.equal((await turn.completion).kind, "answered");
  await attempt.closed;
  const records = readWireLog(fake.log);
  assert.deepEqual(records.map((entry) => entry.kind), ["initialize", "load", "set-config", "set-config", "prompt"]);
  assert.equal((records[1]?.params as { sessionId: string }).sessionId, "retained-session");
  assert.deepEqual(records.slice(2, 4).map((entry) => entry.params), [
    { sessionId: "retained-session", configId: "model", value: "k28" },
    { sessionId: "retained-session", configId: "thinking", value: "low" },
  ]);
});

test("ACP refuses conflicting native selector declarations", () => {
  const base = { argvBefore: ["serve"], argvAfter: ["stdio"] };
  assert.deepEqual(decodeAcpConfig({ ...base, modelConfigId: "model" }), { ...base, modelConfigId: "model" });
  assert.throws(() => decodeAcpConfig({ ...base, modelArg: "--model", modelConfigId: "model" }), KeiyakuError);
});

test("ACP preserves the first supplied invocation input across completion replay", () => {
  const events: AgentEvent[] = [];
  const emit = (event: AgentEvent) => void events.push(event);
  const state = createAcpEventState(emit);
  const update = (value: acp.SessionUpdate) => emitAcpUpdate(value, state, emit);
  update({ sessionUpdate: "tool_call", toolCallId: "call", title: "future", kind: "other", rawInput: null });
  const done = { sessionUpdate: "tool_call_update", toolCallId: "call", status: "completed", rawInput: {} } as const;
  update(done);
  update(done);
  assert.deepEqual(events.map((event) => event.type === "tool" && [event.phase, event.call]), [
    ["started", otherToolCall("future", null)],
    ["completed", otherToolCall("future", null)],
  ]);
});

test("ACP forced disposal retires the owned process tree", async (context) => {
  const root = temporaryDirectory(context, "keiyaku-acp-cancel-");
  const fake = fakeAcp(root, "cancel");
  const attempt = createAcpProvider(fake.execution).start(freshInput("wait", { cwd: root }));
  const drive = await attempt.result;
  await attempt.forceDispose();
  const events = await collectEvents(drive.events);
  assert.deepEqual(events, [{ type: "session", coordinate: { sessionId: "fresh-session" } }]);
  assert.equal((await drive.completion).kind, "failed");
  const descendant = readWireLog(fake.log).find((record) => record.kind === "descendant")!;
  await attempt.closed;
  await waitForProcessExit(descendant.pid as number);
});

function controlledAcpProcess(): Readonly<{
  process: StdioProcess;
  resolvePrompt(): void;
  resolveCleanup(): void;
}> {
  const inbound = new PassThrough();
  const outbound = new PassThrough();
  const { promise: cleanup, resolve: resolveCleanup } = promiseBarrier<void>();
  const { promise: prompt, resolve: finishPrompt } = promiseBarrier<void>();
  const { promise: exited, resolve: resolveExited } =
    promiseBarrier<Readonly<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }>>();
  const app = acp
    .agent({ name: "controlled-acp" })
    .onRequest(acp.methods.agent.initialize, ({ params }) => ({
      protocolVersion: params.protocolVersion,
      agentCapabilities: { loadSession: true },
    }))
    .onRequest(acp.methods.agent.session.new, () => ({ sessionId: "controlled-session" }))
    .onRequest(acp.methods.agent.session.prompt, async ({ params, client }) => {
      await client.notify(acp.methods.client.session.update, {
        sessionId: params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer" } },
      });
      await prompt;
      return { stopReason: "end_turn" };
    });
  app.connect(
    acp.ndJsonStream(
      Writable.toWeb(outbound) as WritableStream<Uint8Array>,
      Readable.toWeb(inbound) as ReadableStream<Uint8Array>,
    ),
  );
  return {
    process: {
      input: inbound,
      output: outbound,
      exited,
      endInputAndDrain: async () => {
        await cleanup;
        resolveExited({ code: 0, signal: null, stderr: "" });
      },
      close: async (force) => {
        if (force) resolveCleanup();
        await cleanup;
        resolveExited({ code: null, signal: force ? "SIGKILL" : null, stderr: "" });
      },
    },
    resolvePrompt: finishPrompt,
    resolveCleanup,
  };
}

const controlledAcpExecution = {
  name: "controlled-acp",
  kind: "acp" as const,
  executable: "controlled",
  config: { argvBefore: [], argvAfter: [] },
};

test("ACP retains a failed cancel write in custody when a native answer wins", { timeout: 5_000 }, async () => {
  const controlled = controlledAcpProcess();
  const cancelWrite = promiseBarrier<(error: Error) => void>();
  const error = new Error("ACP cancel transport rejected the write");
  const input = new Writable({
    highWaterMark: 1,
    write(chunk: Buffer, _encoding, done) {
      const message = JSON.parse(chunk.toString()) as { method?: string; params?: unknown };
      if (message.method === "session/cancel") {
        assert.deepEqual(message.params, { sessionId: "controlled-session" });
        cancelWrite.resolve(done);
      } else {
        controlled.process.input.write(chunk, done);
      }
    },
  });
  const attempt = createAcpProvider(controlledAcpExecution, {
    spawnProcess: () => ({ ...controlled.process, input }),
  }).start(freshInput("build"));
  const drive = await attempt.result;
  const abort = attempt.abort();
  void abort.catch(() => undefined);
  const failWrite = await cancelWrite.promise;
  const answer = { kind: "answered", answer: "answer" };
  try {
    controlled.resolvePrompt();
    assert.deepEqual(await drive.completion, answer);
    failWrite(error);
    const original = (actual: unknown) => actual === error;
    await assert.rejects(abort, original);
    await assert.rejects(attempt.closed, original);
    await controlled.process.exited;
  } finally {
    controlled.resolveCleanup();
    await attempt.forceDispose().catch(() => undefined);
  }
});

test("OpenCode completes with a native model, fork boundary, and verified edit evidence", async (t) => {
  const native = opencodeFixture(t);
  native.controls.onPrompt = (id) => {
    native.admitted(id);
    native.delivered(id);
    native.step();
    const item = { assistantMessageID: "msg_assistant", id: "edit" };
    native.push("session.tool.input.started", { ...item, name: "edit" });
    native.push("session.tool.called", { ...item, input: { path: "a.ts" }, executed: false });
    native.push("session.tool.success", {
      ...item,
      content: [{ type: "text", text: "edited" }],
      executed: false,
      metadata: { files: [{ file: "a.ts", status: "modified", additions: 1, deletions: 1, patch: PATCH }] },
    });
    native.push("session.future", { secret: "drop" });
    native.complete();
  };
  const provider = createOpencodeProvider(undefined, native.open);
  const attempt = provider.start(freshInput(["build", "check"]));
  const turn = await attempt.result;
  const events = await collectEvents(turn.events);
  assert.equal(turn.admission.fence, native.prompts[0]?.body.id);
  assert.equal(native.prompts[0]?.body.text, "build\n\ncheck");
  assert.deepEqual(await turn.completion, { kind: "answered", answer: "answer", historyId: "msg_terminal" });
  assert.deepEqual(events.map((event) => event.type), ["session", "model", "tool", "tool", "assistant"]);
  assert.deepEqual(events[1], { type: "model", model: "vendor/model" });
  assert.deepEqual(events[3], {
    type: "tool", phase: "completed", id: "edit", name: "edit",
    call: { kind: "fileChange", changes: [{ op: "update", path: "a.ts", diffstat: { added: 1, removed: 1 }, patch: PATCH }] },
    result: { status: "ok", output: "edited" },
  });
  await attempt.closed;
  await native.retired();
  const fork = provider.fork!({ session: { sessionId: native.id }, at: "msg_terminal", cwd: "/tmp" });
  assert.deepEqual(await fork.result, { session: { sessionId: "ses_child" } });
  await fork.closed;
  assert.deepEqual(native.calls.find((call) => call.path === `${native.sessionPath}/fork`)?.body, { before: "msg_terminal" });
});

test("OpenCode write completion keeps content unless a native patch supersedes it", async (t) => {
  const native = opencodeFixture(t);
  native.controls.onPrompt = (id) => {
    native.admitted(id);
    native.delivered(id);
    native.step();
    for (const [path, input, metadata] of [
      ["bare.ts", { filePath: "bare.ts", content: "bare body" }, {}],
      ["new.ts", { path: "new.ts", content: "" }, { files: [{ file: "new.ts", status: "added", additions: 0, deletions: 0 }] }],
      ["old.ts", { filePath: "old.ts", content: "updated body" }, { files: [{ file: "old.ts", status: "modified", patch: PATCH }] }],
    ] as const) {
      const item = { assistantMessageID: "msg_assistant", id: path };
      native.push("session.tool.input.started", { ...item, name: "write" });
      native.push("session.tool.called", { ...item, input, executed: false });
      native.push("session.tool.success", { ...item, metadata, content: [], executed: false });
    }
    native.complete();
  };
  const attempt = createOpencodeProvider(undefined, native.open).start(freshInput("write"));
  const turn = await attempt.result;
  const events = await collectEvents(turn.events);
  await attempt.closed;
  const writes = events.filter((event) => event.type === "tool" && event.phase === "completed");
  assert.deepEqual(writes.map(({ call }) => call), [
    { kind: "fileChange", changes: [{ op: "unspecified", path: "bare.ts", content: "bare body" }] },
    { kind: "fileChange", changes: [{ op: "add", path: "new.ts", diffstat: { added: 0, removed: 0 }, content: "" }] },
    { kind: "fileChange", changes: [{ op: "update", path: "old.ts", patch: PATCH }] },
  ]);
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

test("OpenCode readiness retirement surfaces a failing dispatcher close", async (t) => {
  const waiting = promiseBarrier<void>();
  const native = nativeEndpoint(t, (request) => {
    assert.equal(request.url, "/api/info");
    waiting.resolve();
  });
  const destroyed = failDispatcherRetirement(t, "OpenCode dispatcher close failed");
  const attempt = createOpencodeProvider(undefined, native.open).resume!({
    ...freshInput("wait"), session: { kind: "resume", coordinate: { sessionId: "session-resume" } },
  });
  const failure = /OpenCode dispatcher close failed/u;
  const result = assert.rejects(attempt.result, failure);
  await waiting.promise;
  await assert.rejects(attempt.forceDispose(), failure);
  await result;
  await assert.rejects(attempt.closed, failure);
  await native.retired();
  assert.equal(destroyed.mock.callCount(), 1);
});

test("OpenCode fork keeps the native session when connection retirement fails", async (t) => {
  const native = opencodeFixture(t);
  const boundary = "msg_terminal";
  native.messages.set(boundary, { id: boundary, type: "idle", outcome: "succeeded", time: { created: 2 } });
  failDispatcherRetirement(t, "OpenCode fork dispatcher close failed");
  const attempt = createOpencodeProvider(undefined, native.open).fork!({
    session: { sessionId: native.id }, at: boundary, cwd: "/tmp",
  });
  assert.deepEqual(await attempt.result, { session: { sessionId: "ses_child" } });
  await assert.rejects(attempt.closed, /fork dispatcher close failed/u);
  await native.retired();
});

type PiEvent = Parameters<typeof translatePiEvent>[0];
type NativePiEvent = Record<string, unknown>;

const piAnswer = (text: string) => ({
  type: "message_end",
  message: { role: "assistant", provider: "vendor", model: "actual", content: [{ type: "text", text }] },
});

function fakePi(input: { events?: readonly NativePiEvent[]; hold?: boolean; missingModel?: boolean } = {}) {
  const prompt = promiseBarrier<void>();
  const steered: NativePiEvent[] = [];
  const listeners = new Set<(event: NativePiEvent) => void>();
  const lookups: string[] = [];
  const opened: string[] = [];
  const branches: string[] = [];
  let sessionListener: ((event: NativePiEvent) => void) | undefined;
  let disposed = 0;
  let invalidated = 0;
  const manager = {
    getLeafId: () => "entry-final",
    createBranchedSession: (id: string) => {
      branches.push(id);
      return "/sessions/child.jsonl";
    },
  };
  const session = {
    sessionFile: "/sessions/pi.jsonl",
    sessionId: "pi-session",
    sessionManager: manager,
    extensionRunner: { emit: async () => {}, onError: () => () => {} },
    bindExtensions: async () => {},
    abort: async () => {},
    dispose: () => { disposed += 1; },
    agent: {
      steeringMode: "one-at-a-time",
      steer: (message: NativePiEvent) => { steered.push(message); },
      subscribe(listener: (event: NativePiEvent) => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    subscribe(listener: (event: NativePiEvent) => void) {
      sessionListener = listener;
      return () => { sessionListener = undefined; };
    },
    async prompt() {
      if (input.hold) await prompt.promise;
      for (const event of input.events ?? []) sessionListener?.(event);
    },
  };
  const services = {
    modelRuntime: {
      getModel(provider: string, id: string) {
        lookups.push(`${provider}/${id}`);
        return input.missingModel ? undefined : { provider, id };
      },
    },
    resourceLoader: {
      getExtensions: () => ({ errors: [], runtime: { invalidate: () => { invalidated += 1; } } }),
    },
  };
  const sdk: PiSdk = {
    createEventBus,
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
        opened.push(path);
        return manager;
      },
    } as never,
  };
  return {
    provider: createPiProvider(undefined, async () => sdk),
    steered, lookups, opened, branches,
    finish: () => prompt.resolve(),
    emit(event: NativePiEvent) {
      if (event.type === "agent_end") sessionListener?.(event);
      for (const listener of listeners) listener(event);
    },
    retirement: () => ({ disposed, invalidated, listeners: listeners.size + Number(sessionListener !== undefined) }),
  };
}

test("Pi separates its selected option from the actual response model and retires after answer", async () => {
  const fake = fakePi({ events: [
    { type: "message_update", secret: "delta" },
    { type: "summarization_retry_scheduled", errorMessage: "temporarily unavailable" },
    { type: "compaction_end", result: { summary: "private summary" }, aborted: false },
    piAnswer("done"),
  ] });
  const model = "dot-router/dots-dot";
  const attempt = fake.provider.start(freshInput("work", { options: { model } }));
  const turn = await attempt.result;
  assert.deepEqual(await collectEvents(turn.events), [
    { type: "session", coordinate: { sessionId: "pi-session", sessionFile: "/sessions/pi.jsonl" } },
    { type: "note", text: "temporarily unavailable" },
    { type: "note", text: "Context compacted" },
    { type: "model", model: "vendor/actual" },
    { type: "assistant", text: "done" },
  ]);
  assert.deepEqual(await turn.completion, { kind: "answered", answer: "done", historyId: "entry-final" });
  await attempt.closed;
  assert.deepEqual(fake.lookups, [model]);
  assert.deepEqual(fake.retirement(), { disposed: 1, invalidated: 0, listeners: 0 });

  const unavailable = fakePi({ missingModel: true });
  const refused = unavailable.provider.start(freshInput("work", { options: { model } }));
  await assert.rejects(refused.result, /Pi model .* is unavailable/u);
  await refused.closed;
  assert.deepEqual(unavailable.retirement(), { disposed: 0, invalidated: 1, listeners: 0 });
});

test("Pi opens and forks exact sessionFile coordinates, not session ids", async () => {
  const { provider, opened, branches } = fakePi({ events: [piAnswer("resumed")] });
  const session = { sessionFile: "/sessions/source.jsonl" };
  const resume = provider.resume!({ ...freshInput("continue"), session: { kind: "resume", coordinate: session } });
  assert.deepEqual(await (await resume.result).completion, { kind: "answered", answer: "resumed", historyId: "entry-final" });
  await resume.closed;
  const fork = provider.fork!({ session, at: "entry-exact", cwd: "/work" });
  assert.deepEqual(await fork.result, { session: { sessionFile: "/sessions/child.jsonl" } });
  await fork.closed;
  const wrong = { sessionId: "pi-session" };
  const refused = provider.resume!({ ...freshInput("bad"), session: { kind: "resume", coordinate: wrong } });
  await assert.rejects(refused.result, /requires sessionFile/u);
  await refused.closed;
  await assert.rejects(provider.fork!({ session: wrong, at: "entry-exact", cwd: "/work" }).result, /requires sessionFile/u);
  assert.deepEqual(opened, [session.sessionFile, session.sessionFile]);
  assert.deepEqual(branches, ["entry-exact"]);
});

test("Pi live tells require the exact native message; unmatched tells end with the prompt", async () => {
  const fake = fakePi({ hold: true, events: [piAnswer("done")] });
  const attempt = fake.provider.start(freshInput("work"));
  const turn = await attempt.result;
  let settled = false;
  const unmatched = turn.tell!({ id: "one", text: "same" }).then((value) => {
    settled = true;
    return value;
  });
  const matched = turn.tell!({ id: "two", text: "same" });
  fake.emit({ type: "message_end", message: { ...fake.steered[0] } });
  fake.emit({ type: "message_end", message: fake.steered[1] });
  assert.deepEqual(await matched, { kind: "accepted", fence: "pi-session:two" });
  fake.emit({ type: "agent_end", messages: [], willRetry: false });
  await tick();
  assert.equal(settled, false);
  fake.finish();
  assert.deepEqual(await unmatched, { kind: "turn-ended" });
  assert.equal((await turn.completion).kind, "answered");
  await attempt.closed;
});

test("Pi force disposal fences Tells without proving the native prompt has retired", async () => {
  const fake = fakePi({ hold: true });
  const attempt = fake.provider.start(freshInput("work"));
  const turn = await attempt.result;
  const pending = turn.tell!({ id: "one", text: "steer" });
  const disposing = attempt.forceDispose();
  let closed = false;
  void attempt.closed.then(() => { closed = true; });
  assert.deepEqual(await pending, { kind: "turn-ended" });
  await tick();
  assert.equal(closed, false);
  fake.finish();
  await disposing;
  await attempt.closed;
  assert.deepEqual(fake.retirement(), { disposed: 1, invalidated: 0, listeners: 0 });
});

test("Pi emits correlated edit evidence once and never treats writes as patches", () => {
  const events: AgentEvent[] = [];
  const emit = (event: AgentEvent) => void events.push(event);
  const state: PiEventState = { answer: "", assistantSeen: false, tools: new ToolObservations(emit) };
  const observe = (event: NativePiEvent) => translatePiEvent(event as PiEvent, state, emit);
  for (const name of ["edit", "write"]) {
    const call = { toolCallId: name, toolName: name };
    observe({ type: "tool_execution_start", ...call, args: { path: "a.ts", content: "not a patch" } });
    const end = {
      type: "tool_execution_end", ...call, isError: false,
      result: { content: [{ type: "text", text: "done" }], ...(name === "edit" ? { details: { patch: PATCH } } : {}) },
    };
    observe(end);
    observe(end);
  }
  const starts = events.filter((event) => event.type === "tool" && event.phase === "started");
  assert.deepEqual(starts.map(({ call }) => call), [
    { kind: "fileChange", changes: [{ op: "update", path: "a.ts" }] },
    { kind: "fileChange", changes: [{ op: "update", path: "a.ts", content: "not a patch" }] },
  ]);
  const completions = events.filter((event) => event.type === "tool" && event.phase === "completed");
  assert.deepEqual(completions.map(({ call, result }) => [call, result]), [
    [{ kind: "fileChange", changes: [{ op: "update", path: "a.ts", diffstat: { added: 1, removed: 1 }, patch: PATCH }] },
      { status: "ok", output: "done" }],
    [{ kind: "fileChange", changes: [{ op: "update", path: "a.ts", content: "not a patch" }] }, { status: "ok", output: "done" }],
  ]);
});

const CLAUDE_SESSION = "session-live";
const claudeInit = { type: "system", subtype: "init", session_id: CLAUDE_SESSION } as SDKMessage;
const claudeDone = { type: "result", subtype: "success", session_id: CLAUDE_SESSION, result: "done" } as SDKMessage;

function controlledClaude() {
  const attached = promiseBarrier<{
    first: Promise<IteratorResult<SDKUserMessage>>;
    pull: () => Promise<IteratorResult<SDKUserMessage>>;
  }>();
  let receive = promiseBarrier<SDKMessage | undefined>();
  const provider = createClaudeProvider(async () => ({
    query({ prompt }) {
      const input = (prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
      const query = (async function* () {
        await input.next();
        attached.resolve({ first: input.next(), pull: () => input.next() });
        yield claudeInit;
        while (true) {
          const message = await receive.promise;
          if (message === undefined) return;
          receive = promiseBarrier<SDKMessage | undefined>();
          yield message;
        }
      })() as unknown as Query;
      query.close = () => receive.resolve(undefined);
      return query;
    },
  }));
  return { provider, input: attached.promise, output: (message: SDKMessage) => receive.resolve(message) };
}

test("Claude Tell admission needs a post-yield pull and survives terminal fencing", async () => {
  const fake = controlledClaude();
  const attempt = fake.provider.start(freshInput("launch"));
  const turn = await attempt.result;
  const input = await fake.input;
  let settled = false;
  const submission = turn.tell!({ id: "one", text: "steer" }).then((value) => {
    settled = true;
    return value;
  });
  const yielded = await input.first;
  assert.ok(!yielded.done && yielded.value.message.content === "steer");
  await tick();
  assert.equal(settled, false);
  fake.output(claudeDone);
  const pull = input.pull();
  assert.equal((await submission).kind, "accepted");
  assert.deepEqual(await turn.completion, { kind: "answered", answer: "done" });
  assert.equal((await pull).done, true);
  await attempt.closed;
});

test("Claude native failure fences yielded, queued, and later Tells without admitting them", async () => {
  const fake = controlledClaude();
  const attempt = fake.provider.start(freshInput("launch"));
  const turn = await attempt.result;
  const yielded = turn.tell!({ id: "one", text: "steer" });
  assert.equal((await (await fake.input).first).done, false);
  const queued = turn.tell!({ id: "two", text: "queued" });
  fake.output({
    type: "result", subtype: "error_during_execution", session_id: CLAUDE_SESSION, errors: ["native failure"],
  } as SDKMessage);
  assert.deepEqual(await turn.completion, { kind: "failed", diagnostic: "native failure" });
  const later = turn.tell!({ id: "three", text: "later" });
  for (const tell of [yielded, queued, later]) assert.deepEqual(await tell, { kind: "turn-ended" });
  await attempt.closed;
});

test("Claude settles the native result before Query retirement can fail", { timeout: 5_000 }, async (t) => {
  const tail = promiseBarrier<void>();
  const failure = new Error("native Query tail failed");
  let closing = false;
  t.after(() => tail.resolve());
  const provider = createClaudeProvider(async () => ({
    query({ prompt }) {
      const input = (prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
      const query = (async function* () {
        await input.next();
        void input.next().catch(() => undefined);
        yield claudeInit;
        yield {
          type: "assistant", uuid: "assistant-final", session_id: CLAUDE_SESSION, parent_tool_use_id: null,
          message: { content: [{ type: "text", text: "answer" }] },
        } as unknown as SDKMessage;
        yield claudeDone;
        await tail.promise;
        throw failure;
      })() as unknown as Query;
      query.close = () => { closing = true; };
      return query;
    },
  }));
  const attempt = provider.start(freshInput("launch"));
  const turn = await attempt.result;
  const retired = assert.rejects(attempt.closed, (error) => error === failure);
  let closed = false;
  void retired.then(() => { closed = true; });
  assert.deepEqual(await turn.completion, { kind: "answered", answer: "done", historyId: "assistant-final" });
  assert.equal(closing, true);
  assert.equal(closed, false);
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

test("Claude edit narration preserves the native file and patch exactly once", async () => {
  const { channel, tools, drain } = eventSink();
  const invocation = { type: "tool_use", id: "edit", name: "Edit", input: { file_path: "a.ts", new_string: "new" } };
  const result = { type: "tool_result", tool_use_id: "edit", content: "edited" };
  emitClaudeMessage({ type: "assistant", message: { content: [invocation, invocation] } } as SDKMessage, channel, tools);
  emitClaudeMessage({
    type: "user",
    message: { content: [result, result] },
    tool_use_result: { filePath: "a.ts", gitDiff: { status: "modified", additions: 1, deletions: 1, patch: PATCH } },
  } as SDKMessage, channel, tools);
  const events = await drain();
  assert.deepEqual(events.map((event) => event.type === "tool" && event.phase), ["started", "completed"]);
  assert.deepEqual(events[1], {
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
      reply({ turn: { id: "turn-1" } });
      const scenario = params.input[0].text;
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
    requests: () => readWireLog(log),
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
  const turn = await attempt.result;
  const events: AgentEvent[] = [];
  for await (const event of turn.events) {
    events.push(event);
    if (event.type === "model" && event.model === "loaded") fake.release();
  }
  const answered = await turn.completion;
  assert.deepEqual(answered, { kind: "answered", answer: "codex answer", historyId: "turn-1" });
  const session = events.find((event) => event.type === "session")?.coordinate;
  assert.deepEqual(session, { sessionId: "thread-fresh" });
  assert.deepEqual(events.filter((event) => event.type === "model" || event.type === "assistant"), [
    { type: "model", model: "loaded" }, { type: "model", model: "replacement" }, { type: "assistant", text: "codex answer" },
  ]);
  await attempt.closed;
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
  const requests = fake.requests();
  const native = (method: string) => requests.find((entry) => entry.method === method)?.params;
  const thread = {
    cwd: fake.cwd, model: "requested", developerInstructions: "Be precise.",
    config: { mcp_servers: { square: { env: authored, env_vars: ["EXISTING", "KEIYAKU_ACTOR_ID", "KEIYAKU_ACTOR_WORLD"] } } },
  };
  assert.deepEqual(native("thread/start"), thread);
  assert.deepEqual(native("thread/fork"), { threadId: "thread-fresh", lastTurnId: "turn-1" });
  assert.deepEqual(native("thread/resume"), { ...thread, threadId: "thread-child" });
  const contextOf = (value: string) => ({ keiyaku_execution: { kind: "application", value } });
  assert.deepEqual(native("turn/start"), {
    threadId: "thread-fresh", input: [{ type: "text", text: "reroute" }],
    model: "requested", effort: "high", approvalPolicy: "never", additionalContext: contextOf(runtime),
  });
  assert.deepEqual(requests.at(-1)?.params, {
    threadId: "thread-child", input: [{ type: "text", text: "continue" }],
    model: "requested", effort: "high", approvalPolicy: "never", additionalContext: contextOf(bare),
  });
});

test("Codex correlates steers to the admitted Turn and fences them at cancellation or native terminal", async (t) => {
  const fake = fakeCodex(t);
  const provider = createCodexAppServerProvider(fake.executable);
  for (const control of ["interrupt", "terminal", "exit"] as const) {
    const attempt = provider.start(freshInput("steer", { cwd: fake.cwd }));
    t.after(() => attempt.forceDispose());
    const turn = await attempt.result;
    const pid = Number(fake.environment().fixturePid);
    assert.deepEqual(await turn.tell!({ id: "one", text: "steer" }), { kind: "accepted", fence: "turn-1:one" });
    await assert.rejects(turn.tell!({ id: "rejected", text: "refused" }), /native steer refused/u);
    if (control === "interrupt") {
      await attempt.abort();
      assert.deepEqual(await turn.completion, { kind: "failed", diagnostic: "codex app-server interrupted" });
    } else if (control === "terminal") {
      assert.deepEqual(await turn.tell!({ id: "two", text: "no acknowledgement" }), { kind: "turn-ended" });
      assert.deepEqual(await turn.completion, { kind: "answered", answer: "", historyId: "turn-1" });
    } else {
      assert.deepEqual(await turn.tell!({ id: "two", text: "exit before reply" }), { kind: "turn-ended" });
      assert.deepEqual(await turn.completion, { kind: "failed", diagnostic: "codex app-server exited before completion (42)" });
    }
    await attempt.closed;
    assert.equal(processExists(pid), false);
  }
  const requests = fake.requests();
  assert.deepEqual(requests.find((entry) => entry.method === "turn/steer")?.params, {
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
  const attempt = createCodexAppServerProvider(fake.executable).start(freshInput("hang", { cwd: fake.cwd }));
  try {
    const turn = await attempt.result;
    assert.deepEqual(await turn.completion, { kind: "answered", answer: "", historyId: "turn-1" });
    await waitForFixtureFile(fake.terminalEof);
    const pid = Number(fake.environment().fixturePid);
    assert.equal(processExists(pid), true);
    await expectBodySettles(attempt.forceDispose(), "force disposal waited for the terminal drain fallback", 750);
    await attempt.closed;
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
