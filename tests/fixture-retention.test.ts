import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { cleanupSpawnCapableFixture, removeTempDirectory, temporaryDirectory } from "./support/process.js";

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
