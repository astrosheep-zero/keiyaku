import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createPaseoApi, type PaseoAgent } from "@getpaseo/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { createReopener } from "../plugins/paseo/plugin/server/reopen.js";
import { createDirectoryIndex } from "../plugins/paseo/plugin/server/directory.js";
import { directorySubscriptions } from "./support/paseo-directory.js";

const snapshot = (
  id: string,
  world: string,
  akuId: string,
  archivedAt: string | null = null,
  status: PaseoAgent["status"] = "closed",
): PaseoAgent => ({
  id, provider: "keiyaku", cwd: world, model: null, createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z", lastUserMessageAt: null, status, capabilities: {
    supportsStreaming: false, supportsSessionPersistence: true, supportsDynamicModes: false, supportsMcpServers: false,
    supportsReasoningStream: false, supportsToolInvocations: true,
  }, currentModeId: null, availableModes: [], pendingPermissions: [], persistence: {
    provider: "keiyaku", sessionId: `opaque/${id}`, metadata: { pluginProviderPersistence: { version: 1, data: { world, akuId } } },
  }, title: "untrusted title", archivedAt, labels: {},
});

async function harness(t: TestContext, options: {
  pages?: PaseoAgent[][];
  refreshed?: (id: string) => PaseoAgent | null;
  afterReload?: (id: string) => PaseoAgent | null;
  blockReload?: Promise<void>;
  reloadError?: Error;
  emitUnarchiveOnReload?: boolean;
} = {}, worldPath?: string) {
  const world = worldPath ?? await mkdtemp(join(tmpdir(), "paseo-reopen-"));
  t.after(() => rm(world, { recursive: true, force: true }));
  const listed: unknown[] = [], fetched: string[] = [], reloaded: string[] = [];
  let reloadStartedResolve!: () => void;
  const reloadStarted = new Promise<void>(resolve => { reloadStartedResolve = resolve; });
  const defaultClosed = snapshot("mirror", world, "aku/test/1", null, "closed");
  const defaultOpen = snapshot("mirror", world, "aku/test/1", null, "idle");
  const pages = options.pages ?? [[defaultClosed]];
  const optionsForTest = options;
  const directory = createDirectoryIndex();
  const refreshOrReopen = createReopener(directory);
  const stream = directorySubscriptions(async () => ({ requestId: "sub", entries: [],
    pageInfo: { hasMore: true, nextCursor: "partial", prevCursor: null } }));
  t.after(() => directory.close());
  let didReload = false;
  const client = {
    observeAgents: stream.observeAgents,
    getLastServerInfoMessage() { return { serverId: "test-server" }; },
    async fetchAgents(input: { filter?: { statuses?: string[] }; page?: { cursor?: string; limit?: number } }) {
      listed.push(input);
      if (input.filter?.statuses?.includes("running")) return { requestId: "list", entries: [],
        pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } };
      const index = input.page?.cursor ? Number(input.page.cursor) : 0;
      return { requestId: "list", entries: (pages[index] ?? []).map(agent => ({ agent, project: null })),
        pageInfo: { hasMore: index + 1 < pages.length, nextCursor: index + 1 < pages.length ? String(index + 1) : null, prevCursor: null } };
    },
    async fetchAgent(input: { agentId: string }) {
      fetched.push(input.agentId);
      const agent = didReload
        ? (optionsForTest.afterReload ? optionsForTest.afterReload(input.agentId) : defaultOpen)
        : (optionsForTest.refreshed ? optionsForTest.refreshed(input.agentId) : pages[0]?.find((item) => item.id === input.agentId) ?? defaultClosed);
      return agent ? { agent, project: null } : null;
    },
    async refreshAgent(agentId: string) {
      reloaded.push(agentId);
      reloadStartedResolve();
      await optionsForTest.blockReload;
      if (optionsForTest.reloadError) throw optionsForTest.reloadError;
      didReload = true;
      if (optionsForTest.emitUnarchiveOnReload) {
        const next = optionsForTest.afterReload ? optionsForTest.afterReload(agentId) : defaultOpen;
        if (next) stream.update({ kind: "upsert", agent: { ...next, updatedAt: "2026-10-01T00:00:01.000Z" } });
      }
    },
  } as unknown as DaemonClient;
  const paseo = createPaseoApi(client);
  t.after(() => paseo.dispose());
  const refreshLocal = async () => ({ woken: 0 });
  return { world, paseo, client, listed, fetched, reloaded, refreshLocal, reloadStarted, refreshOrReopen };
}

test("refresh reopens only the canonical persisted mirror through reload", async t => {
  const h = await harness(t);
  assert.deepEqual(await h.refreshOrReopen(h.paseo, { world: h.world, akuId: "aku/test/1" }, h.refreshLocal), { woken: 1 });
  assert.deepEqual(h.listed.map(value => (value as { filter: unknown }).filter), [
    { includeArchived: true, includeBackground: true, statuses: ["running", "initializing"] },
    { includeArchived: true, includeBackground: true, statuses: ["idle", "error", "closed"] },
  ]);
  assert.deepEqual(h.fetched, ["mirror", "mirror"]);
  assert.deepEqual(h.reloaded, ["mirror"]);
});

test("unarchive: true reopens and unarchives an archived mirror even when directory receives the unarchive update", async t => {
  const world = await mkdtemp(join(tmpdir(), "paseo-reopen-unarchive-"));
  const archived = snapshot("mirror", world, "aku/test/1", "2026-10-01T00:00:00.000Z", "closed");
  const h = await harness(t, { pages: [[archived]], emitUnarchiveOnReload: true }, world);
  assert.deepEqual(
    await h.refreshOrReopen(h.paseo, { world: h.world, akuId: "aku/test/1", unarchive: true }, h.refreshLocal),
    { woken: 1 },
  );
  assert.deepEqual(h.reloaded, ["mirror"]);
});

test("directory pagination must complete before any candidate can be reopened", async t => {
  const h = await harness(t);
  const warning = t.mock.method(console, "warn", () => {});
  // Make the directory claim another page without providing a usable cursor.
  t.mock.method(h.client, "fetchAgents", async () => ({ requestId: "list",
    entries: [{ agent: snapshot("mirror", h.world, "aku/test/1"), project: null }],
    pageInfo: { hasMore: true, nextCursor: null, prevCursor: null } }));
  assert.deepEqual(await h.refreshOrReopen(h.paseo, { world: h.world, akuId: "aku/test/1" }, h.refreshLocal), { woken: 0 });
  assert.equal(h.fetched.length, 0);
  assert.equal(h.reloaded.length, 0);
  assert.match(String(warning.mock.calls[0]?.arguments[0]), /incomplete Paseo agent directory pagination/u);
});

test("archived without unarchive, disappeared, changed, still-closed, and errored reloads are refused", async t => {
  const scenarios: Array<{ label: string; setup: (world: string) => Parameters<typeof harness>[1]; reloads: number }> = [
    { label: "archived in listing", setup: world => ({ pages: [[snapshot("mirror", world, "aku/test/1", "now")]] }), reloads: 0 },
    { label: "disappeared on refresh", setup: () => ({ refreshed: () => null }), reloads: 0 },
    { label: "changed identity on refresh", setup: world => ({ refreshed: () => snapshot("mirror", world, "aku/other/2") }), reloads: 0 },
    { label: "archived after reload", setup: world => ({ afterReload: () => snapshot("mirror", world, "aku/test/1", "now", "idle") }), reloads: 1 },
    { label: "still closed after reload", setup: world => ({ afterReload: () => snapshot("mirror", world, "aku/test/1", null, "closed") }), reloads: 1 },
    { label: "changed after reload", setup: world => ({ afterReload: () => snapshot("mirror", world, "aku/other/2", null, "idle") }), reloads: 1 },
    { label: "reload error", setup: () => ({ reloadError: new Error("reload unavailable") }), reloads: 1 },
  ];
  for (const scenario of scenarios) await t.test(scenario.label, async t => {
    t.mock.method(console, "warn", () => {});
    const world = await mkdtemp(join(tmpdir(), "paseo-reopen-case-"));
    const h = await harness(t, scenario.setup(world), world);
    assert.deepEqual(await h.refreshOrReopen(h.paseo, { world: h.world, akuId: "aku/test/1" }, h.refreshLocal), { woken: 0 });
    assert.equal(h.reloaded.length, scenario.reloads);
  });
});

test("concurrent refreshes coalesce reopening the same exact agent", { timeout: 5_000 }, async t => {
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const h = await harness(t, { blockReload: blocked });
  const first = h.refreshOrReopen(h.paseo, { world: h.world, akuId: "aku/test/1" }, h.refreshLocal);
  const second = h.refreshOrReopen(h.paseo, { world: h.world, akuId: "aku/test/1" }, h.refreshLocal);
  t.after(release);
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([h.reloadStarted, new Promise<never>((_resolve, reject) => {
      deadline = setTimeout(() => reject(new Error("reload did not start")), 2_000);
    })]);
    assert.equal(h.reloaded.length, 1);
  } finally {
    if (deadline) clearTimeout(deadline);
    release();
  }
  const results = await Promise.allSettled([first, second]);
  assert.deepEqual(results.map(result => result.status), ["fulfilled", "fulfilled"]);
  assert.deepEqual(results.map(result => result.status === "fulfilled" ? result.value : undefined), [{ woken: 1 }, { woken: 1 }]);
});

test("an already open local mirror wakes without enumerating persisted agents", async t => {
  const h = await harness(t);
  assert.deepEqual(await h.refreshOrReopen(h.paseo, { world: h.world, akuId: "aku/test/1" }, async () => ({ woken: 1 })), { woken: 1 });
  assert.deepEqual(h.listed, []);
  assert.deepEqual(h.reloaded, []);
});

test("a local session opening before reload cancels reloading the host mirror", async t => {
  const h = await harness(t);
  let calls = 0;
  const result = await h.refreshOrReopen(h.paseo, { world: h.world, akuId: "aku/test/1" }, async () => ({
    woken: ++calls === 1 ? 0 : 1,
  }));
  assert.deepEqual(result, { woken: 1 });
  assert.deepEqual(h.reloaded, []);
});
