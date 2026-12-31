import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { LineRpcProcess } from "../src/runtime/proc/line-rpc.js";
import { spawnStdioProcess } from "../src/runtime/proc/stdio.js";
import { runProcess, spawnDetachedProcess } from "../src/runtime/proc/run.js";
import {
  cleanupSpawnCapableFixture,
  deferred as promiseBarrier,
  installAkumaBodyPidReceipt,
  killFixtureProcess,
  processExists,
  temporaryDirectory,
  waitForFixtureFile,
  waitForProcessExit,
} from "./support/process.js";

test("spawn-capable fixture cleanup waits for a live writer before deleting its directory", async (t) => {
  const root = temporaryDirectory(t, "keiyaku-v4-live-body-cleanup-");
  const body = join(root, "akuma-body.mjs");
  const receipt = join(root, "body-pids");
  const restoreReceipt = installAkumaBodyPidReceipt(receipt);
  writeFileSync(
    body,
    [
      'import { writeFileSync } from "node:fs";',
      `process.stdin.once("data", () => { writeFileSync(${JSON.stringify(join(root, "late-write"))}, "done"); process.stdin.pause(); });`,
      "process.stdin.resume();",
    ].join("\n"),
  );
  const child = spawn(process.execPath, [body], { env: process.env, stdio: ["pipe", "ignore", "pipe"] });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  let cleanup: ReturnType<typeof cleanupSpawnCapableFixture> | undefined;
  try {
    await waitForFixtureFile(receipt);
    let settled = false;
    cleanup = cleanupSpawnCapableFixture({
      fixturePath: root,
      pidReceiptPath: receipt,
      timeoutMs: 2_000,
      operationFailed: false,
    });
    void cleanup.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(settled, false);
    assert.equal(existsSync(root), true);
    child.stdin?.end("release\n");
    assert.equal(await exited, 0, "the child must finish its late write before directory removal");
    assert.deepEqual(await cleanup, { kind: "removed" });
    assert.equal(existsSync(root), false);
  } finally {
    restoreReceipt();
    if (child.pid !== undefined && processExists(child.pid)) child.kill("SIGKILL");
    await exited;
    await cleanup?.catch(() => undefined);
  }
});

async function awaitReadiness<T>(description: string, readiness: Promise<void>, settlement: Promise<T>): Promise<void> {
  await Promise.race([
    readiness,
    settlement.then((outcome) => {
      throw new Error(`${description}: the owned process settled first (${JSON.stringify(outcome)})`);
    }),
  ]);
}

test("runProcess retains truncated output at its exact timeout", { timeout: 60_000 }, async (context) => {
  const controller = new AbortController();
  context.signal.addEventListener("abort", () => {
    context.mock.timers.reset();
    controller.abort();
  }, { once: true });
  const { promise: outputReady, resolve: ready } = promiseBarrier<void>();
  const observed = { stdout: "", stderr: "" };
  let settled = false;
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = runProcess({
    argv: [
      process.execPath, "-e", `
        process.stdout.write("a".repeat(20 * 1024) + "stdout-tail");
        process.stderr.write("b".repeat(20 * 1024) + "stderr-tail");
        setInterval(() => {}, 1000);
      `,
    ],
    timeoutMs: 2_000,
    signal: controller.signal,
    onOutput: ({ stream, text }) => {
      observed[stream] += text;
      if (observed.stdout.endsWith("stdout-tail") && observed.stderr.endsWith("stderr-tail")) ready();
    },
  });
  const finished = pending.then((outcome) => { settled = true; return outcome; });
  try {
    await awaitReadiness("the runProcess output tails", outputReady, finished);
    context.mock.timers.tick(1_999);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(settled, false, "deadline must not fire early");
    context.mock.timers.tick(1);
    // Termination and OS child custody use real time after the tested deadline fires.
    context.mock.timers.reset();
    const outcome = await finished;
    assert.ok(outcome.kind === "timeout");
    assert.equal(Buffer.byteLength(outcome.stdout), 16 * 1024);
    assert.equal(Buffer.byteLength(outcome.stderr), 16 * 1024);
    assert.equal(outcome.stdout.endsWith("stdout-tail"), true);
    assert.equal(outcome.stderr.endsWith("stderr-tail"), true);
    assert.equal(outcome.truncated, true);
  } finally {
    context.mock.timers.reset();
    controller.abort();
    await pending.catch(() => undefined);
  }
});

function naturalExitProducer(descendantPidPath: string): string {
  const descendant = [
    'process.on("SIGTERM", () => {});',
    "setInterval(() => {}, 1_000);",
    'process.send("ready");',
  ].join(" ");
  return [
    'const { spawn } = require("node:child_process");',
    'const { writeFileSync, writeSync } = require("node:fs");',
    `const child = spawn(process.execPath, ["-e", ${JSON.stringify(descendant)}], { stdio: ["ignore", "inherit", "inherit", "ipc"] });`,
    'child.once("message", () => {',
    `writeFileSync(${JSON.stringify(descendantPidPath)}, String(child.pid) + "\\n");`,
    'writeSync(1, "leader/out"); writeSync(2, "leader/err");',
    "process.exit(0); });",
  ].join(" ");
}

test("runProcess natural exit retires a live descendant with inherited pipes before returning", { timeout: 60_000 }, async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX process groups only");
    return;
  }
  const root = temporaryDirectory(t, "keiyaku-v4-runtime-natural-descendant-");
  const descendantPidPath = join(root, "descendant-pid");
  const controller = new AbortController();
  t.signal.addEventListener("abort", () => controller.abort(), { once: true });
  const pending = runProcess({ argv: [process.execPath, "-e", naturalExitProducer(descendantPidPath)], signal: controller.signal });
  let descendantPid: number | undefined;
  try {
    await waitForFixtureFile(descendantPidPath);
    descendantPid = Number(readFileSync(descendantPidPath, "utf8"));
    assert.ok(Number.isSafeInteger(descendantPid) && descendantPid > 0);
    assert.deepEqual(await pending, {
      kind: "terminal", code: 0, stdout: "leader/out", stderr: "leader/err", truncated: false,
    });
    assert.equal(processExists(descendantPid), false, "retirement must precede the returned leader outcome");
  } finally {
    controller.abort();
    killFixtureProcess(descendantPid);
    if (descendantPid !== undefined) await waitForProcessExit(descendantPid);
    await pending.catch(() => undefined);
  }
});

test("stdio exposes natural exit only after retiring descendants and their pipes", { timeout: 10_000 }, async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX process groups only");
    return;
  }
  const root = temporaryDirectory(t, "keiyaku-v4-stdio-natural-descendant-");
  const descendantPidPath = join(root, "descendant-pid");
  const stdio = spawnStdioProcess({ argv: [process.execPath, "-e", naturalExitProducer(descendantPidPath)], cwd: root });
  let output = "";
  stdio.output.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
  let descendantPid: number | undefined;
  const abort = () => { void stdio.close(true).catch(() => {}); };
  t.signal.addEventListener("abort", abort, { once: true });
  try {
    await waitForFixtureFile(descendantPidPath);
    descendantPid = Number(readFileSync(descendantPidPath, "utf8"));
    assert.ok(Number.isSafeInteger(descendantPid) && descendantPid > 0);
    assert.deepEqual(await stdio.exited, { code: 0, signal: null, stderr: "leader/err" });
    assert.equal(output, "leader/out");
    assert.equal(processExists(descendantPid), false);
    assert.ok(stdio.input.closed && stdio.output.closed);
    t.mock.method(process, "kill", () => assert.fail("close signaled after natural retirement"));
    await stdio.close(true);
  } finally {
    t.signal.removeEventListener("abort", abort);
    t.mock.restoreAll();
    killFixtureProcess(descendantPid);
    if (descendantPid !== undefined) await waitForProcessExit(descendantPid);
    await stdio.close(true);
  }
});

for (const mode of ["abort", "close"] as const) {
  test(`live process tree retires on ${mode}`, { timeout: 20_000 }, async (t) => {
    if (process.platform === "win32") {
      t.skip("POSIX process groups only");
      return;
    }
    const descendant = String.raw`
      process.on("SIGTERM", () => process.stdout.write("exited\n", () => process.exit(0)));
      process.stdout.write("ready\n");
      setInterval(() => {}, 1000);
    `;
    const parent = `
      const { spawn } = require("node:child_process");
      spawn(process.execPath, ["-e", ${JSON.stringify(descendant)}], { stdio: "inherit" });
      setInterval(() => {}, 1000);
    `;
    const argv = [process.execPath, "-e", parent] as const;
    const ready = promiseBarrier();
    let output = "";
    const observe = (text: string) => {
      output += text;
      if (output.includes("ready\n")) ready.resolve();
    };
    if (mode === "abort") {
      const controller = new AbortController();
      const pending = runProcess({
        argv,
        signal: AbortSignal.any([t.signal, controller.signal]),
        onOutput: ({ text }) => observe(text),
      });
      try {
        await awaitReadiness("descendant readiness", ready.promise, pending);
        controller.abort();
        assert.equal((await pending).kind, "cancelled");
      } finally {
        controller.abort();
        await pending;
      }
    } else {
      const stdio = spawnStdioProcess({ argv, cwd: process.cwd() });
      stdio.output.on("data", (chunk: Buffer) => observe(chunk.toString("utf8")));
      const abort = () => { void stdio.close(true).catch(() => {}); };
      t.signal.addEventListener("abort", abort, { once: true });
      try {
        await awaitReadiness("descendant readiness", ready.promise, stdio.exited);
        await stdio.close(false);
      } finally {
        t.signal.removeEventListener("abort", abort);
        await stdio.close(true);
      }
    }
    assert.equal(output, "ready\nexited\n");
  });
}

test("LineRpcProcess frames a large response and refuses malformed JSON", async () => {
  const child = String.raw`
    const lines = require("node:readline").createInterface({ input: process.stdin });
    lines.on("line", (line) => {
      const { id, method } = JSON.parse(line);
      if (method === "bad") process.stdout.write("{malformed}\n");
      else process.stdout.write(JSON.stringify({ id, result: "x".repeat(300000) }) + "\n");
    });
  `;
  const rpc = new LineRpcProcess({ argv: [process.execPath, "-e", child], cwd: process.cwd(), requestTimeoutMs: 15_000 });
  try {
    assert.equal(await rpc.request("probe"), "x".repeat(300_000));
    await assert.rejects(rpc.request("bad"), /malformed JSON/u);
  } finally {
    await rpc.close(true);
  }
});

test("LineRpcProcess does not mistake failed cleanup for process retirement", {
  timeout: 10_000, skip: process.platform === "win32",
}, async (t) => {
  const failure = new Error("owned process group cleanup failed");
  const kill = process.kill;
  t.mock.method(process, "kill", (pid: number, signal?: NodeJS.Signals | number) => {
    if (pid < 0 && signal === "SIGTERM") throw failure;
    return kill(pid, signal);
  });
  const rpc = new LineRpcProcess({
    argv: [process.execPath, "-e", 'process.stdin.once("data", () => process.exit(0))'],
    cwd: process.cwd(),
  });
  await assert.rejects(rpc.request("unanswered"), (error) => error === failure);
  await assert.rejects(rpc.exited, (error) => error === failure);
  await assert.rejects(rpc.close(true), (error) => error === failure);
});

test("StdioProcess drains the producer's final output after EOF on input", async () => {
  const child = `
    process.stdin.resume();
    process.stdin.on("end", () => process.stdout.write("tail"));
  `;
  const stdio = spawnStdioProcess({ argv: [process.execPath, "-e", child], cwd: process.cwd() });
  const output = (async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of stdio.output) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks).toString("utf8");
  })();
  try {
    await stdio.endInputAndDrain(5_000);
    assert.deepEqual(await stdio.exited, { code: 0, signal: null, stderr: "" });
    assert.equal(await output, "tail");
  } finally {
    await stdio.close(true);
  }
});

test("detached exit publishes its log marker and ends termination custody", async (t) => {
  const root = temporaryDirectory(t, "keiyaku-detached-exit-");
  const log = join(root, "stdio.log");
  const owned = await spawnDetachedProcess({ argv: [process.execPath, "-e", "process.exit(0)"], cwd: root, log });
  const exit = await owned.exited;
  const content = readFileSync(log, "utf8");
  assert.match(content, /\[child exit 0\]\n$/u);
  assert.equal(exit.log.to, content.length);
  const kill = process.kill;
  t.mock.method(process, "kill", (pid: number, signal?: NodeJS.Signals | number) => {
    assert.ok(pid !== owned.pid && pid !== -owned.pid, "retired process identity must not be signaled");
    return kill(pid, signal);
  });
  await owned.terminate(true);
});
