import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Settings } from "../src/settings.js";
import { contractId, snapshotId } from "../src/core/facts/types.js";
import { executeVerification, type ExecuteVerificationInput } from "../src/verification/execution.js";
import { waitForFile } from "./support/git.js";

function scratch(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "keiyaku-v4-verification-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}

function run(cwd: string, script: string, overrides?: Partial<ExecuteVerificationInput>) {
  return executeVerification({
    repository: {} as ExecuteVerificationInput["repository"],
    candidate: snapshotId("snapshot"),
    contractId: contractId("kei/producer"),
    declaration: { executor: "bash", script },
    index: 1,
    total: 1,
    requirement: "opaque requirement",
    materializeScratchCandidate: async () => ({ cwd, dispose: async () => null }),
    projectSettings: () => Settings.load({ cwd }),
    ...overrides,
  });
}

test("exit and timeout yield terminal testimony, with bounded failure diagnostics", async (t) => {
  const cwd = scratch(t);
  const timed = await run(cwd, "sleep 1", {
    declaration: { executor: "bash", script: "sleep 1", timeoutMs: 25 },
    index: 2,
    total: 3,
  });
  assert.deepEqual(timed.outcome, { kind: "terminal", verdict: "unsatisfied", summary: "[2 bash timeout after 25ms]" });
  assert.deepEqual((await run(cwd, "false")).outcome, {
    kind: "terminal",
    verdict: "unsatisfied",
    summary: "[1 bash exit 1]",
  });

  const { outcome } = await run(
    cwd,
    'printf "first-out"; printf "%*s" 24000 "" | tr " " x; printf "%*s" 24000 "" | tr " " y >&2; false',
  );
  assert.ok(outcome.kind === "terminal" && outcome.verdict === "unsatisfied" && outcome.summary);
  assert.ok(Buffer.byteLength(outcome.summary) <= 32 * 1024);
  assert.match(outcome.summary, /^\[earlier output truncated\]\n/);
  assert.match(outcome.summary, /x+\nstderr:\n[y]+$/);
  assert.doesNotMatch(outcome.summary, /first-out/);
});

test("unknown exit, spawn failure, and live cancellation yield no terminal testimony", async (t) => {
  const cwd = scratch(t);
  assert.deepEqual(await run(cwd, "kill -TERM $$"), { outcome: { kind: "unknown-exit" } });
  const executor = "keiyaku-v4-no-such-executable" as ExecuteVerificationInput["declaration"]["executor"];
  const spawn = await run(cwd, "true", { declaration: { executor, script: "true" } });
  assert.ok(spawn.outcome.kind === "spawn-error");
  assert.match(spawn.outcome.diagnostic, new RegExp(`spawn ${executor} ENOENT`));

  const controller = new AbortController();
  let retained: boolean | undefined;
  const pending = run(cwd, "touch started; sleep 30", {
    signal: controller.signal,
    materializeScratchCandidate: async () => ({
      cwd,
      async dispose(retain) {
        retained = retain;
        return null;
      },
    }),
  });
  try {
    await waitForFile(join(cwd, "started"), 15_000);
  } finally {
    controller.abort();
    assert.deepEqual(await pending, { outcome: { kind: "cancelled" } });
  }
  assert.equal(retained, false);
});

test("destroy and disposal exceptions are independent of a completed verdict", async (t) => {
  const cwd = scratch(t);
  mkdirSync(join(cwd, ".keiyaku"));
  writeFileSync(
    join(cwd, ".keiyaku", "settings.json"),
    JSON.stringify({
      worktree: { destroy: [{ name: "broken", argv: ["bash", "\0"], timeoutMs: 1_000 }] },
    }),
  );
  const finished: (string | undefined)[] = [];
  const result = await run(cwd, "exit 0", {
    materializeScratchCandidate: async () => ({
      cwd,
      async dispose() {
        throw new Error("disposal failed without a custody observation");
      },
    }),
    observe(event) {
      if (event.kind === "phase" && event.phase === "cleanup" && event.state === "finished" && event.name === undefined)
        finished.push(event.outcome);
    },
  });
  assert.deepEqual(result.outcome, { kind: "terminal", verdict: "satisfied" });
  assert.equal(result.cleanup?.name, "broken");
  assert.match(result.cleanup?.diagnostic ?? "", /null bytes/u);
  assert.match(result.leak?.diagnostic ?? "", /disposal failed without a custody observation/u);
  assert.equal(result.leak?.path, undefined);
  assert.deepEqual(finished, ["failed"]);
});
