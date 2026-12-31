import assert from "node:assert/strict";
import { symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import "./support/local-public-package.js";
import { deferred, temporaryDirectory } from "./support/process.js";
import { World } from "../src/world.js";
import { moveAlias } from "../src/alias/index.js";
import { parseAkumaId } from "../src/akuma/identity.js";
import { parseAkumaAlias } from "../src/identity/selector.js";

const { backfillMirrorTitles, createForwarder, syncMirrorTitles } = await import("../plugins/paseo/forwarder/index.js");
type TitleClient = Parameters<typeof syncMirrorTitles>[0];
type Client = Awaited<ReturnType<NonNullable<Parameters<typeof createForwarder>[0]>>>;
type Mirror = Awaited<ReturnType<TitleClient["fetchAgents"]>>["entries"][number]["agent"];
const akuId = "aku/elite/1234abcd";
const other = "aku/elite/8765abcd";

async function fixture(t: TestContext) {
  const world = await World.at(temporaryDirectory(t, "paseo-titles-"));
  const alias = join(world, "alias");
  await symlink(world, alias);
  return {
    world, alias,
    bind: (name: string, id = akuId) => moveAlias({
      world, alias: parseAkumaAlias(`@${name}`), akumaId: parseAkumaId(id).id,
    }),
  };
}

function mirror(id: string, world: string, target = akuId, title = "old"): Mirror {
  return {
    id, provider: "keiyaku", title,
    persistence: {
      provider: "keiyaku", sessionId: "opaque",
      metadata: { pluginProviderPersistence: { version: 1, data: { world, akuId: target } } },
    },
  };
}

function page(agents: Mirror[], nextCursor: string | null = null) {
  return { entries: agents.map((agent) => ({ agent })), pageInfo: { hasMore: nextCursor !== null, nextCursor, prevCursor: null } };
}

test("execution refresh renames only the observed mirror and isolates failed title attempts", async (t) => {
  const { world, bind } = await fixture(t);
  const own = mirror("own", world, akuId, akuId);
  const next = mirror("next", world, other, other);
  const rpc: string[] = [];
  const retired: string[] = [];
  let renameError = true;
  const warnings = t.mock.method(console, "warn", () => {});
  const runtime: Client = {
    async invokePluginRpc(_plugin, method) {
      rpc.push(method);
      return method === "attach" ? { attached: true } : { woken: 1 };
    },
    async fetchAgents() { throw new Error("runtime connection must not scan titles"); },
    async updateAgent() { throw new Error("runtime connection must not rename"); },
    async close() { retired.push("runtime"); },
  };
  const title: Client = {
    ...runtime,
    async fetchAgents() { return page([own, next]); },
    async updateAgent(id, update) {
      if (renameError) throw new Error("rename unavailable");
      assert.equal(id, own.id);
      own.title = update.name!;
    },
    async close() { retired.push("title"); },
  };
  let opens = 0;
  const { signals } = await createForwarder(async () => (++opens === 1 ? runtime : title)).activate({
    world, config: undefined, writablePath() { throw new Error("unexpected plugin storage"); },
  });
  const started = { kind: "akuma.turn-started" as const, akumaId: akuId, turnSequence: 1 };
  await bind("reviewer");
  await signals?.[started.kind]?.(started);
  assert.deepEqual(rpc, ["attach", "refresh"]);
  assert.deepEqual(retired, ["title"]);
  assert.equal(own.title, akuId);
  assert.match(String(warnings.mock.calls[0]?.arguments[0]), /rename unavailable/u);
  renameError = false;
  await bind("audit");
  await signals?.[started.kind]?.(started);
  assert.equal(own.title, `@audit, @reviewer (${akuId})`);
  await bind("reviewer", other);
  await bind("audit", other);
  await signals?.["akuma.body-ended"]?.({ kind: "akuma.body-ended", akumaId: akuId, bodySequence: 1, end: "exited" });
  assert.deepEqual([own.title, next.title], [akuId, other]);
  assert.deepEqual(retired, ["title", "title", "title", "runtime"]);
});

test("title backfill reads the entire exact-World directory before renaming and never guesses unavailable aliases", async (t) => {
  const { world, alias, bind } = await fixture(t);
  await bind("reviewer");
  const own = mirror("own", world);
  const bare = mirror("bare", world, other);
  let pages = 0;
  const client: TitleClient = {
    async fetchAgents({ page: request, filter }) {
      assert.deepEqual(filter, { includeArchived: true });
      pages++;
      return request?.cursor === "next" ? page([bare]) : page([own, mirror("foreign", `${world}/other`)], "next");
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

test("cancelled title attempts close and drain their own in-flight rename", async (t) => {
  const { world } = await fixture(t);
  const controller = new AbortController();
  const pending = deferred<void>();
  const retired: string[] = [];
  const client: Client = {
    async invokePluginRpc() { throw new Error("unexpected runtime RPC"); },
    async fetchAgents() { return page([mirror("own", world)]); },
    async updateAgent() {
      controller.abort(new Error("title deadline"));
      await pending.promise.finally(() => { retired.push("rename"); });
    },
    async close() {
      pending.reject(controller.signal.reason);
      retired.push("connection");
    },
  };
  await assert.rejects(backfillMirrorTitles(world, akuId, controller.signal, async () => client), /title deadline/u);
  assert.deepEqual(retired, ["connection", "rename"]);
});
