import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import * as sdk from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { Akumas, World } from "../src/index.js";
import { registerKeiyakuExtension } from "../src/pi/index.js";
import { describeModelTools, modelOutputSchemas } from "../src/library/model-tools.js";
import { installHostAcpFixture } from "./support/acp-host-fixture.js";
import { isolateUserHome } from "./support/user-home.js";
import {
  cleanupSpawnCapableFixtureForTest,
  deferred,
  installAkumaBodyPidReceipt,
  processExists,
  restoreEnvironmentValues,
  temporaryDirectory,
  waitForFixtureFile,
} from "./support/process.js";

isolateUserHome();
/** Real SDK services, tool runtime, and QuickJS. Only the model is synthetic. */
async function nativeSession(cwd: string, agentDir: string, codemode = true) {
  let nextScript: string | undefined;
  let toolSequence = 0;
  const results = new Map<string, ToolResultEvent>();
  const settingsManager = sdk.SettingsManager.inMemory({
    compaction: { enabled: false }, retry: { enabled: false },
  });
  const modelRuntime = await sdk.ModelRuntime.create({
    credentials: {
      read: async () => undefined, list: async () => [],
      modify: async () => { throw new Error("offline fixture must not write credentials"); },
      delete: async () => { throw new Error("offline fixture must not delete credentials"); },
    },
    modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
  });
  const fixture = (pi: ExtensionAPI) => {
    pi.registerProvider("offline-keiyaku", {
      api: "offline-keiyaku", apiKey: "offline", baseUrl: "https://unused.invalid",
      models: [{
        id: "script", name: "script", reasoning: false, input: ["text"],
        contextWindow: 100_000, maxTokens: 1024,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      }],
      streamSimple(model, context) {
        const declared = context.messages.flatMap((message) => message.role === "system" ? message.toolsAdded ?? [] : []);
        assert.ok(declared.some((tool) => tool.name === "codemode"));
        assert.ok(declared.every((tool) => !tool.name.startsWith("keiyaku_") && !tool.name.startsWith("mcp__keiyaku")));
        const code = nextScript;
        nextScript = undefined;
        const message = {
          role: "assistant" as const, api: model.api, provider: model.provider, model: model.id,
          content: code === undefined
            ? [{ type: "text" as const, text: "done" }]
            : [{ type: "toolCall" as const, id: `script-${++toolSequence}`, name: "codemode", arguments: { code } }],
          stopReason: code === undefined ? "stop" as const : "toolUse" as const,
          timestamp: Date.now(),
          usage: {
            input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        };
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: "start", partial: message };
            yield { type: "done", reason: message.stopReason, message };
          },
          result: async () => message,
        } as never;
      },
    });
    pi.on("session_start", () => { assert.deepEqual(pi.getMcpServers(), []); });
    pi.on("tool_result", (event) => { results.set(event.toolName, event); });
  };
  const services = await sdk.createAgentSessionServices({
    cwd, agentDir, modelRuntime, settingsManager,
    resourceLoaderOptions: {
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      extensionFactories: [registerKeiyakuExtension, fixture, ...(codemode ? [sdk.createCodemodeExtension()] : [])],
    },
  });
  assert.deepEqual(services.resourceLoader.getExtensions().errors, []);
  assert.deepEqual(services.diagnostics, []);
  const model = services.modelRuntime.getModel("offline-keiyaku", "script");
  assert.ok(model);
  const manager = sdk.SessionManager.inMemory(cwd);
  const { session } = await sdk.createAgentSessionFromServices({
    services, model, sessionManager: manager, noTools: "builtin", thinkingLevel: "off",
  });
  const warnings: string[] = [];
  const errors: unknown[] = [];
  await session.bindExtensions({
    uiContext: { notify: (message: string, type?: string) => { if (type === "warning") warnings.push(message); } } as sdk.ExtensionUIContext,
    onError: (error) => { errors.push(error); },
  });
  return {
    session, manager, warnings, errors, results,
    async run(code: string) {
      nextScript = code;
      await session.prompt("Run the next offline script.");
      assert.deepEqual(errors, []);
    },
    async close() {
      try {
        await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      } finally {
        session.dispose();
      }
    },
  };
}

test("shipped Pi exposes the shared catalogue through real codemode and keeps admitted work detached", { timeout: 60_000 }, async (t) => {
  const root = temporaryDirectory(t, "pi-keiyaku-native-");
  const home = temporaryDirectory(t, "pi-keiyaku-agent-");
  const variables = ["PI_SESSION_ID", "CODEX_THREAD_ID", "KEIYAKU_HOME"] as const;
  const previous = Object.fromEntries(variables.map((key) => [key, process.env[key]]));
  t.after(() => restoreEnvironmentValues(previous));
  process.env.PI_SESSION_ID = "inherited-parent";
  process.env.CODEX_THREAD_ID = "inherited-other-host";
  process.env.KEIYAKU_HOME = home;
  const world = await World.at(root);
  installHostAcpFixture(world);
  const pidReceiptPath = join(root, "body-pids");
  const restoreReceipt = installAkumaBodyPidReceipt(pidReceiptPath);
  t.after(restoreReceipt);
  let operationFailed = true;
  let native: Awaited<ReturnType<typeof nativeSession>> | undefined;
  const release = join(world, "first.release");
  try {
    const host = await nativeSession(root, home);
    native = host;
    assert.deepEqual(host.warnings, []);
    assert.deepEqual(host.session.getActiveToolNames(), ["codemode"]);
    const tools = host.session.getAllTools().filter((tool) => tool.namespace?.name === "keiyaku");
    assert.deepEqual(tools.map(({ name }) => name), describeModelTools().map(({ name }) => `keiyaku_${name}`));
    assert.ok(tools.every(({ exposure }) => exposure === "deferred"));
    const namespace = tools[0]?.namespace;
    assert.ok(namespace?.instructions);
    assert.match(namespace.description ?? "", /^Keiyaku /u);
    assert.notEqual(namespace.instructions, namespace.description);

    await host.run(`
      const ns = typeof api === "function" ? await api("keiyaku") : await describeNamespace("keiyaku");
      text(ns.instructions);
      text(await tools.keiyaku_spawn({ akumaName: "acp-worker", prompt: "first", bare: true }));
    `);
    assert.ok(host.results.get("codemode")?.content.some((part) =>
      part.type === "text" && part.text.includes("MCP wait is synchronous/blocking"),
    ));
    const spawn = host.results.get("keiyaku_spawn");
    assert.ok(spawn && !spawn.isError, JSON.stringify(spawn));
    const id = modelOutputSchemas.spawn.parse(spawn.structuredContent).akumaId;
    const child = Akumas.of(world).akuma(id);
    const ready = join(root, "first.ready");
    await waitForFixtureFile(ready, 30_000);
    const pid = Number(readFileSync(ready, "utf8"));
    assert.ok(Number.isSafeInteger(pid) && pid > 0);
    assert.deepEqual((await child.status()).birth.caller, {
      kind: "external", integration: "pi", id: host.manager.getSessionId(),
    });

    const observing = deferred();
    const unsubscribe = host.session.subscribe((event) => {
      if (event.type === "tool_execution_start" && event.toolName === "keiyaku_wait") observing.resolve();
    });
    const pending = host.run(`text(await tools.keiyaku_wait({ selectors: [${JSON.stringify(id)}] }));`);
    try {
      await Promise.race([observing.promise, pending.then(() => assert.fail("Wait did not start"))]);
      await host.session.abort();
      await pending;
    } finally {
      unsubscribe();
    }
    assert.ok(processExists(pid), "cancelling observation must not stop the Body");
    await host.close();
    native = undefined;
    assert.ok(processExists(pid), "retiring the Pi session must not stop the Body");
    writeFileSync(release, "release");
    assert.equal((await child.wait({ timeoutMs: 30_000 })).reason, "completed");
    operationFailed = false;
  } finally {
    writeFileSync(release, "release");
    try {
      await native?.close();
    } finally {
      await cleanupSpawnCapableFixtureForTest(t, { fixturePath: root, pidReceiptPath, timeoutMs: 30_000, operationFailed });
    }
  }
});

test("Pi without codemode warns once and never exposes a direct fallback", async (t) => {
  const root = temporaryDirectory(t, "pi-keiyaku-no-codemode-");
  const native = await nativeSession(root, root, false);
  try {
    assert.equal(native.warnings.length, 1);
    assert.match(native.warnings[0]!, /only from codemode.*not loaded/u);
    assert.deepEqual(native.errors, []);
    assert.deepEqual(native.session.getActiveToolNames(), []);
    assert.ok(native.session.getCallableToolNames().includes("keiyaku_spawn"));
  } finally {
    await native.close();
  }
});
