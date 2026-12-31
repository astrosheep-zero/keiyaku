import type { PluginClientContext, PluginSubscriptionHandle } from "@getpaseo/plugin/client";
import {
  kanshiBoardRpc,
  kanshiCountsSubscription,
  type CountsEvent,
  type KanshiBoardData,
  type KanshiCountsData,
} from "../shared/kanshi-rpc.js";

export type KanshiStoreClient = Pick<PluginClientContext, "rpc" | "subscribe">;

export interface KanshiCountsSnapshot {
  readonly data: KanshiCountsData | undefined;
  readonly error: string | undefined;
}

export interface KanshiBoardSnapshot {
  readonly data: KanshiBoardData | undefined;
  readonly error: string | null;
  readonly fetching: boolean;
  readonly updatedAt: number | null;
}

export interface KanshiStoreOptions {
  readonly countsGraceMs?: number;
  readonly boardGraceMs?: number;
  readonly boardPollMs?: number;
  readonly boardFreshMs?: number;
  readonly maxEntries?: number;
  readonly now?: () => number;
}

export interface KanshiStore {
  getCountsSnapshot(cwd: string): KanshiCountsSnapshot;
  subscribeCounts(cwd: string, listener: () => void): () => void;
  getBoardSnapshot(cwd: string): KanshiBoardSnapshot;
  subscribeBoard(cwd: string, listener: () => void): () => void;
  refreshBoard(cwd: string): void;
  dispose(): void;
}

const EMPTY_COUNTS: KanshiCountsSnapshot = Object.freeze({ data: undefined, error: undefined });
const EMPTY_BOARD: KanshiBoardSnapshot = Object.freeze({
  data: undefined,
  error: null,
  fetching: false,
  updatedAt: null,
});
const NOOP = () => {};

function closeHandle(handle: PluginSubscriptionHandle | undefined): void {
  try {
    handle?.();
  } catch {
    // Releasing a subscription handle is best effort.
  }
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function touchLru<T>(map: Map<string, T>, key: string, entry: T): void {
  map.delete(key);
  map.set(key, entry);
}

function pruneIdle<T>(map: Map<string, T>, maxEntries: number, isIdle: (entry: T) => boolean): void {
  if (map.size <= maxEntries) return;
  for (const [key, entry] of map) {
    if (map.size <= maxEntries) break;
    if (isIdle(entry)) map.delete(key);
  }
}

export function createKanshiStore(client: KanshiStoreClient, options: KanshiStoreOptions = {}): KanshiStore {
  const countsGraceMs = options.countsGraceMs ?? 5_000;
  const boardGraceMs = options.boardGraceMs ?? 3_000;
  const boardPollMs = options.boardPollMs ?? 15_000;
  const boardFreshMs = options.boardFreshMs ?? 3_000;
  const maxEntries = options.maxEntries ?? 24;
  const now = options.now ?? Date.now;

  interface CountsEntry {
    readonly cwd: string;
    readonly listeners: Set<() => void>;
    snapshot: KanshiCountsSnapshot;
    handle: PluginSubscriptionHandle | undefined;
    graceTimer: ReturnType<typeof setTimeout> | undefined;
    generation: number;
  }

  interface BoardEntry {
    readonly cwd: string;
    readonly listeners: Set<() => void>;
    snapshot: KanshiBoardSnapshot;
    pollTimer: ReturnType<typeof setInterval> | undefined;
    graceTimer: ReturnType<typeof setTimeout> | undefined;
    inFlight: boolean;
  }

  const countsEntries = new Map<string, CountsEntry>();
  const boardEntries = new Map<string, BoardEntry>();
  let disposed = false;

  const isCountsIdle = (entry: CountsEntry) =>
    entry.listeners.size === 0 && entry.handle === undefined && entry.graceTimer === undefined;
  const isBoardIdle = (entry: BoardEntry) =>
    entry.listeners.size === 0 && entry.pollTimer === undefined && entry.graceTimer === undefined && !entry.inFlight;

  function notify(listeners: ReadonlySet<() => void>): void {
    for (const listener of [...listeners]) listener();
  }

  function updateCounts(entry: CountsEntry, snapshot: KanshiCountsSnapshot): void {
    if (entry.snapshot.data === snapshot.data && entry.snapshot.error === snapshot.error) return;
    entry.snapshot = snapshot;
    notify(entry.listeners);
  }

  function updateBoard(entry: BoardEntry, snapshot: KanshiBoardSnapshot): void {
    const prev = entry.snapshot;
    if (
      prev.data === snapshot.data &&
      prev.error === snapshot.error &&
      prev.fetching === snapshot.fetching &&
      prev.updatedAt === snapshot.updatedAt
    ) {
      return;
    }
    entry.snapshot = snapshot;
    notify(entry.listeners);
  }

  function failCounts(entry: CountsEntry, generation: number, message: string): void {
    if (disposed || entry.generation !== generation) return;
    entry.generation += 1;
    const handle = entry.handle;
    entry.handle = undefined;
    if (entry.graceTimer !== undefined) {
      clearTimeout(entry.graceTimer);
      entry.graceTimer = undefined;
    }
    closeHandle(handle);
    updateCounts(entry, { data: undefined, error: message });
    if (entry.listeners.size === 0) countsEntries.delete(entry.cwd);
  }

  function connectCounts(entry: CountsEntry): void {
    const generation = ++entry.generation;
    let handle: PluginSubscriptionHandle;
    try {
      handle = client.subscribe(
        kanshiCountsSubscription,
        { cwd: entry.cwd },
        (event: CountsEvent) => {
          if (disposed || entry.generation !== generation) return;
          if ("error" in event) {
            updateCounts(entry, { data: undefined, error: event.error });
          } else {
            updateCounts(entry, { data: event, error: undefined });
          }
        },
        {
          onClosed: ({ error }) => {
            failCounts(entry, generation, error ? error.message : "Kanshi subscription closed");
          },
        },
      );
    } catch (cause: unknown) {
      failCounts(entry, generation, errorMessage(cause));
      return;
    }
    if (disposed || entry.generation !== generation) {
      closeHandle(handle);
      return;
    }
    entry.handle = handle;
    void handle.ready.catch((cause: unknown) => {
      failCounts(entry, generation, errorMessage(cause));
    });
  }

  function teardownCounts(entry: CountsEntry): void {
    entry.graceTimer = undefined;
    if (disposed || entry.listeners.size > 0) return;
    entry.generation += 1;
    const handle = entry.handle;
    entry.handle = undefined;
    closeHandle(handle);
    if (entry.snapshot.data === undefined) {
      countsEntries.delete(entry.cwd);
    } else {
      pruneIdle(countsEntries, maxEntries, isCountsIdle);
    }
  }

  async function fetchBoard(entry: BoardEntry): Promise<void> {
    if (disposed || entry.inFlight) return;
    entry.inFlight = true;
    updateBoard(entry, {
      ...entry.snapshot,
      fetching: true,
      ...(entry.snapshot.data === undefined ? { error: null } : {}),
    });
    try {
      const data = await client.rpc(kanshiBoardRpc, { cwd: entry.cwd });
      if (disposed) return;
      entry.inFlight = false;
      updateBoard(entry, { data, error: null, fetching: false, updatedAt: now() });
    } catch (cause: unknown) {
      if (disposed) return;
      entry.inFlight = false;
      updateBoard(entry, { data: undefined, error: errorMessage(cause), fetching: false, updatedAt: null });
    } finally {
      if (!disposed) pruneBoard(entry);
    }
  }

  function stopBoardPolling(entry: BoardEntry): void {
    entry.graceTimer = undefined;
    if (disposed || entry.listeners.size > 0) return;
    clearInterval(entry.pollTimer);
    entry.pollTimer = undefined;
    pruneBoard(entry);
  }

  function pruneBoard(entry: BoardEntry): void {
    if (!isBoardIdle(entry)) return;
    if (entry.snapshot.data === undefined) boardEntries.delete(entry.cwd);
    else pruneIdle(boardEntries, maxEntries, isBoardIdle);
  }

  function listen<T extends { listeners: Set<() => void>; graceTimer: ReturnType<typeof setTimeout> | undefined }>(
    entries: Map<string, T>, cwd: string, entry: T, listener: () => void, isIdle: (entry: T) => boolean,
    start: (subscribe: () => void) => void, stop: () => void,
  ): () => void {
    touchLru(entries, cwd, entry);
    clearTimeout(entry.graceTimer);
    entry.graceTimer = undefined;
    start(() => entry.listeners.add(listener));
    pruneIdle(entries, maxEntries, isIdle);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      entry.listeners.delete(listener);
      if (!disposed && entry.listeners.size === 0) stop();
    };
  }

  return {
    getCountsSnapshot: (cwd) => countsEntries.get(cwd)?.snapshot ?? EMPTY_COUNTS,
    subscribeCounts(cwd, listener) {
      if (disposed || !cwd) return NOOP;
      const entry: CountsEntry = countsEntries.get(cwd) ?? {
        cwd, listeners: new Set(), snapshot: EMPTY_COUNTS, handle: undefined, graceTimer: undefined, generation: 0,
      };
      return listen(countsEntries, cwd, entry, listener, isCountsIdle, (subscribe) => {
        if (entry.handle === undefined && entry.snapshot.error !== undefined) updateCounts(entry, EMPTY_COUNTS);
        subscribe();
        if (entry.handle === undefined) connectCounts(entry);
      }, () => {
        if (entry.handle !== undefined) entry.graceTimer = setTimeout(() => teardownCounts(entry), countsGraceMs);
        else if (entry.snapshot.data === undefined) countsEntries.delete(cwd);
        else pruneIdle(countsEntries, maxEntries, isCountsIdle);
      });
    },

    getBoardSnapshot: (cwd) => boardEntries.get(cwd)?.snapshot ?? EMPTY_BOARD,
    subscribeBoard(cwd, listener) {
      if (disposed || !cwd) return NOOP;
      const entry: BoardEntry = boardEntries.get(cwd) ?? {
        cwd, listeners: new Set(), snapshot: EMPTY_BOARD, pollTimer: undefined, graceTimer: undefined, inFlight: false,
      };
      return listen(boardEntries, cwd, entry, listener, isBoardIdle, (subscribe) => {
        const { data, updatedAt } = entry.snapshot;
        if (data === undefined || updatedAt === null || now() - updatedAt >= boardFreshMs) void fetchBoard(entry);
        subscribe();
        entry.pollTimer ??= setInterval(() => void fetchBoard(entry), boardPollMs);
      }, () => { entry.graceTimer = setTimeout(() => stopBoardPolling(entry), boardGraceMs); });
    },

    refreshBoard(cwd) {
      if (disposed || !cwd) return;
      const entry = boardEntries.get(cwd);
      if (!entry) return;
      touchLru(boardEntries, cwd, entry);
      void fetchBoard(entry);
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      for (const entry of countsEntries.values()) {
        entry.generation++;
        closeHandle(entry.handle);
      }
      for (const entry of boardEntries.values()) clearInterval(entry.pollTimer);
      for (const entries of [countsEntries, boardEntries]) {
        for (const entry of entries.values()) {
          clearTimeout(entry.graceTimer);
          entry.listeners.clear();
        }
        entries.clear();
      }
    },
  };
}
