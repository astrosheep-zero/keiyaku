import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test, { type TestContext } from "node:test";
import { createPaseoApi, type PaseoAgent } from "@getpaseo/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { ProviderEvent, ProviderRegistration } from "@getpaseo/plugin/server/provider";
import contribute from "../plugins/paseo/plugin/index.server.js";
import { createProvider } from "../plugins/paseo/plugin/server/provider.js";
import { refreshRpc } from "../plugins/paseo/plugin/shared/refresh-rpc.js";
import { kanshiBoardRpc, type KanshiBoardData } from "../plugins/paseo/plugin/shared/kanshi-rpc.js";
import { bornDirectAkuma } from "./support/akuma-fixtures.js";
import { beginTurn, endTurn } from "../src/akuma/heart/index.js";
import { World } from "../src/world.js";
import { moveAlias } from "../src/alias/index.js";
import { parseAkumaId } from "../src/akuma/identity.js";
import { parseAkumaAlias } from "../src/identity/selector.js";
import { createSdkTransport } from "../plugins/paseo/plugin/server/sdk.js";
import type { AliasesReader } from "../plugins/paseo/plugin/server/transport.js";
import { createReopener } from "../plugins/paseo/plugin/server/reopen.js";
import { createDirectoryIndex } from "../plugins/paseo/plugin/server/directory.js";
import { directorySubscriptions } from "./support/paseo-directory.js";
import { deferred, restoreEnvironment, waitForCondition } from "./support/process.js";

type Reopener = ReturnType<typeof createReopener>;
type Target = Parameters<Reopener["refreshOrReopen"]>[1];
type RefreshResult = Awaited<ReturnType<Reopener["refreshOrReopen"]>>;
type RefreshHandler = (input: Target, context: unknown) => Promise<RefreshResult>;
type BoardHandler = (input: Record<"cwd", string>, context: unknown) => Promise<KanshiBoardData>;
type Publication = { entries: { provider: string; extends?: string }[] };
type HarnessOptions = {
  agents?: PaseoAgent[] | ((world: string) => PaseoAgent[]);
  refreshed?: (id: string, world: string) => PaseoAgent | null;
  afterReload?: (id: string, world: string) => PaseoAgent | null;
  reload?: (id: string) => Promise<void>;
  emitUnarchiveOnReload?: boolean;
  aliases?: AliasesReader;
};
const updatedAt = "2026-10-01T00:00:00.000Z";
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const snapshot = (id: string, world: string, akuId: string, archivedAt: string | null = null,
  status: PaseoAgent["status"] = "closed"): PaseoAgent => ({
  id, provider: "keiyaku", cwd: world, status, archivedAt, updatedAt,
  persistence: { provider: "keiyaku", sessionId: `opaque/${id}`,
    metadata: { pluginProviderPersistence: { version: 1, data: { world, akuId } } } },
} as unknown as PaseoAgent);

async function harness(t: TestContext, options: HarnessOptions = {}, worldPath?: string) {
  const world = worldPath ?? await mkdtemp(join(tmpdir(), "paseo-reopen-"));
  t.after(() => rm(world, { recursive: true, force: true }));
  const listed: unknown[] = [], fetched: string[] = [], reloaded: string[] = [];
  const agents = typeof options.agents === "function" ? options.agents(world)
    : options.agents ?? [snapshot("mirror", world, "aku/test/1")];
  const refreshed = (id: string) => options.refreshed ? options.refreshed(id, world) : agents.find(agent => agent.id === id) ?? null;
  const afterReload = (id: string) => options.afterReload ? options.afterReload(id, world)
    : { ...refreshed(id)!, status: "idle" as const };
  const directory = createDirectoryIndex();
  const stream = directorySubscriptions(async () => ({ requestId: "sub", entries: [],
    pageInfo: { hasMore: true, nextCursor: "partial", prevCursor: null } }));
  t.after(() => directory.close());
  const client = {
    observeAgents: stream.observeAgents,
    getProvidersSnapshot: stream.getProvidersSnapshot,
    getLastServerInfoMessage: () => ({ serverId: "test-server" }),
    async fetchAgents(input: Record<"filter", Record<"statuses", string[]>>) {
      listed.push(input);
      const matching = agents.filter(agent => input.filter.statuses.includes(agent.status));
      return { requestId: "list", entries: matching.map(agent => ({ agent, project: null })),
        pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } };
    },
    async fetchAgent(input: Record<"agentId", string>) {
      fetched.push(input.agentId);
      const agent = reloaded.includes(input.agentId) ? afterReload(input.agentId) : refreshed(input.agentId);
      return agent ? { agent, project: null } : null;
    },
    async refreshAgent(agentId: string) {
      reloaded.push(agentId);
      await options.reload?.(agentId);
      if (options.emitUnarchiveOnReload) {
        const next = afterReload(agentId);
        if (next) stream.update({ kind: "upsert", agent: { ...next, updatedAt: "2026-10-01T00:00:01.000Z" } });
      }
    },
  } as unknown as DaemonClient;
  const paseo = createPaseoApi(client);
  t.after(() => paseo.dispose());
  return { world, paseo, client, listed, fetched, reloaded, refreshLocal: async () => ({ woken: 0 }), stream,
    ...createReopener(directory, undefined, options.aliases) };
}

test("refresh reopens only the canonical persisted mirror through reload", async t => {
  const h = await harness(t);
  assert.deepEqual(await h.refreshOrReopen(h.paseo, { world: h.world, akuId: "aku/test/1" }, h.refreshLocal), { woken: 1 });
  assert.deepEqual(h.listed.map(value => (value as Record<"filter", unknown>).filter), [
    { includeArchived: true, includeBackground: true, statuses: ["running", "initializing"] },
    { includeArchived: true, includeBackground: true, statuses: ["idle", "error", "closed"] },
  ]);
  assert.deepEqual([h.fetched, h.reloaded], [["mirror", "mirror"], ["mirror"]]);
});

test("title-only refresh converges both bindings on a warm index without reopening or unarchiving", async t => {
  const akuId = parseAkumaId("aku/test/1234abcd").id;
  const previous = parseAkumaId("aku/test/8765abcd").id;
  const alias = parseAkumaAlias("@reviewer");
  const transport = createSdkTransport({ entry: resolve("build/src/index.js") });
  t.after(() => transport.close());
  const agents: PaseoAgent[] = [];
  const h = await harness(t, { agents, aliases: transport.aliases });
  const world = await World.at(h.world);
  agents.push({ ...snapshot("current", world, akuId, updatedAt), title: akuId },
    { ...snapshot("previous", world, previous), title: `${alias} (${previous})` });
  await moveAlias({ world, alias, akumaId: akuId });
  const wake = t.mock.fn(h.refreshLocal);
  const baseRef = h.paseo.agents.ref.bind(h.paseo.agents);
  const updated: string[] = [];
  const titleOnly = (id: string, permissions?: readonly string[]) => h.refreshOrReopen(h.paseo,
    { world, akuId: id, titleOnly: true, unarchive: true }, wake, { permissions });
  // The pinned client sees an archived mirror but cannot rename it.
  assert.deepEqual(await titleOnly(akuId), { woken: 0 });
  const seeded = h.listed.length;
  t.mock.method(h.paseo.agents, "ref", (target: Parameters<typeof baseRef>[0]) => {
    const handle = baseRef(target);
    return Object.assign(handle, { async update({ title }: { title: string }) {
      const index = agents.findIndex(agent => agent.id === handle.id);
      const renamed = agents[index] = { ...agents[index]!, title };
      h.stream.update({ kind: "upsert", agent: renamed });
      updated.push(handle.id);
    } });
  });
  assert.deepEqual(await titleOnly(previous, ["workspace.read"]), { woken: 0 });
  assert.deepEqual(updated, []);
  assert.deepEqual(await Promise.all([titleOnly(previous), titleOnly(akuId)]), [{ woken: 0 }, { woken: 0 }]);
  assert.deepEqual(await titleOnly(akuId), { woken: 0 });
  assert.deepEqual(agents.map(agent => [agent.title, agent.archivedAt]), [[`${alias} (${akuId})`, updatedAt], [previous, null]]);
  assert.deepEqual([updated.toSorted(), h.listed.length, wake.mock.callCount(), h.reloaded], [["current", "previous"], seeded, 0, []]);

  await moveAlias({ world, alias, akumaId: previous });
  const local = async () => ({ woken: 1 });
  assert.deepEqual(await h.refreshOrReopen(h.paseo, { world, akuId: previous }, local), { woken: 1 });
  assert.deepEqual([agents[1]?.title, h.listed.length, h.reloaded], [`${alias} (${previous})`, seeded, []]);
});

test("directory movement after reload does not repeat the mutation", async t => {
  const h = await harness(t, { async reload(id) {
    h.stream.update({ kind: "remove", agentId: id });
    h.stream.update({ kind: "upsert", agent: snapshot(id, h.world, "aku/test/1") });
  } });
  assert.deepEqual(await h.refreshOrReopen(h.paseo, { world: h.world, akuId: "aku/test/1" }, h.refreshLocal), { woken: 0 });
  assert.deepEqual(h.reloaded, ["mirror"]);
});

test("unarchive: true reopens and unarchives an archived mirror even when directory receives the unarchive update", async t => {
  let archived!: PaseoAgent;
  const h = await harness(t, {
    agents: world => [archived = snapshot("mirror", world, "aku/test/1", updatedAt)],
    emitUnarchiveOnReload: true,
    afterReload: () => ({ ...archived, archivedAt: null, status: "idle" }),
  });
  assert.deepEqual(await h.refreshOrReopen(h.paseo, { world: h.world, akuId: "aku/test/1", unarchive: true }, h.refreshLocal), { woken: 1 });
  assert.deepEqual(h.reloaded, ["mirror"]);
});

test("directory pagination must complete before any candidate can be reopened", async t => {
  const h = await harness(t);
  const warning = t.mock.method(console, "warn", () => {});
  t.mock.method(h.client, "fetchAgents", async () => ({ requestId: "list",
    entries: [{ agent: snapshot("mirror", h.world, "aku/test/1"), project: null }],
    pageInfo: { hasMore: true, nextCursor: null, prevCursor: null } }));
  assert.deepEqual(await h.refreshOrReopen(h.paseo, { world: h.world, akuId: "aku/test/1" }, h.refreshLocal), { woken: 0 });
  assert.deepEqual([h.fetched.length, h.reloaded.length], [0, 0]);
  assert.match(String(warning.mock.calls[0]?.arguments[0]), /incomplete Paseo agent directory pagination/u);
});

test("archived without unarchive, disappeared, changed, still-closed, active, and errored reloads are refused", async t => {
  const scenarios: Array<[string, HarnessOptions, number, boolean?]> = [
    ["archived in listing", { agents: world => [snapshot("mirror", world, "aku/test/1", "now")] }, 0],
    ["disappeared on refresh", { refreshed: () => null }, 0],
    ["changed identity on refresh", { refreshed: (_id, world) => snapshot("mirror", world, "aku/other/2") }, 0],
    ["archived after reload", { afterReload: (_id, world) => snapshot("mirror", world, "aku/test/1", "now", "idle") }, 1],
    ["still closed after reload", { afterReload: (_id, world) => snapshot("mirror", world, "aku/test/1", null, "closed") }, 1],
    ["changed after reload", { afterReload: (_id, world) => snapshot("mirror", world, "aku/other/2", null, "idle") }, 1],
    ["reload error", { reload: async () => { throw new Error("reload unavailable"); } }, 1],
    ["fresh running state", { refreshed: (id, world) => snapshot(id, world, "aku/test/1", null, "running") }, 0, true],
    ["fresh initializing state", { refreshed: (id, world) => snapshot(id, world, "aku/test/1", null, "initializing") }, 0, true],
  ];
  t.mock.method(console, "warn", () => {});
  for (const [label, setup, reloads, unarchive] of scenarios) {
    const h = await harness(t, setup);
    assert.deepEqual(await h.refreshOrReopen(h.paseo, { world: h.world, akuId: "aku/test/1", unarchive }, h.refreshLocal), { woken: 0 }, label);
    assert.equal(h.reloaded.length, reloads, label);
  }
});

async function connect(provider: ProviderRegistration, world: string, akuId: string) {
  const connection = await provider.connect({ versions: [1], capabilities: ["session.persistence", "prompt.message"] });
  const events: ProviderEvent[] = [];
  connection.onEvent(event => events.push(event));
  return { connection, events, open: (agentId?: string) => connection.send({
    type: "session.open", requestId: "open", sessionId: "session", history: "replay",
    config: { cwd: world, env: agentId ? { PASEO_AGENT_ID: agentId } : {}, mcpServers: {}, settings: {},
      persist: true, providerOptions: { world, akuId } },
  }) };
}

const rpcError = () => Object.assign(new Error("host abandoned the raced reload"), { name: "DaemonRpcError" });

function localProvider(isReopening?: Reopener["isReopening"],
  stop = async () => ({ kind: "stopped" as const })) {
  return createProvider({
    async *stream(_world, _id, signal) {
      yield { rows: [], omitted: 0, hasEarlier: false, hasLater: false, historyLost: false, lowestRetained: null, highest: 0 };
      if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    },
    stop, async tell() { throw new Error("unexpected Tell"); }, async status() { return {}; }, async close() {},
  }, undefined, isReopening);
}

test("a concurrent open refuses the reload interrupt and keeps its live session", async t => {
  const h = await harness(t);
  const stop = t.mock.fn(async () => ({ kind: "stopped" as const }));
  const mirror = localProvider(h.isReopening, stop);
  const target = { world: await realpath(h.world), akuId: "aku/test/1" };
  const { connection, events, open } = await connect(mirror.provider, target.world, target.akuId);
  t.after(() => connection.close());
  t.mock.method(h.client, "refreshAgent", async () => {
    await open();
    await connection.send({ type: "session.interrupt", requestId: "interrupt", sessionId: "session" });
    throw rpcError();
  });
  const result = await h.refreshOrReopen(h.paseo, target, mirror.refresh);
  assert.equal(stop.mock.callCount(), 0);
  assert.ok(events.some(event => event.type === "request.failed" && event.requestId === "interrupt" &&
    /reopen is in flight/u.test(event.error.message)));
  assert.equal(mirror.hasSession("mirror", target.world, target.akuId), true);
  assert.deepEqual(result, { woken: 1 });
  assert.equal(h.isReopening("mirror", target.world, target.akuId), false);
});

async function rpcHarness(t: TestContext) {
  const gate = deferred();
  const h = await harness(t, { reload: () => gate.promise });
  const world = await realpath(h.world);
  const target = { world, akuId: "aku/test/1" };
  const agent = snapshot("mirror", world, target.akuId);
  // A private SDK records every Stop crossing the real provider/transport boundary.
  const entry = join(world, "sdk.mjs");
  await writeFile(join(world, "package.json"), JSON.stringify({ name: "@astrosheep/keiyaku", main: "sdk.mjs" }));
  await writeFile(entry, `export let stops = 0;
export class Akuma { async kill() { stops++; return "killed"; } async status() { return {}; } async *stream() { yield ${JSON.stringify({ rows: [], omitted: 0, hasEarlier: false, hasLater: false, historyLost: false, lowestRetained: null, highest: 0 })}; } }
export const Akumas = { of: () => ({ akuma: () => new Akuma() }) }, Attribution = { of: () => ({ origin: () => null }) };`);
  await symlink(entry, join(world, "keiyaku"));
  const sdk = await import(pathToFileURL(entry).href) as Record<"stops", number>;
  const previous = process.env.PATH;
  process.env.PATH = world;
  t.after(() => restoreEnvironment("PATH", previous));
  let provider!: ProviderRegistration;
  let refresh!: RefreshHandler;
  const cleanup = contribute({
    paseo: { agents: h.paseo.agents, providers: { subscribe: () => () => {}, snapshot: async () => ({ entries: [] }) } },
    registerProvider: (value: ProviderRegistration) => { provider = value; },
    handle: (rpc: unknown, handler: typeof refresh) => void (rpc === refreshRpc && (refresh = handler)),
    on: () => () => {}, before: () => () => {}, addHook: () => () => {},
  } as unknown as PluginServerContext);
  t.after(cleanup);
  t.mock.method(console, "warn", () => {});
  const readOnly = ["daemon.manage", "workspace.read"];
  const writer = [...readOnly, "workspace.write"];
  const fetch = t.mock.fn(async () => ({ agent, project: null }));
  const callerReload = t.mock.fn();
  async function rpc(permissions: string[], visible = true) {
    const disposed = deferred();
    const paseo = createPaseoApi({
      getLastServerInfoMessage: () => ({ serverId: "test-server" }),
      fetchAgent: visible ? fetch : async () => null,
      refreshAgent: async () => {
        callerReload();
        await Promise.race([gate.promise, disposed.promise.then(() => { throw new Error("caller disposed"); })]);
      },
    } as unknown as DaemonClient);
    try { return await refresh(target, { paseo, account: { permissions } }); }
    finally { disposed.resolve(); await paseo.dispose(); }
  }
  const { connection, events, open } = await connect(provider, world, target.akuId);
  t.after(() => connection.close());
  const interrupt = (requestId: string) => connection.send({ type: "session.interrupt", requestId, sessionId: "session" });
  return { h, rpc, readOnly, writer, fetch, callerReload, gate, events, open, interrupt, sdk };
}

test("RPC disposal preserves the guard until a definitive DaemonRpcError releases it", async t => {
  const { h, rpc, readOnly, writer, fetch, callerReload, gate, events, open, interrupt, sdk } = await rpcHarness(t);
  assert.deepEqual(await rpc(readOnly), { woken: 0 });
  assert.deepEqual(await rpc(writer, false), { woken: 0 });
  assert.deepEqual([h.reloaded, callerReload.mock.callCount()], [[], 0]);
  const pending = rpc(writer);
  await waitForCondition("host reload entered", () => h.reloaded.length + callerReload.mock.callCount() > 0);
  // AbortSignal.timeout does not keep the event loop alive.
  const keepAlive = setTimeout(() => gate.reject(new Error("expected an RPC timeout")), 10_000);
  try { assert.deepEqual(await pending, { woken: 0 }); }
  finally { clearTimeout(keepAlive); }
  assert.ok(fetch.mock.callCount() > 0);
  assert.deepEqual([h.reloaded, callerReload.mock.callCount()], [["mirror"], 0]);
  await open("mirror");
  assert.deepEqual(await rpc(readOnly), { woken: 1 }, "local observation needs no reload permission");
  await interrupt("raced");
  assert.ok(events.some(event => event.type === "request.failed" && event.requestId === "raced" &&
    /reopen is in flight/u.test(event.error.message)));
  assert.equal(sdk.stops, 0);
  gate.reject(rpcError());
  await tick();
  await interrupt("user");
  assert.equal(sdk.stops, 1);
  assert.ok(events.some(event => event.type === "request.completed" && event.requestId === "user"));
});

test("an uncertain daemon timeout keeps later interrupts and repeat reloads fenced", async t => {
  const { h, rpc, writer, gate, events, open, interrupt, sdk } = await rpcHarness(t);
  const pending = rpc(writer);
  await waitForCondition("host reload entered", () => h.reloaded.length === 1);
  gate.reject(Object.assign(new Error("refreshAgent timed out"), {
    name: "DaemonConnectionError", code: "DAEMON_REQUEST_TIMEOUT", outcome: "unknown",
  }));
  assert.deepEqual(await pending, { woken: 0 });
  assert.deepEqual(await rpc(writer), { woken: 0 });
  await open();
  await interrupt("late");
  assert.ok(events.some(event => event.type === "request.failed" && event.requestId === "late"));
  assert.equal(sdk.stops, 0);
  assert.deepEqual(await rpc(writer), { woken: 1 });
  assert.deepEqual(h.reloaded, ["mirror"]);
});

test("cancelling recovery keeps both interrupt guards until the host reload settles", async t => {
  const gate = deferred();
  const h = await harness(t, { reload: () => gate.promise });
  const world = await realpath(h.world);
  const pass = new AbortController();
  const recovery = h.recover(h.paseo, async () => ({ activeTurnSequence: 1 }), h.refreshLocal, pass.signal, () => false);
  await waitForCondition("host reload started", () => h.reloaded.length === 1);
  pass.abort();
  await recovery;
  assert.deepEqual([h.isReopening("mirror", "/other", "aku/test/2"), h.isReopening(undefined, world, "aku/test/1"),
    h.isReopening(undefined, world, "aku/test/2")], [true, true, false]);
  gate.resolve();
  await waitForCondition("host reload settled", () => !h.isReopening("mirror", world, "aku/test/1"));
});

async function checkNavigation(board: BoardHandler, world: string, akuId: string, mirror: PaseoAgent) {
  for (const visible of [null, new Error("access denied"), { ...mirror, archivedAt: mirror.updatedAt },
    snapshot(mirror.id, world, "aku/other/1"), { ...mirror, id: "other" }, mirror]) {
    const caller = createPaseoApi({
      getLastServerInfoMessage: () => ({ serverId: "test-server" }),
      async fetchAgent({ agentId }: Record<"agentId", string>) {
        if (visible instanceof Error) throw visible;
        return visible && agentId === mirror.id ? { agent: visible, project: null } : null;
      },
    } as unknown as DaemonClient);
    try {
      const row = (await board({ cwd: world }, { paseo: caller })).akumas.rows.find(item => item.id === akuId);
      assert.equal(row?.mirrorAgentId, visible === mirror ? mirror.id : undefined);
    } finally { await caller.dispose(); }
  }
}

test("activation observes an open SDK Turn once after provider publication or a legacy mirror hook", async t => {
  for (const source of ["update", "snapshot", "retiring", "provider-change", "legacy", "cancel"] as const) await t.test(source, async t => {
    const world = await World.at(await realpath(await mkdtemp(join(tmpdir(), "paseo-activation-"))));
    const child = await bornDirectAkuma({ root: world, akumaName: "test", draw: "1234abcd", createdAt: updatedAt });
    const closed = snapshot("child", world, child.id);
    let provider!: ProviderRegistration;
    let session!: Awaited<ReturnType<typeof connect>>;
    const agents = [source === "retiring" ? { ...closed, status: "running" as const } : closed];
    const h = await harness(t, { agents, reload: async (id) => {
      session = await connect(provider, world, child.id);
      await session.open(id);
    } }, world);
    const fetchStarted = deferred<void>(), fetchContinue = deferred<void>();
    if (source === "provider-change") {
      const fetch = h.client.fetchAgent.bind(h.client);
      t.mock.method(h.client, "fetchAgent", async (...args: Parameters<typeof fetch>) => {
        fetchStarted.resolve();
        await fetchContinue.promise;
        return fetch(...args);
      });
      t.after(() => fetchContinue.resolve());
    }
    const previous = process.env.PATH;
    t.after(() => { child.leash.release(); restoreEnvironment("PATH", previous); });
    await writeFile(join(world, ".keiyaku", "settings.json"), JSON.stringify({ plugins: {} }));
    await symlink(resolve("build/src/cli/index.js"), join(world, "keiyaku"));
    process.env.PATH = world + delimiter + previous;
    const body = await child.leash.recordBody(child.paths, { leashTakenAt: updatedAt });
    const turn = await beginTurn(child.paths, { bodySequence: body.sequence, startedAt: updatedAt });
    const initial = deferred<Publication>();
    const ready: Publication = { entries: [{ provider: "keiyaku" }] };
    let publish!: (event: Publication) => void;
    let unsubscribed = 0;
    const service = { agents: h.paseo.agents, providers: {
      subscribe: (handler: typeof publish) => (publish = handler, () => { unsubscribed++; }),
      snapshot: () => initial.promise,
    } };
    let open!: (value: unknown, context: unknown) => Promise<void>;
    let board!: BoardHandler;
    const cleanup = contribute({
      ...(source === "legacy" ? {} : { paseo: service }),
      registerProvider: (value: ProviderRegistration) => { provider = value; },
      handle: (rpc: unknown, handler: typeof board) => void (rpc === kanshiBoardRpc && (board = handler)),
      on: () => () => {}, before: () => () => {},
      addHook: (name: string, handler: typeof open) => (name === "agent.open.before" && (open = handler), () => {}),
    } as unknown as PluginServerContext);
    if (source === "cancel") {
      await cleanup();
      initial.resolve(ready);
      publish(ready);
      await tick();
      assert.deepEqual([unsubscribed, h.listed.length], [1, 0]);
      return;
    }
    try {
      if (source === "legacy") {
        await open({ request: { provider: "pi" } }, { paseo: h.paseo });
        assert.equal(h.listed.length, 0);
        await open({ request: { provider: "keiyaku" } }, { paseo: h.paseo });
      } else {
        publish({ entries: [{ provider: "pi" }] });
        assert.equal(h.listed.length, 0);
        if (source === "update") publish(ready);
        initial.resolve(ready);
        if (source === "provider-change") {
          await fetchStarted.promise;
          publish({ entries: [{ provider: "keiyaku" }, { provider: "custom", extends: "pi" }] });
          fetchContinue.resolve();
        }
        if (source === "retiring") {
          await waitForCondition("active and settled partitions loaded", () => h.listed.length === 2);
          assert.deepEqual(h.reloaded, []);
          agents[0] = closed;
          h.stream.update({ kind: "upsert", agent: closed });
          h.stream.update({ kind: "upsert", agent: closed });
        }
      }
      await waitForCondition("closed live mirror reloaded", () => h.fetched.length >= 2, { budgetMs: 8_000 });
      const turns = () => session.events.flatMap(event => event.type === "session.turn" ? [event.state] : []);
      assert.deepEqual(turns(), ["started"]);
      if (source === "snapshot") {
        await checkNavigation(board, world, child.id, closed);
        assert.deepEqual(h.fetched, ["child", "child"]);
      }
      await endTurn(child.paths, { turnSequence: turn.sequence, completedAt: updatedAt,
        outcome: { kind: "answered", answer: "resumed", session: { sessionId: "paseo-activation" } } });
      await waitForCondition("live Turn settled", () => turns().includes("completed"));
      assert.deepEqual(turns(), ["started", "completed"]);
      if (source === "legacy") await open({ request: { provider: "keiyaku" } }, { paseo: h.paseo });
      else {
        publish(ready);
        assert.equal(unsubscribed, 0, "provider updates stay subscribed until cleanup");
      }
    } finally {
      await session?.connection.close();
      await cleanup();
    }
    assert.equal(unsubscribed, source === "legacy" ? 0 : 1);
    assert.deepEqual([h.listed.length, h.reloaded, h.stream.releases()], [2, ["child"], 1]);
  });
});

test("recovery requires unique closed identity, witnessed open work and no local session", async t => {
  const h = await harness(t, { agents: world => [
    snapshot("open", world, "aku/test/1"),
    snapshot("settled", world, "aku/test/2"),
    snapshot("archived", world, "aku/test/3", "now"),
    snapshot("idle", world, "aku/test/4", null, "idle"),
    snapshot("duplicate", world, "aku/test/5"),
    snapshot("other", world, "aku/test/5", "now"),
    snapshot("local", world, "aku/test/6"),
    { ...snapshot("native", world, "aku/test/7"), provider: "pi" },
    snapshot("active-local", world, "aku/test/8", null, "running"),
  ] });
  const checked: string[] = [];
  await h.recover(h.paseo, async (_, id) => {
    checked.push(id);
    return id === "aku/test/1" ? { activeTurnSequence: 42 } : {};
  }, h.refreshLocal, t.signal, id => id === "local" || id === "active-local");
  assert.deepEqual(checked.sort(), ["aku/test/1", "aku/test/2"]);
  assert.deepEqual(h.reloaded, ["open"]);
  assert.equal(h.listed.length, 2);
});

test("recovery rechecks host state and local sessions after status", async t => {
  for (const state of ["idle", "running", "initializing", "archived", "local", "stream"] as const) {
    const h = await harness(t, { refreshed: (id, world) => snapshot(id, world, "aku/test/1",
      state === "archived" ? "now" : null, state === "archived" || state === "stream" || state === "local" ? "closed" : state) });
    let checks = 0;
    await h.recover(h.paseo, async () => ({ activeTurnSequence: 1 }), async () => {
      checks++;
      if (checks === 2 && state === "stream") {
        h.stream.update({ kind: "upsert", agent: snapshot("mirror", h.world, "aku/test/1", null, "running") });
      }
      return { woken: Number(checks === 2 && state === "local") };
    }, t.signal, () => false);
    assert.deepEqual(h.reloaded, [], state);
  }
});

test("retiring mirrors recheck canonical identity when they close", async t => {
  for (const same of [true, false]) {
    const world = await realpath(await mkdtemp(join(tmpdir(), "paseo-retiring-world-")));
    const current = snapshot("mirror", same ? world : await realpath(tmpdir()), "aku/test/1");
    const h = await harness(t, { agents: [snapshot("mirror", `${world}/.`, "aku/test/1", null, "running")],
      refreshed: () => current }, world);
    const selected = deferred();
    const status = t.mock.fn(async () => ({ activeTurnSequence: 1 }));
    const pending = h.recover(h.paseo, status, h.refreshLocal, t.signal, () => { selected.resolve(); return false; });
    await selected.promise;
    h.stream.update({ kind: "upsert", agent: current });
    await pending;
    assert.equal(status.mock.callCount(), same ? 1 : 0);
    assert.deepEqual(h.reloaded, same ? ["mirror"] : []);
  }
});

test("a local session without an agent ID excludes an equivalent retiring World", async t => {
  const world = await realpath(await mkdtemp(join(tmpdir(), "paseo-local-world-")));
  const h = await harness(t, { agents: [snapshot("mirror", `${world}/.`, "aku/test/1", null, "running")] }, world);
  const mirror = localProvider();
  const session = await connect(mirror.provider, world, "aku/test/1");
  t.after(() => session.connection.close());
  await session.open();
  const hasSession = t.mock.fn(mirror.hasSession);
  const timer = t.mock.method(globalThis, "setTimeout");
  await h.recover(h.paseo, async () => ({ activeTurnSequence: 1 }), mirror.refresh, t.signal, hasSession);
  assert.equal(hasSession.mock.calls[0]?.result, true);
  assert.equal(timer.mock.calls.some(call => call.arguments[1] === 5000), false);
  assert.deepEqual(h.reloaded, []);
});

test("retiring mirrors cannot extend recovery past its window or directory lifetime", async t => {
  for (const end of ["deadline", "shutdown", "reconnect"]) await t.test(end, async t => {
    const h = await harness(t, { agents: world => [{ ...snapshot("mirror", world, "aku/test/1"), status: "initializing" }] });
    const selected = deferred();
    const pass = new AbortController();
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const pending = h.recover(h.paseo, async () => ({ activeTurnSequence: 1 }), h.refreshLocal, pass.signal, () => {
      selected.resolve();
      return false;
    });
    await selected.promise;
    if (end === "deadline") t.mock.timers.tick(5_000);
    else if (end === "shutdown") pass.abort();
    else h.stream.reconnect();
    await pending;
    h.stream.update({ kind: "upsert", agent: snapshot("mirror", h.world, "aku/test/1") });
    assert.deepEqual([h.fetched, h.reloaded], [[], []], end);
  });
});

test("recovery bounds status concurrency and cancellation fences late work", async t => {
  const agents = Array.from({ length: 30 }, (_, i) => i);
  const h = await harness(t, { agents: world => agents.map(i => snapshot(String(i), world, `aku/test/${i}`)) });
  const gate = deferred<void>();
  const controller = new AbortController();
  const signals: AbortSignal[] = [];
  const pending = h.recover(h.paseo, async (_, _id, signal) => {
    signals.push(signal);
    await gate.promise;
    return { activeTurnSequence: 1 };
  }, h.refreshLocal, controller.signal, () => false);
  await waitForCondition("bounded workers started", () => signals.length >= 4);
  controller.abort();
  await pending;
  gate.resolve();
  await tick();
  assert.equal(signals.length, 4);
  assert.ok(signals.every(signal => signal.aborted));
  assert.deepEqual([h.fetched, h.reloaded], [[], []]);
});

test("concurrent refreshes coalesce reopening the same exact agent", { timeout: 5_000 }, async t => {
  const gate = deferred();
  const h = await harness(t, { reload: () => gate.promise });
  const first = h.refreshOrReopen(h.paseo, { world: h.world, akuId: "aku/test/1" }, h.refreshLocal);
  const second = h.refreshOrReopen(h.paseo, { world: h.world, akuId: "aku/test/1" }, h.refreshLocal);
  t.after(() => gate.resolve());
  await waitForCondition("host reload started", () => h.reloaded.length > 0);
  gate.resolve();
  assert.deepEqual(await Promise.all([first, second]), [{ woken: 1 }, { woken: 1 }]);
  assert.deepEqual(h.reloaded, ["mirror"]);
});

test("local observation wakes without host enumeration and wins before reload", async t => {
  const open = await harness(t);
  assert.deepEqual(await open.refreshOrReopen(open.paseo, { world: open.world, akuId: "aku/test/1" },
    async () => ({ woken: 1 })), { woken: 1 });
  assert.deepEqual([open.listed, open.reloaded], [[], []]);
  const racing = await harness(t);
  let calls = 0;
  assert.deepEqual(await racing.refreshOrReopen(racing.paseo, { world: racing.world, akuId: "aku/test/1" },
    async () => ({ woken: ++calls === 1 ? 0 : 1 })), { woken: 1 });
  assert.deepEqual(racing.reloaded, []);
});
