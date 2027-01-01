import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createPaseoApi, type PaseoAgent, type PaseoAgentListOptions } from "@getpaseo/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { GetProvidersSnapshotResponseMessageSchema } from "@getpaseo/protocol/messages";
import { attach } from "../plugins/paseo/plugin/server/attach.js";
import { createDirectoryIndex } from "../plugins/paseo/plugin/server/directory.js";
import { directorySubscriptions, page } from "./support/paseo-directory.js";

type Parent = ReturnType<typeof parent>;
const parent = (id: string, provider: string, sessionId: string, metadata?: Record<string, unknown>) => ({
  id, provider: "not-the-persistence-provider", cwd: "/parent/cwd", archivedAt: null as string | null,
  persistence: { provider, sessionId, nativeHandle: "/session/file-not-a-UUID", metadata },
});
type AttachmentAgent = Parent | PaseoAgent;
type RefreshParent = (id: string) => AttachmentAgent | null | Promise<AttachmentAgent | null>;
type Caller = NonNullable<Parameters<typeof attach>[0]["caller"]>;

async function lookup(t: TestContext, pages: readonly (readonly AttachmentAgent[])[], refresh: RefreshParent, world?: string,
  providers: readonly { provider: string; extends?: string }[] = []) {
  const root = world ?? await mkdtemp(join(tmpdir(), "native-parent-"));
  world === undefined && t.after(() => rm(root, { recursive: true, force: true }));
  const listed: unknown[] = [], fetched: string[] = [];
  const directory = createDirectoryIndex();
  const stream = directorySubscriptions(async () => ({ requestId: "sub", entries: [],
    pageInfo: { hasMore: true, nextCursor: "partial", prevCursor: null } }));
  t.after(() => directory.close());
  const paseo = createPaseoApi({
    observeAgents: stream.observeAgents,
    async getProvidersSnapshot() { return { entries: providers }; },
    async fetchAgents(options: PaseoAgentListOptions) {
      listed.push(options);
      assert.deepEqual([options.filter, options.scope, options.page!.limit > 0],
        [{ includeArchived: true, includeBackground: true, statuses: options.filter!.statuses }, undefined, true]);
      return page(options, options.filter!.statuses?.includes("running") ? [] : pages.flat() as unknown as PaseoAgent[]);
    },
    async fetchAgent({ agentId }: Record<"agentId", string>) {
      fetched.push(agentId);
      const agent = await refresh(agentId);
      return agent ? { agent, project: null } : null;
    },
    getLastServerInfoMessage() { return { serverId: "test-server" }; },
    async createAgent(options: Parameters<DaemonClient["createAgent"]>[0]) {
      return mirrorParent("child", root, (options.config?.providerOptions as Record<string, string> | undefined)?.akuId ?? "aku/test/1234abcd");
    },
  } as unknown as DaemonClient);
  const create = t.mock.method(paseo.agents, "create");
  t.after(() => paseo.dispose());
  const run = (caller: Caller, targetWorld = root, akuId = "aku/test/1234abcd") =>
    attach({ world: targetWorld, akuId, caller }, { paseo }, directory);
  return { run, listed, fetched, create, paseo, directory };
}

async function refused(t: TestContext, pages: readonly (readonly AttachmentAgent[])[], refresh: RefreshParent,
  caller: Caller, reason?: RegExp, world?: string, akuId?: string) {
  const h = await lookup(t, pages, refresh, world);
  const warning = t.mock.method(console, "warn", () => {});
  assert.deepEqual([await h.run(caller, world, akuId), h.create.mock.callCount()], [{ attached: false }, 0]);
  if (reason !== undefined) {
    assert.equal(warning.mock.callCount(), 1);
    assert.match(String(warning.mock.calls[0]?.arguments[0]), reason);
  }
}

const conversation = "8626cb66-f010-4d82-90b9-50e40452f8fd";
function antigravityParent(id: string, conversationId = conversation, field = "conversationId") {
  const pluginProviderPersistence = { version: 1, data: { [field]: conversationId } };
  return parent(id, "antigravity", `plugin:${JSON.stringify(pluginProviderPersistence)}`, { pluginProviderPersistence });
}

test("Antigravity attaches by persisted conversation, ignoring opaque handles and unrelated providers", async t => {
  for (const [format, field] of [["legacy", "conversationId"], ["ACP", "sessionId"]] as const) await t.test(format, async t => {
    const selected = antigravityParent("parent", conversation, field);
    const h = await lookup(t, [[parent("handle", "antigravity", selected.persistence.sessionId),
      parent("other", "other", conversation, selected.persistence.metadata)], [selected]], () => selected);
    assert.deepEqual(await h.run({ kind: "external", integration: "antigravity", id: conversation }), { attached: true });
    assert.deepEqual(h.fetched, ["parent"]);
    assert.equal(h.create.mock.calls[0]?.arguments[0]?.parent, "parent");
  });
});

test("custom provider inheritance resolves native identities and rejects cycles and ambiguity", async t => {
  const providers = [{ provider: "custom", extends: "antigravity" }, { provider: "nested", extends: "custom" },
    { provider: "custom-pi", extends: "pi" }, { provider: "cycle-a", extends: "cycle-b" },
    { provider: "cycle-b", extends: "cycle-a" }];
  const caller = { kind: "external" as const, integration: "antigravity", id: conversation };
  for (const field of ["sessionId", "conversationId"]) await t.test(field, async t => {
    const base = antigravityParent("parent", conversation, field);
    const selected = { ...base, persistence: { ...base.persistence, provider: "nested" } };
    const h = await lookup(t, [[selected]], () => selected, undefined, providers);
    assert.deepEqual(await h.run(caller), { attached: true });
    assert.deepEqual(h.fetched, ["parent"]);
  });
  await t.test("pi", async t => {
    const selected = parent("parent", "custom-pi", "native");
    const h = await lookup(t, [[selected]], () => selected, undefined, providers);
    assert.deepEqual(await h.run({ kind: "external", integration: "pi", id: "native" }), { attached: true });
  });
  for (const scenario of ["ambiguous", "cycle", "unrelated", "changed"]) await t.test(scenario, async t => {
    const base = antigravityParent("parent");
    const selected = { ...base, persistence: { ...base.persistence, provider: scenario === "cycle" ? "cycle-a" :
      scenario === "unrelated" ? "unrelated" : "custom" } };
    const h = await lookup(t, [scenario === "ambiguous" ? [selected, antigravityParent("duplicate")] : [selected]],
      () => scenario === "changed" ? antigravityParent("parent", "changed") : selected, undefined, providers);
    t.mock.method(console, "warn", () => {});
    assert.deepEqual(await h.run(caller), { attached: false });
    assert.equal(h.create.mock.callCount(), 0);
  });
});

test("cycles containing a native integration cannot match from either starting provider", async t => {
  const providers = [{ provider: "custom", extends: "antigravity" }, { provider: "antigravity", extends: "custom" }];
  for (const provider of ["antigravity", "custom"]) await t.test(provider, async t => {
    const base = antigravityParent("parent");
    const selected = { ...base, persistence: { ...base.persistence, provider } };
    const h = await lookup(t, [[selected]], () => selected, undefined, providers);
    t.mock.method(console, "warn", () => {});
    assert.deepEqual(await h.run({ kind: "external", integration: "antigravity", id: conversation }), { attached: false });
    assert.equal(h.create.mock.callCount(), 0);
  });
});

test("0.22 provider snapshot codec strips inheritance but preserves native matching", async t => {
  const response = GetProvidersSnapshotResponseMessageSchema.parse({ type: "get_providers_snapshot_response", payload: {
    requestId: "test", generatedAt: "2026-01-01T00:00:00.000Z",
    entries: [{ provider: "custom", status: "ready", extends: "antigravity" }],
  } });
  assert.equal("extends" in response.payload.entries[0]!, false);
  for (const [provider, metadata, integration] of [["custom", { provider: "claude" }, "claude"],
    ["pi", undefined, "pi"]] as const) await t.test(integration, async t => {
    const selected = parent("parent", provider, "native", metadata);
    const h = await lookup(t, [[selected]], () => selected, undefined, response.payload.entries);
    assert.deepEqual(await h.run({ kind: "external", integration, id: "native" }), { attached: true });
  });
  const base = antigravityParent("parent");
  const custom = { ...base, persistence: { ...base.persistence, provider: "custom" } };
  const h = await lookup(t, [[custom]], () => custom, undefined, response.payload.entries);
  t.mock.method(console, "warn", () => {});
  assert.deepEqual(await h.run({ kind: "external", integration: "antigravity", id: conversation }), { attached: false });
});

test("Antigravity requires one freshly confirmed, unarchived conversation", async t => {
  const selected = antigravityParent("parent");
  const custom = parent("alias", "custom", "opaque", { ...selected.persistence.metadata, provider: "antigravity" });
  const archived = { ...selected, archivedAt: "2026-11-01T00:00:00Z" };
  const invalid = parent("wrong-version", "antigravity", conversation,
    { pluginProviderPersistence: { version: 2, data: { conversationId: conversation } } });
  const conflicting = parent("conflicting", "antigravity", "opaque",
    { pluginProviderPersistence: { version: 1, data: { conversationId: conversation, sessionId: "other" } } });
  for (const [name, pages, refreshed] of [
    ["duplicate through custom provider", [[selected], [custom]], selected],
    ["changed on refresh", [[selected]], antigravityParent("parent", "other")],
    ["lost on refresh", [[selected]], parent("parent", "antigravity", conversation)],
    ["archived", [[archived]], archived],
    ["unknown persistence version", [[invalid]], invalid],
    ["conflicting IDs in persistence", [[conflicting]], conflicting],
  ] as const) await t.test(name, t => refused(t, pages, () => refreshed,
    { kind: "external", integration: "antigravity", id: conversation }));
});

test("custom Claude provider attaches by native persistence metadata and exact session", async t => {
  const selected = parent("parent", "wwz", "native-session", { provider: "claude" });
  const h = await lookup(t, [[parent("wrong-session", "wwz", "other-session", { provider: "claude" }),
    parent("wrong-native", "wwz", "native-session", { provider: "codex" })], [selected]], () => selected);
  assert.deepEqual(await h.run({ kind: "external", integration: "claude", id: "native-session" }), { attached: true });
  assert.deepEqual(h.fetched, ["parent"]);
  assert.equal(h.create.mock.calls[0]?.arguments[0]?.parent, "parent");
});

test("custom native identity still refuses ambiguous and changed mappings", async t => {
  const selected = parent("parent", "wwz", "native-session", { provider: "claude" });
  for (const scenario of [
    { name: "duplicate native session", pages: [[selected], [parent("other", "claude", "native-session")]],
      refreshed: selected, reason: /ambiguous claude session/u },
    { name: "native metadata changed on refresh", pages: [[selected]],
      refreshed: parent("parent", "wwz", "native-session", { provider: "codex" }), reason: /changed native identity/u },
    { name: "native metadata lost on refresh", pages: [[selected]],
      refreshed: parent("parent", "wwz", "native-session"), reason: /changed native identity/u },
  ]) await t.test(scenario.name, t => refused(t, scenario.pages, () => scenario.refreshed,
    { kind: "external", integration: "claude", id: "native-session" }, scenario.reason));
});

const mirrorParent = (id: string, world: string, akuId: string, archivedAt: string | null = null) => ({
  id, provider: "keiyaku", cwd: `/cwd/${id}`, model: null, createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z", lastUserMessageAt: null, status: "idle", capabilities: {
    supportsStreaming: false, supportsSessionPersistence: true, supportsDynamicModes: false, supportsMcpServers: false,
    supportsReasoningStream: false, supportsToolInvocations: true,
  }, currentModeId: null, availableModes: [], pendingPermissions: [], persistence: {
    provider: "keiyaku", sessionId: `opaque/${id}`, metadata: { pluginProviderPersistence: { version: 1, data: { world, akuId } } },
  }, title: "untrusted title", archivedAt, labels: {},
} as unknown as PaseoAgent);

test("nested Akuma attaches beneath the unique persisted parent across canonical World aliases", async t => {
  const parentWorld = await mkdtemp(join(tmpdir(), "nested-parent-world-"));
  const childWorld = await mkdtemp(join(tmpdir(), "nested-child-world-"));
  t.after(() => Promise.all([rm(parentWorld, { recursive: true, force: true }), rm(childWorld, { recursive: true, force: true })]));
  const alias = join(tmpdir(), `nested-parent-alias-${process.pid}-${Date.now()}`);
  await symlink(parentWorld, alias);
  t.after(() => rm(alias, { force: true }));
  const parentId = "aku/parent/1234abcd", childId = "aku/child/5678abcd";
  const matching = mirrorParent("parent-mirror", parentWorld, parentId);
  const entries = [mirrorParent("wrong-world", childWorld, parentId),
    ...Array.from({ length: 3497 }, (_, index) => parent(`unrelated-${index}`, "pi", `unrelated-${index}`)), matching];
  const pages = Array.from({ length: Math.ceil(entries.length / 200) }, (_, index) => entries.slice(index * 200, (index + 1) * 200));
  const h = await lookup(t, pages, id => id === matching.id ? matching : null, childWorld);
  assert.deepEqual([await h.run({ kind: "akuma", world: alias, akuId: parentId }, childWorld, childId), h.listed.length > 2, h.fetched],
    [{ attached: true }, true, ["parent-mirror"]], "attachment follows continuation pages to the final-page mirror");
  const canonicalChild = await realpath(childWorld);
  assert.deepEqual(h.create.mock.calls[0]?.arguments[0], {
    parent: "parent-mirror", cwd: "/cwd/parent-mirror",
    config: { provider: "keiyaku/mirror", options: { world: canonicalChild, akuId: childId } },
    idempotencyKey: `keiyaku:${canonicalChild}:${childId}`,
  });
});

test("nested attachment refuses missing, ambiguous, archived, changed, or unreadable parents", async t => {
  const parentWorld = await mkdtemp(join(tmpdir(), "nested-parent-world-"));
  const childWorld = await mkdtemp(join(tmpdir(), "nested-child-world-"));
  t.after(() => Promise.all([rm(parentWorld, { recursive: true, force: true }), rm(childWorld, { recursive: true, force: true })]));
  const parentId = "aku/parent/1234abcd", childId = "aku/child/5678abcd";
  const selected = mirrorParent("parent-mirror", parentWorld, parentId);
  const archived = mirrorParent("archived-mirror", parentWorld, parentId, "2026-10-15T00:00:00Z");
  const scenarios = [
    { name: "missing", pages: [[]], refreshed: () => null, reason: /no mirror for Akuma parent/u },
    { name: "ambiguous including archived mapping", pages: [[selected], [archived]], refreshed: () => selected, reason: /ambiguous Akuma parent/u },
    { name: "archived", pages: [[archived]], refreshed: () => archived, reason: /is archived/u },
    { name: "disappeared on refresh", pages: [[selected]], refreshed: () => null, reason: /does not exist/u },
    { name: "changed identity on refresh", pages: [[selected]], refreshed: () => mirrorParent("parent-mirror", parentWorld, "aku/other/1234abcd"), reason: /changed identity/u },
    { name: "unreadable refresh", pages: [[selected]], refreshed: () => { throw new Error("parent read failed"); }, reason: /parent read failed/u },
  ];
  for (const scenario of scenarios) await t.test(scenario.name, t => refused(t, scenario.pages, scenario.refreshed,
    { kind: "akuma", world: parentWorld, akuId: parentId }, scenario.reason, childWorld, childId));
});

test("incomplete attachment directory cannot authorize creation even with a matching native parent", async t => {
  const selected = parent("parent", "pi", "native-session");
  const h = await lookup(t, [[selected]], () => selected);
  const originalList = h.paseo.agents.list.bind(h.paseo.agents);
  t.mock.method(h.paseo.agents, "list", (options: Parameters<typeof originalList>[0]) => options?.subscribe ? originalList({ ...options, subscribe: {} }) : Promise.resolve({ requestId: "list",
    entries: [{ agent: selected as unknown as PaseoAgent, project: null }],
    pageInfo: { hasMore: true, nextCursor: null, prevCursor: null } }));
  const warning = t.mock.method(console, "warn", () => {});
  assert.deepEqual([await h.run({ kind: "external", integration: "pi", id: "native-session" }), h.create.mock.callCount(), h.fetched],
    [{ attached: false }, 0, []]);
  assert.match(String(warning.mock.calls[0]?.arguments[0]), /incomplete Paseo agent directory pagination/u);
});

test("existing detached and archived child mappings and foreign callers refuse attachment", async t => {
  const world = await mkdtemp(join(tmpdir(), "existing-child-world-"));
  t.after(() => rm(world, { recursive: true, force: true }));
  const akuId = "aku/child/5678abcd";
  for (const archivedAt of [null, "2026-11-01T00:00:00Z"]) {
    const existing = mirrorParent("existing-child", world, akuId, archivedAt);
    const h = await lookup(t, [[existing]], () => existing, world);
    assert.deepEqual([await h.run({ kind: "external", integration: "pi", id: "new-parent" }, world, akuId),
      h.create.mock.callCount(), h.fetched], [{ attached: true }, 0, ["existing-child"]]);
  }
  const selected = parent("legacy-parent", "pi", "native-session");
  const h = await lookup(t, [[selected]], () => selected);
  const warning = t.mock.method(console, "warn", () => {});
  const results = [];
  for (const integration of ["paseo", "other"])
    results.push(await h.run({ kind: "external", integration, id: "legacy-parent" }));
  assert.deepEqual([results, h.fetched, h.create.mock.callCount(), warning.mock.callCount()],
    [[{ attached: false }, { attached: false }], [], 0, 2]);
  assert.match(String(warning.mock.calls[0]?.arguments[0]), /unsupported caller integration paseo/u);
});
