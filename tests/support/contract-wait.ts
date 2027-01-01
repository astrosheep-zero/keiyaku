import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { EventEmitter, once } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import type { TestContext } from "node:test";
import timers from "node:timers";
import promiseTimers from "node:timers/promises";

/** A test-owned wait clock and a barrier at the end of each JS observation round. */
export async function withWaitDriver<T>(
  t: TestContext,
  timeoutMs: number,
  run: (driver: Readonly<{
    rounds(count?: number): Promise<void>;
    within<R>(action: () => R): R;
    expire(): void;
  }>) => Promise<T>,
): Promise<T> {
  const wait = new AsyncLocalStorage<true>();
  const completed = new EventEmitter();
  let rounds = 0;
  const realNow = performance.now.bind(performance);
  let now = Math.floor(realNow());
  const deadline = now + timeoutMs;
  const realTimeout = setTimeout;
  const realDelay = promiseTimers.setTimeout;
  const realFallback = timers.setTimeout;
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
  const sawRound = () => {
    if (!wait.getStore()) return;
    rounds++;
    completed.emit("round");
  };
  // Observe each owner's real retry scheduling, after it has committed the round.
  const delay = t.mock.method(promiseTimers, "setTimeout", (...args: Parameters<typeof realDelay>) => {
    const sleeping = realDelay(...args);
    if (args[2]?.signal) sawRound();
    return sleeping;
  });
  const fallback = t.mock.method(timers, "setTimeout", (...args: Parameters<typeof realFallback>) => {
    const sleeping = realFallback(...args);
    sawRound();
    return sleeping;
  });
  syncBuiltinESMExports();
  try {
    return await run({
      async rounds(count = 1) {
        const target = rounds + count;
        const signal = AbortSignal.timeout(60_000);
        while (rounds < target) await once(completed, "round", { signal });
      },
      within: (action) => wait.run(true, action),
      expire: () => wait.run(true, () => {
        assert.ok(alarm, "the wait armed its deadline");
        now = deadline;
        alarm();
      }),
    });
  } finally {
    fallback.mock.restore();
    delay.mock.restore();
    syncBuiltinESMExports();
    timer.mock.restore();
    clock.mock.restore();
  }
}
