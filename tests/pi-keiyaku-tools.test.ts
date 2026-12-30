import assert from "node:assert/strict";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import * as sdk from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { Akumas, World } from "../src/index.js";
import { createKeiyakuMcpServer } from "../src/mcp/adapter.js";
import { modelOutputSchemas } from "../src/library/model-tools.js";
import { readHeart, readLatestTurnForBody, readSoul } from "../src/akuma/heart/index.js";
import { pathsForAkumaId } from "../src/akuma/identity.js";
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
const rootUrl = new URL(import.meta.url.endsWith(".js") ? "../../" : "../", import.meta.url);
const extensionPath = fileURLToPath(new URL("plugins/pi/keiyaku.ts", rootUrl));
const identityVariables = [
  "KEIYAKU_ACTOR_ID", "KEIYAKU_ACTOR_WORLD", "KEIYAKU_INITIATOR", "KEIYAKU_EXTERNAL_CALLER",
  "PI_SESSION_ID", "CODEX_THREAD_ID", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_CHILD_SESSION", "KEIYAKU_HOME",
] as const;

/** Real SDK services, file loader, tool runtime, and QuickJS. Only the model is synthetic. */
async function nativeSession(cwd: string, agentDir: string, codemode = true) {
  let nextScript: string | undefined;
  let toolSequence = 0;
  const results: ToolResultEvent[] = [];
  let mcpServers: ReturnType<ExtensionAPI["getMcpServers"]> | undefined;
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
    pi.on("session_start", () => { mcpServers = pi.getMcpServers(); });
    pi.on("tool_result", (event) => { results.push(event); });
  };
  const services = await sdk.createAgentSessionServices({
    cwd, agentDir, modelRuntime, settingsManager,
    resourceLoaderOptions: {
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      additionalExtensionPaths: [extensionPath],
      extensionFactories: [fixture, ...(codemode ? [sdk.createCodemodeExtension()] : [])],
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
    session, manager, warnings, errors, results, mcpServers,
    async run(code: string, allowError = false) {
      nextScript = code;
      await session.prompt("Run the next offline script.");
      assert.deepEqual(errors, []);
      const result = session.messages.findLast((message) => message.role === "toolResult" && message.toolName === "codemode");
      assert.ok(result?.role === "toolResult");
      if (!allowError) assert.equal(result.isError, false, JSON.stringify(result));
      return result;
    },
    async close() {
      await session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
      session.dispose();
    },
  };
}

function text(result: { content: readonly { type: string; text?: string }[] }): string {
  return result.content.flatMap((block) => block.type === "text" ? [block.text ?? ""] : []).join("\n");
}

function resultFor(results: ToolResultEvent[], name: string): ToolResultEvent {
  const result = results.findLast((event) => event.toolName === name);
  assert.ok(result, `${name} must have executed through the native runtime`);
  return result;
}

test("shipped Pi extension exposes the shared catalogue through real codemode and leaves admitted workers detached", async (t) => {
  const root = temporaryDirectory(t, "pi-keiyaku-native-");
  const agentDir = temporaryDirectory(t, "pi-keiyaku-agent-");
  const previous = Object.fromEntries(identityVariables.map((name) => [name, process.env[name]]));
  for (const name of identityVariables) delete process.env[name];
  // Deliberately conflicting inherited hosts must not replace the per-call session caller.
  process.env.PI_SESSION_ID = "inherited-parent";
  process.env.CODEX_THREAD_ID = "inherited-other-host";
  process.env.KEIYAKU_INITIATOR = "pi:independent-notification-owner";
  process.env.KEIYAKU_HOME = agentDir;
  const world = await World.at(root);
  installHostAcpFixture(world);
  const receipt = join(root, "body-pids");
  const restoreReceipt = installAkumaBodyPidReceipt(receipt);
  let operationFailed = true;
  const native = await nativeSession(root, agentDir);
  const mcp = createKeiyakuMcpServer({ cwd: root, environment: { KEIYAKU_HOME: agentDir }, version: "test" });
  const client = new Client({ name: "pi-parity", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([client.connect(a), mcp.server.connect(b)]);
    assert.deepEqual(native.warnings, []);
    assert.deepEqual(native.mcpServers, []);
    assert.deepEqual(native.session.getActiveToolNames(), ["codemode"]);
    const catalogue = (await client.listTools()).tools;
    const tools = native.session.getAllTools().filter((tool) => tool.namespace?.name === "keiyaku");
    assert.deepEqual(tools.map((tool) => tool.name), catalogue.map((tool) => `keiyaku_${tool.name}`));
    const { version } = JSON.parse(readFileSync(new URL("package.json", rootUrl), "utf8"));
    assert.ok(tools[0]?.namespace?.description?.includes(`Keiyaku ${version}.`));
    assert.ok(tools.every((tool) => tool.exposure === "deferred"));
    const piValidator = (name: string) => {
      const schema = native.session.getToolDefinition(`keiyaku_${name}`)?.parameters;
      assert.ok(schema, name);
      return new AjvJsonSchemaValidator().getValidator(JSON.parse(JSON.stringify(schema)));
    };
    const ls = piValidator("ls");
    for (const selector of ["kei/", "debt/", "aku/", "aku/*/*", "aku/worker/*"]) {
      assert.equal(ls({ selector }).valid, true, selector);
      await native.run(`await tools.keiyaku_ls(${JSON.stringify({ cwd: join(root, "missing"), selector })});`, true);
      const rejected = resultFor(native.results, "keiyaku_ls");
      assert.equal(rejected.isError, true, selector);
      assert.match(text(rejected), /invocation cwd is not an existing directory/u, selector);
    }
    for (const selector of ["kei", "kei/*", "debt", "debt/*", "aku", "aku/*", "aku/worker", "aku/worker/"])
      assert.equal(ls({ selector }).valid, true, selector);
    assert.equal(piValidator("kill")({ selector: "@worker" }).valid, true);
    assert.equal(piValidator("kill")({ akuma: "@worker" }).valid, false);
    assert.equal(piValidator("debt_update")({ debt: "debt/example-12345678" }).valid, true);
    assert.equal(piValidator("debt_update")({ id: "debt/example-12345678" }).valid, false);
    assert.equal(piValidator("tell")({ selector: "@worker", prompt: "work", wait: "30s" }).valid, true);
    assert.equal(piValidator("tell")({ akuma: "@worker", prompt: "work" }).valid, false);
    for (const wait of [true, false])
      assert.equal(piValidator("tell")({ selector: "@worker", prompt: "work", wait }).valid, false);
    const tellRepo = { selector: "@worker", prompt: "work", repo: root };
    assert.equal(piValidator("tell")(tellRepo).valid, true);
    for (const [name, input] of [
      ["kill", { selector: "@worker" }],
      ["debt_update", { debt: "debt/example-12345678", title: "New title" }],
      ["tell", { selector: "@worker", prompt: "work", wait: "30s" }],
    ] as const) {
      await native.run(`await tools.keiyaku_${name}(${JSON.stringify({ ...input, cwd: join(root, "missing") })});`, true);
      const rejected = resultFor(native.results, `keiyaku_${name}`);
      assert.match(text(rejected), /invocation cwd is not an existing directory/u, name);
    }
    const rejectedTellRepo = await native.run(`text(await tools.keiyaku_tell(${JSON.stringify({ ...tellRepo, cwd: join(root, "missing") })}));`, true);
    assert.equal(rejectedTellRepo.isError, true);
    assert.match(text(rejectedTellRepo), /repo|additional/iu);
    assert.doesNotMatch(text(rejectedTellRepo), /invocation cwd is not an existing directory/u);
    const invalidTell = await native.run(`text(await tools.keiyaku_tell({ selector: "@worker", prompt: "work", wait: true }));`, true);
    assert.equal(invalidTell.isError, true);
    assert.match(text(invalidTell), /wait|string/iu);
    assert.doesNotMatch(text(invalidTell), /invocation cwd is not an existing directory/u);
    await native.run(`await tools.keiyaku_kill(${JSON.stringify({ cwd: join(root, "missing"), repo: root, selector: "@worker" })});`, true);
    const repoRefusal = resultFor(native.results, "keiyaku_kill");
    assert.equal(repoRefusal.isError, true);
    assert.match(text(repoRefusal), /repo has no consumer|Unrecognized key/u);
    assert.doesNotMatch(text(repoRefusal), /invocation cwd is not an existing directory/u);
    for (const [name, input, expected] of [
      ["bind", { terms: "terms", forkOf: "kei/source" }, "× bind usage\n  reason  exactly one of terms or forkOf is required"],
      ["ls", { selector: "aku/*" }, `invocation cwd is not an existing directory: ${join(root, "missing")}`],
    ] as const) {
      const args = { cwd: join(root, "missing"), ...input };
      await native.run(`await tools.keiyaku_${name}(${JSON.stringify(args)});`, true);
      const rejected = resultFor(native.results, `keiyaku_${name}`);
      assert.equal(rejected.isError, true);
      assert.equal(rejected.structuredContent, undefined);
      assert.equal(rejected.content.length, 1);
      assert.equal(text(rejected), expected);
    }
    await native.run(`await tools.keiyaku_spawn({akumaName: "missing"});`, true);
    const missingSpawn = resultFor(native.results, "keiyaku_spawn");
    assert.equal(missingSpawn.isError, true);
    assert.equal(missingSpawn.content.length, 1);
    assert.match(text(missingSpawn), /^  available  ls aku\/$/mu);
    const read = await native.run(`
      const ns = typeof api === "function" ? await api("keiyaku") : await describeNamespace("keiyaku");
      text(ns);
      text(await tools.keiyaku_whoami({}));
      text(await tools.keiyaku_ls({selector: "aku/"}));
    `);
    assert.match(text(read), /keiyaku_spawn/u);
    assert.match(text(read), new RegExp(`pi:${native.manager.getSessionId()}`, "u"));
    const expectedRead = await client.callTool({ name: "ls", arguments: { selector: "aku/" } });
    const nativeRead = resultFor(native.results, "keiyaku_ls");
    assert.equal(nativeRead.structuredContent, undefined);
    assert.equal(expectedRead.structuredContent, undefined);
    assert.equal(native.session.getToolDefinition("keiyaku_ls")?.outputSchema, undefined);
    assert.match(text(nativeRead), /acp-worker/u);
    await native.run(`text(await tools.keiyaku_spawn({akumaName: "acp-worker", prompt: "first", alias: "native-child", bare: true}));`);
    const spawned = resultFor(native.results, "keiyaku_spawn");
    assert.equal(spawned.isError, false, text(spawned));
    const { akumaId: id, turn: spawnTurn } = modelOutputSchemas.spawn.parse(spawned.structuredContent);
    assert.ok(spawnTurn);
    assert.ok(text(spawned).includes(spawnTurn));
    const child = Akumas.of(world).akuma(id);
    await native.run(`text(await tools.keiyaku_status({selector: "@native-child"}));`);
    const namedStatus = resultFor(native.results, "keiyaku_status");
    assert.equal(namedStatus.isError, false, text(namedStatus));
    assert.equal((namedStatus.structuredContent as { id: string }).id, id);
    await waitForFixtureFile(join(root, "first.ready"), 30_000);
    const status = await child.status();
    assert.deepEqual(status.birth.caller, { kind: "external", integration: "pi", id: native.manager.getSessionId() });
    const paths = pathsForAkumaId(world, child.id);
    const body = (await readHeart(paths)).latestBody!;
    const pid = Number(readFileSync(join(root, "first.ready"), "utf8"));
    const turn = await readLatestTurnForBody(paths, body.sequence);
    assert.ok(turn);
    assert.equal(turn.initiator, process.env.KEIYAKU_INITIATOR);
    await native.run(`text(await tools.keiyaku_ls({selector: "aku/*/*", mine: true}));`);
    const mine = resultFor(native.results, "keiyaku_ls");
    assert.equal(mine.structuredContent, undefined);
    assert.ok(text(mine).includes(id));
    await native.run(`text(await tools.keiyaku_wait({selectors: [${JSON.stringify(id)}], duration: "0ms"}));`);
    const immediate = resultFor(native.results, "keiyaku_wait");
    assert.equal(immediate.isError, false, text(immediate));
    const { members: [running] } = modelOutputSchemas.wait.parse(immediate.structuredContent);
    assert.ok(running?.kind === "akuma" && running.state === "running");
    assert.equal(running.id, id);
    assert.equal(running.turn, `turn/${turn.sequence}`);

    const baseline = deferred<void>();
    const prepare = DatabaseSync.prototype.prepare;
    t.mock.method(DatabaseSync.prototype, "prepare", function(this: DatabaseSync, sql: string) {
      if (sql === "SELECT sequence FROM reports ORDER BY sequence DESC LIMIT 1") baseline.resolve();
      return prepare.call(this, sql);
    });
    try {
      const waiting = native.run(`text(await tools.keiyaku_wait({selectors: [${JSON.stringify(id)}], duration: "10s"}));`);
      await Promise.race([baseline.promise, waiting.then(() => assert.fail("wait stopped before its report baseline"))]);
      const milestone = `worker reached the checkpoint\n${"work in progress ".repeat(50)}\nexact report tail`;
      const recorded = await child.report(milestone);
      assert.ok(recorded.kind === "recorded");
      await waiting;
      const wake = resultFor(native.results, "keiyaku_wait");
      assert.equal(wake.isError, false, text(wake));
      const schema = native.session.getToolDefinition("keiyaku_wait")?.outputSchema;
      assert.ok(schema);
      const validation = new AjvJsonSchemaValidator().getValidator(JSON.parse(JSON.stringify(schema)))(wake.structuredContent);
      assert.equal(validation.valid, true, validation.errorMessage);
      const { members: [member] } = modelOutputSchemas.wait.parse(wake.structuredContent);
      assert.ok(member?.kind === "akuma" && member.state === "running" && member.report);
      assert.equal(member.id, id);
      assert.ok(member.report.startsWith(`${recorded.reportId}: `));
      const preview = member.report.slice(recorded.reportId.length + 2);
      assert.match(preview, /…$/u);
      assert.ok(milestone.startsWith(preview.slice(0, -1)) && preview.length < milestone.length);
      assert.ok(text(wake).includes(recorded.reportId));
      assert.match(text(wake), /worker reached the checkpoint[\s\S]*…/u);
      assert.ok(processExists(pid));
      await native.run(`text(await tools.keiyaku_history(${JSON.stringify({ selector: id, item: recorded.reportId })}));`);
      assert.equal(text(resultFor(native.results, "keiyaku_history")), milestone);
    } finally { t.mock.restoreAll(); }

    const observing = deferred<void>();
    native.session.subscribe((event) => {
      if (event.type === "tool_execution_start" && event.toolName === "keiyaku_wait") observing.resolve();
    });
    const pending = native.run(`text(await tools.keiyaku_wait({selectors: [${JSON.stringify(id)}]}));`, true);
    await observing.promise;
    await native.session.abort();
    await pending;
    assert.ok(processExists(pid));
    // Retire the real fixture leash immediately after the new child's first Tell COMMIT.
    // Both adapters run the native birth, Tell admission, and failing wake; neither makes a receipt.
    const prompt = "exceptional wake after admission";
    const args = { akumaName: "acp-worker", prompt, bare: true };
    const exec = DatabaseSync.prototype.exec;
    for (const surface of ["pi", "mcp"] as const) {
      let leash: string | undefined;
      const hook = t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
        const result = exec.call(this, sql);
        if (sql !== "COMMIT" || leash !== undefined) return result;
        const location = this.location();
        if (location !== null && basename(location) === "heart.db" &&
            this.prepare("SELECT id FROM tells WHERE body = ?").get(prompt) !== undefined) {
          leash = join(dirname(location), "leash.db");
          renameSync(leash, `${leash}.fixture`);
        }
        return result;
      });
      try {
        const reply = surface === "pi"
          ? (await native.run(`text(await tools.keiyaku_spawn(${JSON.stringify(args)}));`), resultFor(native.results, "keiyaku_spawn"))
          : CallToolResultSchema.parse(await client.callTool({ name: "spawn", arguments: args }));
        assert.equal(reply.isError, false, text(reply));
        const receipt = modelOutputSchemas.spawn.parse(reply.structuredContent);
        const schema = native.session.getToolDefinition("keiyaku_spawn")?.outputSchema;
        assert.ok(schema);
        const validation = new AjvJsonSchemaValidator().getValidator(JSON.parse(JSON.stringify(schema)))(reply.structuredContent);
        assert.equal(validation.valid, true, validation.errorMessage);
        assert.ok(receipt.kind === "failed");
        const paths = pathsForAkumaId(world, receipt.akumaId);
        assert.equal(leash, paths.leash);
        assert.deepEqual(receipt.errors, [`wake failed (infrastructure): Akuma Heart database is absent: ${paths.leash}`]);
        assert.equal((await readSoul(paths))?.id, receipt.akumaId);
        const [summary] = reply.content;
        assert.equal(reply.content.length, 1);
        assert.ok(summary?.type === "text");
        const [retainedInput] = (await readHeart(paths)).pending;
        assert.equal(retainedInput?.body, prompt);
        assert.equal(retainedInput?.state, "pending");
        assert.equal(summary.text.split("\n")[0], `! born (spawn failed) ${receipt.akumaId}`);
        assert.ok(!summary.text.includes(`input ${retainedInput.id}`));
        assert.ok(summary.text.includes(`Akuma Heart database is absent: ${paths.leash}`));
      } finally {
        hook.mock.restore();
        if (leash !== undefined) renameSync(`${leash}.fixture`, leash);
      }
    }
    await native.close();
    // Session teardown did not kill the admitted Body; it finishes after its own barrier.
    assert.ok(processExists(pid));
    writeFileSync(join(root, "first.release"), "release");
    assert.equal((await child.wait({ timeoutMs: 30_000 })).reason, "completed");
    assert.equal((await child.status()).turn, undefined);
    assert.equal(process.env.PI_SESSION_ID, "inherited-parent");
    assert.equal(process.env.CODEX_THREAD_ID, "inherited-other-host");
    operationFailed = false;
  } finally {
    writeFileSync(join(root, "first.release"), "release");
    native.session.dispose();
    await client.close();
    await mcp.close();
    try {
      await cleanupSpawnCapableFixtureForTest(t, { fixturePath: root, pidReceiptPath: receipt, timeoutMs: 30_000, operationFailed });
    } finally {
      restoreReceipt();
      restoreEnvironmentValues(previous);
    }
  }
});

test("real Pi loader without codemode warns once and never exposes a direct fallback", async (t) => {
  const root = temporaryDirectory(t, "pi-keiyaku-no-codemode-");
  const native = await nativeSession(root, root, false);
  try {
    assert.equal(native.warnings.length, 1);
    assert.match(native.warnings[0]!, /only from codemode.*not loaded/u);
    assert.deepEqual(native.errors, []);
    assert.deepEqual(native.mcpServers, []);
    assert.deepEqual(native.session.getActiveToolNames(), []);
    assert.ok(native.session.getCallableToolNames().includes("keiyaku_spawn"));
  } finally {
    await native.close();
  }
});
