import assert from "node:assert/strict";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { AkumaOwner } from "../src/akuma/akuma-owner.js";
import { executeTellAkuma } from "../src/akuma/akuma-selection-execution.js";
import { driveAkumaBody } from "../src/akuma/body.js";
import { BODY_LAUNCH_PROTOCOL_VERSION } from "../src/akuma/body-launch.js";
import { bodyProcessInput, spawnAkumaBody } from "../src/akuma/detached-body.js";
import { akumaExecutionEnvironment } from "../src/akuma/providers/execution-environment.js";
import { readHeart, readTell, readTurn } from "../src/akuma/heart/index.js";
import { Akumas } from "../src/index.js";
import { runProcess } from "../src/runtime/proc/run.js";
import { detachedExitEvidence, readRunLogTail } from "../src/runtime/proc/process-exit.js";
import { allocatedHeart, claudeBodyLaunch, noBodyLaunch, recordTell } from "./support/akuma-fixtures.js";
import { agentEvents, bornWorld, controlledAttempt } from "./support/akuma-tell.js";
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

test("live Tell exposes its Turn on delivery and folds receipts only after matching submission", { timeout: 10_000 }, async (t) => {
  const { paths, owner, world, id } = await wakeFixture(t);
  const gates = ["delivery-first", "receipt-first"].map(tellId => ({
    tellId, bound: deferred<void>(), submit: deferred<void>(), receipt: deferred<void>(), produced: deferred<void>(),
  }));
  const attempt = controlledAttempt({
    events: agentEvents({ type: "session", coordinate: { sessionId: "live" } }),
    session: {
      async tell({ id }) {
        const gate = gates.find(({ tellId }) => tellId === id);
        assert.ok(gate);
        gate.bound.resolve();
        await gate.submit.promise;
        return { kind: "accepted", fence: id };
      },
      receipts: {
        async *[Symbol.asyncIterator]() {
          for (const gate of gates) {
            await gate.receipt.promise;
            gate.produced.resolve();
            yield { evidence: "fence", fence: gate.tellId, kind: "accepted" };
          }
        },
      },
    },
  });
  await recordTell(paths, { id: "opening", body: "opening", recordedAt: AT });
  const running = driveAkumaBody({ paths }, attempt.adapter, { signal: t.signal });
  const retired = settlementProbe(running, () => "Body retired while steering");
  const submissions: Array<ReturnType<typeof owner.settleTell>> = [];
  try {
    await waitForCondition("opening Tell delivery", async () => (await readTell(paths, "opening"))?.state === "told", {
      terminalState: retired,
    });
    for (const { tellId, bound, submit, receipt, produced } of gates) {
      const admitted = await owner.admitTell(tellId, { tellId, recordedAt: AT, signal: t.signal });
      assert.ok(admitted.kind === "recorded");
      const submitting = owner.settleTell(admitted, {
        async spawn() { assert.fail("do not launch into a live Body"); },
      }, { signal: t.signal });
      submissions.push(submitting);
      await Promise.race([bound.promise, submitting.then(() => assert.fail("no live submission"))]);
      if (tellId === "receipt-first") {
        receipt.resolve();
        await produced.promise;
      }
      const recorded = await readTell(paths, tellId);
      assert.ok(recorded?.binding);
      assert.deepEqual(recorded.deliveries, []);
      assert.equal(recorded.state, "pending");
      const replay = () => executeTellAkuma({
        path: world, id, spawn: noBodyLaunch, body: tellId, tellId, recordedAt: AT, wait: true, timeoutMs: 0,
      });
      const pending = await replay();
      assert.ok(pending.kind === "told");
      assert.equal(pending.observation, "deadline");
      assert.equal(pending.turn, undefined);

      submit.resolve();
      const submitted = await submitting;
      const { turnSequence } = recorded.binding;
      const turn = `turn/${turnSequence}`;
      assert.deepEqual(submitted.wake, { kind: "submitted" });
      assert.equal(submitted.turn, turn);
      assert.equal((await replay()).turn, turn);
      assert.equal((await readTurn(paths, turnSequence))?.end, undefined);
      if (tellId === "delivery-first") {
        assert.equal((await readTell(paths, tellId))?.state, "pending");
        receipt.resolve();
      }
      await waitForCondition("exact live receipt", async () => (await readTell(paths, tellId))?.state === "told", {
        terminalState: retired,
      });
      assert.equal((await readTell(paths, tellId))?.deliveries[0]?.route, "live");
    }
  } finally {
    for (const { submit, receipt } of gates) {
      submit.resolve();
      receipt.resolve();
    }
    attempt.completion.resolve({ kind: "answered", answer: "later" });
    attempt.retired.resolve();
    await Promise.allSettled([running, ...submissions]);
  }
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

test("failed detached wake includes a bounded, sanitized launch-window tail", async (t) => {
  for (const prior of ["earlier launch secret\n", "earlier launch secret\n" + "x".repeat(5000) + "\n"]) {
    await t.test(`prior bytes ${prior.length}`, async (t) => {
      const { root, world, id, paths } = await wakeFixture(t);
      writeFileSync(paths.log, prior);
      const output = (prior.length > 4096 ? "discarded partial ".repeat(300) + "\n" : "")
        + Array.from({ length: 12 }, (_, i) => `line ${i}`).join("\n")
        + "\n[child exit 2]\n\u001b7\u001b8\u001bc\u001b(B\u001b[31mcause\u001b[0m\r!\n";
      interceptBody(t, root, `
        process.stderr.write(${JSON.stringify(output)});
        process.exit(1);
      `);
      const result = await Akumas.of(world).akuma(id).tell("stay pending");
      assert.equal(result.kind, "failed");
      if (result.kind !== "failed") return;
      const diagnostic = result.errors.join("\n");
      assert.ok(diagnostic.includes(`pre-admission exit 1; log ${paths.log}\n`));
      assert.match(diagnostic, /  line 4\n/u);
      assert.match(diagnostic, /  \[child exit 2\]\n/u);
      assert.match(diagnostic, /  cause!/u);
      assert.ok(!diagnostic.includes("line 3\n"));
      assert.ok(!diagnostic.includes("earlier launch secret"));
      assert.ok(!diagnostic.includes("discarded partial"));
      assert.ok(!diagnostic.includes("[child exit 1]"));
      assert.ok(!diagnostic.includes("\u001b"));
      assert.match(diagnostic, /  cause!$/u);
    });
  }
});

test("exit evidence preserves output appended after its window snapshot", async (t) => {
  const log = join(temporaryDirectory(t, "keiyaku-log-window-"), "stdio.log");
  writeFileSync(log, "prior\nlaunch output\n");
  const probe = await open(log, "r");
  const prototype = Object.getPrototypeOf(probe) as FileHandle;
  await probe.close();
  const stat = prototype.stat;
  let injected = false;
  const interception = t.mock.method(prototype, "stat", async function (this: FileHandle) {
    const snapshot = await stat.call(this);
    if (!injected) {
      injected = true;
      appendFileSync(log, "later launch output\n[child exit 2]\n");
    }
    return snapshot;
  });
  let exit;
  try {
    exit = await detachedExitEvidence(log, Buffer.byteLength("prior\n"), 1, null);
  } finally {
    interception.mock.restore();
  }
  assert.ok(injected);
  assert.equal(exit.log.to, Buffer.byteLength("prior\nlaunch output\n"));
  assert.equal(readFileSync(log, "utf8"), "prior\nlaunch output\nlater launch output\n[child exit 2]\n[child exit 1]\n");
  assert.equal(await readRunLogTail(exit.log), "launch output");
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
      await waitForFixtureFile(ready, 15_000);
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
    timeoutMs: 45_000,
  });
  assert.ok(result.kind === "terminal", JSON.stringify(result));
  assert.equal(result.code, 0, result.stderr);
});

test("failed birth spawn diagnoses missing coordinates independently and retains ENOENT", async (t) => {
  const root = temporaryDirectory(t, "keiyaku-birth-spawn-");
  const allocated = await allocatedHeart(root, "claude", "ca5e0001");
  const missingCwd = join(root, "missing-cwd");
  const missingExecutable = join(root, "missing-runtime", "keiyaku-body");
  const liveExecPath = process.execPath;
  try {
    for (const [cwd, executable] of [
      [missingCwd, liveExecPath], [root, missingExecutable], [missingCwd, missingExecutable],
    ] as const) {
      Object.defineProperty(process, "execPath", { value: executable, configurable: true });
      await assert.rejects(spawnAkumaBody(claudeBodyLaunch(allocated, cwd)), (error: NodeJS.ErrnoException) => {
        assert.equal(error.code, "ENOENT");
        assert.match(error.message, /^Body birth for /u);
        assert.equal(error.message.includes(`frozen execution directory ${cwd} no longer exists`), cwd === missingCwd);
        assert.equal(error.message.includes(`waking process executable ${executable} no longer exists`), executable === missingExecutable);
        assert.equal((error.cause as NodeJS.ErrnoException | undefined)?.code, "ENOENT");
        return true;
      });
    }
  } finally {
    Object.defineProperty(process, "execPath", { value: liveExecPath, configurable: true });
  }
});
