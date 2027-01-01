import assert from "node:assert/strict";
import { syncBuiltinESMExports } from "node:module";
import test, { type TestContext } from "node:test";
import timers from "node:timers";
import type { BodyLaunchEnd, LiveBodyLaunch } from "../src/akuma/body-launch.js";
import { driveAkumaBody } from "../src/akuma/body.js";
import { HeldAkumaLeash, readSeal, readSoul, type Soul } from "../src/akuma/heart/index.js";
import { akumaId, type AllocatedAkuma } from "../src/akuma/identity.js";
import { publishAkuma } from "../src/akuma/publication.js";
import { KeiyakuError } from "../src/errors.js";
import { World } from "../src/world.js";
import { deferred, temporaryDirectory } from "./support/process.js";
import { isolateUserHome } from "./support/user-home.js";

isolateUserHome();

function soul(child: AllocatedAkuma, cwd: string): Soul {
  return {
    id: child.id, akumaName: child.akumaName,
    provider: { name: "codex-app-server", kind: "codex-app-server" },
    options: {}, cwd, origin: { kind: "direct" }, createdAt: "2026-08-26T00:00:00.000Z",
  };
}

function live(
  completed: Promise<BodyLaunchEnd>,
  cancel: LiveBodyLaunch["cancel"] = async () => {},
  release: LiveBodyLaunch["release"] = () => {},
): LiveBodyLaunch {
  return { completed, cancel, release };
}

function assertUnborn(error: unknown, child: AllocatedAkuma, verdict: "sealed" | "unresolved"): asserts error is KeiyakuError {
  assert.ok(error instanceof KeiyakuError);
  assert.ok(error.message.includes(child.id) && error.message.includes(child.paths.directory));
  assert.match(error.message, new RegExp(`^Akuma birth ${verdict}: allocated `, "u"));
}

async function bornPublication(t: TestContext, name: string, launch: (
  allocated: AllocatedAkuma, controller: AbortController, completion: ReturnType<typeof deferred<BodyLaunchEnd>>, worldPath: string,
) => Promise<LiveBodyLaunch>) {
  const worldPath = await World.at(temporaryDirectory(t, `keiyaku-publication-${name}-`));
  const controller = new AbortController();
  const completion = deferred<BodyLaunchEnd>();
  t.after(() => completion.resolve({ diagnostic: "fixture Body retired" }));
  let canceled = 0, released = 0;
  const { child, failureStage } = await publishAkuma({
    worldPath, akumaName: "worker", signal: AbortSignal.any([controller.signal, t.signal]),
    launch: async allocated => {
      const owned = await launch(allocated, controller, completion, worldPath);
      return { ...owned, cancel: async () => { canceled += 1; await owned.cancel(); }, release: () => { released += 1; owned.release(); } };
    },
  });
  assert.equal(failureStage, undefined);
  assert.equal((await readSoul(child.paths))?.id, child.id);
  return { child, canceled, released };
}

async function rejectedUnborn(t: TestContext, name: string, launch: (
  allocated: AllocatedAkuma, controller: AbortController, worldPath: string,
) => Promise<LiveBodyLaunch>) {
  const worldPath = await World.at(temporaryDirectory(t, `keiyaku-publication-${name}-`));
  const controller = new AbortController();
  let child!: AllocatedAkuma;
  const error = await publishAkuma({
    worldPath, akumaName: "worker", signal: controller.signal,
    launch: allocated => { child = allocated; return launch(allocated, controller, worldPath); },
  }).then(() => null, (error: unknown) => error);
  assert.ok(error instanceof Error, "publication should reject");
  return { error, child, worldPath };
}

test("publication observes a delayed Soul without a timer tick or launch exit", { timeout: 5_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fallback = deferred<void>();
  const setTimeout = timers.setTimeout;
  const probe = t.mock.method(timers, "setTimeout", (...args: Parameters<typeof setTimeout>) => {
    const timer = setTimeout(...args);
    fallback.resolve();
    return timer;
  });
  syncBuiltinESMExports();
  try {
    const born = await bornPublication(t, "watch-soul", async (child, _controller, completion, worldPath) => {
      const leash = await HeldAkumaLeash.try(child.paths);
      assert.ok(leash);
      t.after(() => leash.release());
      void fallback.promise.then(async () => {
        assert.equal(await leash.birth(child.paths, soul(child, worldPath)), "born");
      }).catch(completion.reject);
      return live(completion.promise);
    });
    assert.equal(born.canceled, 0);
    assert.equal(born.released, 1);
  } finally {
    probe.mock.restore();
    t.mock.timers.reset();
    syncBuiltinESMExports();
  }
});

test("observation cancellation releases a born launch and confirms a Soul committed during cancellation", { timeout: 5_000 }, async (t) => {
  const immediate = await bornPublication(t, "born", async (allocated, controller, completion, worldPath) => {
    const leash = (await HeldAkumaLeash.try(allocated.paths))!;
    t.after(() => leash.release());
    await leash.birth(allocated.paths, soul(allocated, worldPath));
    controller.abort(new Error("stop observing"));
    return live(completion.promise);
  });
  assert.equal(immediate.canceled, 0);
  assert.equal(immediate.released, 1);
  const committed = await bornPublication(t, "racing-soul", async (allocated, controller, completion, worldPath) => {
    const leash = (await HeldAkumaLeash.try(allocated.paths))!;
    t.after(() => leash.release());
    controller.abort(new Error("stop observing"));
    return live(completion.promise, async () => {
      await leash.birth(allocated.paths, soul(allocated, worldPath));
      completion.resolve({ diagnostic: "launch ended during cancellation" });
    });
  });
  assert.equal(committed.canceled, 1);
  assert.equal(committed.released, 1);
});

test("unborn cancellation seals under the free leash and retains the original cause", async (t) => {
  const reason = new Error("stop before birth");
  const { promise: completed, reject: failExit } = deferred<BodyLaunchEnd>();
  let cancellations = 0, releases = 0;
  const { error, child, worldPath } = await rejectedUnborn(t, "sealed", async (allocated, controller) => {
    const leash = (await HeldAkumaLeash.try(allocated.paths))!;
    t.after(() => leash.release());
    controller.abort(reason);
    return live(completed, async () => {
      cancellations += 1;
      leash.release();
      failExit(new Error("exit observation failed"));
      throw new Error("cleanup failed");
    }, () => { releases += 1; throw new Error("release failed"); });
  });
  assertUnborn(error, child, "sealed");
  assert.equal(error.category, "aborted");
  assert.equal(error.cause, reason);
  assert.match(error.message, /stop before birth/u);
  assert.equal(cancellations, 1);
  assert.equal(releases, 1);
  assert.equal((await readSeal(child.paths))?.evidence, reason.message);
  const leash = (await HeldAkumaLeash.try(child.paths))!;
  try {
    assert.equal(await leash.birth(child.paths, soul(child, worldPath)), "sealed");
  } finally {
    leash.release();
  }
  assert.equal(await readSoul(child.paths), null);
});

test("pending owned cancellation is bounded and a held leash leaves unborn custody unresolved", { timeout: 5_000 }, async (t) => {
  const reason = new Error("stop with held custody");
  let held!: HeldAkumaLeash;
  let cancellations = 0, releases = 0;
  const { error, child, worldPath } = await rejectedUnborn(t, "unresolved", async (allocated, controller) => {
    held = (await HeldAkumaLeash.try(allocated.paths))!;
    t.after(() => held.release());
    controller.abort(reason);
    return live(deferred<BodyLaunchEnd>().promise, () => { cancellations += 1; return deferred<void>().promise; }, () => { releases += 1; });
  });
  assertUnborn(error, child, "unresolved");
  assert.equal(error.cause, reason);
  assert.equal(cancellations, 1);
  assert.equal(releases, 1);
  held.release();
  assert.equal(await readSeal(child.paths), null);
  assert.equal(await readSoul(child.paths), null);
  const later = (await HeldAkumaLeash.try(child.paths))!;
  try {
    assert.equal(await later.sealIfUnborn(child.paths, { evidence: "later judgment", at: soul(child, worldPath).createdAt }), "sealed");
  } finally {
    later.release();
  }
});

test("publication observes a real prebirth Body Seal without replacing it", async (t) => {
  const { error, child } = await rejectedUnborn(t, "body-failed", async allocated => {
    const completion = driveAkumaBody({ paths: allocated.paths }, undefined);
    return live(completion.then(() => ({ diagnostic: "fixture Body finished" })), async () => { await completion; });
  });
  assertUnborn(error, child, "sealed");
  assert.match(error.message, /Akuma wake has no born soul/u);
  assert.equal((await readSeal(child.paths))?.evidence, "Akuma wake has no born soul");
});

test("a readable Soul for a different identity is corruption, never adopted or sealed", async (t) => {
  const other = akumaId({ akumaName: "other", suffix: "feed1234" });
  const { error, child } = await rejectedUnborn(t, "wrong-soul", async (allocated, _controller, worldPath) => {
    const leash = (await HeldAkumaLeash.try(allocated.paths))!;
    try {
      await leash.birth(allocated.paths, { ...soul(allocated, worldPath), id: other, akumaName: "other" });
    } finally {
      leash.release();
    }
    return live(Promise.resolve({ diagnostic: "launch exited" }));
  });
  assertUnborn(error, child, "unresolved");
  assert.equal(error.category, "authority-corruption");
  assert.ok(error.message.includes(other));
  assert.equal((await readSoul(child.paths))?.id, other);
  assert.equal(await readSeal(child.paths), null);
});
