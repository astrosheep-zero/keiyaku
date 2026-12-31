import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join, relative, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { Keis, Repo, World } from "../src/index.js";
import { bornLineageAkuma } from "./support/akuma-fixtures.js";
import { accepted, document, present, repositoryWithMain } from "./support/library-verbs.js";
import { temporaryDirectory } from "./support/process.js";

type TestEnvironmentModule = {
  isolatedTestEnvironment(inherited: NodeJS.ProcessEnv, home: string): Record<string, string>;
};

const { isolatedTestEnvironment } = (await import(
  pathToFileURL(resolve("scripts/test-environment.mjs")).href
)) as TestEnvironmentModule;

const manifest = JSON.parse(readFileSync("package.json", "utf8"));
const bin = resolve(manifest.bin["keiyaku-mcp"]);
const clientFor = () => new Client({ name: "stdio-test", version: "1" });

async function connect(t: TestContext, cwd: string, env: Record<string, string>, client = clientFor()) {
  const transport = new StdioClientTransport({ command: process.execPath, args: [bin], cwd, env, stderr: "pipe" });
  t.after(() => client.close());
  await client.connect(transport);
  return { client, transport };
}

function snapshotFiles(root: string): Map<string, Buffer> {
  return new Map(readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      return [relative(root, path), readFileSync(path)];
    }));
}

test("packaged stdio server launches from its documented standalone configuration", async (t) => {
  const root = temporaryDirectory(t, "kei-mcp-stdio-");
  assert.equal(manifest.bin["keiyaku-mcp"], "build/src/mcp/index.js");
  assert.ok(manifest.dependencies["@modelcontextprotocol/sdk"]);
  const environment = isolatedTestEnvironment(process.env, root);
  const help = execFileSync(process.execPath, [bin, "--help"], { cwd: root, encoding: "utf8", env: environment });
  const config = JSON.parse(help.slice(help.indexOf("{\n"), help.indexOf("\n\nExposure")));
  const server = config.mcpServers.keiyaku;
  assert.equal(server.command, "keiyaku-mcp");
  assert.equal(server.exposure, "direct");
  assert.equal(server.timeout, 600);
  const binDir = join(root, "bin");
  mkdirSync(binDir);
  if (process.platform !== "win32") symlinkSync(bin, join(binDir, server.command));
  environment.PATH = `${binDir}${delimiter}${process.env.PATH ?? ""}`;
  const transport = new StdioClientTransport({
    command: process.platform === "win32" ? process.execPath : server.command,
    args: process.platform === "win32" ? [bin, ...(server.args ?? [])] : (server.args ?? []),
    cwd: root,
    env: environment,
    stderr: "pipe",
  });
  const client = clientFor();
  t.after(() => client.close());
  await client.connect(transport);
  const status = await client.callTool({ name: "status", arguments: {} });
  assert.equal(status.isError, true);
  assert.equal(status.structuredContent, undefined);
  await client.close();
  const processOnEof = spawn(process.execPath, [bin], { cwd: root, stdio: ["pipe", "pipe", "pipe"], env: environment });
  let stdout = "";
  processOnEof.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  const closed = once(processOnEof, "close");
  processOnEof.stdin.end();
  assert.deepEqual(await closed, [0, null]);
  assert.equal(stdout, "");
});

test("Antigravity plugin scopes each stdio request to its own native conversation", async (t) => {
  const root = temporaryDirectory(t, "kei-agy-stdio-");
  const config = JSON.parse(readFileSync("build/plugins/antigravity/mcp_config.json", "utf8")).mcpServers.tools;
  assert.equal(config.command, "keiyaku-mcp");
  assert.equal(config.timeoutSeconds, -1);
  const work = mkdirSync(join(root, "work tree"), { recursive: true })!;
  const roots = [{ uri: pathToFileURL(work).href }];
  const client = new Client({ name: "test", version: "1" }, { capabilities: { roots: {} } });
  client.setRequestHandler(ListRootsRequestSchema, () => ({ roots }));
  await connect(t, root, { ...isolatedTestEnvironment(process.env, root), CODEX_THREAD_ID: "stale", ...config.env }, client);
  const meta = (id: string) => ({ "antigravity.google/conversation_id": id });
  const ids = ["8626cb66-f010-4d82-90b9-50e40452f8fd", "3976dc68-aacc-474c-b331-44a4fa818ab0"] as const;
  const child = await bornLineageAkuma({
    root: await World.at(work), akumaName: "worker", draw: "abcd1234", createdAt: "2026-08-08T00:00:00.000Z",
    caller: { kind: "external", integration: "antigravity", id: ids[0] },
  });
  await Promise.all(ids.map(async id => {
    const reply = await client.callTool({ name: "whoami", arguments: {}, _meta: meta(id) });
    assert.ok((reply.content as { text: string }[])[0]!.text.startsWith(`antigravity:${id} `));
    const mine = await client.callTool({
      name: "ls", arguments: { cwd: ".", selector: "aku/*/*", mine: true, lifecycle: "all" }, _meta: meta(id),
    });
    assert.equal(mine.isError, false);
    assert.equal(JSON.stringify(mine.content).includes(child.id), id === ids[0]);
  }));
  for (const _meta of [{}, meta("bad")]) {
    await assert.rejects(client.callTool({ name: "whoami", arguments: {}, _meta }), /Antigravity conversation UUID/u);
  }
  roots.push({ uri: pathToFileURL(root).href });
  const query = { name: "whoami", _meta: meta(ids[0]) };
  await assert.rejects(client.callTool(query), /absolute cwd/u);
  assert.equal((await client.callTool({ ...query, arguments: { cwd: work } })).isError, false);
});

test("packaged stdio fixture cannot reach the launching caller's actor World", async (t) => {
  const root = temporaryDirectory(t, "kei-mcp-isolation-");
  const poisonedWorld = await World.at(mkdirSync(join(root, "poisoned"), { recursive: true })!);
  const world = await World.at(mkdirSync(join(root, "fixture-world"), { recursive: true })!);
  const createdAt = "2026-08-08T00:00:00.000Z";
  const poisoned = await bornLineageAkuma({ root: poisonedWorld, akumaName: "probe", draw: "1234abcd", createdAt });
  const fixture = await bornLineageAkuma({ root: world, akumaName: "fixture", draw: "5678abcd", createdAt });
  const before = snapshotFiles(poisonedWorld);
  const ambientLedger = join(poisonedWorld, "inherited-ledger.sqlite");
  const squarePkg = join(root, "square-pkg");
  const squareBin = join(root, "bin");
  mkdirSync(join(squarePkg, "dist", "plugins", "keiyaku"), { recursive: true });
  mkdirSync(squareBin, { recursive: true });
  writeFileSync(join(squarePkg, "dist", "square.js"), "#!/usr/bin/env node\n");
  writeFileSync(
    join(squarePkg, "package.json"),
    JSON.stringify({ name: "@astrosheep/square", version: "0.7.5", type: "module", exports: { "./keiyaku": "./dist/plugins/keiyaku/index.js" } }),
  );
  writeFileSync(
    join(squarePkg, "dist", "plugins", "keiyaku", "index.js"),
    `import { DeliveryLedger, deliveryLedgerLocation } from ${JSON.stringify(import.meta.resolve("@astrosheep/square"))};
export default {
  manifest: { id: "square", apiVersion: 1 },
  activate() {
    const location = deliveryLedgerLocation(process.env);
    return { async waitDeferral() { const ledger = await DeliveryLedger.open({ location }); return { close: () => ledger.close() }; } };
  },
};
`,
  );
  symlinkSync(join(squarePkg, "dist", "square.js"), join(squareBin, "square"));
  const baseEnv = isolatedTestEnvironment({
    ...process.env,
    KEIYAKU_ACTOR_ID: poisoned.id,
    KEIYAKU_ACTOR_WORLD: poisonedWorld,
    PI_SESSION_ID: "inherited-session",
    SQUARE_DELIVERY: ambientLedger,
  }, world);
  const environment = { ...baseEnv, PATH: [squareBin, baseEnv.PATH].filter(Boolean).join(delimiter) };

  for (const explicit of [false, true]) {
    const { client } = await connect(t, world, explicit ? {
      ...environment, KEIYAKU_ACTOR_ID: fixture.id, KEIYAKU_ACTOR_WORLD: world, PI_SESSION_ID: "fixture-session",
    } : environment);
    try {
      const result = await client.callTool({ name: "whoami", arguments: {} });
      assert.equal(result.isError, false, JSON.stringify(result));
      const content = result.content as readonly { type: string; text?: string }[];
      const text = content.flatMap((item) => item.type === "text" ? [item.text] : []).join("\n");
      if (!explicit) {
        assert.match(text, /none \(not an akuma\)/u);
        continue;
      }
      assert.ok(text.includes(fixture.id) && text.includes(world), text);
      assert.doesNotMatch(text, /profile\s+unavailable/u);
      // The shipped Square wait deferral opens the ledger under the packaged server's own environment.
      const waited = await client.callTool({ name: "wait", arguments: { selectors: [fixture.id], duration: "1s" } });
      assert.equal(waited.isError, false, JSON.stringify(waited));
      assert.equal(existsSync(join(world, "delivery.sqlite")), true);
    } finally {
      await client.close();
    }
  }
  assert.deepEqual(snapshotFiles(poisonedWorld), before);
});

test("SIGTERM retires a pending stdio wait without changing its Contract", async (t) => {
  if (process.platform === "win32") return;
  const { path } = repositoryWithMain();
  const { kei } = accepted(await Keis.of(await Repo.at(path)).bind({ terms: document(), gates: ["reviewed"] }));
  const before = present(await kei.state());
  const { client, transport } = await connect(t, path, isolatedTestEnvironment(process.env, path));
  const wait = client.callTool({ name: "wait", arguments: { selectors: [before.id] } });
  const rejected = assert.rejects(wait);
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 200));
  const pid = transport.pid;
  assert.ok(pid && process.kill(pid, "SIGTERM"));
  await rejected;
  assert.equal(transport.pid, null);
  assert.deepEqual(present(await kei.state()), before);
});
