import assert from "node:assert/strict";
import test from "node:test";
import { createEventBus, type CreateAgentSessionOptions, type ExtensionAPI, type ExtensionToolContext, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createPiProvider, type PiSdk } from "../src/akuma/providers/pi/index.js";
import { registerKeiyakuTools } from "../src/pi/index.js";
import { Keiyaku, type KeiyakuFor } from "../src/library/keiyaku.js";
import { restoreEnvironmentValues, temporaryDirectory } from "./support/process.js";
import { isolateUserHome } from "./support/user-home.js";

isolateUserHome();

const PI_SESSION_VARIABLE = "PI_SESSION_ID";

type NativeBashTool = NonNullable<CreateAgentSessionOptions["customTools"]>[number];

async function nativePiSdk(): Promise<{ sdk: PiSdk; options: () => Record<string, unknown> | undefined }> {
  let captured: Record<string, unknown> | undefined;
  const manager = {
    getLeafId: () => null,
    createBranchedSession: () => "/sessions/child.jsonl",
  };
  const session = {
    sessionFile: "/sessions/native.jsonl",
    sessionId: "native-child-session",
    sessionManager: manager,
    agent: {
      subscribe: () => () => {},
      steer: () => {},
    },
    subscribe: () => () => {},
    bindExtensions: async () => {},
    prompt: async () => {},
    abort: async () => {},
    extensionRunner: { emit: async () => {}, onError: () => () => {} },
    dispose: () => {},
  };
  return {
    options: () => captured,
    sdk: {
      createEventBus,
      createBashToolDefinition: (await import("@earendil-works/pi-coding-agent")).createBashToolDefinition,
      createAgentSessionFromServices: async (options) => {
        captured = options as unknown as Record<string, unknown>;
        return { session } as never;
      },
      createAgentSessionServices: async () => ({ resourceLoader: { getExtensions: () => ({ errors: [] }) } }) as never,
      getAgentDir: () => "/agent",
      SessionManager: { create: () => manager, open: () => manager } as never,
    },
  };
}

/**
 * Boot one fake Pi session wired to Keiyaku's real identity-scoped Bash tool.
 * The attempt is always retired, so a setup or assertion failure inside `body`
 * cannot leak a live session or its child processes.
 */
async function withNativeBashTool<T>(
  root: string,
  body: (tool: NativeBashTool) => Promise<T>,
): Promise<T> {
  const fake = await nativePiSdk();
  const provider = createPiProvider({ name: "pi", kind: "pi" }, async () => fake.sdk);
  const attempt = provider.start({
    launchTells: [{ id: "launch", text: "work" }],
    cwd: root,
    options: {},
    signal: new AbortController().signal,
    execution: { akumaId: "aku/pi/1234abcd", world: root },
    session: { kind: "fresh" },
  });
  try {
    const drive = await attempt.result;
    await drive.completion;
    const customTools = fake.options()?.customTools as
      | NonNullable<CreateAgentSessionOptions["customTools"]>
      | undefined;
    const tool = customTools?.[0];
    assert.ok(tool);
    return await body(tool);
  } finally {
    await attempt.closed;
  }
}

function nativeSessionContext(sessionId: string, sessionFile = `/sessions/${sessionId}.jsonl`): ExtensionToolContext {
  return {
    sessionManager: { getSessionId: () => sessionId, getSessionFile: () => sessionFile },
  } as never;
}

function registerTools(fallback?: () => string): Map<string, ToolDefinition> {
  const tools = new Map<string, ToolDefinition>();
  registerKeiyakuTools({
    registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
    on() {},
    getThinkingLevel: fallback,
  } as unknown as ExtensionAPI);
  return tools;
}

test("Pi Bash preserves native session identity and the current execution coordinates", async (t) => {
  const root = temporaryDirectory(t, "keiyaku-pi-native-identity-");
  const previousSession = process.env[PI_SESSION_VARIABLE];
  process.env[PI_SESSION_VARIABLE] = "ancestor-session";
  t.after(() => restoreEnvironmentValues({ [PI_SESSION_VARIABLE]: previousSession }));
  await withNativeBashTool(root, async (tool) => {
    const result = await tool.execute(
      "native-identity",
      { command: `printf '%s' "$PI_SESSION_ID|$PI_SESSION_FILE|$KEIYAKU_ACTOR_ID|$KEIYAKU_ACTOR_WORLD"` },
      new AbortController().signal,
      undefined,
      nativeSessionContext("native-child-session", "/sessions/native.jsonl"),
    );
    assert.deepEqual(result.content, [{ type: "text", text: `native-child-session|/sessions/native.jsonl|aku/pi/1234abcd|${root}` }]);
    assert.equal(process.env[PI_SESSION_VARIABLE], "ancestor-session");
  });
});

test("registered Pi tools capture live execution and current Owner on each invocation", async (t) => {
  const cwd = temporaryDirectory(t, "keiyaku-pi-tools-");
  const captured: KeiyakuFor[] = [];
  const original = Keiyaku.for.bind(Keiyaku);
  t.mock.method(Keiyaku, "for", (input: KeiyakuFor) => { captured.push(input); return original(input); });
  let fallback = "low";
  const whoami = registerTools(() => fallback).get("keiyaku_whoami")!;
  const context = { ...nativeSessionContext("session"), cwd };
  await whoami.execute("one", {}, t.signal, undefined, { ...context, model: { id: " model-a ", provider: " api " }, thinkingLevel: "high" } as never);
  fallback = "medium";
  await whoami.execute("two", {}, t.signal, undefined, { ...context, model: { id: "model-b" } } as never);
  await whoami.execute("three", {}, t.signal, undefined, context);
  assert.deepEqual(captured.map((input) => input.identity?.execution), [
    { provider: "pi", model: "api/model-a", effort: "high" },
    { provider: "pi", model: "model-b", effort: "medium" },
    { provider: "pi", effort: "medium" },
  ]);

  t.mock.restoreAll();
  const prior = {
    KEIYAKU_ACTOR_ID: process.env.KEIYAKU_ACTOR_ID,
    KEIYAKU_ACTOR_WORLD: process.env.KEIYAKU_ACTOR_WORLD,
  };
  t.after(() => restoreEnvironmentValues(prior));
  delete process.env.KEIYAKU_ACTOR_ID;
  delete process.env.KEIYAKU_ACTOR_WORLD;
  for (const session of ["current-pi", "next-pi"]) {
    const result = await whoami.execute("identity", {}, t.signal, undefined, {
      ...nativeSessionContext(session), cwd,
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.match(JSON.stringify(result), new RegExp(`pi:${session}`, "u"));
  }
});
