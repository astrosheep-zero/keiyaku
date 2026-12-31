import assert from "node:assert/strict";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import test, { type TestContext } from "node:test";
import { createPaseoApi, type PaseoAgent, type PaseoAgentListOptions, type PaseoAgentListResult } from "@getpaseo/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { attach } from "../plugins/paseo/plugin/server/attach.js";
import { createDirectoryIndex } from "../plugins/paseo/plugin/server/directory.js";
import { createReopener } from "../plugins/paseo/plugin/server/reopen.js";
import { directorySubscriptions } from "./support/paseo-directory.js";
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
    metadata: { pluginProviderPersistence: { version: 1, data: { world: root, akuId } } } },
});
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
    getLastServerInfoMessage: () => ({ serverId: "test" }),
    async fetchAgents(options: PaseoAgentListOptions): Promise<PaseoAgentListResult> {
      lists.push(options);
      await onList?.(options);
      options.signal?.throwIfAborted();
      const matching = [...agents.values()].filter(value => options.filter?.statuses?.includes(value.status));
      const offset = Number(options.page?.cursor ?? 0), limit = options.page?.limit ?? 200;
      const hasMore = offset + limit < matching.length;
      return { requestId: "page", entries: matching.slice(offset, offset + limit).map(value => ({ agent: value,
        project: { projectKey: world, projectName: "test", checkout: { cwd: world, isGit: false, worktreeRoot: null,
          currentBranch: null, remoteUrl: null, isPaseoOwnedWorktree: false, mainRepoRoot: null } } })),
        pageInfo: { ...pageInfo, hasMore, nextCursor: hasMore ? String(offset + limit) : null } };
    },
    async fetchAgent({ agentId }: { agentId: string }) {
      fetched.push(agentId);
      // Capture before the hook to exercise delayed exact-ID responses.
      const value = agents.get(agentId);
      await onFetch?.(agentId);
      return value ? { agent: value, project: null } : null;
    },
    async createAgent(options: Parameters<DaemonClient["createAgent"]>[0]) {
      const akuId = (options.config!.providerOptions as { akuId: string }).akuId;
      created.push(akuId);
      const value = mirror(`created-${akuId}`, akuId);
      agents.set(value.id, value);
      await onCreate?.(value);
      return value;
    },
    async refreshAgent(agentId: string) {
      reloaded.push(agentId);
      const current = agents.get(agentId);
      if (current) agents.set(agentId, { ...current, status: "idle", archivedAt: null });
    },
  };
  const paseo = createPaseoApi(client as unknown as DaemonClient);
  t.after(async () => { await directory.close(); await paseo.dispose(); });
  const input = { world, akuId: "aku/test/1", caller: { kind: "external" as const, integration: "pi", id: "native" } };
  return { agents, lists, fetched, created, reloaded, directory, stream, paseo, input,
    attach: (target = input) => attach(target, { paseo }, directory),
    refresh: () => refresh(paseo, input, async () => ({ woken: 0 })),
    onList: (hook: typeof onList) => { onList = hook; }, onFetch: (hook: typeof onFetch) => { onFetch = hook; },
    onCreate: (hook: typeof onCreate) => { onCreate = hook; },
  };
}

test("one complete status-partitioned seed serves concurrent and warm attachment plus reopen in a large directory", async t => {
  const h = harness(t, [...Array.from({ length: 3499 }, (_, i) => agent(`other-${i}`)), agent("parent", "native")]);
  assert.deepEqual(await Promise.all([h.attach(), h.attach()]), [{ attached: true }, { attached: true }]);
  const seededLists = h.lists.length;
  assert.ok(seededLists > 2, "the cold seed follows continuation pages");
  assert.equal(new Set(h.lists.map(({ filter, page }) => JSON.stringify([filter?.statuses, page?.cursor]))).size,
    seededLists, "concurrent callers share each partition page");
  assert.deepEqual(h.lists[0]!.filter, { includeArchived: true, includeBackground: true, statuses: ["running", "initializing"] });
  assert.deepEqual(h.lists[1]!.filter?.statuses, ["idle", "error", "closed"]);
  assert.deepEqual(await h.attach(), { attached: true });
  assert.equal(h.lists.length, seededLists, "warm attachment needs no list calls");
  assert.deepEqual(await h.refresh(), { woken: 1 });
  assert.equal(h.lists.length, seededLists, "reopen shares the warm activation index");
  assert.ok(h.fetched.includes("created-aku/test/1"), "warm mirrors get fresh exact-ID reads");
  assert.deepEqual(h.reloaded, ["created-aku/test/1"]);
});

test("activation directory survives caller disposal and peeks only complete unambiguous identities", async t => {
  const value = mirror("one");
  const service = harness(t, [value]);
  const caller = harness(t);
  const directory = createDirectoryIndex(service.paseo);
  t.after(() => directory.close());
  const peek = () => directory.peekMirror(world, "aku/test/1");
  assert.equal(await peek(), undefined);
  assert.equal(service.lists.length, 0);
  const first = await directory.read(caller.paseo, t.signal);
  await caller.paseo.dispose();
  assert.equal(await peek(), "one");
  assert.equal(await directory.peekMirror("/", "aku/test/1"), undefined);
  assert.equal((await first.mirrors(world, "aku/test/1"))[0]?.status, "idle");
  service.stream.update({ kind: "upsert", agent: { ...value, status: "closed", updatedAt: later } });
  first.assertCurrent();
  const next = await directory.read(caller.paseo, t.signal);
  assert.equal((await next.mirrors(world, "aku/test/1"))[0]?.status, "closed");
  assert.equal(caller.lists.length, 0);
  assert.equal(service.lists.length, 2);
  service.stream.update({ kind: "upsert", agent: mirror("duplicate", "aku/test/1", `${world}/.`) });
  assert.equal(await peek(), undefined);
  const duplicate = await directory.read(caller.paseo, t.signal);
  assert.equal((await duplicate.mirrors(world, "aku/test/1")).length, 2);
  assert.throws(first.assertCurrent);
  service.stream.update({ kind: "upsert", agent: mirror("duplicate", "aku/test/1", `${world}/missing-${process.pid}`) });
  assert.equal(await peek(), undefined);
  service.stream.update({ kind: "remove", agentId: "duplicate" });
  service.stream.update({ kind: "upsert", agent: { ...value, archivedAt: later } });
  assert.equal(await peek(), undefined);
  service.stream.update({ kind: "upsert", agent: value });
  assert.equal(await peek(), "one");
  service.stream.disconnect();
  assert.equal(await peek(), undefined);
  await directory.close();
  assert.equal(service.stream.releases(), 1);
});

test("cold bootstrap buffers status transitions outside both queried partitions and refuses partial membership", async t => {
  const parent = agent("parent", "native", "idle");
  const h = harness(t, [parent]);
  const gate = deferred<void>(), started = deferred<void>();
  h.onList(async options => {
    if (options.filter?.statuses?.includes("idle")) {
      const moving = { ...parent, status: "running" as const, updatedAt: later };
      h.agents.set(moving.id, moving);
      h.stream.update({ kind: "upsert", agent: moving });
      started.resolve();
      await gate.promise;
    }
  });
  const pending = h.attach();
  await started.promise;
  assert.deepEqual(h.created, [], "a hot page and bounded subscription snapshot never authorize absence");
  gate.resolve();
  assert.deepEqual(await pending, { attached: true });
  assert.deepEqual(h.fetched, ["parent"]);
});

test("older buffered updates cannot roll newer paginated identity back; equal conflicting stamps refuse", async t => {
  for (const stamp of [later, at]) await t.test(stamp, async t => {
    const h = harness(t);
    h.onList(options => {
      if (options.filter?.statuses?.includes("running")) h.stream.update({ kind: "upsert", agent: agent("parent", "obsolete") });
      if (options.filter?.statuses?.includes("idle")) h.agents.set("parent", { ...agent("parent", "native"), updatedAt: stamp });
    });
    t.mock.method(console, "warn", () => {});
    assert.deepEqual(await h.attach(), { attached: stamp === later });
    assert.equal(h.created.length, stamp === later ? 1 : 0);
  });
});

test("late exact-ID reads cannot create against replaced membership or a retired connection", async t => {
  for (const mode of ["replacement", "duplicate", "reconnect", "dispose"]) await t.test(mode, async t => {
    const h = harness(t);
    let changed = false;
    h.onFetch(async () => {
      if (changed) return;
      changed = true;
      if (mode === "replacement") {
        const replacement = { ...agent("parent", "other"), updatedAt: later };
        h.agents.set("parent", replacement);
        h.stream.update({ kind: "upsert", agent: replacement });
      } else if (mode === "duplicate") {
        const duplicate = agent("duplicate", "native", "closed");
        h.agents.set("duplicate", duplicate);
        h.stream.update({ kind: "upsert", agent: duplicate });
      } else if (mode === "reconnect") {
        h.stream.disconnect();
        h.stream.reconnect();
        h.agents.delete("parent");
      } else await h.directory.close();
    });
    t.mock.method(console, "warn", () => {});
    assert.deepEqual(await h.attach(), { attached: false });
    assert.deepEqual(h.created, []);
  });
});

test("reconnect during bootstrap retires pending pages and only a new complete generation can authorize absence", async t => {
  const h = harness(t), gate = deferred<void>(), started = deferred<void>();
  let first = true;
  h.onList(async () => {
    if (!first) return;
    first = false;
    started.resolve();
    await gate.promise;
  });
  const pending = h.directory.read(h.paseo, t.signal);
  await started.promise;
  h.stream.disconnect();
  h.stream.reconnect();
  await assert.rejects(pending);
  h.agents.set("archived-child", { ...mirror("archived-child"), archivedAt: "now" });
  gate.resolve();
  await tick();
  assert.deepEqual(await h.attach(), { attached: true });
  assert.deepEqual(h.created, [], "fresh complete membership preserves archived child intent");
  assert.equal(h.lists.length, 3, "retired first page cannot replace the new two-partition seed");
});

test("recursive parent and child accept their exact own upserts before create resolves", async t => {
  const h = harness(t);
  h.onCreate(value => h.stream.update({ kind: "upsert", agent: value }));
  const result = await attach({ world, akuId: "aku/child/2", caller: { kind: "akuma", world, akuId: "aku/parent/1" } },
    { paseo: h.paseo }, h.directory, async () => ({ caller: { kind: "external", integration: "pi", id: "native" } }));
  assert.deepEqual(result, { attached: true });
  assert.deepEqual(h.created, ["aku/parent/1", "aku/child/2"]);
  assert.equal(h.lists.length, 2, "own stream upserts consume no retry or rebootstrap");
  const warm = await h.directory.read(h.paseo, t.signal);
  assert.deepEqual((await warm.mirrors(world, "aku/child/2")).map(value => value.id), ["created-aku/child/2"]);
});

test("one cancelled seed waiter cannot abort another caller's bootstrap", async t => {
  const h = harness(t), gate = deferred<void>(), started = deferred<void>();
  h.onList(async () => { started.resolve(); await gate.promise; });
  const cancelled = new AbortController();
  const first = h.directory.read(h.paseo, cancelled.signal);
  const second = h.directory.read(h.paseo, t.signal);
  await started.promise;
  cancelled.abort(new Error("only first waiter cancelled"));
  await assert.rejects(first, /only first waiter/u);
  gate.resolve();
  const evidence = await second;
  assert.equal(evidence.native("pi", "native").length, 1);
  assert.equal(h.lists.length, 2);
  assert.equal(h.stream.releases(), 0);
});

test("subscription error, bounded bootstrap overflow and unordered removal cannot publish partial membership", async t => {
  for (const mode of ["error", "overflow", "remove"]) await t.test(mode, async t => {
    const h = harness(t);
    h.onList(() => {
      if (mode === "error") h.stream.error(new Error("directory unavailable"));
      if (mode === "overflow") for (let i = 0; i < 4097; i++) h.stream.update({ kind: "upsert", agent: agent(`update-${i}`) });
      if (mode === "remove") h.stream.update({ kind: "remove", agentId: "parent" });
    });
    t.mock.method(console, "warn", () => {});
    assert.deepEqual(await h.attach(), { attached: false });
    assert.deepEqual(h.created, []);
    assert.equal(h.stream.listeners(), 0);
  });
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
  assert.equal(h.stream.releases(), 1);
  assert.equal(h.stream.listeners(), 0);
  assert.deepEqual(h.lists, []);
  await h.directory.close();
  assert.equal(h.stream.releases(), 1);
});
