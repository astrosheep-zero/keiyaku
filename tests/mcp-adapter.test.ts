import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ErrorCode, McpError, ProgressNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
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
  return client;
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
  const client = await mcpFixture(t, { cwd, environment, version: "test" });
  const { tools } = await client.listTools();
  assert.ok(tools.some(({ name }) => name === "debt_add"), "dotted names are exposed as MCP tools");
  assert.ok(tools.every(({ name }) => !["nuke", "settings", "debt_doctor", "debt_addDocument"].includes(name)));
  assert.match(client.getInstructions() ?? "", /MCP wait is synchronous\/blocking.*"0ms".*keiyaku wait --duration/u);
  await assert.rejects(client.callTool({ name: "no-such-tool", arguments: {} }),
    (error: unknown) => error instanceof McpError && error.code === ErrorCode.InvalidParams);
  assert.equal(existsSync(join(cwd, ".keiyaku")), false);

  const added = await client.callTool({ name: "debt_add", arguments: { title: "Fix the roof" } });
  assert.equal(added.isError, false);
  assert.equal(modelOutputSchemas["debt.add"].parse(added.structuredContent).kind, "accepted");
  const selection = { selector: "debt/" };
  const listed = await client.callTool({ name: "ls", arguments: { ...selection, repo: join(cwd, "missing-repo") } });
  assert.equal(listed.structuredContent, undefined);
  assert.equal(tools.find(({ name }) => name === "ls")?.outputSchema, undefined);
  const value = await Keiyaku.for({ cwd, environment, home: cwd }).ls(selection);
  const text = renderVerb("ls", selection, { kind: "returned", value }, { columns: DEFAULT_CLI_COLUMNS, color: false });
  assert.deepEqual(listed.content, [{ type: "text", text }]);

  const refused = await client.callTool({ name: "spawn", arguments: { akumaName: "missing", repo: join(cwd, "missing-repo") } });
  assert.equal(refused.isError, true);
  assert.equal(refused._meta?.["keiyaku/disposition"], "refused");
  assert.equal(refused.structuredContent, undefined);
  assert.match(JSON.stringify(refused.content), /available  ls names/u);
});

test("MCP uses authored flat fields while native admission decides coordinate applicability", async (t) => {
  const cwd = temporaryDirectory(t, "mcp-pre-io-");
  const client = await mcpFixture(t, { cwd, environment: {}, version: "test" });
  const { tools } = await client.listTools();
  const tool = tools.find(({ name }) => name === "bind");
  assert.ok(tool);
  assert.equal(tool.inputSchema.type, "object");
  assert.equal(tool.inputSchema.anyOf, undefined);
  const bind = new AjvJsonSchemaValidator().getValidator(JSON.parse(JSON.stringify(tool.inputSchema)));
  for (const name of ["amend", "debt_update"]) {
    const tool = tools.find((tool) => tool.name === name);
    assert.ok(tool);
    const validate = new AjvJsonSchemaValidator().getValidator(JSON.parse(JSON.stringify(tool.inputSchema)));
    const input = name === "amend" ? { reason: "Update terms" } : { debt: "debt/demo" };
    if (name === "amend") assert.equal(validate({ target: null }).valid, false);
    assert.equal(validate({ ...input, edits: [{ oldText: "before", newText: "" }] }).valid, true);
    assert.equal(validate({ ...input, edits: [{ old: "before", new: "after" }] }).valid, false);
  }
  const missing = join(cwd, "missing");
  assert.equal(bind({ cwd: missing, repo: cwd, terms: "terms" }).valid, true);
  assert.equal(bind({ terms: 7 }).valid, false);
  assert.throws(() => modelInputSchema(z.strictObject({ repo: z.string() })), /coordinate collides.*repo/u);
  const wait = new AjvJsonSchemaValidator().getValidator(JSON.parse(JSON.stringify(tools.find(({ name }) => name === "wait")?.inputSchema)));
  assert.equal(wait({ selectors: ["@worker"], cwd: missing, repo: cwd }).valid, true);
  assert.equal(wait({ selectors: ["@worker"], repo: 7 }).valid, false);

  for (const [name, args, expected] of [
    ["bind", { terms: "terms", forkOf: "kei/source" }, /exactly one of terms or forkOf/u],
    ["amend", { target: null }, /reason:.*expected string/u],
    ["amend", { reason: " \t", target: null }, /amend reason must be nonblank/u],
    ["amend", { reason: "Just checking" }, /at least one of edits, target, gates, or after/u],
    ["abandon", { note: "legacy" }, /Unrecognized key.*note/u],
    ["abandon", { reason: " \t" }, /reason:.*Must not be blank/u],
    ["wait", { selectors: ["@worker"], repo: " " }, /repo: must be a nonblank path string/u],
    ["wait", { selectors: ["@worker"], repo: 7 }, /repo: .*expected string/u],
    ["reconcile", { selector: "@worker", repo: cwd, retryHooks: true }, /only valid for Contract/u],
    ["tell", { selector: "@worker", prompt: "work", wait: true }, /wait.*string|expected string/u],
  ] as const) {
    const result = await client.callTool({ name, arguments: { ...args, cwd: missing } });
    assert.equal(result.isError, true);
    assert.equal(result._meta?.["keiyaku/disposition"], "usage");
    assert.equal(result.structuredContent, undefined);
    assert.match(JSON.stringify(result.content), expected);
  }
  const valid = await client.callTool({ name: "ls", arguments: { cwd: missing, selector: "aku/" } });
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
  const client = await mcpFixture(t, { cwd, environment: {}, version: "test" });
  const turn = await beginTurn(running.allocated.paths, {
    bodySequence: running.body.sequence,
    startedAt: "2026-10-30T00:00:00.000Z",
  });
  // The peer's frozen Soul stays readable; only its life rows are unavailable,
  // so explicit selection succeeds and the zero-bound observation witnesses both states.
  {
    using peerHeart = new DatabaseSync(peer.paths.heart);
    peerHeart.exec("DROP TABLE bodies");
  }
  const mixed = await client.callTool({
    name: "wait",
    arguments: { selectors: [running.allocated.id, peer.id], completion: "all", duration: "0ms", repo: join(cwd, "missing-repo") },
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
  await finishBodyIfIdle(running.allocated.paths, { sequence: running.body.sequence, at: "2026-10-30T00:00:02.000Z" });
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
    const client = await mcpFixture(t, { cwd: root, environment, version: "test" });
    const reply = await client.callTool({ name: "spawn", arguments: { akumaName: "acp-worker", alias: "lane", bare: true } });
    assert.equal(reply.isError, false);
    assert.equal(reply._meta?.["keiyaku/disposition"], "failed");
    const value = modelOutputSchemas.spawn.parse(reply.structuredContent);
    assert.ok(value.kind === "failed");
    assert.match(value.errors?.join("\n") ?? "", /alias failed/u);
    const head = `! born (spawn failed) ${value.akumaId}`;
    assert.equal((reply.content as { text: string }[])[0]?.text.split("\n")[0], head);
    assert.equal((await readSoul(pathsForAkumaId(root, value.akumaId)))?.id, value.akumaId);

    const told = await client.callTool({ name: "tell", arguments: { selector: value.akumaId, prompt: "plain input" } });
    assert.equal(told.isError, false, JSON.stringify(told));
    assert.ok(JSON.stringify(told.content).includes(`\u2713 told ${value.akumaId}`));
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

test("MCP forwards opt-in Contract progress without coupling transport to the result", async (t) => {
  const { path: cwd } = repositoryWithMain();
  const { contractId } = accepted(await Keis.of(await Repo.at(cwd)).bind({
    terms: document("exit 0"), target: null, gates: ["reviewed"],
  }));
  const client = await mcpFixture(t, { cwd, environment: {}, version: "test" });
  const send = InMemoryTransport.prototype.send;
  const notifications: z.output<typeof ProgressNotificationSchema>["params"][] = [];
  let loseProgress = false;
  t.mock.method(InMemoryTransport.prototype, "send", async function (this: InMemoryTransport, ...args: Parameters<typeof send>) {
    if ("method" in args[0] && args[0].method === "notifications/progress") {
      notifications.push(ProgressNotificationSchema.parse(args[0]).params);
      if (loseProgress) throw new Error("progress channel unavailable");
    }
    await send.apply(this, args);
  });

  const args = { selector: contractId };
  const quiet = await client.callTool({ name: "verify", arguments: args });
  assert.equal(quiet.isError, false, JSON.stringify(quiet));
  assert.equal(notifications.length, 0);

  for (const [name, expected] of [["verify", /check 1\/1: declaration.*started/u], ["deliver", /deliver admitted/u]] as const) {
    const seen: number[] = [];
    const reply = await client.callTool({ name, arguments: args }, undefined, {
      onprogress: ({ progress }) => { seen.push(progress); },
    });
    assert.equal(reply.isError, false, JSON.stringify(reply));
    assert.match(notifications.map(({ message }) => message).join("\n"), expected);
    assert.deepEqual(seen, notifications.map((_, index) => index + 1));
    notifications.length = 0;
  }

  loseProgress = true;
  const review = await client.callTool({
    name: "review", arguments: { ...args, verdict: "satisfied", summary: "Reviewed" },
    _meta: { progressToken: "review-progress" },
  });
  assert.equal(review.isError, false, JSON.stringify(review));
  assert.equal(review._meta?.["keiyaku/disposition"], "accepted");
  assert.equal(notifications[0]?.progressToken, "review-progress");
});

test("MCP conflict handoff describes dirty capture in the shared recovery vocabulary", async (t) => {
  const repository = repositoryWithMain({ files: { "a.txt": "base\n" } });
  const { path: cwd } = repository;
  const { contractId, worktreePath } = accepted(await Keis.of(await Repo.at(cwd)).bind({ terms: document(), gates: ["reviewed"] }));
  assert.ok(worktreePath);
  for (const [path, content] of [[cwd, "target"], [worktreePath, "candidate"]] as const) {
    writeFileSync(join(path, "a.txt"), `${content}\n`);
    repository.run(["-C", path, "commit", "--quiet", "-am", content]);
  }
  const client = await mcpFixture(t, { cwd, environment: {}, version: "test" });
  const response = await client.callTool({
    name: "deliver", arguments: { selector: contractId, materializeConflict: true },
  });
  assert.equal(response._meta?.["keiyaku/disposition"], "incomplete");
  assert.equal(response.structuredContent, undefined);
  assert.match(JSON.stringify(response.content), /available  deliver with includeDirty/u);
});

test("MCP separates a terminal-negative check from a retryable publication stop", async (t) => {
  const { path: cwd } = repositoryWithMain();
  const { contractId } = accepted(await Keis.of(await Repo.at(cwd)).bind({
    terms: document("exit 7"), target: null, gates: ["reviewed"],
  }));
  const client = await mcpFixture(t, { cwd, environment: {}, version: "test" });
  const response = await client.callTool({ name: "verify", arguments: { selector: contractId } });
  assert.equal(response.isError, false);
  assert.equal(response._meta?.["keiyaku/disposition"], "unsatisfied");
  const [check] = modelOutputSchemas.verify.parse(response.structuredContent).checks;
  assert.equal(check?.status, "unsatisfied");
  assert.equal(check.admission, "unrecorded");

  const lock = join(cwd, ".git", `${GIT_REF}.lock`);
  writeFileSync(lock, "", { flag: "wx" });
  t.after(() => rmSync(lock, { force: true }));
  const retry = await client.callTool({
    name: "amend",
    arguments: { selector: contractId, reason: "Repair the failing check", edits: [{ oldText: "exit 7", newText: "exit 0" }] },
  });
  assert.equal(retry.isError, true);
  assert.equal(retry._meta?.["keiyaku/disposition"], "retryable");
  assert.equal(retry.structuredContent, undefined);
  assert.match(JSON.stringify(retry.content), /amend retry/u);
});
