import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { AkumaOwner } from "../src/akuma/akuma-owner.js";
import { driveAkumaBody } from "../src/akuma/body.js";
import { BODY_LAUNCH_PROTOCOL_VERSION } from "../src/akuma/body-launch.js";
import { bodyProcessInput, spawnAkumaBody } from "../src/akuma/detached-body.js";
import { akumaExecutionEnvironment } from "../src/akuma/providers/execution-environment.js";
import { readHeart, readTell, readTurn } from "../src/akuma/heart/index.js";
import { createProviderAttempt, type DriveInput } from "../src/akuma/provider.js";
import { Akumas } from "../src/index.js";
import { akumasWithLauncher } from "../src/library/akumas.js";
import { runProcess } from "../src/runtime/proc/run.js";
import { World } from "../src/world.js";
import { allocatedHeart, claudeBodyLaunch, recordTell } from "./support/akuma-fixtures.js";
import { answering, bornWorld, fixtureAdapter } from "./support/akuma-tell.js";
import { appendNodeOptionsImport, deferred, settlementProbe, temporaryDirectory, waitForCondition } from "./support/process.js";
import { isolateUserHome } from "./support/user-home.js";

isolateUserHome();

const AT = "2026-08-08T00:00:00.000Z";

async function wakeFixture(t: TestContext) {
  const root = temporaryDirectory(t, "keiyaku-launch-");
  const { world, allocated, akuma } = await bornWorld(root, "b0000001", spawnAkumaBody);
  return { root, world, akuma, ...allocated, owner: new AkumaOwner(allocated.id, world) };
}

function interceptBody(t: TestContext, root: string, code: string) {
  const prior = process.env.NODE_OPTIONS;
  const preload = join(root, "body-preload.mjs");
  writeFileSync(preload, `if (process.argv.some(arg => /akuma-body\\.[jt]s$/u.test(arg))) {\n${code}\n}\n`);
  process.env.NODE_OPTIONS = appendNodeOptionsImport(pathToFileURL(preload).href, prior ?? "");
  t.after(() => {
    if (prior === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = prior;
  });
}

test("child execution metadata replaces inherited parent attribution", async (t) => {
  const root = temporaryDirectory(t, "keiyaku-launch-execution-");
  const allocated = await allocatedHeart(root, "claude", "b0000002");
  const keys = ["KEIYAKU_ACTOR_ID", "KEIYAKU_ACTOR_WORLD", "KEIYAKU_ACTOR_PROVIDER", "KEIYAKU_ACTOR_MODEL", "KEIYAKU_ACTOR_EFFORT", "KEIYAKU_CALLER_PROVIDER", "KEIYAKU_CALLER_MODEL", "KEIYAKU_CALLER_EFFORT"] as const;
  const prior = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  t.after(() => { for (const key of keys) { if (prior[key] === undefined) delete process.env[key]; else process.env[key] = prior[key]; } });
  for (const key of keys) process.env[key] = "parent";
  const launch = claudeBodyLaunch(allocated, root, {}, { options: { model: "sonnet", effort: "high" } });
  const { env } = await bodyProcessInput(launch);
  assert.equal(env.KEIYAKU_ACTOR_ID, allocated.id);
  assert.equal(env.KEIYAKU_ACTOR_WORLD, root);
  assert.equal(env.KEIYAKU_ACTOR_PROVIDER, "claude");
  assert.equal(env.KEIYAKU_ACTOR_MODEL, "sonnet");
  assert.equal(env.KEIYAKU_ACTOR_EFFORT, "high");
  for (const key of keys.slice(5)) assert.equal(env[key], undefined);
  const child = akumaExecutionEnvironment(env, {}, [], { akumaId: "child", world: root, provider: "pi", model: "new", effort: "low" });
  assert.deepEqual(keys.map((key) => child[key]), ["child", root, "pi", "new", "low", undefined, undefined, undefined]);
  const stripped = akumaExecutionEnvironment(env, {}, [], { akumaId: "child", world: root });
  assert.deepEqual(keys.slice(2).map((key) => stripped[key]), Array(6).fill(undefined));
});

test("the detached entrypoint refuses incompatible launch versions and legacy birth seed fields before birth", async (t) => {
  const root = temporaryDirectory(t, "keiyaku-launch-protocol-");
  const allocated = await allocatedHeart(root, "claude", "b0000003");
  const { argv, cwd, env } = await bodyProcessInput(claudeBodyLaunch(allocated, root));
  const { protocolVersion, ...body } = JSON.parse(Buffer.from(argv.at(-1)!, "base64url").toString("utf8"));
  assert.equal(protocolVersion, BODY_LAUNCH_PROTOCOL_VERSION);
  for (const [invalid, pattern] of [
    [{ ...body, protocolVersion: protocolVersion - 1 }, /protocolVersion/u],
    [{ ...body, seed: { ...body.seed, caller: { kind: "akuma", id: "aku/lead/1", world: root } } }, /caller/u],
  ] as const) {
    const payload = Buffer.from(JSON.stringify(invalid)).toString("base64url");
    const result = await runProcess({ argv: [...argv.slice(0, -1), payload], cwd, env, timeoutMs: 10_000 });
    assert.ok(result.kind === "terminal" && result.code !== 0, JSON.stringify(result));
    assert.match(result.stderr, pattern);
  }
  assert.equal((await readHeart(allocated.paths)).soul, null);
});

test("a public spawn admits its first Turn and queues more input until provider closure", { timeout: 10_000 }, async (t) => {
  const world = await World.at(temporaryDirectory(t, "keiyaku-launch-queue-"));
  mkdirSync(join(world, ".keiyaku", "akumas"), { recursive: true });
  writeFileSync(join(world, ".keiyaku", "akumas", "worker.md"), "---\nprovider: claude\nmodel: sonnet\neffort: high\n---\nWork.\n");
  writeFileSync(join(world, ".keiyaku", "settings.json"), JSON.stringify({ plugins: { square: { enabled: false } } }));
  const answer = deferred<void>();
  const closed = deferred<void>();
  const inputs: string[][] = [];
  const executions: DriveInput["execution"][] = [];
  const bodies: ReturnType<typeof driveAkumaBody>[] = [];
  const drive = (input: DriveInput) => createProviderAttempt(input.signal, async (custody) => {
    const texts = input.launchTells.map(({ text }) => text);
    inputs.push(texts);
    executions.push(input.execution);
    const first = inputs.length === 1;
    if (first) custody.own({ closed: closed.promise, forceDispose: async () => closed.resolve() });
    return {
      admission: { fence: `queue-${inputs.length}` },
      events: {
        async *[Symbol.asyncIterator]() {
          yield { type: "session" as const, coordinate: { sessionId: "queue-session" } };
        },
      },
      completion: (first ? answer.promise : Promise.resolve()).then(() => ({
        kind: "answered" as const, answer: texts.join(" / "),
      })),
    };
  });
  const adapter = { ...fixtureAdapter(drive), resume: drive };
  let paths: Parameters<typeof readHeart>[0] | undefined;
  const api = akumasWithLauncher(world, async (launch) => {
    paths = launch.paths;
    const body = driveAkumaBody(launch, adapter);
    bodies.push(body);
    return {
      completed: body.then(() => ({ diagnostic: "fixture launch completed" })),
      async cancel() {},
      release() {},
    };
  });
  try {
    const spawned = await api.spawn({ akumaName: "worker", prompt: "first", signal: t.signal });
    assert.ok(spawned.kind === "spawned" && spawned.tellId && paths);
    const opening = (await readTell(paths, spawned.tellId))?.deliveries[0];
    assert.ok(opening);
    assert.equal(spawned.turn, `turn/${opening.turnSequence}`);
    const currentPaths = paths;
    const firstDrive = bodies.at(-1);
    assert.ok(firstDrive);
    const launchCount = bodies.length;
    const bodySequence = (await readTurn(paths, opening.turnSequence))?.bodySequence;
    const tellIds: string[] = [];
    for (const prompt of ["second", "third"]) {
      const admitted = await api.tell({ akuma: spawned.akumaId, prompt, signal: t.signal });
      assert.ok(admitted.kind === "told");
      tellIds.push(admitted.tellId);
    }
    answer.resolve();
    await waitForCondition("the first Turn to finish without retiring its provider", async () => (
      (await readTurn(currentPaths, opening.turnSequence))?.end?.outcome.kind === "answered"
    ), { terminalState: settlementProbe(firstDrive, () => "Body settled before provider closure") });
    assert.equal(bodies.length, launchCount, "ordinary queued input does not start a successor");
    assert.deepEqual(inputs, [["first"]]);
    assert.deepEqual((await readHeart(paths)).pending.map(({ id }) => id), tellIds);
    closed.resolve();
    await Promise.all(bodies);

    assert.deepEqual(inputs, [["first"], ["second", "third"]]);
    assert.deepEqual(executions, [
      { akumaId: spawned.akumaId, world, provider: "claude", model: "sonnet", effort: "high" },
      { akumaId: spawned.akumaId, world, provider: "claude", model: "sonnet", effort: "high" },
    ]);
    const settled = await readHeart(paths);
    assert.equal(settled.latestBody?.sequence, bodySequence);
    assert.equal(settled.latestBody?.end, "exited");
    assert.deepEqual(settled.pending, []);
    for (const id of tellIds) {
      const tell = await readTell(currentPaths, id);
      const delivery = tell?.deliveries[0];
      assert.ok(delivery);
      assert.ok(delivery.turnSequence > opening.turnSequence);
      assert.equal((await readTurn(currentPaths, delivery.turnSequence))?.bodySequence, bodySequence);
    }
  } finally {
    answer.resolve();
    closed.resolve();
    await Promise.all(bodies);
  }
});

test("live Tell confirms exact steering, not a binding or terminal receipt", { timeout: 10_000 }, async (t) => {
  const { paths, owner } = await wakeFixture(t);
  const started = deferred<void>();
  const bound = deferred<void>();
  const accept = deferred<void>();
  const answer = deferred<void>();
  const completion = answer.promise.then(() => ({ kind: "answered" as const, answer: "later" }));
  const adapter = fixtureAdapter((input) => createProviderAttempt(input.signal, async (custody) => {
    custody.own({ closed: answer.promise, forceDispose: async () => answer.resolve() });
    return {
      admission: { fence: "opening" },
      completion,
      async tell() {
        bound.resolve();
        await accept.promise;
        return { kind: "accepted", fence: "exact-live" };
      },
      events: {
        async *[Symbol.asyncIterator]() {
          started.resolve();
          await answer.promise;
        },
      },
      receipts: {
        async *[Symbol.asyncIterator]() {
          await answer.promise;
        },
      },
    };
  }));
  await recordTell(paths, { id: "opening", body: "opening", recordedAt: AT });
  const running = driveAkumaBody({ paths }, adapter, { signal: t.signal });
  let submitting: ReturnType<typeof owner.settleTell> | undefined;
  try {
    await Promise.race([started.promise, running.then(() => assert.fail("no live provider"))]);
    const admitted = await owner.admitTell("steer", { tellId: "later", recordedAt: AT, signal: t.signal });
    assert.ok(admitted.kind === "recorded");
    submitting = owner.settleTell(admitted, {
      async spawn() { assert.fail("do not launch into a live Body"); },
    }, { signal: t.signal });
    await Promise.race([bound.promise, submitting.then(() => assert.fail("no live submission"))]);
    const recorded = await readTell(paths, "later");
    assert.ok(recorded?.binding);
    assert.deepEqual(recorded.deliveries, []);
    accept.resolve();
    const receipt = await submitting;
    assert.deepEqual(receipt.wake, { kind: "submitted" });
    assert.equal(receipt.turn, `turn/${recorded.binding.turnSequence}`);
    assert.equal((await readTell(paths, "later"))?.state, "pending");
    assert.equal((await readTurn(paths, recorded.binding.turnSequence))?.end, undefined);
  } finally {
    accept.resolve();
    answer.resolve();
    await Promise.allSettled([running, submitting]);
  }
});

test("a known wake failure survives an independent exact answer", async (t) => {
  const { world, root, id, paths } = await wakeFixture(t);
  interceptBody(t, root, "process.exit(7);");
  const ready = deferred<void>();
  const api = akumasWithLauncher(world, async (launch) => {
    try {
      const child = await spawnAkumaBody(launch);
      assert.equal((await child.completed).diagnostic, "pre-admission exit 7");
      await driveAkumaBody(launch, answering("independent answer"), { now: () => AT });
      return child;
    } finally {
      ready.resolve();
    }
  });
  const result = await api.tell({ akuma: id, prompt: "same input", wait: true, observe: { admitted: () => ready.promise } });
  const tell = await readTell(paths, result.tellId);
  assert.ok(tell?.state === "told" && tell.binding && result.kind === "failed");
  const turn = `turn/${tell.binding.turnSequence}`;
  assert.equal(result.turn, turn);
  assert.deepEqual(result.outcome, { state: "done", turn, at: AT, answer: "independent answer" });
  assert.deepEqual(result.errors, [`wake failed: pre-admission exit 7; log ${paths.log}`]);
});

test("detached wake retains native exit and signal diagnostics without inventing progress", async (t) => {
  const cases = [
    { action: "process.exit(0)", status: "exit 0", failed: false },
    { action: "process.exit(7)", status: "exit 7", failed: true },
    { action: 'process.kill(process.pid, "SIGTERM")', status: "signal SIGTERM", failed: true },
  ];
  for (const { action, status, failed } of cases) {
    await t.test(status, { skip: status === "signal SIGTERM" && process.platform === "win32" }, async (t) => {
      const { root, world, id, paths } = await wakeFixture(t);
      interceptBody(t, root, `
        if (process.cwd() !== ${JSON.stringify(world)} || process.env.KEIYAKU_ACTOR_ID !== ${JSON.stringify(id)}) {
          process.exit(99);
        }
        ${action};
      `);
      writeFileSync(paths.log, "prior log\n");
      const result = await Akumas.of(world).akuma(id).tell("stay pending");
      if (failed) {
        assert.ok(result.kind === "failed");
        assert.deepEqual(result.errors, [`wake failed: pre-admission ${status}; log ${paths.log}`]);
      } else {
        assert.ok(result.kind === "told");
        assert.equal(result.turn, undefined);
      }
      const heart = await readHeart(paths);
      assert.equal(heart.latestBody, null);
      assert.deepEqual(heart.pending.map(({ id }) => id), [result.tellId]);
      assert.equal(heart.pending[0]?.binding, undefined);
      assert.equal(readFileSync(paths.log, "utf8"), `prior log\n[child ${status}]\n`);
    });
  }
});

test("finite Tell releases its wake observer without canceling admitted work", async (t) => {
  const { world, id, paths } = await wakeFixture(t);
  const completed = deferred<{ diagnostic: string }>();
  const acquired = deferred<void>();
  const release = t.mock.fn();
  const cancel = t.mock.fn(async () => {});
  const api = akumasWithLauncher(world, async () => {
    acquired.resolve();
    return { completed: completed.promise, release, cancel };
  });
  try {
    const pending = api.tell({ akuma: id, prompt: "retain this", wait: true, timeoutMs: 500, signal: t.signal });
    await Promise.race([acquired.promise, pending.then(() => assert.fail("wake never reached the launcher"))]);
    const result = await pending;
    assert.ok(result.kind === "told" && result.observation === "deadline");
    assert.equal(release.mock.callCount(), 1);
    assert.equal(cancel.mock.callCount(), 0);
    assert.equal((await readTell(paths, result.tellId))?.state, "pending");
    await driveAkumaBody({ paths }, answering("still works"));
    assert.equal((await readTell(paths, result.tellId))?.state, "told");
  } finally {
    completed.resolve({ diagnostic: "fixture exited" });
  }
});

test("released detached birth still exposes a failed exit-evidence read without an unhandled rejection", {
  skip: process.platform === "win32" && "Windows cannot unlink inherited open log handles",
}, async (t) => {
  const root = temporaryDirectory(t, "keiyaku-launch-log-loss-");
  const module = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  const script = `
    import assert from "node:assert/strict";
    import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    import { World } from ${module("../src/world.js")};
    import { publishAkuma } from ${module("../src/akuma/publication.js")};
    import { spawnAkumaBody } from ${module("../src/akuma/detached-body.js")};
    import { readSoul } from ${module("../src/akuma/heart/index.js")};
    import { claudeBodyLaunch } from ${module("./support/akuma-fixtures.js")};
    import { installAkumaBodyEmptyPublicationBarrier, waitForFixtureFile, waitForProcessExit }
      from ${module("./support/process.js")};
    const world = await World.at(${JSON.stringify(root)});
    writeFileSync(join(world, ".keiyaku", "settings.json"), JSON.stringify({ plugins: { square: { enabled: false } } }));
    const barrier = join(world, "barrier");
    const ready = join(barrier, "ready");
    mkdirSync(barrier);
    installAkumaBodyEmptyPublicationBarrier(barrier);
    let launch;
    const { child, failureStage } = await publishAkuma({ worldPath: world, akumaName: "claude", launch: async (allocated) => {
      launch = await spawnAkumaBody(claudeBodyLaunch(allocated, world));
      await waitForFixtureFile(ready);
      return launch;
    } });
    assert.equal(failureStage, undefined);
    assert.equal((await readSoul(child.paths)).id, child.id);
    const { pid } = JSON.parse(readFileSync(ready, "utf8"));
    try {
      unlinkSync(child.paths.log);
    } finally {
      writeFileSync(join(barrier, "release"), "release");
      await waitForProcessExit(pid, 15_000);
    }
    // Do not attach a consumer until the native child and its exit observer have time to finish.
    await new Promise(resolve => setTimeout(resolve, 100));
    await assert.rejects(launch.completed, /pre-admission exit 0: run-log evidence unavailable/u);
  `;
  const result = await runProcess({
    argv: [process.execPath, ...(import.meta.url.endsWith(".ts") ? ["--import", "tsx"] : []),
      "--unhandled-rejections=strict", "--input-type=module", "-e", script],
    cwd: process.cwd(),
    timeoutMs: 30_000,
  });
  assert.ok(result.kind === "terminal", JSON.stringify(result));
  assert.equal(result.code, 0, result.stderr);
});

test("failed birth spawn diagnoses both missing coordinates and retains ENOENT", async (t) => {
  const root = temporaryDirectory(t, "keiyaku-birth-spawn-");
  const allocated = await allocatedHeart(root, "claude", "ca5e0001");
  const cwd = join(root, "missing-cwd");
  const executable = join(root, "missing-runtime", "keiyaku-body");
  const liveExecPath = process.execPath;
  Object.defineProperty(process, "execPath", { value: executable, configurable: true });
  try {
    await assert.rejects(spawnAkumaBody(claudeBodyLaunch(allocated, cwd)), (error: NodeJS.ErrnoException) => {
      assert.equal(error.code, "ENOENT");
      assert.match(error.message, /^Body birth for /u);
      assert.ok(error.message.includes(`frozen execution directory ${cwd} no longer exists`));
      assert.ok(error.message.includes(`waking process executable ${executable} no longer exists`));
      assert.equal((error.cause as NodeJS.ErrnoException | undefined)?.code, "ENOENT");
      return true;
    });
  } finally {
    Object.defineProperty(process, "execPath", { value: liveExecPath, configurable: true });
  }
});
