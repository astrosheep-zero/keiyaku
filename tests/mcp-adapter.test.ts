import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { createKeiyakuMcpServer } from "../src/mcp/adapter.js";
import { modelInputSchema, modelJsonSchema, modelOutputSchemas } from "../src/library/model-tools.js";
import { Keiyaku } from "../src/library/keiyaku.js";
import { renderVerb } from "../src/cli/render/verbs.js";
import { DEFAULT_CLI_COLUMNS } from "../src/cli/render/terminal.js";
import { GIT_REF } from "../src/git/repository.js";
import { Keis, Repo, World } from "../src/index.js";
import { beginTurn, endTurn, finishBodyIfIdle, readSoul } from "../src/akuma/heart/index.js";
import { pathsForAkumaId } from "../src/akuma/identity.js";
import { bornBody, bornLineageAkuma } from "./support/akuma-fixtures.js";
import { installHostAcpFixture } from "./support/acp-host-fixture.js";
import { cleanupSpawnCapableFixtureForTest, installAkumaBodyPidReceipt, temporaryDirectory } from "./support/process.js";
import { accepted, document, repositoryWithMain } from "./support/library-verbs.js";
import { isolateUserHome } from "./support/user-home.js";

isolateUserHome();

async function mcpFixture(t: TestContext, options: Parameters<typeof createKeiyakuMcpServer>[0]) {
  const adapter = createKeiyakuMcpServer(options);
  const client = new Client({ name: "test", version: "1" });
  t.after(async () => {
    try { await client.close(); }
    finally { await adapter.close(); }
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a), adapter.server.connect(b)]);
  const { tools } = await client.listTools();
  return { client, tools };
}

test("schema cleanup retains authored property names and values", () => {
  const authored = {
    readOnly: true,
    $schema: "authored",
    nested: { readOnly: false },
    properties: { readOnly: { type: "boolean" }, $schema: { type: "string" } },
    anyOf: [{ const: "a" }, { const: "b" }],
  };
  const schema = modelJsonSchema(z.strictObject({
    readOnly: z.boolean().readonly(),
    payload: z.unknown().meta({ const: authored }),
    defaults: z.unknown().meta({ default: authored }),
  }).readonly());
  assert.deepEqual(schema, {
    type: "object",
    properties: {
      readOnly: { type: "boolean" },
      payload: { const: authored },
      defaults: { default: authored },
    },
    required: ["readOnly", "payload", "defaults"],
  });
});

test("MCP publishes the facet without observing a World and preserves shared result forms", async (t) => {
  const cwd = temporaryDirectory(t, "mcp-discovery-");
  const environment = { HOME: cwd, USERPROFILE: cwd, KEIYAKU_HOME: cwd };
  const { client, tools } = await mcpFixture(t, { cwd, environment, version: "test" });
  const excluded = ["nuke", "settings", "debt.doctor", "debt.addDocument"];
  assert.deepEqual(tools.map(({ name }) => name), Object.keys(Keiyaku.verbs)
    .filter((name) => !excluded.includes(name)).map((name) => name.replaceAll(".", "_")));
  const description = client.getServerVersion()?.description;
  const instructions = client.getInstructions();
  assert.match(description ?? "", /^Keiyaku test\..*surveillance.*$/u);
  assert.notEqual(instructions, description);
  assert.match(instructions ?? "", /cwd.*working directory.*repo.*Git repo/u);
  assert.match(instructions ?? "", /MCP wait is synchronous\/blocking.*"0ms".*keiyaku wait --duration/u);
  await assert.rejects(client.callTool({ name: "no-such-tool", arguments: {} }),
    (error: unknown) => error instanceof McpError && error.code === ErrorCode.InvalidParams);
  assert.equal(existsSync(join(cwd, ".keiyaku")), false);

  const added = await client.callTool({ name: "debt_add", arguments: { title: "Fix the roof" } });
  assert.equal(added.isError, false);
  assert.equal(Keiyaku.verbs["debt.add"].normal.parse(added.structuredContent).kind, "accepted");
  const selection = { selector: "debt/" };
  const listed = await client.callTool({ name: "ls", arguments: selection });
  assert.equal(listed.structuredContent, undefined);
  assert.equal(tools.find(({ name }) => name === "ls")?.outputSchema, undefined);
  const value = await Keiyaku.for({ cwd, environment, home: cwd }).ls(selection);
  const text = renderVerb("ls", selection, { kind: "returned", value }, { columns: DEFAULT_CLI_COLUMNS, color: false });
  assert.deepEqual(listed.content, [{ type: "text", text }]);

  const refused = await client.callTool({ name: "spawn", arguments: { akumaName: "missing" } });
  assert.equal(refused.isError, true);
  assert.equal(refused._meta?.["keiyaku/disposition"], "refused");
  assert.equal(refused.structuredContent, undefined);
  assert.match(JSON.stringify(refused.content), /available  ls aku\//u);
});

test("MCP uses authored flat fields while native admission decides coordinate applicability", async (t) => {
  const cwd = temporaryDirectory(t, "mcp-pre-io-");
  const { client, tools } = await mcpFixture(t, { cwd, environment: {}, version: "test" });
  const tool = tools.find(({ name }) => name === "bind");
  assert.ok(tool);
  assert.equal(tool.inputSchema.type, "object");
  assert.equal(tool.inputSchema.anyOf, undefined);
  const bind = new AjvJsonSchemaValidator().getValidator(JSON.parse(JSON.stringify(tool.inputSchema)));
  const missing = join(cwd, "missing");
  assert.equal(bind({ cwd: missing, repo: cwd, terms: "terms" }).valid, true);
  assert.equal(bind({ terms: 7 }).valid, false);
  assert.throws(() => modelInputSchema(z.strictObject({ repo: z.string() })), /coordinate collides.*repo/u);

  for (const [name, args, expected] of [
    ["bind", { terms: "terms", forkOf: "kei/source" }, /exactly one of terms or forkOf/u],
    ["ls", { selector: "debt/", repo: cwd }, /repo has no consumer/u],
    ["tell", { selector: "@worker", prompt: "work", wait: true }, /wait.*string|expected string/u],
  ] as const) {
    const result = await client.callTool({ name, arguments: { ...args, cwd: missing } });
    assert.equal(result.isError, true);
    assert.equal(result._meta?.["keiyaku/disposition"], "usage");
    assert.equal(result.structuredContent, undefined);
    assert.match(JSON.stringify(result.content), expected);
  }
  const valid = await client.callTool({ name: "ls", arguments: { cwd: missing, selector: "aku/*/*" } });
  assert.match(JSON.stringify(valid.content), /invocation cwd is not an existing directory/u);
  assert.equal(existsSync(join(cwd, ".keiyaku")), false);
});

test("MCP carries a mixed-availability incomplete Wait and one terminal owner result", async (t) => {
  const cwd = temporaryDirectory(t, "mcp-wait-mixed-");
  const world = await World.at(cwd);
  writeFileSync(join(world, ".keiyaku", "settings.json"), JSON.stringify({ plugins: {} }));
  const running = await bornBody(world, "feed0023", "2026-10-30T00:00:00.000Z");
  t.after(() => running.holder.release());
  const peer = await bornLineageAkuma({ root: world, akumaName: "worker", draw: "feed0024", createdAt: "2026-10-30T00:00:00.000Z" });
  const environment = { HOME: cwd, USERPROFILE: cwd, KEIYAKU_HOME: cwd };
  const { client } = await mcpFixture(t, { cwd, environment, version: "test" });
  const turn = await beginTurn(running.allocated.paths, {
    bodySequence: running.body.sequence,
    startedAt: "2026-10-30T00:00:00.000Z",
  });
  // The peer's frozen Soul stays readable; only its life rows are unavailable,
  // so explicit selection succeeds and the zero-bound observation witnesses both states.
  const peerHeart = new DatabaseSync(peer.paths.heart);
  try {
    peerHeart.exec("DROP TABLE bodies");
  } finally {
    peerHeart.close();
  }
  const mixed = await client.callTool({
    name: "wait",
    arguments: { selectors: [running.allocated.id, peer.id], completion: "all", duration: "0ms" },
  });
  assert.equal(mixed.isError, false, JSON.stringify(mixed));
  const value = modelOutputSchemas.wait.parse(mixed.structuredContent);
  assert.deepEqual(value.members.map(({ state }) => state), ["running", "unavailable"]);
  const unavailable = value.members[1]!;
  assert.ok(unavailable.kind === "akuma" && unavailable.id === peer.id);
  assert.ok("reason" in unavailable && /bodies/u.test(unavailable.reason));
  assert.match(JSON.stringify(mixed.content), /bodies/u);

  await endTurn(running.allocated.paths, {
    turnSequence: turn.sequence,
    completedAt: "2026-10-30T00:00:01.000Z",
    outcome: { kind: "canceled" },
  });
  const finished = await finishBodyIfIdle(running.allocated.paths, {
    sequence: running.body.sequence,
    at: "2026-10-30T00:00:02.000Z",
  });
  assert.equal(finished.kind, "finished");
  running.holder.release();
  const terminal = await client.callTool({
    name: "wait",
    arguments: { selectors: [running.allocated.id], completion: "all", duration: "150ms" },
  });
  assert.equal(terminal.isError, true);
  assert.equal(terminal._meta?.["keiyaku/disposition"], "failed");
  assert.equal(terminal.structuredContent, undefined);
  assert.ok(JSON.stringify(terminal.content).includes(`canceled turn/${turn.sequence}`));
});

test("MCP reports a returned partial Spawn, then carries native Tell and Wait", async (t) => {
  const root = await World.at(temporaryDirectory(t, "mcp-spawn-tell-"));
  const home = temporaryDirectory(t, "mcp-spawn-tell-home-");
  const environment = { HOME: root, USERPROFILE: root, KEIYAKU_HOME: home };
  installHostAcpFixture(root);
  mkdirSync(join(root, ".keiyaku", "akuma"), { recursive: true });
  const authority = join(root, ".keiyaku", "akuma", "alias.json");
  writeFileSync(authority, "malformed Alias authority\n");
  const pidReceiptPath = join(root, "body-pids");
  const restoreReceipt = installAkumaBodyPidReceipt(pidReceiptPath);
  let operationFailed = true;
  try {
    const { client } = await mcpFixture(t, { cwd: root, environment, version: "test" });
    const reply = await client.callTool({ name: "spawn", arguments: { akumaName: "acp-worker", alias: "lane", bare: true } });
    assert.equal(reply.isError, false);
    assert.equal(reply._meta?.["keiyaku/disposition"], "failed");
    const value = modelOutputSchemas.spawn.parse(reply.structuredContent);
    assert.ok(value.kind === "failed");
    assert.equal(value.errors?.length, 1);
    assert.match(value.errors![0]!, /alias failed/u);
    const head = `! born (spawn failed) ${value.akumaId}`;
    assert.equal((reply.content as { text: string }[])[0]?.text.split("\n")[0], head);
    assert.equal((await readSoul(pathsForAkumaId(root, value.akumaId)))?.id, value.akumaId);

    const told = await client.callTool({ name: "tell", arguments: { selector: value.akumaId, prompt: "plain input" } });
    assert.equal(told.isError, false, JSON.stringify(told));
    assert.match(JSON.stringify(told.content), new RegExp(`✓ told ${value.akumaId}`, "u"));
    const waited = await client.callTool({ name: "wait", arguments: { selectors: [value.akumaId], duration: "30s" } });
    assert.equal(waited.isError, false, JSON.stringify(waited));
    const member = modelOutputSchemas.wait.parse(waited.structuredContent).members[0];
    assert.ok(member?.kind === "akuma" && member.state === "done");
    assert.equal(member.id, value.akumaId);
    assert.equal(member.answer, "acp-answer");
    operationFailed = false;
  } finally {
    try {
      await cleanupSpawnCapableFixtureForTest(t, {
        fixturePath: root,
        pidReceiptPath,
        timeoutMs: 30_000,
        operationFailed,
      });
    } finally {
      restoreReceipt();
    }
  }
});

test("MCP conflict handoff describes dirty capture in the shared recovery vocabulary", async (t) => {
  const repository = repositoryWithMain();
  t.after(() => rmSync(repository.path, { recursive: true, force: true }));
  writeFileSync(join(repository.path, "a.txt"), "base\n");
  repository.run(["add", "a.txt"]);
  repository.run(["commit", "--quiet", "-m", "base"]);
  const bound = accepted(await Keis.of(await Repo.at(repository.path)).bind({
    terms: document(), target: "refs/heads/main", gates: ["reviewed"],
  }));
  const worktree = bound.worktreePath!;
  writeFileSync(join(repository.path, "a.txt"), "target\n");
  repository.run(["add", "a.txt"]);
  repository.run(["commit", "--quiet", "-m", "target"]);
  writeFileSync(join(worktree, "a.txt"), "candidate\n");
  repository.run(["-C", worktree, "add", "a.txt"]);
  repository.run(["-C", worktree, "commit", "--quiet", "-m", "candidate"]);
  const environment = { HOME: repository.path, USERPROFILE: repository.path, KEIYAKU_HOME: repository.path };
  const { client } = await mcpFixture(t, { cwd: repository.path, environment, version: "test" });
  const response = await client.callTool({
    name: "deliver", arguments: { cwd: repository.path, repo: repository.path, selector: bound.contractId, materializeConflict: true },
  });
  assert.equal(response._meta?.["keiyaku/disposition"], "incomplete");
  const blocks = response.content as { text: string }[];
  assert.equal(blocks.length, 1);
  assert.ok(blocks[0]!.text.includes("available  deliver with includeDirty"), blocks[0]!.text);
});

test("MCP separates a terminal-negative check from a retryable publication stop", async (t) => {
  const { path: cwd } = repositoryWithMain();
  const { contractId } = accepted(await Keis.of(await Repo.at(cwd)).bind({
    terms: document("exit 7"), target: null, gates: ["reviewed"],
  }));
  const { client } = await mcpFixture(t, { cwd, environment: {}, version: "test" });
  const response = await client.callTool({ name: "verify", arguments: { selector: contractId } });
  assert.equal(response.isError, false);
  assert.equal(response._meta?.["keiyaku/disposition"], "unsatisfied");
  const value = modelOutputSchemas.verify.parse(response.structuredContent);
  assert.equal(value.checks.length, 1);
  const check = value.checks[0]!;
  assert.equal(check.index, 1);
  assert.equal(check.status, "unsatisfied");
  assert.equal(check.admission, "unrecorded");
  assert.match(check.requirement, /^verification:[0-9a-f]{7}$/u);

  const lock = join(cwd, ".git", `${GIT_REF}.lock`);
  writeFileSync(lock, "", { flag: "wx" });
  t.after(() => rmSync(lock, { force: true }));
  const retry = await client.callTool({
    name: "amend",
    arguments: { selector: contractId, edits: [{ old: "exit 7", new: "exit 0" }] },
  });
  assert.equal(retry.isError, true);
  assert.equal(retry._meta?.["keiyaku/disposition"], "retryable");
  assert.equal(retry.structuredContent, undefined);
  assert.match(JSON.stringify(retry.content), /amend retry/u);
});
