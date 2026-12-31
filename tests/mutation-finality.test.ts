import assert from "node:assert/strict";
import test from "node:test";
import { InvocationAccumulator } from "../src/library/invocation.js";
import { finishInvocation, KeiyakuError } from "../src/library/outcome.js";
import { SqliteTransactionLockError } from "../src/coordination/sqlite-transaction-lock.js";
import { contractId, snapshotId } from "../src/core/facts/types.js";

const id = contractId("kei/mutation-finality-test");

test("mutation nuke confirmed seat-close failure remains a typed outcome", async () => {
  const { rmSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { World } = await import("../src/world.js");
  const { nukeGit } = await import("../src/git/nuke.js");
  const { nukeWithGit } = await import("../src/library/nuke.js");
  const { makeGitRepository } = await import("./support/git.js");
  const raw = makeGitRepository();
  raw.run(["config", "user.name", "Test User"]);
  raw.run(["config", "user.email", "test@example.com"]);
  raw.run(["commit", "--allow-empty", "--quiet", "-m", "initial"]);
  raw.run(["update-ref", "refs/heads/keiyaku-state", "HEAD"]);
  writeFileSync(join(raw.path, ".git", "info", "exclude"), ".keiyaku/locks/\n");
  try {
    const world = await World.at(raw.path);
    const close = () => {
      throw new SqliteTransactionLockError("nuke seat close failed after publication", "release-failed");
    };
    const outcome = await nukeGit(world, "git", { onPrivateStateSeatClose: close });
    assert.equal("value" in outcome, true);
    assert.deepEqual(outcome.closeLag, {
      kind: "private-state-seat-close-failed",
      diagnostic: "nuke seat close failed after publication",
    });

    raw.run(["update-ref", "refs/heads/keiyaku-state", "HEAD"]);
    const publicResult = await nukeWithGit({ world, confirm: world }, { onPrivateStateSeatClose: close });
    assert.equal(publicResult.kind, "reset");
    assert.ok(publicResult.kind === "reset");
    assert.equal(publicResult.refs, 1);
    assert.deepEqual(publicResult.warnings, ["nuke seat close failed after publication"]);
  } finally {
    rmSync(raw.path, { recursive: true, force: true });
  }
});

test("repeated failure projection preserves confirmed recovery evidence and the original cause", () => {
  const progress = new InvocationAccumulator();
  const native = new TypeError("later programming failure");
  const snapshot = snapshotId("ref-free-recovery");
  progress.recordPhysical(id, { effects: [{ kind: "recovery-snapshot", snapshot }], lag: [] });
  const finishFailure = (error: unknown) => {
    let caught: KeiyakuError | undefined;
    assert.throws(() => finishInvocation(progress.snapshot(), { contract: id, error }), (failure: unknown) => {
      assert.ok(failure instanceof KeiyakuError);
      caught = failure;
      return true;
    });
    assert.ok(caught);
    return caught;
  };
  const first = finishFailure(native);
  progress.recordStop({ kind: "execution-stopped", contractId: id, reason: "failed", diagnostic: "later read failed" });
  const final = finishFailure(first);
  assert.equal(final.cause, first);
  assert.equal(first.cause, native);
  assert.equal(final.category, "internal");
  assert.equal(final.message, native.message);
  assert.deepEqual(final.outcome, {
    kind: "contract",
    contractId: id,
    recoverySnapshots: [{ snapshot }],
    errors: ["execution-stopped: failed: later read failed"],
  });
  assert.ok(first.outcome?.kind === "contract");
  assert.equal(first.outcome.errors, undefined);
});
