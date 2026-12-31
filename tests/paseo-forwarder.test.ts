import assert from "node:assert/strict";
import { symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { createPaseoApi, type PaseoAgent, type PaseoAgentListOptions } from "@getpaseo/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import "./support/local-public-package.js";
import { World } from "../src/world.js";
import type { PluginContext } from "../src/plugin/public.js";
import { moveAlias } from "../src/alias/index.js";
import { parseAkumaId } from "../src/akuma/identity.js";
import { parseAkumaAlias } from "../src/identity/selector.js";
import { bornLineageAkuma } from "./support/akuma-fixtures.js";
import { deferred, temporaryDirectory } from "./support/process.js";
import { createSdkTransport } from "../plugins/paseo/plugin/server/sdk.js";
import { attach } from "../plugins/paseo/plugin/server/attach.js";
import { createDirectoryIndex } from "../plugins/paseo/plugin/server/directory.js";
import { directorySubscriptions, page } from "./support/paseo-directory.js";
const { backfillMirrorTitles, createForwarder, syncMirrorTitles } = await import("../plugins/paseo/forwarder/index.js");

type TitleClient = Parameters<typeof syncMirrorTitles>[0];
type Client = Awaited<ReturnType<NonNullable<Parameters<typeof createForwarder>[0]>>>;
type Mirror = Awaited<ReturnType<TitleClient["fetchAgents"]>>["entries"][number]["agent"];
const at = "2026-11-11T00:00:00.000Z";
const pageInfo = { hasMore: false, nextCursor: null, prevCursor: null };
const emptyDirectory = (async () => ({ requestId: "directory", entries: [], pageInfo })) as unknown as DaemonClient["fetchAgents"];
const started = { kind: "akuma.turn-started" as const, akumaId: "aku/test/1234abcd", turnSequence: 1 };
const akuId = "aku/elite/1234abcd";
const other = "aku/elite/8765abcd";

async function fixture(t: TestContext, prefix = "paseo-forwarder-") {
  const world = await World.at(temporaryDirectory(t, prefix));
  const alias = join(world, "alias");
  await symlink(world, alias);
  const ctx: PluginContext = { world: alias as PluginContext["world"], config: undefined,
    writablePath() { throw new Error("no writes"); } };
  const bind = (name: string, id = akuId) => moveAlias({
    world, alias: parseAkumaAlias(`@${name}`), akumaId: parseAkumaId(id).id,
  });
  return { world, alias, ctx, bind };
}

function mirror(id: string, world: string, target = akuId, title = "old"): Mirror {
  return { id, provider: "keiyaku", title, persistence: { provider: "keiyaku", sessionId: "opaque",
    metadata: { pluginProviderPersistence: { version: 1, data: { world, akuId: target } } } } };
}

function titlePage(agents: Mirror[], nextCursor: string | null = null) {
  return { entries: agents.map(agent => ({ agent })),
    pageInfo: { hasMore: nextCursor !== null, nextCursor, prevCursor: null } };
}

test("a report attaches and refreshes without unarchiving, scanning titles or retaining a socket", async t => {
  const { ctx, world } = await fixture(t);
  const calls: unknown[][] = [];
  let opened = 0, closed = 0, lists = 0;
  const { signals } = await createForwarder(async () => {
    opened++;
    return { async invokePluginRpc(...args) { calls.push(args); return args[1] === "attach" ? { attached: true } : { woken: 1 }; },
      async fetchAgents() { lists++; return emptyDirectory(); }, async updateAgent() {}, async close() { closed++; } };
  }).activate(ctx);
  await signals?.["akuma.reported"]?.({ ...started, kind: "akuma.reported", bodySequence: 1, reportSequence: 2,
    text: "working", at: "2026-10-01T00:00:00.000Z" });
  const call = (name: string, extra = {}) => ["keiyaku-paseo", name, { world, akuId: started.akumaId, ...extra }];
  assert.deepEqual(calls, [call("attach"), call("refresh", { unarchive: false })]);
  assert.deepEqual([opened, closed, lists], [1, 1, 0]);
});

test("caller cancellation and attachment failure still release connections and keep refresh independent", async t => {
  const { ctx } = await fixture(t);
  const cancellation = new AbortController();
  let closes = 0;
  const cancelled = (await createForwarder(async signal => {
    signal.throwIfAborted();
    return { async invokePluginRpc() { cancellation.abort(new Error("caller left")); return await new Promise(() => {}); },
      fetchAgents: emptyDirectory, async updateAgent() {}, async close() { closes++; } };
  }).activate(ctx)).signals;
  t.mock.method(console, "warn", () => {});
  await assert.rejects(async () => cancelled?.["akuma.body-ended"]?.({ kind: "akuma.body-ended", akumaId: started.akumaId,
    bodySequence: 1, end: "exited" }, cancellation.signal), /caller left/u);
  assert.equal(closes, 1);
  const calls: string[] = [];
  closes = 0;
  const failed = (await createForwarder(async () => ({
    async invokePluginRpc(_plugin, method) {
      calls.push(method);
      if (method === "attach") throw new Error("attachment unavailable");
      return { woken: 1 };
    },
    fetchAgents: emptyDirectory, async updateAgent() {}, async close() { closes++; },
  })).activate(ctx)).signals;
  await assert.rejects(async () => failed?.["akuma.turn-started"]?.(started), /attachment unavailable/u);
  assert.deepEqual([calls, closes], [["attach", "refresh"], 2], "failed attachment and title clients close independently");
});

test("execution events share ensure-and-refresh with isolated title convergence and Body end retirement", async t => {
  const { world, ctx, bind } = await fixture(t, "paseo-titles-");
  const own = mirror("own", world, akuId, akuId), next = mirror("next", world, other, other);
  const calls: unknown[][] = [], retired: string[] = [];
  let renameError = true, opens = 0;
  const warnings = t.mock.method(console, "warn", () => { });
  const runtime: Client = {
    async invokePluginRpc(...args) { calls.push(args); return args[1] === "attach" ? { attached: true } : { woken: 1 }; },
    async fetchAgents() { throw new Error("runtime connection must not scan titles"); },
    async updateAgent() { throw new Error("runtime connection must not rename"); },
    async close() { retired.push("runtime"); },
  };
  const title: Client = { ...runtime,
    async fetchAgents() { return titlePage([own, next]); },
    async updateAgent(id, update) {
      if (renameError)
        throw new Error("rename unavailable");
      assert.equal(id, own.id);
      own.title = update.name!;
    },
    async close() { retired.push("title"); },
  };
  const { signals } = await createForwarder(async () => (++opens === 1 ? runtime : title)).activate(ctx);
  assert.deepEqual([opens, signals?.["akuma.born"]], [0, undefined]);
  const call = (name: string, extra = {}) => ["keiyaku-paseo", name, { world, akuId, ...extra }];
  await bind("reviewer");
  await signals?.["akuma.turn-started"]?.({ kind: "akuma.turn-started", akumaId: akuId, turnSequence: 1 });
  assert.deepEqual([calls, retired, own.title], [[call("attach"), call("refresh", { unarchive: true })], ["title"], akuId]);
  assert.match(String(warnings.mock.calls[0]?.arguments[0]), /rename unavailable/u);
  renameError = false;
  await bind("audit");
  await signals?.["akuma.turn-outcome"]?.({ kind: "akuma.turn-outcome", akumaId: akuId, turnSequence: 1, bodySequence: 1,
    outcome: { kind: "answered", text: "done" } });
  assert.equal(own.title, `@audit, @reviewer (${akuId})`);
  await bind("reviewer", other);
  await bind("audit", other);
  await signals?.["akuma.body-ended"]?.({ kind: "akuma.body-ended", akumaId: akuId, bodySequence: 1, end: "exited" });
  assert.deepEqual([calls, own.title, next.title, retired, opens],
    [[call("attach"), call("refresh", { unarchive: true }), call("attach"), call("refresh"), call("attach"), call("refresh")],
      akuId, other, ["title", "title", "title", "runtime"], 4]);
});
test("title backfill reads the exact-World directory before renaming and cancelled attempts drain their rename", async t => {
  const { world, alias, bind } = await fixture(t, "paseo-titles-");
  const controller = new AbortController(), pending = deferred<void>(), retired: string[] = [];
  const cancelling: Client = {
    async invokePluginRpc() { throw new Error("unexpected runtime RPC"); },
    async fetchAgents() { return titlePage([mirror("own", world)]); },
    async updateAgent() {
      controller.abort(new Error("title deadline"));
      await pending.promise.finally(() => { retired.push("rename"); });
    },
    async close() { pending.reject(controller.signal.reason); retired.push("connection"); },
  };
  await assert.rejects(backfillMirrorTitles(world, akuId, controller.signal, async () => cancelling), /title deadline/u);
  assert.deepEqual(retired, ["connection", "rename"]);
  await bind("reviewer");
  const own = mirror("own", world), bare = mirror("bare", world, other);
  let pages = 0;
  const client: TitleClient = {
    async fetchAgents({ page: request, filter }) {
      assert.deepEqual(filter, { includeArchived: true });
      pages++;
      return request?.cursor === "next" ? titlePage([bare]) : titlePage([own, mirror("foreign", `${world}/other`)], "next");
    },
    async updateAgent(id, update) {
      assert.equal(pages % 2, 0, "renames cannot change directory order mid-pagination");
      assert.ok(id === own.id || id === bare.id);
      (id === own.id ? own : bare).title = update.name!;
    },
  };
  assert.equal(await syncMirrorTitles(client, alias), 2);
  assert.deepEqual([own.title, bare.title], [`@reviewer (${akuId})`, other]);
  assert.equal(await syncMirrorTitles(client, world), 0);
  await writeFile(join(world, ".keiyaku", "akuma", "alias.json"), "corrupt\n");
  await assert.rejects(syncMirrorTitles(client, world), /invalid Alias JSON/u);
  assert.deepEqual([own.title, bare.title], [`@reviewer (${akuId})`, other]);
});

test("execution refresh repairs missing mirrors and parents using retained callers through the public SDK", { timeout: 10_000 }, async t => {
  const { world, ctx } = await fixture(t, "paseo-repair-");
  await writeFile(join(world, ".keiyaku", "settings.json"), JSON.stringify({ plugins: {} }));
  const transport = createSdkTransport({ entry: resolve("build/src/index.js") });
  t.after(() => transport.close());
  const directory = createDirectoryIndex();
  t.after(() => directory.close());
  const stream = directorySubscriptions(async () => ({ requestId: "sub", entries: [], pageInfo }));
  const warnings = t.mock.method(console, "warn", () => { });
  const ancestor = await bornLineageAkuma({ root: world, akumaName: "ancestor", draw: "1111abcd", createdAt: at,
    caller: { kind: "external", integration: "claude", id: "native-parent" } });
  const parent = await bornLineageAkuma({ root: world, akumaName: "parent", draw: "1234abcd", createdAt: at,
    caller: { kind: "akuma", world, akumaId: ancestor.id } });
  const child = await bornLineageAkuma({ root: world, akumaName: "child", draw: "5678abcd", createdAt: at,
    caller: { kind: "akuma", world, akumaId: parent.id },
    origin: { kind: "fork", parent: "aku/unrelated/11111111" as typeof parent.id, at: "turn/1" } });
  const agents = new Map<string, PaseoAgent>([["host", { id: "host", provider: "wwz", cwd: world, archivedAt: null,
    persistence: { provider: "wwz", sessionId: "native-parent", metadata: { provider: "claude" } } } as unknown as PaseoAgent],
    ...Array.from({ length: 3498 }, (_, index) => [`unrelated-${index}`, { id: `unrelated-${index}`, provider: "pi",
      cwd: world, archivedAt: null } as unknown as PaseoAgent] as const)]);
  const creations = new Map<string, string>(), parents: string[][] = [], rpc: string[] = [], fetched: string[] = [];
  let directoryPages = 0, traversals = 0;
  const client = {
    observeAgents: stream.observeAgents,
    getLastServerInfoMessage() { return { serverId: "isolated-test" }; },
    async fetchAgents(options: PaseoAgentListOptions) {
      const offset = Number(options.page?.cursor ?? 0);
      options.filter?.includeBackground && (directoryPages++, offset || traversals++);
      return page(options, options.filter?.statuses?.includes("running") ? [] : [...agents.values()]);
    },
    async fetchAgent({ agentId }: Record<"agentId", string>) {
      fetched.push(agentId);
      const agent = agents.get(agentId);
      return agent ? { agent, project: null } : null;
    },
    async createAgent(options: Parameters<DaemonClient["createAgent"]>[0]) {
      const target = options.config!.providerOptions as unknown as Record<"world" | "akuId", string>;
      const feed = transport.stream(target.world, target.akuId, t.signal)[Symbol.asyncIterator]();
      await feed.next();
      await feed.return?.();
      let id = creations.get(options.idempotencyKey!);
      if (!id) {
        id = `mirror-${creations.size}`;
        creations.set(options.idempotencyKey!, id);
        parents.push([target.akuId, options.callerAgentId ?? ""]);
        agents.set(id, { id, provider: "keiyaku", cwd: world, archivedAt: null, title: options.config!.title,
          persistence: { provider: "keiyaku", sessionId: `opaque/${id}`,
            metadata: { pluginProviderPersistence: { version: 1, data: target } } } } as unknown as PaseoAgent);
      }
      return agents.get(id)!;
    },
    async updateAgent() {},
    async invokePluginRpc(_plugin: string, method: string, input: unknown) {
      rpc.push(method);
      const target = input as Parameters<typeof attach>[0];
      if (method === "attach") return attach(target, { paseo }, directory, transport.caller);
      await transport.status(target.world, target.akuId, t.signal);
      return { woken: 1 };
    },
    async close() {},
  };
  const paseo = createPaseoApi(client as unknown as DaemonClient);
  const create = t.mock.method(paseo.agents, "create");
  t.after(() => paseo.dispose());
  const { signals } = await createForwarder(async () => client as unknown as DaemonClient).activate(ctx);
  const event = { kind: "akuma.turn-started" as const, akumaId: child.id, turnSequence: 1 };
  await Promise.all([signals?.["akuma.turn-started"]?.(event), signals?.["akuma.turn-started"]?.(event)]);
  assert.deepEqual(parents, [[ancestor.id, "host"], [parent.id, "mirror-0"], [child.id, "mirror-1"]]);
  for (const call of create.mock.calls) {
    const handle = await call.result, current = handle?.current();
    assert.equal(current, agents.get(handle!.id), "real createPaseoApi seeds current() directly from the daemon response");
    assert.deepEqual(current?.persistence?.metadata?.pluginProviderPersistence,
      { version: 1, data: call.arguments[0].config.options }, "creation evidence immediately carries exact persisted identity");
  }
  assert.deepEqual([traversals, directoryPages, rpc.filter(method => method === "attach").length,
    rpc.filter(method => method === "refresh").length], [2, 19, 2, 2]);
  const freshParents = fetched.filter(id => id === "mirror-0" || id === "mirror-1").length;
  assert.ok(fetched.includes("mirror-0") && fetched.includes("mirror-1") && freshParents > 0, "recovered handles receive fresh parent validation");
  await signals?.["akuma.turn-outcome"]?.({ ...event, kind: "akuma.turn-outcome", bodySequence: 1,
    outcome: { kind: "answered", text: "done" } });
  await signals?.["akuma.body-ended"]?.({ kind: "akuma.body-ended", akumaId: child.id, bodySequence: 1, end: "exited" });
  assert.deepEqual([creations.size, traversals, fetched.filter(id => id === "mirror-0" || id === "mirror-1").length], [3, 2, freshParents],
    "repeated execution refreshes reuse mirrors and the complete index without re-walking parents");
  const firstId = parseAkumaId("aku/first/1234abcd").id, secondId = parseAkumaId("aku/second/5678abcd").id;
  await bornLineageAkuma({ root: world, akumaName: "first", draw: "1234abcd", createdAt: at,
    caller: { kind: "akuma", world, akumaId: secondId } });
  await bornLineageAkuma({ root: world, akumaName: "second", draw: "5678abcd", createdAt: at,
    caller: { kind: "akuma", world, akumaId: firstId } });
  let reads = 0;
  const readCaller: typeof transport.caller = async (...args) => (reads++, transport.caller(...args));
  assert.deepEqual(await attach({ world, akuId: firstId }, { paseo }, directory, readCaller), { attached: false });
  assert.deepEqual([reads, creations.size], [2, 3]);
  assert.match(String(warnings.mock.calls[0]?.arguments[0]), /cyclic or excessively deep/u);
});
