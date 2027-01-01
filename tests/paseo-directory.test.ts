import assert from "node:assert/strict";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import test, { type TestContext } from "node:test";
import { createPaseoApi, type PaseoAgent, type PaseoAgentListOptions, type PaseoAgentListResult } from "@getpaseo/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { attach } from "../plugins/paseo/plugin/server/attach.js";
import { createDirectoryIndex, StaleDirectory } from "../plugins/paseo/plugin/server/directory.js";
import { createReopener } from "../plugins/paseo/plugin/server/reopen.js";
import { directorySubscriptions, page } from "./support/paseo-directory.js";
import { deferred } from "./support/process.js";

const world = await realpath(tmpdir());
const at = "2026-11-17T00:00:00.000Z";
const later = "2026-11-17T00:00:01.000Z";
const pageInfo = { hasMore: false, nextCursor: null, prevCursor: null };
const agent = (id: string, sessionId = id, status: PaseoAgent["status"] = "idle"): PaseoAgent => ({
  id, provider: "pi", cwd: world, status, archivedAt: null, updatedAt: at,
  persistence: { provider: "pi", sessionId },
} as PaseoAgent);
const mirror = (id: string, akuId = "aku/test/1", root = world): PaseoAgent => ({ ...agent(id), provider: "keiyaku",
  persistence: { provider: "keiyaku", sessionId: `opaque/${id}`,
    metadata: { pluginProviderPersistence: { version: 1, data: { world: root, akuId } } } } });
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function harness(t: TestContext, initial: PaseoAgent[] = [agent("parent", "native")], pending?: Promise<PaseoAgentListResult>) {
  const agents = new Map(initial.map((value) => [value.id, value]));
  const lists: PaseoAgentListOptions[] = [], fetched: string[] = [], created: string[] = [], reloaded: string[] = [];
  let onList: ((options: PaseoAgentListOptions) => void | Promise<void>) | undefined;
  let onFetch: ((id: string) => void | Promise<void>) | undefined;
  let onCreate: ((value: PaseoAgent) => void | Promise<void>) | undefined;
  const directory = createDirectoryIndex();
  const { refreshOrReopen: refresh } = createReopener(directory);
  const stream = directorySubscriptions(async () => pending ?? ({ requestId: "sub", entries: [],
    pageInfo: { hasMore: true, nextCursor: "not-complete", prevCursor: null } }));
  const client = {
    observeAgents: stream.observeAgents,
    getProvidersSnapshot: stream.getProvidersSnapshot,
    getLastServerInfoMessage: () => ({ serverId: "test" }),
    async fetchAgents(options: PaseoAgentListOptions): Promise<PaseoAgentListResult> {
      lists.push(options);
      await onList?.(options);
      options.signal?.throwIfAborted();
      return page(options, [...agents.values()].filter(value => options.filter?.statuses?.includes(value.status)));
    },
    async fetchAgent({ agentId }: Record<"agentId", string>) {
      fetched.push(agentId);
      // Capture before the hook to exercise delayed exact-ID responses.
      const value = agents.get(agentId);
      await onFetch?.(agentId);
      return value ? { agent: value, project: null } : null;
    },
    async createAgent(options: Parameters<DaemonClient["createAgent"]>[0]) {
      const akuId = (options.config!.providerOptions as Record<string, string>).akuId!;
      created.push(akuId);
      const value = mirror(`created-${akuId}`, akuId);
      agents.set(value.id, value);
      await onCreate?.(value);
      return value;
    },
    async refreshAgent(agentId: string) {
      reloaded.push(agentId);
      const current = agents.get(agentId);
      current && agents.set(agentId, { ...current, status: "idle", archivedAt: null });
    },
  };
  const paseo = createPaseoApi(client as unknown as DaemonClient);
  t.after(async () => { await directory.close(); await paseo.dispose(); });
  const input = { world, akuId: "aku/test/1", caller: { kind: "external" as const, integration: "pi", id: "native" } };
  return { agents, lists, fetched, created, reloaded, directory, stream, paseo, input, update: stream.update,
    attach: (target = input) => attach(target, { paseo }, directory),
    refresh: () => refresh(paseo, input, async () => ({ woken: 0 })),
    page: (hook: typeof onList) => { onList = hook; },
    fetch: (hook: typeof onFetch) => { onFetch = hook; },
    create: (hook: typeof onCreate) => { onCreate = hook; },
  };
}

test("one complete status-partitioned seed serves concurrent and warm attachment plus reopen in a large directory", async t => {
  const h = harness(t, [...Array.from({ length: 3499 }, (_, i) => agent(`other-${i}`)), agent("parent", "native")]);
  assert.deepEqual(await Promise.all([h.attach(), h.attach()]), [{ attached: true }, { attached: true }]);
  const seeded = h.lists.length;
  assert.ok(seeded > 2 && new Set(h.lists.map(({ filter, page }) => JSON.stringify([filter?.statuses, page?.cursor]))).size === seeded);
  assert.deepEqual([h.lists[0]!.filter, h.lists[1]!.filter?.statuses],
    [{ includeArchived: true, includeBackground: true, statuses: ["running", "initializing"] }, ["idle", "error", "closed"]]);
  assert.deepEqual(await h.attach(), { attached: true });
  assert.equal(h.lists.length, seeded, "warm attachment needs no list calls");
  assert.deepEqual(await h.refresh(), { woken: 1 });
  assert.deepEqual([h.lists.length, h.fetched.includes("created-aku/test/1"), h.reloaded], [seeded, true, ["created-aku/test/1"]]);
});

test("provider updates re-index native identities without disturbing mirror evidence", async t => {
  const custom = { ...agent("parent", "native"), persistence: { provider: "custom", sessionId: "native" } } as PaseoAgent;
  const h = harness(t, [custom, mirror("existing", "aku/other/1")]);
  h.directory.setProviders([{ provider: "custom", extends: "cycle" }, { provider: "cycle", extends: "custom" }]);
  const native = await h.directory.read(h.paseo, t.signal);
  const mirrors = await h.directory.read(h.paseo, t.signal);
  const identityEvidence = await h.directory.read(h.paseo, t.signal);
  assert.equal(identityEvidence.nativeIdentity(custom), undefined);
  let mirrorUpdates = 0;
  mirrors.onMirrorChange(() => { mirrorUpdates++; });
  assert.deepEqual(native.native("pi", "native"), []);
  assert.equal((await mirrors.mirrors(world, "aku/other/1")).length, 1);
  const seeded = h.lists.length;
  h.directory.setProviders([{ provider: "custom", extends: "cycle" }, { provider: "cycle", extends: "custom" }]);
  native.assertCurrent();
  h.directory.setProviders([{ provider: "custom", extends: "pi" }]);
  assert.throws(native.assertCurrent, StaleDirectory);
  assert.throws(identityEvidence.assertCurrent, StaleDirectory);
  assert.equal(mirrors.signal.aborted, false);
  assert.equal(mirrorUpdates, 0);
  mirrors.assertCurrent();
  assert.equal((await mirrors.mirrors(world, "aku/other/1")).length, 1);
  assert.deepEqual(await h.attach(), { attached: true });
  const fresh = await h.directory.read(h.paseo, t.signal);
  assert.equal(fresh.native("pi", "native").length, 1);
  h.directory.setProviders([{ provider: "custom", extends: "pi" }, { provider: "unrelated" }]);
  fresh.assertCurrent();
  assert.equal(h.lists.length, seeded);
});

test("provider changes during bootstrap index staged agents with the latest bases", async t => {
  const custom = { ...agent("parent", "native"), persistence: { provider: "custom", sessionId: "native" } } as PaseoAgent;
  const h = harness(t, [custom]);
  const reached = deferred<void>(), proceed = deferred<void>();
  h.page(async () => { reached.resolve(); await proceed.promise; });
  const pending = h.attach();
  await reached.promise;
  h.directory.setProviders([{ provider: "custom", extends: "pi" }]);
  proceed.resolve();
  assert.deepEqual(await pending, { attached: true });
  assert.equal(h.lists.length, 2);
});

test("activation directory survives caller disposal and peeks only complete unambiguous identities", async t => {
  const value = mirror("one"), service = harness(t, [value]), caller = harness(t);
  const directory = createDirectoryIndex(service.paseo);
  t.after(() => directory.close());
  const peek = () => directory.peekMirror(world, "aku/test/1");
  assert.deepEqual([await peek(), service.lists.length], [undefined, 0]);
  const first = await directory.read(caller.paseo, t.signal);
  await caller.paseo.dispose();
  assert.deepEqual([await peek(), await directory.peekMirror("/", "aku/test/1"),
    (await first.mirrors(world, "aku/test/1"))[0]?.status], ["one", undefined, "idle"]);
  service.update({ kind: "upsert", agent: { ...value, status: "closed", updatedAt: later, title: "renamed" } });
  first.assertCurrent();
  assert.equal(first.current(value.id)?.title, "renamed");
  const next = await directory.read(caller.paseo, t.signal);
  assert.deepEqual([(await next.mirrors(world, "aku/test/1"))[0]?.status, caller.lists.length, service.lists.length],
    ["closed", 0, 2]);
  service.update({ kind: "upsert", agent: mirror("duplicate", "aku/test/1", `${world}/.`) });
  assert.equal(await peek(), undefined);
  assert.equal((await (await directory.read(caller.paseo, t.signal)).mirrors(world, "aku/test/1")).length, 2);
  assert.throws(first.assertCurrent);
  service.update({ kind: "upsert", agent: mirror("duplicate", "aku/test/1", `${world}/missing-${process.pid}`) });
  assert.equal(await peek(), undefined);
  service.update({ kind: "remove", agentId: "duplicate" });
  service.update({ kind: "upsert", agent: { ...value, archivedAt: later } });
  assert.equal(await peek(), undefined);
  service.update({ kind: "upsert", agent: value });
  assert.equal(await peek(), "one");
  service.stream.disconnect();
  assert.equal(await peek(), undefined);
  await directory.close();
  assert.equal(service.stream.releases(), 1);
});

test("cold bootstrap buffers status transitions outside both queried partitions and refuses partial membership", async t => {
  const parent = agent("parent", "native"), h = harness(t, [parent]), gate = deferred<void>(), started = deferred<void>();
  h.page(async options => {
    if (!options.filter?.statuses?.includes("idle")) return;
    const moving = { ...parent, status: "running" as const, updatedAt: later };
    h.agents.set(moving.id, moving);
    h.update({ kind: "upsert", agent: moving });
    started.resolve();
    await gate.promise;
  });
  const pending = h.attach();
  await started.promise;
  assert.deepEqual(h.created, [], "a hot page and bounded subscription snapshot never authorize absence");
  gate.resolve();
  assert.deepEqual([await pending, h.fetched], [{ attached: true }, ["parent"]]);
});

test("older buffered updates cannot roll newer paginated identity back; equal conflicting stamps refuse", async t => {
  for (const stamp of [later, at]) await t.test(stamp, async t => {
    const h = harness(t);
    h.page(options => {
      if (options.filter?.statuses?.includes("running")) h.update({ kind: "upsert", agent: agent("parent", "obsolete") });
      if (options.filter?.statuses?.includes("idle")) h.agents.set("parent", { ...agent("parent", "native"), updatedAt: stamp });
    });
    t.mock.method(console, "warn", () => {});
    assert.deepEqual([await h.attach(), h.created.length], [{ attached: stamp === later }, stamp === later ? 1 : 0]);
  });
});

test("late exact-ID reads and invalid bootstrap updates cannot publish partial membership", async t => {
  for (const mode of ["replacement", "duplicate", "reconnect", "dispose", "error", "overflow", "remove"]) await t.test(mode, async t => {
    const h = harness(t);
    if (mode === "error") h.page(() => h.stream.error(new Error("directory unavailable")));
    else if (mode === "overflow") h.page(() => { for (let i = 0; i < 4097; i++) h.stream.update({ kind: "upsert", agent: agent(`update-${i}`) }); });
    else if (mode === "remove") h.page(() => h.stream.update({ kind: "remove", agentId: "parent" }));
    else {
      let changed = false;
      h.fetch(async () => {
        if (changed) return;
        changed = true;
        if (mode === "replacement" || mode === "duplicate") {
          const next = mode === "replacement" ? { ...agent("parent", "other"), updatedAt: later } : agent("duplicate", "native", "closed");
          h.agents.set(next.id, next);
          h.update({ kind: "upsert", agent: next });
        } else if (mode === "reconnect") {
          h.stream.disconnect();
          h.stream.reconnect();
          h.agents.delete("parent");
        } else await h.directory.close();
      });
    }
    t.mock.method(console, "warn", () => {});
    assert.deepEqual([await h.attach(), h.created, mode === "error" || mode === "overflow" || mode === "remove" ? h.stream.listeners() : 0],
      [{ attached: false }, [], 0]);
  });
});

test("reconnect during bootstrap retires pending pages and only a new complete generation can authorize absence", async t => {
  const h = harness(t), gate = deferred<void>(), started = deferred<void>();
  let first = true;
  h.page(async () => { if (!first) return; first = false; started.resolve(); await gate.promise; });
  const pending = h.directory.read(h.paseo, t.signal);
  await started.promise;
  h.stream.reconnect();
  await assert.rejects(pending);
  h.agents.set("archived-child", { ...mirror("archived-child"), archivedAt: "now" });
  gate.resolve();
  await tick();
  assert.deepEqual(await h.attach(), { attached: true });
  assert.deepEqual([h.created.length, h.lists.length], [0, 3], "fresh complete membership preserves archived child intent");
});

test("recursive parent and child accept their exact own upserts before create resolves", async t => {
  const h = harness(t);
  h.create(value => h.update({ kind: "upsert", agent: value }));
  const result = await attach({ world, akuId: "aku/child/2", caller: { kind: "akuma", world, akuId: "aku/parent/1" } },
    { paseo: h.paseo }, h.directory, async () => ({ kind: "external", integration: "pi", id: "native" }));
  assert.deepEqual(result, { attached: true });
  assert.deepEqual([h.created, h.lists.length], [["aku/parent/1", "aku/child/2"], 2]);
  const warm = await h.directory.read(h.paseo, t.signal);
  assert.deepEqual((await warm.mirrors(world, "aku/child/2")).map(value => value.id), ["created-aku/child/2"]);
});

test("one cancelled seed waiter cannot abort another caller's bootstrap", async t => {
  const h = harness(t), gate = deferred<void>(), started = deferred<void>(), cancelled = new AbortController();
  h.page(async () => { started.resolve(); await gate.promise; });
  const first = h.directory.read(h.paseo, cancelled.signal);
  const second = h.directory.read(h.paseo, t.signal);
  await started.promise;
  cancelled.abort(new Error("only first waiter cancelled"));
  await assert.rejects(first, /only first waiter/u);
  gate.resolve();
  const evidence = await second;
  assert.deepEqual([evidence.native("pi", "native").length, h.lists.length, h.stream.releases()], [1, 2, 0]);
});

test("disposal waits for late subscription acquisition, releases it once and fences late seed completion", async t => {
  const acquired = deferred<PaseoAgentListResult>();
  const h = harness(t, [], acquired.promise);
  const pending = h.directory.read(h.paseo, t.signal);
  await tick();
  let finished = false;
  const closing = h.directory.close().then(() => { finished = true; });
  await assert.rejects(pending);
  await tick();
  assert.equal(finished, false, "cleanup owns late subscription acquisition");
  acquired.resolve({ requestId: "late", entries: [], pageInfo });
  await closing;
  assert.deepEqual([h.stream.releases(), h.stream.listeners(), h.lists], [1, 0, []]);
  await h.directory.close();
  assert.equal(h.stream.releases(), 1);
});
