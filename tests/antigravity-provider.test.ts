import assert from "node:assert/strict";
import { PassThrough, Readable, Writable } from "node:stream";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import * as acp from "@agentclientprotocol/sdk";
import { isKeiyakuError } from "../src/errors.js";
import { decodeTellImages } from "../src/akuma/heart/facts.js";
import type { AgentEvent, DriveInput, Session } from "../src/akuma/provider.js";
import { createAcpEventState } from "../src/akuma/providers/acp/events.js";
import { decodeAntigravityConfig } from "../src/akuma/providers/antigravity/config.js";
import { emitAntigravityUpdate } from "../src/akuma/providers/antigravity/events.js";
import { createAntigravityProvider } from "../src/akuma/providers/antigravity/index.js";
import type { StdioProcessExit } from "../src/runtime/proc/stdio.js";
import { deferred } from "./support/process.js";

const cwd = process.cwd();
const base = { name: "antigravity", kind: "antigravity", executable: "agy" } as const;
const sessionId = "native-session";
const caps = {
  sessionCapabilities: { resume: {}, fork: {}, close: {} },
  _meta: { antigravity: { systemPrompt: { append: true } } },
};
const fresh = (overrides: Partial<DriveInput> = {}) => ({
  cwd,
  session: { kind: "fresh" as const },
  signal: new AbortController().signal,
  launchTells: [{ id: "first", text: "begin" }],
  options: {},
  ...overrides,
});
const timeout = { timeout: 5_000 };

function selector(id: string, currentValue: string, values: string[]): acp.SessionConfigOption {
  return { id, name: id, type: "select", currentValue, options: values.map((value) => ({ value, name: value })) };
}

type Prompt = {
  client: acp.AgentContext;
  message(text: string, messageId?: string): Promise<void>;
  end(reason?: acp.StopReason): void;
  fail(error: Error): void;
};
type FakeOptions = {
  capabilities?: acp.AgentCapabilities;
  config?: Record<string, unknown>;
  refuseSelection?: string;
  resetModelOnMode?: boolean;
  legacyModel?: string;
  delayExit?: boolean;
  failClose?: boolean;
};

function fake(options: FakeOptions = {}) {
  const log: string[] = [];
  const requests: unknown[] = [];
  const prompts: acp.PromptRequest[] = [];
  const arrivals = Array.from({ length: 3 }, () => deferred<Prompt>());
  let activePrompts = 0;
  let peakPrompts = 0;
  const exited = deferred<StdioProcessExit>();
  const exit = () => exited.resolve({ code: 0, signal: null, stderr: "" });
  const selected: Record<string, string> = { model: "basic", mode: "default", thought_level: "low" };
  const configOptions = () => [
    selector("model", selected.model!, ["basic", "pro"]),
    ...(selected.model === "pro" ? [selector("thought_level", selected.thought_level!, ["low", "high"])] : []),
    selector("mode", selected.mode!, ["default", "plan"]),
  ];
  const settings = () =>
    options.legacyModel ? { models: { currentModelId: options.legacyModel } } : { configOptions: configOptions() };
  const session = acp.methods.agent.session;
  const app = acp
    .agent({ name: "fake-agy" })
    .onRequest(acp.methods.agent.initialize, ({ params }) => {
      log.push("initialize");
      return { protocolVersion: params.protocolVersion, agentCapabilities: options.capabilities ?? caps };
    })
    .onRequest(session.new, ({ params }) => {
      log.push("new");
      requests.push(params);
      return { sessionId, ...settings() };
    })
    .onRequest(session.resume, ({ params }) => {
      log.push("resume");
      requests.push(params);
      return { ...settings(), _meta: {} };
    })
    .onRequest(session.setConfigOption, ({ params }) => {
      log.push(params.configId + "=" + params.value);
      if (params.configId !== options.refuseSelection) selected[params.configId] = String(params.value);
      if (params.configId === "mode" && options.resetModelOnMode) selected.model = "basic";
      return { configOptions: configOptions() };
    })
    .onRequest(session.fork, ({ params }) => {
      log.push("fork");
      requests.push(params);
      if (!isDeepStrictEqual(params._meta, { jetbrains: { air: { fork: { messageId: "step-8" } } } }))
        throw new acp.RequestError(-32602, "Invalid message id");
      return { sessionId: "child" };
    })
    .onRequest(session.prompt, ({ params, client }) => {
      log.push("prompt");
      const index = prompts.push(params) - 1;
      peakPrompts = Math.max(peakPrompts, ++activePrompts);
      const response = deferred<acp.PromptResponse>();
      arrivals[index]!.resolve({
        client,
        message: (text, messageId) =>
          client.notify(acp.methods.client.session.update, {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text },
              ...(messageId === undefined ? {} : { messageId }),
            },
          }),
        end: (stopReason = "end_turn") => response.resolve({ stopReason }),
        fail: response.reject,
      });
      return response.promise.finally(() => { activePrompts--; });
    })
    .onNotification(session.cancel, ({ params }) => {
      log.push("cancel " + params.sessionId);
    })
    .onRequest(session.close, ({ params }) => {
      log.push("close " + params.sessionId);
      if (options.failClose) throw new acp.RequestError(-32603, "already closed");
      return {};
    });

  const launchInfo: { argv: readonly string[]; env: NodeJS.ProcessEnv } = { argv: [], env: {} };
  const provider = createAntigravityProvider(
    { ...base, config: options.config ?? {} },
    {
      spawnProcess(launch) {
        launchInfo.argv = launch.argv;
        launchInfo.env = launch.env ?? {};
        const input = new PassThrough();
        const output = new PassThrough();
        app.connect(
          acp.ndJsonStream(
            Writable.toWeb(output) as WritableStream<Uint8Array>,
            Readable.toWeb(input) as ReadableStream<Uint8Array>,
          ),
        );
        const retire = async (kind: string) => {
          log.push(kind);
          input.end();
          output.end();
          if (!options.delayExit) exit();
        };
        return {
          input,
          output,
          exited: exited.promise,
          endInputAndDrain: () => retire("drain"),
          close: (force) => retire(force ? "force" : "stop"),
        };
      },
    },
  );
  return {
    provider,
    log,
    requests,
    prompts,
    prompt: (i = 0) => arrivals[i]!.promise,
    peakPrompts: () => peakPrompts,
    exit,
    launchInfo,
  };
}

async function collect(session: Session) {
  const events: AgentEvent[] = [];
  for await (const event of session.events) events.push(event);
  return events;
}

async function start(options: FakeOptions = {}) {
  const f = fake(options);
  const attempt = f.provider.start(fresh());
  const session = await attempt.result;
  return { f, attempt, session, prompt: await f.prompt() };
}

test(
  "birth persists only personality, attaches the actor and confirms per-model settings before launch",
  timeout,
  async () => {
    const f = fake({
      config: {
        agent: "custom",
        sandbox: true,
        mode: "plan",
        addDirs: ["one", " two "],
        includeDefaultCustomizations: false,
      },
    });
    const attempt = f.provider.start(
      fresh({
        options: { systemPrompt: "personality", model: "pro", effort: "high" },
        runtimeInstructions: "actor",
        execution: { akumaId: "aku/test/12345678", world: cwd },
      }),
    );
    const session = await attempt.result;
    const p = await f.prompt();
    assert.deepEqual(f.launchInfo.argv, [
      "agy",
      "acp",
      "--agent",
      "custom",
      "--sandbox",
      "--dangerously-skip-permissions",
      "--include-default-customizations=false",
      "--add-dir",
      "one",
      "--add-dir",
      " two ",
    ]);
    assert.equal(f.launchInfo.env.KEIYAKU_ACTOR_ID, "aku/test/12345678");
    assert.equal(f.launchInfo.env.KEIYAKU_ACTOR_WORLD, cwd);
    assert.deepEqual(f.requests, [
      { cwd, mcpServers: [], _meta: { antigravity: { systemPrompt: { append: "personality" } } } },
      { cwd, sessionId, mcpServers: [], _meta: { antigravity: { systemPrompt: { append: "actor" } } } },
    ]);
    assert.deepEqual(f.prompts, [{ sessionId, prompt: [{ type: "text", text: "begin" }] }]);
    assert.deepEqual(session.admission, { fence: sessionId });
    await refuseHeadlessQuestion(p);
    await p.message("final", "step-8");
    p.end();
    assert.deepEqual(await session.completion, { kind: "answered", answer: "final", historyId: "step-8" });
    assert.deepEqual(await collect(session), [
      { type: "session", coordinate: { sessionId } },
      { type: "model", model: "pro" },
      { type: "assistant", text: "final" },
    ]);
    await attempt.closed;
    assert.deepEqual(f.log, [
      "initialize",
      "new",
      "resume",
      "model=pro",
      "thought_level=high",
      "mode=plan",
      "prompt",
      "close " + sessionId,
      "drain",
    ]);
  },
);

test("resume uses no replay or persisted prompt rewrite, including a bare attachment", timeout, async () => {
  for (const bare of [true, false]) {
    const f = fake({ legacyModel: "confirmed", failClose: true });
    const attempt = f.provider.resume!({
      ...fresh({ options: { systemPrompt: "birth" }, ...(bare ? {} : { runtimeInstructions: "new actor" }) }),
      session: { kind: "resume", coordinate: { sessionId } },
    });
    const session = await attempt.result;
    const p = await f.prompt();
    assert.deepEqual(f.requests, [
      {
        sessionId,
        cwd,
        mcpServers: [],
        ...(bare ? {} : { _meta: { antigravity: { systemPrompt: { append: "new actor" } } } }),
      },
    ]);
    await p.message("now");
    p.end();
    assert.deepEqual(await session.completion, { kind: "answered", answer: "now" });
    assert.deepEqual(
      (await collect(session)).filter((event) => event.type === "model"),
      [{ type: "model", model: "confirmed" }],
    );
    await attempt.closed;
    assert.deepEqual(f.log, ["initialize", "resume", "prompt", "close " + sessionId, "drain"]);
  }
});

test(
  "fork uses the retained nested message boundary, closes only the child and propagates invalid coordinates",
  timeout,
  async () => {
    const f = fake();
    const fork = f.provider.fork!({ session: { sessionId }, at: "step-8", cwd });
    assert.deepEqual(await fork.result, { session: { sessionId: "child" } });
    await fork.closed;
    assert.deepEqual(f.requests, [{ sessionId, cwd, _meta: { jetbrains: { air: { fork: { messageId: "step-8" } } } } }]);
    assert.deepEqual(f.log, ["initialize", "fork", "close child", "drain"]);
    const invalid = fake();
    const rejected = invalid.provider.fork!({ session: { sessionId }, at: "step-999", cwd });
    await assert.rejects(
      rejected.result,
      (error: unknown) => error instanceof acp.RequestError && error.code === -32602,
    );
    await rejected.closed;
    assert.deepEqual(invalid.log, ["initialize", "fork", "force"]);
  },
);

const turnEnded = { kind: "turn-ended" };
const steer = (session: Session, id: string) => session.tell!({ id, text: "steer " + id });
const accepted = (id: string) => ({ kind: "accepted", fence: sessionId + ":" + id });

test(
  "steering waits for native handoff, serializes overlap and retains only the final assistant step",
  timeout,
  async () => {
    const { f, attempt, session, prompt: p0 } = await start();
    await p0.message("first", "step-1");
    let settled = false;
    void session.completion.then(() => {
      settled = true;
    });
    let admitted = false;
    const first = steer(session, "a").then((result) => {
      admitted = true;
      return result;
    });
    const second = steer(session, "b");
    const p1 = await f.prompt(1);
    assert.equal(admitted, false);
    assert.equal(f.prompts.length, 2);
    p0.end();
    assert.deepEqual(await first, accepted("a"));
    const p2 = await f.prompt(2);
    assert.equal(settled, false);
    await p1.message("intermediate", "step-4");
    p1.end("max_tokens");
    assert.deepEqual(await second, accepted("b"));
    assert.equal(settled, false);
    await p2.message("final ", "step-8");
    await p2.message("answer", "step-8");
    p2.end();
    assert.deepEqual(await session.completion, { kind: "answered", answer: "final answer", historyId: "step-8" });
    assert.deepEqual(await steer(session, "late"), turnEnded);
    assert.equal(f.peakPrompts(), 2);
    assert.deepEqual(
      f.prompts.map(({ prompt }) => prompt),
      ["begin", "steer a", "steer b"].map((text) => [{ type: "text", text }]),
    );
    assert.deepEqual(
      (await collect(session)).filter((event) => event.type === "assistant").map((e) => e.text),
      ["first", "intermediate", "final answer"],
    );
    await attempt.closed;
  },
);

const imageTell = { id: "vision", text: "", images: decodeTellImages([{ mimeType: "image/gif", data: "AQID" }])! };
const imageBlock = { type: "image", mimeType: "image/gif", data: "AQID" };

test("Antigravity submits advertised images on launch and live handoff", timeout, async (t) => {
  const f = fake({ capabilities: { ...caps, promptCapabilities: { image: true } } });
  const attempt = f.provider.start(fresh({ launchTells: [{ ...imageTell, text: "inspect" }] }));
  t.after(() => attempt.forceDispose());
  const session = await attempt.result;
  const p0 = await f.prompt();
  const receipt = session.tell!(imageTell);
  const p1 = await f.prompt(1);
  assert.deepEqual(f.prompts, [
    { sessionId, prompt: [{ type: "text", text: "inspect" }, imageBlock] },
    { sessionId, prompt: [imageBlock] },
  ]);
  p0.end();
  assert.deepEqual(await receipt, accepted("vision"));
  await p1.message("seen", "step-1");
  p1.end();
  assert.deepEqual(await session.completion, { kind: "answered", answer: "seen", historyId: "step-1" });
  await attempt.closed;
});

test("Antigravity refuses unadvertised images before prompt or handoff", timeout, async (t) => {
  const unsupported = fake();
  const refused = unsupported.provider.start(fresh({ launchTells: [imageTell] }));
  await assert.rejects(refused.result, /ACP session does not support image attachments/u);
  await refused.closed;
  assert.deepEqual(unsupported.prompts, []);

  const { f, attempt, session, prompt } = await start();
  t.after(() => attempt.forceDispose());
  await assert.rejects(session.tell!(imageTell), /ACP session does not support image attachments/u);
  const receipt = steer(session, "text");
  const successor = await f.prompt(1);
  assert.deepEqual(f.prompts.map(({ prompt }) => prompt), [
    [{ type: "text", text: "begin" }], [{ type: "text", text: "steer text" }],
  ]);
  prompt.end();
  assert.deepEqual(await receipt, accepted("text"));
  await successor.message("done", "step-1");
  successor.end();
  assert.equal((await session.completion).kind, "answered");
  await attempt.closed;
});

test("a tell crossing natural completion runs exactly once on the same session", timeout, async () => {
  const { f, attempt, session, prompt: p0 } = await start();
  await p0.message("old", "step-1");
  // The agent finishes locally, but its response has not reached the client.
  p0.end();
  const handoff = steer(session, "tail");
  const p1 = await f.prompt(1);
  assert.deepEqual(await handoff, accepted("tail"));
  await p1.message("new", "step-2");
  p1.end();
  assert.deepEqual(await session.completion, { kind: "answered", answer: "new", historyId: "step-2" });
  await attempt.closed;
  assert.equal(f.prompts.length, 2);
  assert.equal(f.prompts[1]?.sessionId, sessionId);
});

test(
  "an early successor response proves admission but cannot retire its predecessor or lose its own outcome",
  timeout,
  async () => {
    const { f, attempt, session, prompt: p0 } = await start();
    const handoff = steer(session, "fast");
    const p1 = await f.prompt(1);
    await p1.message("agent executor error: quota", "step-5");
    p1.end();
    assert.deepEqual(await handoff, accepted("fast"));
    assert.equal(f.log.includes("drain"), false);
    p0.end("max_turn_requests");
    assert.deepEqual(await session.completion, { kind: "failed", diagnostic: "agent executor error: quota" });
    await attempt.closed;
  },
);

test("a cancelled or failed predecessor refuses the handoff and wins over later success", timeout, async () => {
  for (const rpcFailure of [false, true]) {
    const { f, attempt, session, prompt: p0 } = await start();
    const handoff = steer(session, "pending");
    const p1 = await f.prompt(1);
    if (rpcFailure) p0.fail(new acp.RequestError(-32603, "Internal error", "provider failed"));
    else p0.end("cancelled");
    assert.deepEqual(await handoff, turnEnded);
    p1.end();
    const outcome = await session.completion;
    assert.equal(outcome.kind, "failed");
    assert.match(outcome.diagnostic, rpcFailure ? /provider failed/u : /cancelled/u);
    await attempt.closed;
  }
});

function ask(prompt: Prompt, call: acp.ToolCallUpdate & { args?: unknown }, cancellationSignal?: AbortSignal) {
  return prompt.client.request(
    acp.methods.client.session.requestPermission,
    {
      sessionId,
      toolCall: call,
      options: [
        { optionId: "yes", kind: "allow_once", name: "Yes" },
        { optionId: "no", kind: "reject_once", name: "No" },
      ],
    },
    cancellationSignal ? { cancellationSignal } : {},
  );
}

async function refuseHeadlessQuestion(prompt: Prompt) {
  assert.deepEqual(await ask(prompt, { toolCallId: "question", name: "ask_question" }), {
    outcome: { outcome: "selected", optionId: "no" },
  });
}

async function permission(events: AsyncIterator<AgentEvent>) {
  for (;;) {
    const entry = await events.next();
    assert.ok(!entry.done);
    if (entry.value.type === "permission") return entry.value.requests;
  }
}

test(
  "interactive gate refuses just the overlapping RPC, clears on request cancellation and leaves the original prompt healthy",
  timeout,
  async () => {
    const { f, attempt, session, prompt: p0 } = await start({ config: { dangerouslySkipPermissions: false } });
    const events = session.events[Symbol.asyncIterator]();
    assert.deepEqual(f.launchInfo.argv, ["agy", "acp"]);
    await refuseHeadlessQuestion(p0);
    const cancel = new AbortController();
    const pending = ask(
      p0,
      { toolCallId: "call", name: "edit_file", kind: "edit", rawInput: { Path: "file" }, args: { Path: "fallback" } },
      cancel.signal,
    );
    const requests = await permission(events);
    assert.ok(requests[0]?.id);
    assert.deepEqual(requests, [{ id: requests[0].id, action: "edit", resources: ["file"], tool: "edit_file" }]);
    const handoff = steer(session, "blocked");
    (await f.prompt(1)).fail(new acp.RequestError(-32603, "permission pending"));
    assert.deepEqual(await handoff, turnEnded);
    assert.equal(f.log.includes("cancel " + sessionId), false);
    cancel.abort();
    assert.deepEqual(await permission(events), []);
    assert.deepEqual(await pending, { outcome: { outcome: "cancelled" } });
    await p0.message("still running", "step-9");
    p0.end();
    assert.deepEqual(await session.completion, { kind: "answered", answer: "still running", historyId: "step-9" });
    await attempt.closed;
  },
);

test(
  "abort ends queued and active handoffs, clears approvals and requires physical exit after cancel and close",
  timeout,
  async () => {
    const { f, attempt, session, prompt: p0 } = await start({
      config: { dangerouslySkipPermissions: false }, delayExit: true,
    });
    const events = session.events[Symbol.asyncIterator]();
    const pending = ask(p0, {
      toolCallId: "request",
      name: "run_command",
      kind: "execute",
      args: { CommandLine: "pwd" },
    });
    const waiting = await permission(events);
    assert.deepEqual(waiting[0]?.resources, ["pwd"]);
    const first = steer(session, "one");
    const second = steer(session, "two");
    await f.prompt(1);
    let closed = false;
    void attempt.closed.then(() => {
      closed = true;
    });
    await attempt.abort();
    assert.deepEqual(await first, turnEnded);
    assert.deepEqual(await second, turnEnded);
    assert.deepEqual(await permission(events), []);
    assert.deepEqual(await pending, { outcome: { outcome: "cancelled" } });
    assert.equal((await session.completion).kind, "failed");
    assert.deepEqual(f.log.slice(-3), ["cancel " + sessionId, "close " + sessionId, "force"]);
    assert.equal(f.prompts.length, 2);
    assert.equal(closed, false);
    f.exit();
    await attempt.closed;
    assert.equal(closed, true);
  },
);

test("strict configuration preserves supplied values and refuses unsupported options before launch", () => {
  const dirs = [" space "];
  const config = decodeAntigravityConfig({ agent: " one ", addDirs: dirs, mode: "accept-edits" });
  assert.deepEqual(config, { agent: " one ", addDirs: dirs, mode: "accept-edits" });
  assert.ok(Object.isFrozen(config) && Object.isFrozen(config.addDirs) && !Object.isFrozen(dirs));
  for (const invalid of [
    null,
    { agent: " " },
    { sandbox: "true" },
    { addDirs: [""] },
    { dangerouslySkipPermissions: 0 },
    { mode: "read" },
    { argvBefore: [] },
  ]) {
    assert.throws(
      () => decodeAntigravityConfig(invalid),
      (error: unknown) => isKeiyakuError(error) && error.category === "invalid-input" && error.cause instanceof Error,
    );
  }
  const adapter = createAntigravityProvider(base);
  const options = { systemPrompt: "append", effort: "high", model: "pro" };
  assert.deepEqual(adapter.admitOptions(options), { kind: "admitted", options });
  assert.equal(adapter.admitOptions({ systemPrompt: "", systemPromptMode: "replace" }).kind, "admitted");
  assert.equal(adapter.admitOptions({ systemPrompt: "persona", systemPromptMode: "replace" }).kind, "refused");
  assert.equal(adapter.admitOptions({ network: "disabled" }).kind, "refused");
});

test("missing capabilities and unavailable or unconfirmed native choices fail before any prompt", timeout, async () => {
  const cases: [FakeOptions, Partial<DriveInput>, RegExp][] = [
    [{ capabilities: {} }, { options: { systemPrompt: "persona" } }, /systemPrompt.append/u],
    [
      { capabilities: { sessionCapabilities: { resume: {} } } },
      { runtimeInstructions: "actor" },
      /systemPrompt.append/u,
    ],
    [{ capabilities: { _meta: caps._meta } }, { runtimeInstructions: "actor" }, /session\/resume/u],
    [{}, { options: { model: "missing" } }, /model.*missing/u],
    [{}, { options: { effort: "low" } }, /thought_level.*unavailable/u],
    [{ refuseSelection: "model" }, { options: { model: "pro" } }, /confirm model/u],
    [{ resetModelOnMode: true, config: { mode: "plan" } }, { options: { model: "pro" } }, /confirm model/u],
  ];
  for (const [options, input, reason] of cases) {
    const f = fake(options);
    const attempt = f.provider.start(fresh(input));
    await assert.rejects(attempt.result, reason);
    await attempt.closed;
    assert.equal(f.prompts.length, 0);
  }
  const f = fake({ capabilities: { sessionCapabilities: { fork: null } } });
  const fork = f.provider.fork!({ session: { sessionId }, at: "step-8", cwd });
  await assert.rejects(fork.result, /session\/fork/u);
  await fork.closed;
  assert.equal(f.requests.length, 0);
  const r = fake({ capabilities: { loadSession: true } });
  const resume = r.provider.resume!({ ...fresh(), session: { kind: "resume", coordinate: { sessionId } } });
  await assert.rejects(resume.result, /session\/resume/u);
  await resume.closed;
  assert.equal(r.requests.length, 0);
});

test("Antigravity tool evidence retains structural inputs, command results and ACP fallbacks while discarding relays", () => {
  const events: AgentEvent[] = [];
  const emit = (event: AgentEvent) => events.push(event);
  const state = createAcpEventState(emit);
  const update = (event: acp.SessionUpdate) => emitAntigravityUpdate(event, state, emit);
  const tool = (name: string, rawInput: unknown, rawOutput?: unknown, extra: Partial<acp.ToolCall> = {},
    completion: Partial<acp.ToolCallUpdate> = {}) => {
    const toolCallId = extra.toolCallId ?? name;
    update({ sessionUpdate: "tool_call", name, toolCallId, title: "display title", rawInput, ...extra });
    update({ sessionUpdate: "tool_call_update", toolCallId, status: "completed", rawOutput, ...completion });
  };
  tool("run_command", { CommandLine: "npm test" }, { exit_code: 2, output: "failed" });
  tool("read_file", { Path: "a", StartLine: 3, EndLine: 5 }, "contents", {},
    { kind: "read", locations: [{ path: "a", line: 4 }] });
  tool("write_file", { Path: "b", Content: "written body" });
  tool("edit_file", { Path: "c", Edits: [{ Target: "old", Replacement: "" }] });
  tool("search_web", { query: "request" });
  tool("call_mcp_tool", { ServerName: "docs", ToolName: "lookup", Arguments: { page: 1 } });
  tool("unknown", { flag: true }, "output");
  tool("standard", { command: "date" }, undefined, { kind: "execute" });
  tool("write_file", { Path: "log", Append: true, Content: "append fragment" }, undefined, { toolCallId: "append" });
  tool("write_file", { Path: "config", Overwrite: true, Content: "" }, undefined, { toolCallId: "overwrite" });
  tool("read_file", { Path: "hidden" }, undefined, { toolCallId: "0123aBcD-4567-89ab-cdef-0123456789ab:inner" });
  update({ sessionUpdate: "usage_update", used: 10, size: 20, _meta: { tier: "private" } });
  update({ sessionUpdate: "tool_call_update", toolCallId: "run_command", status: "completed", rawOutput: "duplicate" });
  const completed = events.filter((e) => e.type === "tool" && e.phase === "completed");
  assert.equal(events.length, 20);
  assert.deepEqual(
    completed.map((e) => e.call),
    [
      { kind: "run", command: "npm test" },
      { kind: "read", path: "a", offset: 3, limit: 3 },
      { kind: "fileChange", changes: [{ op: "add", path: "b", content: "written body" }] },
      { kind: "fileChange", changes: [{ op: "update", path: "c", oldText: "old", newText: "" }] },
      { kind: "search", query: "request", scope: "web" },
      { kind: "other", input: { page: 1 } },
      { kind: "other", input: { flag: true } },
      { kind: "run", command: "date" },
      { kind: "fileChange", changes: [{ op: "update", path: "log" }] },
      { kind: "fileChange", changes: [{ op: "unspecified", path: "config", content: "" }] },
    ],
  );
  assert.deepEqual(completed[0]?.result, { status: "error", exitCode: 2, output: "failed" });
  assert.deepEqual(completed[1]?.result, { status: "ok", output: "contents" });
  assert.deepEqual(completed[6]?.result, { status: "ok", output: "output" });
  const mcp = { server: "docs", tool: "lookup" };
  assert.deepEqual(events.flatMap((event) => event.type === "tool" && event.mcp !== undefined
    ? [[event.id, event.phase, event.mcp]] : []), [
    ["call_mcp_tool", "started", mcp], ["call_mcp_tool", "completed", mcp],
  ]);
});

test("only native error clauses at the start or in a final warning line mask end_turn", timeout, async () => {
  for (const [text, diagnostic] of [
    ["\u26a0\ufe0f RESOURCE_EXHAUSTED (code 429): quota", "RESOURCE_EXHAUSTED (code 429): quota"],
    ["agent executor error: offline", "agent executor error: offline"],
    ["failed to construct executor: bad agent", "failed to construct executor: bad agent"],
    ["Partial answer\r\n\u26a0\ufe0f\tINTERNAL (code 500): lost\r\n", "INTERNAL (code 500): lost"],
    ["Partial answer\n\u26a0 agent executor error: timeout\n", "agent executor error: timeout"],
    ["Example agent executor error: offline", undefined],
    ["Example\n\u26a0 agent executor error: offline\nMore prose", undefined],
    ["Example\nagent executor error: offline", undefined],
  ] as const) {
    const { f, attempt, session, prompt: p } = await start({ capabilities: {} });
    await p.message(text, "step-6");
    p.end();
    assert.deepEqual(
      await session.completion,
      diagnostic === undefined
        ? { kind: "answered", answer: text, historyId: "step-6" }
        : { kind: "failed", diagnostic },
    );
    await attempt.closed;
    assert.deepEqual(f.log, ["initialize", "new", "prompt", "drain"]);
  }
});
