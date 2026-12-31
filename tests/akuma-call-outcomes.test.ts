import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { AkumaOwner } from "../src/akuma/akuma-owner.js";
import { akumaKillError } from "../src/akuma/akuma-errors.js";
import type { BodyLauncher } from "../src/akuma/body-launch.js";
import { pendingTellReceipt } from "../src/akuma/call-initial-tell.js";
import { HeldAkumaLeash, beginTurn, endTurn, finishBodyIfIdle, readSoul, readTell } from "../src/akuma/heart/index.js";
import { pathsForAkumaId } from "../src/akuma/identity.js";
import { createProviderAttempt } from "../src/akuma/provider.js";
import { claudeProvider } from "../src/akuma/providers/claude/index.js";
import { readAliases } from "../src/alias/index.js";
import { renderVerb } from "../src/cli/render/verbs.js";
import { repositoryAt } from "../src/git/repository.js";
import { parseAkumaAlias } from "../src/identity/selector.js";
import { Keis, KeiyakuError, Repo, World } from "../src/index.js";
import { spawnNormalResultSchema } from "../src/library/akuma-creation.js";
import { akumasWithLauncher } from "../src/library/akumas.js";
import { classifyVerb } from "../src/library/keiyaku-verbs.js";
import { bornLineageAkuma } from "./support/akuma-fixtures.js";
import { answering, bornWorld, fixtureLauncher, settleFixtureBodies } from "./support/akuma-tell.js";
import { accepted, document, repositoryWithMain } from "./support/library-verbs.js";
import { temporaryDirectory } from "./support/process.js";
import { assertWireRoundTrip } from "./support/schema-parity.js";
import { isolateUserHome } from "./support/user-home.js";

isolateUserHome();

const AT = "2026-11-11T00:00:00.000Z";
const display = { columns: 100, color: false };

function launchAnswers(t: TestContext, answer: string): BodyLauncher {
  const bodies: Promise<unknown>[] = [];
  t.after(() => settleFixtureBodies(bodies));
  const adapter = answering(answer);
  return launch =>
    fixtureLauncher(bodies, new Map([[launch.paths.directory, { adapter, now: AT }]]))(launch);
}

test("creation preserves birth and first input across ordered association and observation failures", { timeout: 90_000 }, async (t) => {
  const repository = repositoryWithMain();
  const world = await World.at(repository.path);
  const repo = await Repo.at(world);
  const keis = Keis.of(repo);
  const bound = accepted(await keis.bind({ terms: document(), target: null, gates: [] }));
  assert.ok(bound.worktreePath);
  const home = temporaryDirectory(t, "call-outcome-home-");
  t.after(() => rmSync(repository.path, { recursive: true, force: true }));
  mkdirSync(join(home, "akumas"));
  writeFileSync(join(home, "akumas", "worker.md"), "---\nprovider: claude\n---\n");
  const api = akumasWithLauncher(world, launchAnswers(t, "exact text answer"));
  const input = { akumaName: "worker", prompt: "opening", home, mode: "wait" as const };
  await assert.rejects(api.spawn({ ...input, contract: keis.kei("kei/missing" as never) }), /no appointed worktree/u);
  const alias = parseAkumaAlias("@unchanged");
  const parent = await api.spawn({ ...input, contract: bound.kei, alias });
  assert.equal(parent.kind, "spawned");
  assert.equal(parent.cwd, bound.worktreePath);
  assert.equal(parent.contract, bound.contractId);
  assertWireRoundTrip(spawnNormalResultSchema, parent);

  t.mock.method(claudeProvider as Required<typeof claudeProvider>, "fork", () =>
    createProviderAttempt(undefined, async () => ({ session: { sessionId: "forked-session" } })),
  );
  const forked = await api.fork({ akuma: parent.akumaId, alias: "@branch", prompt: "branch follow-up", repo });
  assert.ok(forked.kind === "forked" && forked.tellId);
  assert.equal(forked.alias, "@branch");
  assert.equal((await readTell(pathsForAkumaId(world, forked.childAkumaId), forked.tellId))?.body, "branch follow-up");

  const git = await repositoryAt(world);
  writeFileSync(join(git.commonDirectory, "refs", "heads", "keiyaku-state.lock"), "fixture publication stop\n");
  const result = await api.spawn({ ...input, contract: bound.kei, alias });
  assert.ok(result.kind === "failed" && result.tellId);
  assert.match(result.errors[0], /dispatch failed \(publication-failed\)/u);
  assert.equal(result.answerState, "answered");
  assert.equal(result.answer, "exact text answer");
  const paths = pathsForAkumaId(world, result.akumaId);
  assert.equal((await readSoul(paths))?.id, result.akumaId);
  assert.equal((await readTell(paths, result.tellId))?.body, input.prompt);
  assert.equal((await readAliases(world)).find(binding => binding.alias === alias)?.akumaId, parent.akumaId);
  assertWireRoundTrip(spawnNormalResultSchema, result);
  const completed = { kind: "returned" as const, value: result };
  assert.equal(classifyVerb("spawn", completed), "failed");
  assert.match(renderVerb("spawn", input, completed, display), /born \(spawn failed\).*\n[\s\S]*exact text answer/u);

  const stopped = await api.spawn({
    ...input,
    contract: bound.kei,
    observe: { observe() { throw new Error("observation unavailable"); } },
  });
  assert.ok(stopped.kind === "failed");
  const [dispatchError, observationError] = stopped.errors;
  assert.equal(stopped.errors.length, 2);
  assert.match(dispatchError, /dispatch failed/u);
  assert.match(observationError!, /observation failed/u);
  const child = await api.fork({ akuma: parent.akumaId, repo });
  assert.ok(child.kind === "failed" && child.childAkumaId);
  assert.match(child.errors[0], /dispatch failed \(publication-failed\)/u);
  assert.equal((await readSoul(pathsForAkumaId(world, child.childAkumaId)))?.id, child.childAkumaId);

  const failure = new Error("launcher failed after fork Soul");
  let childId: string | undefined;
  const launchFails = akumasWithLauncher(world, async ({ paths, seed, birthSession }) => {
    assert.ok(seed && birthSession);
    const leash = await HeldAkumaLeash.try(paths);
    assert.ok(leash);
    try {
      await leash.birth(paths, { ...seed, createdAt: AT }, birthSession);
      childId = seed.id;
    } finally {
      leash.release();
    }
    throw failure;
  });
  await assert.rejects(launchFails.fork({ akuma: parent.akumaId }), (error: unknown) => {
    assert.ok(error instanceof KeiyakuError && childId);
    assert.equal(error.cause, failure);
    assert.ok(error.message.includes(childId));
    return true;
  });
});

test("plural Kill preserves unreadable members and every witnessed stop", async (t) => {
  const world = await World.at(temporaryDirectory(t, "plural-kill-failures-"));
  const births = await Promise.all(["11111111", "22222222", "33333333"].map(draw =>
    bornLineageAkuma({ root: world, akumaName: "worker", draw, createdAt: AT }),
  ));
  const [first, healthy, third] = births;
  assert.ok(first && healthy && third);
  const firstFailure = new Error("stop admitted but not confirmed");
  // Damage the third Heart only once the glob has frozen its readable members.
  const kill = AkumaOwner.prototype.kill;
  t.mock.method(AkumaOwner.prototype, "kill", function (this: AkumaOwner, ...args: Parameters<typeof kill>) {
    if (this.id === first.id) throw akumaKillError(firstFailure, [{ id: first.id, outcome: "stop-admitted" }]);
    if (this.id === third.id) writeFileSync(third.paths.heart, "not a database\n");
    return kill.apply(this, args);
  });
  const api = akumasWithLauncher(world, async () => assert.fail("Kill must not launch"));
  await assert.rejects(api.kill({ akuma: "aku/worker/*" }), (error: unknown) => {
    assert.ok(error instanceof KeiyakuError && error.cause instanceof AggregateError);
    assert.equal(error.cause.errors.length, 2);
    assert.ok(error.cause.errors.includes(firstFailure));
    assert.deepEqual(error.kill, [{ id: first.id, outcome: "stop-admitted" }, { id: healthy.id, outcome: "already-stopped" }]);
    assert.ok(error.message.includes(first.id) && error.message.includes(third.id));
    return true;
  });
});

test("Tell keeps its exact answer alongside wake and observation failures", async (t) => {
  const root = temporaryDirectory(t, "call-answer-evidence-");
  const { world, allocated: { id, paths } } = await bornWorld(root, "feeda110");
  const leash = await HeldAkumaLeash.try(paths);
  assert.ok(leash);
  let prior: number;
  try {
    const body = await leash.recordBody(paths, { leashTakenAt: AT });
    const turn = await beginTurn(paths, { bodySequence: body.sequence, startedAt: AT, call: "earlier" });
    prior = turn.sequence;
    await endTurn(paths, {
      turnSequence: prior,
      completedAt: AT,
      outcome: { kind: "answered", answer: "earlier", session: { sessionId: "earlier" } },
    });
    await finishBodyIfIdle(paths, { sequence: body.sequence, at: AT });
  } finally {
    leash.release();
  }
  const api = akumasWithLauncher(world, launchAnswers(t, "own answer"));
  const input = { akuma: id, prompt: "answer", wait: true } as const;
  const original = await api.tell(input);
  assert.ok(original.kind === "told" && original.outcome?.state === "done");
  assert.equal(original.outcome.answer, "own answer");
  assert.notEqual(original.outcome.turn, `turn/${prior}`);
  const fact = await readTell(paths, original.tellId);
  assert.ok(fact);
  t.mock.method(AkumaOwner.prototype, "admitTell", async () => ({ kind: "recorded", tell: fact }));
  const wake = { kind: "failed", diagnostic: "historical wake failed", logPath: paths.log } as const;
  t.mock.method(AkumaOwner.prototype, "settleTell", async () => ({ ...pendingTellReceipt(fact), wake }));
  const told = await api.tell(input);
  assert.ok(told.kind === "failed");
  assert.deepEqual(told.outcome, original.outcome);
  assert.deepEqual(told.errors, [`wake failed: historical wake failed; log ${paths.log}`]);
  assert.equal(classifyVerb("tell", { kind: "returned", value: told }), "failed");
  const failure = new Error("could not observe retained delivery");
  await assert.rejects(api.tell({ ...input, observe: { observe() { throw failure; } } }), (error: unknown) => {
    assert.ok(error instanceof KeiyakuError && error.tell?.kind === "failed");
    assert.equal(error.cause, failure);
    assert.equal(error.tell.tellId, original.tellId);
    assert.deepEqual(error.tell.outcome, original.outcome);
    assert.deepEqual(error.tell.errors, [...told.errors, `observation failed: ${failure.message}`]);
    return true;
  });
});

test("a shared frozen native failure does not share Tell admission receipts", async (t) => {
  const root = temporaryDirectory(t, "shared-tell-failure-");
  const reason = Object.freeze(new KeiyakuError("invalid-input", "shared caller reason", { cause: new TypeError("native cause") }));
  let controller = new AbortController();
  const { akuma, allocated } = await bornWorld(root, "feeda111", async () => {
    controller.abort(reason);
    throw reason;
  });
  const errors: KeiyakuError[] = [];
  for (const body of ["first", "second"]) {
    controller = new AbortController();
    await assert.rejects(akuma.tell(body, { signal: controller.signal }), (error: unknown) => {
      assert.ok(error instanceof KeiyakuError && error.tell);
      assert.equal(error.category, reason.category);
      assert.equal(error.cause, reason);
      errors.push(error);
      return true;
    });
    assert.equal((await readTell(allocated.paths, errors.at(-1)!.tell!.tellId))?.body, body);
  }
  assert.notEqual(errors[0], errors[1]);
  assert.notEqual(errors[0]!.tell?.tellId, errors[1]!.tell?.tellId);
});
