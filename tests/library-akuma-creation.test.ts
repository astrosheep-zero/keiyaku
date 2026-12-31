import assert from "node:assert/strict";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { AkumaOwner } from "../src/akuma/akuma-owner.js";
import { loadPreparedArchetype } from "../src/akuma/archetype.js";
import { HeldAkumaLeash, readSoul, readTell } from "../src/akuma/heart/index.js";
import { createProviderAttempt, type DriveInput, type ProviderAdapter } from "../src/akuma/provider.js";
import { claudeProvider } from "../src/akuma/providers/claude/index.js";
import { pathsForAkumaId } from "../src/akuma/identity.js";
import { AkumaHost, Akumas, Keis, KeiyakuError, Repo, Settings, World, isKeiyakuError } from "../src/index.js";
import { spawnNormalResultSchema } from "../src/library/akuma-creation.js";
import { akumasWithLauncher } from "../src/library/akumas.js";
import { classifyVerb } from "../src/library/keiyaku-verbs.js";
import { renderVerb } from "../src/cli/render/verbs.js";
import { readAliases } from "../src/alias/index.js";
import { repositoryAt } from "../src/git/repository.js";
import { parseAkumaAlias } from "../src/identity/selector.js";
import { installHostAcpFixture } from "./support/acp-host-fixture.js";
import { noBodyLaunch } from "./support/akuma-fixtures.js";
import { agentEvents, answering, bornWorld, fixtureAdapter, fixtureHost } from "./support/akuma-tell.js";
import { accepted, document, repositoryWithMain } from "./support/library-verbs.js";
import { deferred, expectBodySettles, temporaryDirectory } from "./support/process.js";
import { assertWireRoundTrip } from "./support/schema-parity.js";
import { isolateUserHome } from "./support/user-home.js";

isolateUserHome();

const AT = "2026-11-11T00:00:00.000Z";
const display = { columns: 100, color: false };

test("malformed explicit callers refuse before public spawn or fork allocates", async (t) => {
  const world = await World.at(temporaryDirectory(t, "keiyaku-caller-refusal-"));
  const api = Akumas.of(world);
  const caller = { kind: "unknown" } as never;
  await assert.rejects(api.spawn({ akumaName: "worker", caller }), /Invalid Akuma caller/u);
  await assert.rejects(api.fork({ akuma: "aku/worker/1234abcd", at: "turn/1", caller }), /Invalid Akuma caller/u);
  assert.equal((await api.list()).rows, undefined);
});

test("prompt-free spawn settles without a Turn and an immediate Tell uses its frozen native recipe", async (t) => {
  const world = await World.at(temporaryDirectory(t, "keiyaku-empty-spawn-"));
  installHostAcpFixture(world);
  const host = AkumaHost.inProcess();
  const api = Akumas.of(world, host);
  try {
    const result = await api.spawn({ akumaName: "acp-worker", cwd: world, bare: true });
    assert.equal(result.kind, "spawned");
    assert.equal(result.tellId, undefined);
    const akuma = api.akuma(result.akumaId);
    assert.equal((await akuma.status()).life, "asleep");
    assert.deepEqual((await akuma.history()).events, []);
    assert.deepEqual((await readSoul(pathsForAkumaId(world, akuma.id)))?.provider.config, {
      argvBefore: [join(world, "host-acp.mjs")], argvAfter: [], systemPromptArg: "--system-prompt",
    });
    const told = await akuma.tell("work now", { wait: true, signal: t.signal });
    assert.ok(told.kind === "told" && told.outcome?.state === "done", JSON.stringify(told));
    assert.equal(told.outcome.answer, "acp-answer");
    assert.equal((await akuma.wait({ signal: t.signal })).reason, "completed");
  } finally {
    await host.close();
  }
});

test("Spawn retains birth on failed first admission and observes only its own first Turn", { timeout: 20_000 }, async (t) => {
  const world = await World.at(temporaryDirectory(t, "keiyaku-initial-tell-"));
  const home = join(world, "home");
  mkdirSync(join(home, "akumas"), { recursive: true });
  writeFileSync(join(home, "akumas", "worker.md"), "---\nprovider: claude\n---\n");
  const echo = ({ signal, launchTells }: DriveInput) => createProviderAttempt(signal, async custody => {
    custody.own({ closed: Promise.resolve(), forceDispose: async () => {} });
    const opening = launchTells[0]!;
    return {
      admission: { fence: opening.id },
      events: agentEvents({ type: "session", coordinate: { sessionId: "echo-session" } }),
      completion: Promise.resolve({ kind: "answered" as const, answer: opening.text, historyId: opening.id }),
    };
  });
  const adapter = { ...fixtureAdapter(echo), resume: echo };
  const { spawn, bodies } = fixtureHost(t, adapter, AT);
  const api = akumasWithLauncher(world, spawn);
  const cwd = temporaryDirectory(t, "keiyaku-vanishing-workdir-");
  const parked = `${cwd}.parked`;
  const original = AkumaOwner.prototype.admitTell;
  const admission = t.mock.method(AkumaOwner.prototype, "admitTell", async function (this: AkumaOwner, ...args: Parameters<typeof original>) {
    renameSync(cwd, parked);
    try {
      return await original.apply(this, args);
    } finally {
      renameSync(parked, cwd);
    }
  });
  const failed = await api.spawn({ akumaName: "worker", home, cwd, prompt: "not admitted", mode: "detach" });
  admission.mock.restore();
  assert.ok(failed.kind === "failed");
  assert.match(failed.errors[0], /tell failed.*frozen execution directory .* no longer exists/u);
  assert.equal(failed.tellId, undefined);
  const child = api.akuma(failed.akumaId);
  assert.equal((await child.status()).life, "asleep");
  assert.deepEqual((await child.history()).events, []);

  let openingId: string | undefined;
  let laterTurn: string | undefined;
  const result = await api.spawn({
    akumaName: "worker", home, cwd: world, prompt: "opening answer", mode: "wait", signal: t.signal,
    observe: {
      admitted: async (tell, id) => {
        openingId = tell.tellId;
        await Promise.all(bodies);
        const later = await api.tell({ akuma: id, prompt: "later answer", wait: true, signal: t.signal });
        assert.ok(later.kind === "told" && later.outcome?.state === "done", JSON.stringify(later));
        assert.equal(later.outcome.answer, "later answer");
        laterTurn = later.outcome.turn;
      },
    },
  });
  assert.equal(result.answerState, "answered", JSON.stringify(result));
  assert.equal(result.answer, "opening answer");
  assert.ok(openingId && laterTurn);
  assert.equal(result.tellId, openingId);
  const tell = await readTell(pathsForAkumaId(world, result.akumaId), openingId);
  assert.ok(tell?.binding);
  assert.notEqual(`turn/${tell.binding.turnSequence}`, laterTurn);
});

async function forkSource(t: TestContext) {
  const { spawn } = fixtureHost(t, answering("parent answer"), AT);
  const { world, akuma } = await bornWorld(temporaryDirectory(t, "keiyaku-fork-"), "a1000031", spawn);
  assert.equal((await akuma.tell("parent input", { wait: true, signal: t.signal })).outcome?.state, "done");
  return { world, parent: akuma.id, spawn };
}

const nativeChild = { session: { sessionId: "forked-session" } };

function mockClaudeFork(t: TestContext, fork: NonNullable<ProviderAdapter["fork"]>) {
  return t.mock.method(claudeProvider as Required<typeof claudeProvider>, "fork", fork);
}

test("Fork escalates canceled retirement after native success without losing the child session", { timeout: 10_000 }, async (t) => {
  const { world, parent } = await forkSource(t);
  const controller = new AbortController();
  const closed = deferred<void>();
  const forced = deferred<void>();
  const nativeResult = deferred<void>();
  t.after(() => closed.resolve());
  mockClaudeFork(t, input => {
    assert.equal(input.signal, controller.signal);
    const attempt = createProviderAttempt(input.signal, async ({ own }) => {
      own({ closed: closed.promise, abort: () => closed.promise, forceDispose: () => { forced.resolve(); return closed.promise; } });
      return nativeChild;
    });
    void attempt.result.then(() => nativeResult.resolve());
    return attempt;
  });
  const reason = new Error("cancel before local birth");
  const result = akumasWithLauncher(world, noBodyLaunch).fork({ akuma: parent, signal: controller.signal });
  await nativeResult.promise;
  controller.abort(reason);
  await expectBodySettles(forced.promise, "Fork did not force stuck retirement", 5_000);
  closed.resolve();
  assert.deepEqual(await result, {
    kind: "failed", session: { kind: "session", ...nativeChild.session }, errors: [reason.message],
  });
});

test("Fork awaits physical closure even when the native result fails", { timeout: 10_000 }, async (t) => {
  const { world, parent } = await forkSource(t);
  const forced = deferred<void>();
  const closed = deferred<void>();
  t.after(() => closed.resolve());
  mockClaudeFork(t, ({ signal }) => createProviderAttempt(signal, async ({ own }) => {
    own({ closed: closed.promise, forceDispose: () => { forced.resolve(); return closed.promise; } });
    throw new Error("native fork failed");
  }));
  const result = akumasWithLauncher(world, noBodyLaunch).fork({ akuma: parent });
  let returned = false;
  void result.then(() => { returned = true; });
  await forced.promise;
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(returned, false, "an establishment error does not prove physical retirement");
  closed.resolve();
  assert.deepEqual(await result, { kind: "failed", errors: ["native fork failed"] });
});

test("Fork retains the admitted first Tell when its wake is canceled", { timeout: 10_000 }, async (t) => {
  const { world, parent, spawn } = await forkSource(t);
  mockClaudeFork(t, ({ signal }) => createProviderAttempt(signal, async () => nativeChild));
  const controller = new AbortController();
  const api = akumasWithLauncher(world, async (launch) => {
    if (launch.seed !== undefined) return spawn(launch);
    controller.abort(new Error("cancel after child Tell admission"));
    return noBodyLaunch(launch);
  });
  const result = await api.fork({ akuma: parent, prompt: "child input", signal: controller.signal });
  assert.ok(result.kind === "failed" && result.childAkumaId && result.tellId, JSON.stringify(result));
  assert.match(result.errors[0], /cancel after child Tell admission/u);
  const paths = pathsForAkumaId(world, result.childAkumaId);
  assert.equal((await readTell(paths, result.tellId))?.body, "child input");
});

test("archetype chains refuse missing bases, malformed names, cycles, and no provider", async (t) => {
  const home = temporaryDirectory(t, "keiyaku-invalid-base-");
  mkdirSync(join(home, "akumas"));
  for (const [name, body] of Object.entries({
    missing: "base: absent", malformed: "base: 'bad/name'", a: "base: b", b: "base: a", noprov: "base: empty", empty: "{}",
  })) {
    writeFileSync(join(home, "akumas", `${name}.md`), `---\n${body}\n---\n`);
  }
  const settings = await Settings.load({ home });
  for (const [name, reason] of [
    ["missing", /missing -> absent/u], ["malformed", /Akuma name/u], ["a", /a -> b -> a/u], ["noprov", /provider must be/u],
  ] as const) {
    await assert.rejects(loadPreparedArchetype({ name, home, settings }), (error: unknown) =>
      isKeiyakuError(error, "akuma-name") && reason.test(error.message),
    );
  }
});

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
  const api = akumasWithLauncher(world, fixtureHost(t, answering("exact text answer"), AT).spawn);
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
    ...input, contract: bound.kei, observe: { observe() { throw new Error("observation unavailable"); } },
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
