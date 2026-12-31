import { setImmediate } from "node:timers/promises";

export const PAGE_POOL_SIZE = 16;

export async function boundedMap<Value, Result>(
  values: readonly Value[],
  mapper: (value: Value) => Promise<Result>,
): Promise<readonly Result[]> {
  const results: Result[] = [];
  for (let start = 0; start < values.length; start += PAGE_POOL_SIZE) {
    // Synchronous SQLite work can otherwise starve IPC even across awaits.
    if (start > 0) await setImmediate();
    results.push(...(await Promise.all(values.slice(start, start + PAGE_POOL_SIZE).map(mapper))));
  }
  return results;
}
