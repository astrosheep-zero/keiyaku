import { authorityCorruptionError } from "../src/core/facts/errors.js";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Keis, Repo, World, Keiyaku } from "../src/index.js";
import { spawnNormalResultSchema } from "../src/library/akuma-creation.js";
import { akumasWithLauncher } from "../src/library/akumas.js";
import { AkumaOwner } from "../src/akuma/akuma-owner.js";
import { pendingTellReceipt } from "../src/akuma/call-initial-tell.js";
import { claudeProvider } from "../src/akuma/providers/claude/index.js";
import { createProviderAttempt } from "../src/akuma/provider.js";
import { HeldAkumaLeash, beginTurn, endTurn, finishBodyIfIdle, readSoul, readTell } from "../src/akuma/heart/index.js";
import { parseAkumaId, pathsForAkumaId } from "../src/akuma/identity.js";
import { executeKillAkuma } from "../src/akuma/akuma-selection-execution.js";
import { akumaKillError } from "../src/akuma/akuma-errors.js";
import { readAliases } from "../src/alias/index.js";
import { parseAkumaAlias } from "../src/identity/selector.js";
import { repositoryAt } from "../src/git/repository.js";
import { classifyVerb, type VerbInput, type VerbOutput } from "../src/library/keiyaku-verbs.js";
import { renderVerb } from "../src/cli/render/verbs.js";
import { createKeiyakuMcpServer } from "../src/mcp/adapter.js";
import { KeiyakuError } from "../src/index.js";
import { answering, bornWorld, fixtureLauncher, settleFixtureBodies } from "./support/akuma-tell.js";
import { accepted, document, repositoryWithMain } from "./support/library-verbs.js";
import { temporaryDirectory } from "./support/process.js";
import { assertWireRoundTrip } from "./support/schema-parity.js";
import { isolateUserHome } from "./support/user-home.js";

isolateUserHome();

const context = { columns: 100, color: false };

async function mcpCall(t: TestContext, cwd: string, name: "tell", input: VerbInput<"tell">, value: VerbOutput<"tell">) {
  const adapter = createKeiyakuMcpServer({ cwd, environment: { HOME: cwd, USERPROFILE: cwd }, version: "test" });
  const client = new Client({ name: "test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([adapter.server.connect(serverTransport), client.connect(clientTransport)]);
  const run = t.mock.method(Keiyaku.prototype, "run", async () => value);
  try { return await client.callTool({ name, arguments: input }); }
  finally { run.mock.restore(); await client.close(); await adapter.close(); }
}

test("creation keeps birth, Tell and ordered association/observation failures", async (t) => {
  const repository = repositoryWithMain();
  t.after(() => rmSync(repository.path, { recursive: true, force: true }));
  const world = await World.at(repository.path);
  const repo = await Repo.at(world);
  const bound = accepted(await Keis.of(repo).bind({ terms: document(), target: null, gates: [] }));
  const home = temporaryDirectory(t, "call-outcome-home-");
  mkdirSync(join(home, "akumas"));
  writeFileSync(join(home, "akumas", "worker.md"), "---\nprovider: claude\n---\nWork.\n");
  writeFileSync(join(world, ".keiyaku", "settings.json"), JSON.stringify({ plugins: {} }));
  const bodies: Promise<unknown>[] = [];
  t.after(() => settleFixtureBodies(bodies));
  const api = akumasWithLauncher(world, (launch) => fixtureLauncher(bodies,
    new Map([[launch.paths.directory, { adapter: answering("exact text answer"), now: "2026-11-11T00:00:00.000Z" }]]))(launch));
  const alias = parseAkumaAlias("@unchanged");
  const parent = await api.spawn({ akumaName: "worker", home, cwd: world, prompt: "source", mode: "wait", contract: bound.kei, alias });
  assert.equal(parent.kind, "spawned");
  assert.equal(parent.contract, bound.contractId);
  assert.equal(parent.alias, alias);
  assertWireRoundTrip(spawnNormalResultSchema, parent);
  const git = await repositoryAt(world);
  writeFileSync(join(git.commonDirectory, "refs", "heads", "keiyaku-state.lock"), "fixture publication stop\n");
  const input = { akumaName: "worker", prompt: "answer" };
  const result = await api.spawn({ akumaName: "worker", home, cwd: world, prompt: input.prompt, mode: "wait", contract: bound.kei, alias });
  assert.ok(result.kind === "failed", "Dispatch must stop the operation");
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /dispatch failed \(publication-failed\)/u);
  assert.equal(result.answerState, "answered");
  assert.equal(result.answer, "exact text answer");
  assert.equal(typeof result.completedAt, "string");
  assert.equal((await readSoul(pathsForAkumaId(world, result.akumaId)))?.id, result.akumaId);
  assert.ok(result.tellId);
  assert.equal((await readTell(pathsForAkumaId(world, result.akumaId), result.tellId))?.body, "answer");
  assert.deepEqual(await readAliases(world), [{ alias, akumaId: parent.akumaId }]);
  assertWireRoundTrip(spawnNormalResultSchema, result);
  const completion = { kind: "returned" as const, value: result };
  assert.equal(classifyVerb("spawn", completion), "failed");
  const text = renderVerb("spawn", input, completion, context);
  assert.equal(text.split("\n")[0], `! born (spawn failed) ${result.akumaId}`);
  assert.ok(!text.includes(`input ${result.tellId}`), text);
  assert.ok(text.includes("exact text answer"), text);

  const stopped = await api.spawn({ akumaName: "worker", home, cwd: world, prompt: "again", mode: "wait", contract: bound.kei,
    observe: { observe() { throw new Error("observation unavailable"); } } });
  assert.ok(stopped.kind === "failed", "expected independent stops");
  assert.equal(stopped.errors.length, 2);
  assert.match(stopped.errors[0], /dispatch failed/u);
  assert.match(stopped.errors[1]!, /observation failed/u);
  assertWireRoundTrip(spawnNormalResultSchema, stopped);

  const originalFork = claudeProvider.fork;
  Reflect.set(claudeProvider, "fork", () => createProviderAttempt(undefined, async () => ({ session: { sessionId: "forked-session" } })));
  t.after(() => Reflect.set(claudeProvider, "fork", originalFork));
  const latest = await api.history({ akuma: parent.akumaId, last: true });
  assert.ok(latest.kind === "akuma-answer");
  const child = await api.fork({ akuma: parent.akumaId, at: latest.turn, repo });
  assert.ok(child.kind === "failed", "fork association must stop after birth");
  assert.match(child.errors[0], /dispatch failed \(publication-failed\)/u);
  assert.ok(child.childAkumaId);
  assert.equal((await readSoul(pathsForAkumaId(world, child.childAkumaId)))?.id, child.childAkumaId);
  assert.equal(classifyVerb("fork", { kind: "returned", value: child }), "failed");

  const forkFailure = new Error("launcher failed after fork Soul");
  let forkedChild: typeof child.childAkumaId | undefined;
  const failedFork = akumasWithLauncher(world, async ({ paths, seed, birthSession }) => {
    assert.ok(seed && birthSession);
    const leash = await HeldAkumaLeash.try(paths);
    assert.ok(leash);
    try {
      await leash.birth(paths, { ...seed, createdAt: "2026-11-11T00:00:00.000Z" }, birthSession);
      forkedChild = seed.id;
    } finally {
      leash.release();
    }
    throw forkFailure;
  });
  await assert.rejects(failedFork.fork({ akuma: parent.akumaId, at: latest.turn }), (error: unknown) => {
    assert.ok(error instanceof KeiyakuError);
    assert.equal(error.cause, forkFailure);
    assert.ok(forkedChild && error.message.includes(forkedChild));
    return true;
  });
  assert.ok(forkedChild);
  assert.equal((await readSoul(pathsForAkumaId(world, forkedChild)))?.id, forkedChild);
  Reflect.set(claudeProvider, "fork", originalFork);

});

test("plural kill preserves every failing member and every witnessed stop", async (t) => {
  const world = await World.at(temporaryDirectory(t, "plural-kill-failures-"));
  const first = parseAkumaId("aku/worker/11111111").id;
  const second = parseAkumaId("aku/worker/22222222").id;
  const third = parseAkumaId("aku/worker/33333333").id;
  const ids = [first, second, third];
  const firstFailure = new Error("first failure");
  const thirdFailure = new Error("third failure");
  t.mock.method(AkumaOwner.prototype, "kill", async function(this: AkumaOwner) {
    if (this.id === first) throw akumaKillError(firstFailure, [{ id: first, outcome: "stop-admitted" }]);
    if (this.id === third) throw thirdFailure;
    return "killed";
  });
  await assert.rejects(executeKillAkuma({ path: world, ids }), (error: unknown) => {
    assert.ok(error instanceof KeiyakuError);
    assert.ok(error.cause instanceof AggregateError);
    assert.deepEqual(error.cause.errors, [firstFailure, thirdFailure]);
    assert.deepEqual(error.kill, [{ id: first, outcome: "stop-admitted" }, { id: second, outcome: "killed" }]);
    assert.ok(error.message.includes(`${first}: first failure`) && error.message.includes(`${third}: third failure`));
    return true;
  });
});

test("observed Tell returns its own Turn answer, not an earlier retained answer", async (t) => {
  const root = temporaryDirectory(t, "exact-tell-receipt-");
  const fixture = await bornWorld(root, "feeda111");
  const { id, paths } = fixture.allocated;
  const at = "2026-11-11T00:00:00.000Z";
  const holder = (await HeldAkumaLeash.try(paths))!;
  try {
    const body = await holder.recordBody(paths, { leashTakenAt: at });
    const turn = await beginTurn(paths, { bodySequence: body.sequence, startedAt: at, call: "earlier work" });
    await endTurn(paths, {
      turnSequence: turn.sequence, completedAt: at,
      outcome: { kind: "answered", answer: '{"answer":"earlier"}', session: { sessionId: "earlier" } },
    });
    assert.equal((await finishBodyIfIdle(paths, { sequence: body.sequence, at })).kind, "finished");
  } finally {
    holder.release();
  }
  const bodies: Promise<unknown>[] = [];
  t.after(() => settleFixtureBodies(bodies));
  const launcher = fixtureLauncher(bodies, new Map([[paths.directory, { adapter: answering('{"answer":"own"}'), now: at }]]));
  const result = await akumasWithLauncher(fixture.world, launcher).tell({ akuma: id, prompt: "own work", wait: true });
  assert.ok(result.kind === "told" && result.outcome?.state === "done");
  assert.equal(result.outcome.answer, '{"answer":"own"}');
  const tell = await readTell(paths, result.tellId);
  assert.equal(tell?.body, "own work");
  assert.equal(tell.state, "told");
});

test("observed Tell retains its exact answer alongside a historical wake failure", async (t) => {
  const root = temporaryDirectory(t, "call-answer-evidence-");
  const fixture = await bornWorld(root, "feeda110");
  const bodies: Promise<unknown>[] = [];
  const launcher = fixtureLauncher(bodies, new Map([[fixture.allocated.paths.directory,
    { adapter: answering('{"ok":true}'), now: "2026-11-11T00:00:00.000Z" }]]));
  t.after(() => settleFixtureBodies(bodies));
  const api = akumasWithLauncher(fixture.world, launcher);
  const original = await api.tell({ akuma: fixture.allocated.id, prompt: "answer", wait: true });

  assert.ok(original.kind === "told" && original.outcome?.state === "done");
  const fact = await readTell(fixture.allocated.paths, original.tellId);
  assert.ok(fact);
  const receipt = pendingTellReceipt(fact);
  const logPath = fixture.allocated.paths.log;
  const nativeFailure = Object.freeze(new TypeError("unexpected wake rejection"));
  t.mock.method(AkumaOwner.prototype, "admitTell", async () => ({ kind: "recorded", tell: fact }));
  const rejected = t.mock.method(AkumaOwner.prototype, "settleTell", async () => { throw nativeFailure; });
  await assert.rejects(api.tell({ akuma: fixture.allocated.id, prompt: "answer" }), (error: unknown) => {
    assert.ok(error instanceof KeiyakuError);
    assert.equal(error.cause, nativeFailure);
    assert.equal(error.tell?.tellId, original.tellId);
    return true;
  });
  rejected.mock.restore();
  t.mock.method(AkumaOwner.prototype, "settleTell", async () => ({
    ...receipt, wake: { kind: "failed", diagnostic: "historical wake failed", logPath },
  }));
  const input = { selector: fixture.allocated.id, prompt: "answer" };
  const told = await api.tell({ akuma: fixture.allocated.id, prompt: "answer", wait: true });
  assert.ok(told.kind === "failed", "Tell must keep its wake stop");
  assert.deepEqual(told.errors, [`wake failed: historical wake failed; log ${logPath}`]);
  assert.deepEqual(told.outcome, { turn: original.turn, at: original.outcome.at, state: "done", answer: '{"ok":true}' });
  assert.equal(classifyVerb("tell", { kind: "returned", value: told }), "failed");
  const toldText = renderVerb("tell", input, { kind: "returned", value: told }, context);
  for (const evidence of [fixture.allocated.id, '{"ok":true}', "historical wake failed", logPath])
    assert.ok(toldText.includes(evidence), toldText);
  assert.ok(!toldText.includes(`input ${original.tellId}`), toldText);
  const unavailable = new Error("could not observe retained delivery");
  await assert.rejects(api.tell({ akuma: fixture.allocated.id, prompt: "answer", wait: true,
    observe: { observe() { throw unavailable; } },
  }), (error: unknown) => {
    assert.ok(error instanceof KeiyakuError && error.cause === unavailable);
    const stopped = error.tell;
    assert.ok(stopped && stopped.kind === "failed");
    assert.equal(stopped.tellId, original.tellId);
    assert.deepEqual(stopped.outcome, told.outcome);
    assert.deepEqual(stopped.errors, [...told.errors, `observation failed: ${unavailable.message}`]);
    return true;
  });
  const response = await mcpCall(t, root, "tell", input, told);
  assert.equal(response.isError, true);
  assert.equal(response.structuredContent, undefined);
  assert.deepEqual(response.content, [{ type: "text", text: `failed\n${toldText}` }]);
});

test("shared frozen Tell failures keep native cause and each invocation's admission", async (t) => {
  const root = temporaryDirectory(t, "shared-tell-failure-");
  const reasons = [
    Object.freeze(authorityCorruptionError("shared native authority failure")),
    Object.freeze(new KeiyakuError("invalid-input", "shared caller reason", { cause: new TypeError("native caller cause") })),
  ];
  let reason: KeiyakuError = reasons[0]!;
  let controller = new AbortController();
  const { akuma, allocated } = await bornWorld(root, "feeda111", async () => {
    controller.abort(reason);
    throw reason;
  });
  for (reason of reasons) {
    const errors: KeiyakuError[] = [];
    for (const body of ["first", "second"]) {
      controller = new AbortController();
      await assert.rejects(akuma.tell(body, { signal: controller.signal }), (error: unknown) => {
        assert.ok(error instanceof KeiyakuError);
        errors.push(error);
        return true;
      });
    }
    assert.notEqual(errors[0], errors[1]);
    assert.notEqual(errors[0]!.tell?.tellId, errors[1]!.tell?.tellId);
    for (const [index, failure] of errors.entries()) {
      assert.equal(failure.cause, reason);
      assert.equal(failure.category, reason.category);
      assert.equal(failure.tell?.akumaId, akuma.id);
      assert.ok(failure.tell?.tellId);
      assert.equal((await readTell(allocated.paths, failure.tell.tellId))?.body, ["first", "second"][index]);
    }
  }
});

test("contract-associated spawn defaults cwd to the appointed worktree and fork accepts alias and prompt", async (t) => {
  const repository = repositoryWithMain();
  t.after(() => rmSync(repository.path, { recursive: true, force: true }));
  const world = await World.at(repository.path);
  const repo = await Repo.at(world);
  const bound = accepted(await Keis.of(repo).bind({ terms: document(), target: null, gates: [] }));
  assert.ok(bound.worktreePath);
  const home = temporaryDirectory(t, "spawn-worktree-home-");
  mkdirSync(join(home, "akumas"));
  writeFileSync(join(home, "akumas", "worker.md"), "---\nprovider: claude\n---\nWork.\n");
  writeFileSync(join(world, ".keiyaku", "settings.json"), JSON.stringify({ plugins: {} }));
  const bodies: Promise<unknown>[] = [];
  t.after(() => settleFixtureBodies(bodies));
  const api = akumasWithLauncher(world, (launch) =>
    fixtureLauncher(
      bodies,
      new Map([[launch.paths.directory, { adapter: answering("done"), now: "2026-11-11T00:00:00.000Z" }]]),
    )(launch),
  );

  const spawned = await api.spawn({
    akumaName: "worker",
    home,
    prompt: "work in tree",
    mode: "wait",
    contract: bound.kei,
  });
  assert.equal(spawned.kind, "spawned");
  assert.equal(spawned.cwd, bound.worktreePath);

  await assert.rejects(
    () => api.spawn({ akumaName: "worker", home, contract: Keis.of(repo).kei("kei/missing" as never) }),
    /no appointed worktree/u,
  );

  const originalFork = claudeProvider.fork;
  Reflect.set(claudeProvider, "fork", () =>
    createProviderAttempt(undefined, async () => ({ session: { sessionId: "forked-session" } })),
  );
  t.after(() => Reflect.set(claudeProvider, "fork", originalFork));
  const latest = await api.history({ akuma: spawned.akumaId, last: true });
  assert.ok(latest.kind === "akuma-answer");
  const forked = await api.fork({
    akuma: spawned.akumaId,
    alias: "@branch",
    prompt: "branch follow-up",
    repo,
  });
  assert.equal(forked.kind, "forked", JSON.stringify(forked));
  assert.equal(forked.alias, "@branch");
  assert.ok(forked.tellId);
  assert.deepEqual(await readAliases(world), [{ alias: parseAkumaAlias("@branch"), akumaId: forked.childAkumaId }]);
  assert.equal((await readTell(pathsForAkumaId(world, forked.childAkumaId), forked.tellId))?.body, "branch follow-up");
  assert.deepEqual((await readSoul(pathsForAkumaId(world, forked.childAkumaId)))?.origin, {
    kind: "fork",
    parent: spawned.akumaId,
    at: latest.turn,
  });
});
