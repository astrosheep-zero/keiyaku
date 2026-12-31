import assert from "node:assert/strict";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { AkumaOwner } from "../src/akuma/akuma-owner.js";
import { loadPreparedArchetype } from "../src/akuma/archetype.js";
import type { BodyLauncher } from "../src/akuma/body-launch.js";
import { readSoul, readTell } from "../src/akuma/heart/index.js";
import { createProviderAttempt, type DriveInput, type ProviderAdapter } from "../src/akuma/provider.js";
import { claudeProvider } from "../src/akuma/providers/claude/index.js";
import { pathsForAkumaId } from "../src/akuma/identity.js";
import { AkumaHost, Akumas, Settings, World, isKeiyakuError } from "../src/index.js";
import { akumasWithLauncher } from "../src/library/akumas.js";
import { installHostAcpFixture } from "./support/acp-host-fixture.js";
import { noBodyLaunch } from "./support/akuma-fixtures.js";
import { answering, bornWorld, fixtureLauncher, settleFixtureBodies } from "./support/akuma-tell.js";
import { deferred, expectBodySettles, temporaryDirectory } from "./support/process.js";
import { isolateUserHome } from "./support/user-home.js";

isolateUserHome();

const AT = "2026-11-11T00:00:00.000Z";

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
  const bodies: Promise<unknown>[] = [];
  t.after(() => settleFixtureBodies(bodies));
  const echo = ({ signal, launchTells }: DriveInput) => createProviderAttempt(signal, async custody => {
    custody.own({ closed: Promise.resolve(), forceDispose: async () => {} });
    const opening = launchTells[0]!;
    return {
      admission: { fence: opening.id },
      events: {
        async *[Symbol.asyncIterator]() {
          yield { type: "session" as const, coordinate: { sessionId: "echo-session" } };
        },
      },
      completion: Promise.resolve({ kind: "answered" as const, answer: opening.text, historyId: opening.id }),
    };
  });
  const adapter: ProviderAdapter = {
    admitOptions: options => ({ kind: "admitted", options }),
    start: echo,
    resume: echo,
  };
  const api = akumasWithLauncher(world, launch =>
    fixtureLauncher(bodies, new Map([[launch.paths.directory, { adapter, now: AT }]]))(launch),
  );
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
    akumaName: "worker",
    home,
    cwd: world,
    prompt: "opening answer",
    mode: "wait",
    signal: t.signal,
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
  const root = temporaryDirectory(t, "keiyaku-fork-");
  const bodies: Promise<unknown>[] = [];
  const adapter = answering("parent answer");
  const spawn: BodyLauncher = launch =>
    fixtureLauncher(bodies, new Map([[launch.paths.directory, { adapter, now: AT }]]))(launch);
  t.after(() => settleFixtureBodies(bodies));
  const { world, akuma } = await bornWorld(root, "a1000031", spawn);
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
  mockClaudeFork(t, (input) => {
    assert.equal(input.signal, controller.signal);
    const attempt = createProviderAttempt(input.signal, async ({ own }) => {
      own({
        closed: closed.promise,
        abort: () => closed.promise,
        forceDispose: () => { forced.resolve(); return closed.promise; },
      });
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
    if (launch.seed !== undefined) return await spawn(launch);
    controller.abort(new Error("cancel after child Tell admission"));
    return await noBodyLaunch(launch);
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
    missing: "base: absent",
    malformed: "base: 'bad/name'",
    a: "base: b",
    b: "base: a",
    noprov: "base: empty",
    empty: "{}",
  })) {
    writeFileSync(join(home, "akumas", `${name}.md`), `---\n${body}\n---\n`);
  }
  const settings = await Settings.load({ home });
  for (const [name, reason] of [
    ["missing", /missing -> absent/u],
    ["malformed", /Akuma name/u],
    ["a", /a -> b -> a/u],
    ["noprov", /provider must be/u],
  ] as const) {
    await assert.rejects(loadPreparedArchetype({ name, home, settings }), (error: unknown) =>
      isKeiyakuError(error, "akuma-name") && reason.test(error.message),
    );
  }
});
