import { watch, type FSWatcher } from "node:fs";
import { basename, dirname } from "node:path";
import { clearTimeout, setTimeout } from "node:timers";

/** Ignore SQLite coordination files: an observer's own reads may change them. */
export function heartWatchFiles(heart: string): readonly string[] {
  return [heart, `${heart}-wal`];
}

/** One observation owns these watches and at most one pending fallback timer. */
export function createDirectoryWake(files: readonly string[], signal?: AbortSignal) {
  const watchers = new Set<FSWatcher>();
  const directories = new Map<string, Set<string>>();
  let closed = false;
  let changed = false;
  let backoff = 100;
  let waiting: (() => void) | undefined;

  const reset = () => {
    backoff = 100;
  };
  const wake = () => {
    if (closed) return;
    reset();
    if (waiting === undefined) changed = true;
    else waiting();
  };
  const close = () => {
    if (closed) return;
    closed = true;
    signal?.removeEventListener("abort", close);
    for (const watcher of watchers) watcher.close();
    watchers.clear();
    waiting?.();
  };

  if (signal?.aborted) close();
  else {
    signal?.addEventListener("abort", close, { once: true });
    for (const file of files) {
      const directory = dirname(file);
      const names = directories.get(directory) ?? new Set([basename(directory)]);
      names.add(basename(file));
      directories.set(directory, names);
    }
    for (const [directory, names] of directories) {
      try {
        const watcher = watch(directory, { persistent: false }, (_event, name) => {
          if (name === null || names.has(name)) wake();
        });
        watchers.add(watcher);
        watcher.on("error", () => {
          if (watchers.delete(watcher)) watcher.close();
        });
      } catch {
        // Missing or unsupported watch targets still get the fallback read.
      }
    }
  }

  return {
    reset,
    close,
    async wait(maxDelay = 500, remaining = Infinity): Promise<void> {
      signal?.throwIfAborted();
      if (closed) return;
      if (changed) {
        changed = false;
        return;
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(
          () => {
            backoff = backoff === 100 ? 250 : Math.min(backoff * 2, maxDelay);
            finish();
          },
          Math.min(backoff, maxDelay, remaining),
        );
        const finish = () => {
          clearTimeout(timer);
          waiting = undefined;
          resolve();
        };
        waiting = finish;
      });
      signal?.throwIfAborted();
    },
  };
}
