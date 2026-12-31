import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { withGitShim } from "./git.js";
import { waitForCondition } from "./process.js";

/**
 * One test-owned wait driver. Its Git shim records native Contract read rounds,
 * and its controlled clock owns the wait deadline so only `expire()` can end it.
 */
export async function withWaitDriver<T>(
  t: TestContext,
  root: string,
  timeoutMs: number,
  run: (driver: Readonly<{
    gitPath: string;
    reset(): void;
    reads(count?: number): Promise<void>;
    within<R>(action: () => R): R;
    expire(): void;
  }>) => Promise<T>,
): Promise<T> {
  const log = join(root, "wait-driver.log");
  const wait = new AsyncLocalStorage<true>();
  const realNow = performance.now.bind(performance);
  let now = Math.floor(realNow());
  const deadline = now + timeoutMs;
  const realTimeout = setTimeout;
  let alarm: (() => void) | undefined;
  const clock = t.mock.method(performance, "now", () => (wait.getStore() ? now : realNow()));
  const timer = t.mock.method(globalThis, "setTimeout", (
    callback: (...args: unknown[]) => void,
    ms?: number,
    ...args: unknown[]
  ) => {
    if (wait.getStore() && ms === timeoutMs) alarm = () => callback(...args);
    return realTimeout(callback, ms, ...args);
  });
  const lines = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []);
  try {
    return await withGitShim([
      'if [ "$1 $2" = "cat-file --batch" ]; then',
      '  "$KEIYAKU_REAL_GIT" "$@"',
      '  status=$?',
      '  printf "read\\n" >> "$WAIT_DRIVER_LOG"',
      '  exit "$status"',
      "fi",
      'exec "$KEIYAKU_REAL_GIT" "$@"',
    ].join("\n"), { WAIT_DRIVER_LOG: log }, async (gitPath) => await run({
      gitPath,
      reset: () => writeFileSync(log, ""),
      reads: async (count = 1) => await waitForCondition("Contract wait reader retirement", () =>
        lines().filter((line) => line === "read").length >= count),
      within: (action) => wait.run(true, action),
      expire: () => wait.run(true, () => {
        assert.ok(alarm, "the wait armed its deadline");
        now = deadline;
        alarm();
      }),
    }));
  } finally {
    timer.mock.restore();
    clock.mock.restore();
  }
}
