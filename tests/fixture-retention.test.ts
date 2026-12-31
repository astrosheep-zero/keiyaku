import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { cleanupSpawnCapableFixture, installAkumaBodyPidReceipt, processExists, removeTempDirectory, temporaryDirectory, waitForFixtureFile } from "./support/process.js";

const observation = process.env.KEIYAKU_FIXTURE_RETENTION_OBSERVATION;
const evidence = "retained fixture evidence\n";
const fixtureFile = join("repository", "evidence.txt");
const reason = "spawn-capable operation failed before birth proof";
const unprovedExit = "missing fixture child pid receipt";
type Roots = { declared: string; undeclared?: string; control: string };

if (observation !== undefined) {
  test("child fixture cleanup", async (t) => {
    const roots: Roots = {
      declared: temporaryDirectory(t, "retention-declared-"),
      control: temporaryDirectory(t, "retention-control-"),
    };
    if (process.env.KEIYAKU_FIXTURE_RETENTION_MIXED === "1") {
      roots.undeclared = temporaryDirectory(t, "retention-undeclared-");
    }
    writeFileSync(observation, JSON.stringify(roots));
    for (const path of [roots.declared, roots.undeclared]) {
      if (path === undefined) continue;
      const nested = join(path, "repository");
      mkdirSync(nested);
      writeFileSync(join(path, fixtureFile), evidence);
      const cleanup = cleanupSpawnCapableFixture({
        fixturePath: nested,
        pidReceiptPath: join(nested, "missing-pids"),
        timeoutMs: 0,
        operationFailed: path === roots.declared,
        expectRetainedEvidence: path === roots.declared,
      });
      if (path === roots.declared) {
        assert.deepEqual(await cleanup, { kind: "retained", diagnostic: reason });
      } else {
        await assert.rejects(cleanup, /missing fixture child pid receipt/u);
      }
    }
  });
} else {
  test("spawn-capable fixture cleanup waits for a live writer before deleting its directory", async (t) => {
    const root = temporaryDirectory(t, "keiyaku-v4-live-body-cleanup-");
    const body = join(root, "akuma-body.mjs");
    const receipt = join(root, "body-pids");
    const restoreReceipt = installAkumaBodyPidReceipt(receipt);
    writeFileSync(body, `
      import { writeFileSync } from "node:fs";
      process.stdin.once("data", () => { writeFileSync(${JSON.stringify(join(root, "late-write"))}, "done"); process.stdin.pause(); });
      process.stdin.resume();
    `);
    const child = spawn(process.execPath, [body], { env: process.env, stdio: ["pipe", "ignore", "pipe"] });
    const exited = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    let cleanup: ReturnType<typeof cleanupSpawnCapableFixture> | undefined;
    try {
      await waitForFixtureFile(receipt);
      cleanup = cleanupSpawnCapableFixture({
        fixturePath: root, pidReceiptPath: receipt, timeoutMs: 2_000, operationFailed: false,
      });
      const premature = await Promise.race([
        cleanup.then(() => true),
        new Promise<false>((resolve) => setImmediate(() => resolve(false))),
      ]);
      assert.equal(premature, false);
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

  for (const mixed of [false, true]) {
    test(mixed ? "undeclared retention fails by name" : "declared retention survives successful teardown", async (t) => {
      const control = temporaryDirectory(t, "retention-observation-");
      const report = join(control, "roots.json");
      const entry = fileURLToPath(import.meta.url);
      const loader = entry.endsWith(".ts") ? ["--import", "tsx"] : [];
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        KEIYAKU_FIXTURE_RETENTION_OBSERVATION: report,
        KEIYAKU_FIXTURE_RETENTION_MIXED: mixed ? "1" : "0",
      };
      delete env.NODE_TEST_CONTEXT;
      const child = promisify(execFile)(process.execPath, [
        ...loader, "--test", "--test-isolation=none", "--test-reporter=spec", entry,
      ], { env, timeout: 30_000, killSignal: "SIGKILL" });
      try {
        let output: string;
        if (mixed) {
          const failure = await child.then(() => assert.fail("unexpected retention passed"), (error) => error);
          assert.equal(failure.code, 1, failure);
          assert.equal(failure.signal, null);
          output = `${failure.stdout}\n${failure.stderr}`;
        } else {
          const result = await child;
          output = `${result.stdout}\n${result.stderr}`;
        }
        const roots = JSON.parse(readFileSync(report, "utf8")) as Roots;
        assert.equal(existsSync(roots.control), false);
        assert.equal(readFileSync(join(roots.declared, fixtureFile), "utf8"), evidence);
        assert.ok(output.includes(`retained ${roots.declared} as declared evidence: ${reason}`), output);
        assert.ok(!output.includes(`unexpectedly retained fixture ${roots.declared}`), output);
        if (mixed) {
          assert.ok(roots.undeclared);
          assert.equal(readFileSync(join(roots.undeclared, fixtureFile), "utf8"), evidence);
          assert.ok(output.includes(`unexpectedly retained fixture ${roots.undeclared}: ${unprovedExit}`), output);
        }
      } finally {
        if (existsSync(report)) {
          const roots = JSON.parse(readFileSync(report, "utf8")) as Roots;
          for (const path of Object.values(roots)) await removeTempDirectory(path);
        }
      }
    });
  }
}
