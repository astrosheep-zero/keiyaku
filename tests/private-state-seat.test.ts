import assert from "node:assert/strict";
import test from "node:test";
import {
  confirmPrivateStatePublication,
  GitPrivateStateSeatContentionError,
  withPrivateStatePublicationSeat,
} from "../src/git/private-state-seat.js";
import { deferred, temporaryDirectory } from "./support/process.js";

test("private-state seat rejects reentry, bounds contention, and exposes retirement bugs", async (t) => {
  const root = temporaryDirectory(t, "keiyaku-private-state-seat-");
  const repository = { gitPath: "git", effectiveCwd: root, invocationWorktree: root, primaryWorktree: root, commonDirectory: root };
  const acquired = deferred();
  const hold = deferred();
  const holder = withPrivateStatePublicationSeat(repository, async () => {
    const started = performance.now();
    await assert.rejects(withPrivateStatePublicationSeat(repository, async () => undefined), {
      message: /private-state publication seat reentered/u,
    });
    assert.ok(performance.now() - started < 250);
    acquired.resolve();
    await hold.promise;
    return "held";
  });
  try {
    await Promise.race([acquired.promise, holder]);
    const started = performance.now();
    await assert.rejects(
      withPrivateStatePublicationSeat(repository, async () => "waiter", { timeoutMs: 100 }),
      (error: unknown) => error instanceof GitPrivateStateSeatContentionError && error.reason === "timeout",
    );
    assert.ok(performance.now() - started < 1_000);
  } finally {
    hold.resolve();
    assert.equal((await holder).value, "held");
  }

  const closeBug = new TypeError("broken seat retirement");
  await assert.rejects(withPrivateStatePublicationSeat({
    ...repository,
    onPrivateStateSeatClose() { throw closeBug; },
  }, confirmPrivateStatePublication), (error: unknown) => error === closeBug);
});
