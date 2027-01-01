import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, realpath, rm, symlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import test from "node:test";
import pino from "pino";
import type { PaseoDaemon } from "@getpaseo/server";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { createProvider } from "../plugins/paseo/plugin/server/provider.js";
import { modelConfig, registerModelCorrection } from "../plugins/paseo/plugin/server/model.js";
import type { AkumaTransport, StatusObservation } from "../plugins/paseo/plugin/server/transport.js";

const serverDirectory = dirname(createRequire(import.meta.url).resolve("@getpaseo/server"));
const { AgentManager } = await import(pathToFileURL(join(serverDirectory, "agent/agent-manager.js")).href);
const { AgentStorage } = await import(pathToFileURL(join(serverDirectory, "agent/agent-storage.js")).href);
const { PluginAgentClientRegistry } = await import(pathToFileURL(join(serverDirectory, "agent/plugin-provider.js")).href);
const { PluginHookHandlers } = await import(pathToFileURL(join(serverDirectory, "plugins/lifecycle/index.js")).href);

type Model = { id: string; label: string; isSelectable?: boolean };
type Selection = { activeModelId: string | null; displayModel: string };
type SelectionInput = { models: readonly Model[]; runtimeModelId?: string | null; configuredModelId?: string | null };
const actual = "kimi-coding/k3-256k";
const logger = pino({ level: "silent" });
const emptyHistory = { rows: [], omitted: 0, hasEarlier: false, hasLater: false, historyLost: false, lowestRetained: null, highest: 0 };

async function installedModelResolver(): Promise<(input: SelectionInput) => Selection> {
  const directory = join(serverDirectory, "../web-ui/_expo/static/js/web");
  let resolver: string | undefined;
  for (const file of await readdir(directory)) {
    if (!file.endsWith(".js")) continue;
    resolver = (await readFile(join(directory, file), "utf8")).split("\n")
      .find((line) => line.includes("resolveAgentModelSelection=function"));
    if (resolver) break;
  }
  assert.ok(resolver, "the installed Paseo web bundle contains the model resolver");
  const exports: Record<string, unknown> = {};
  type Factory = (global: unknown, require: (id: number) => unknown, interop: unknown, module: unknown,
    record: unknown, output: Record<string, unknown>, dependencies: number[]) => void;
  runInNewContext(resolver, {
    __d(factory: Factory, _id: number, dependencies: number[]) {
      const require = (): unknown => ({
        i18n: { t: (key: string) => key },
        formatThinkingOptionLabel: (option: { id: string; label?: string }) => option.label ?? option.id,
      });
      factory({}, require, {}, {}, {}, exports, dependencies);
    },
  });
  return exports.resolveAgentModelSelection as (input: SelectionInput) => Selection;
}

async function harness() {
  const directory = await mkdtemp(join(tmpdir(), "paseo-model-resolution-"));
  const world = await realpath(directory);
  const alias = join(directory, "alias");
  await symlink(world, alias);
  const statuses = new Map<string, StatusObservation | Error>([
    ["aku/test/known", { provider: "pi", model: actual }],
    ["aku/test/unknown", { provider: "pi" }],
    ["aku/test/failed", new Error("status offline")],
  ]);
  const reads: string[] = [];
  const transport: AkumaTransport = {
    async status(root, akuId) {
      assert.equal(root, world);
      reads.push(akuId);
      const value = statuses.get(akuId) ?? {};
      if (value instanceof Error) throw value;
      return value;
    },
    async *stream() { yield emptyHistory; },
    async tell() { throw new Error("unexpected Tell"); },
    async stop() { throw new Error("unexpected Stop"); },
    async close() {},
  };
  const mirror = createProvider(transport);
  const registry = new PluginAgentClientRegistry(logger);
  registry.replace([mirror.provider]);
  const hooks = new PluginHookHandlers(() => {});
  const removeCorrection = registerModelCorrection(hooks, transport.status);
  const invoke = (name: string, request: unknown) => hooks.invoke("model-resolution-test", name, request, {} as never);
  const storage: PaseoDaemon["agentStorage"] = new AgentStorage(join(directory, "agents"), logger);
  await storage.initialize();
  const manager: PaseoDaemon["agentManager"] = new AgentManager({ logger, clients: registry.clients(),
    providerDefinitions: { keiyaku: { enabled: true } }, registry: storage,
    pluginLifecycle: { before: invoke, emit: (name: string, event: unknown) => { void invoke(name, event); } } });
  const close = async () => {
    manager.prepareForShutdown();
    for (const agent of manager.listAgents()) await manager.closeAgent(agent.id);
    await registry.shutdown();
    await mirror.close();
    removeCorrection();
    hooks.close();
    await manager.flushForShutdown();
    await storage.flush();
    await rm(directory, { recursive: true, force: true });
  };
  return { world, mirror, invoke, manager, storage, close, reads,
    config(akuId: string) {
      return { provider: "keiyaku", model: "mirror", cwd: world, title: "Mirror", systemPrompt: "retained",
        providerOptions: { world: alias, akuId } };
    },
  };
}

test("installed Paseo activation persists only observed mirror models, even with an empty catalog", async (t) => {
  const warning = t.mock.method(console, "warn", () => {});
  const h = await harness();
  t.after(h.close);
  const create = (akuId: string) => h.manager.createAgent(h.config(akuId), undefined, { workspaceId: undefined });
  const resolver = await installedModelResolver();
  assert.equal(resolver({ models: [], runtimeModelId: actual, configuredModelId: "mirror" }).displayModel, "mirror",
    "an empty catalog alone still displays the configured placeholder");
  const known = await create("aku/test/known");
  const stored = await h.storage.get(known.id);
  assert.equal(known.config.provider, "keiyaku");
  assert.equal(stored?.config?.model, actual);
  assert.equal(stored.config.systemPrompt, "retained");
  assert.equal((await known.session!.getRuntimeInfo()).model, actual);
  assert.deepEqual(modelConfig({ provider: "pi", model: actual }), {
    model: actual, models: [{ id: actual, label: `pi / ${actual}`, isSelectable: false }], modes: [], thinkingOptions: [],
  });
  const connection = await h.mirror.provider.connect({ versions: [1], capabilities: ["session.persistence", "prompt.message"] });
  t.after(() => connection.close());
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  await connection.send({ type: "catalog", requestId: "catalog" });
  const catalog = events.find((event) => event.type === "catalog")?.catalog;
  assert.deepEqual(catalog, { models: [], modes: [] });
  assert.equal(resolver({ models: catalog.models, runtimeModelId: actual, configuredModelId: stored.config.model }).displayModel, actual);
  for (const id of ["aku/test/unknown", "aku/test/failed"]) {
    const agent = await create(id);
    assert.ok(agent.config.model == null);
    assert.ok((await agent.session!.getRuntimeInfo()).model == null);
  }
  assert.ok(warning.mock.calls.some(({ arguments: args }) => String(args[0]).includes("status offline")));
  const before = h.reads.length;
  const foreign = { config: { provider: "pi", cwd: h.world, model: "native" }, env: {} };
  assert.deepEqual(await h.invoke("agent.create.before", foreign), foreign);
  assert.equal(h.reads.length, before);
});
