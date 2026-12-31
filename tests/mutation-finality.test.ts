import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { GIT_REF } from "../src/git/repository.js";
import { nukeGit } from "../src/git/nuke.js";
import { nukeWithGit } from "../src/library/nuke.js";
import { World } from "../src/world.js";
import { repositoryWithMain } from "./support/library-verbs.js";
import { InvocationAccumulator } from "../src/library/invocation.js";
import { finishInvocation, KeiyakuError } from "../src/library/outcome.js";
import { SqliteTransactionLockError } from "../src/coordination/sqlite-transaction-lock.js";
import { contractId, snapshotId } from "../src/core/facts/types.js";

const id = contractId("kei/mutation-finality-test");

test("mutation nuke confirmed seat-close failure remains a typed outcome", async () => {
  const raw = repositoryWithMain();
  raw.run(["update-ref", GIT_REF, "HEAD"]);
  writeFileSync(join(raw.path, ".git", "info", "exclude"), ".keiyaku/locks/\n");
  const world = await World.at(raw.path);
  const diagnostic = "nuke seat close failed after publication";
  const options = { onPrivateStateSeatClose() { throw new SqliteTransactionLockError(diagnostic, "release-failed"); } };
  const physical = await nukeGit(world, "git", options);
  assert.ok("value" in physical);
  assert.deepEqual(physical.closeLag, { kind: "private-state-seat-close-failed", diagnostic });

  raw.run(["update-ref", GIT_REF, "HEAD"]);
  const result = await nukeWithGit({ world, confirm: world }, options);
  assert.ok(result.kind === "reset");
  assert.equal(result.refs, 1);
  assert.deepEqual(result.warnings, [diagnostic]);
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
