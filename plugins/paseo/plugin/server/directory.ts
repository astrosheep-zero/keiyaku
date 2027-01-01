import { realpath } from "node:fs/promises";
import type { OwnedSubscription, PaseoAgent, PaseoAgentListResult, PaseoApi } from "@getpaseo/client";
import { persistedMirrorIdentity, persistedNativeIdentity, type ProviderBases } from "./mirror-identity.js";
import { raceAbort } from "./transport.js";

const FILTER = { includeArchived: true, includeBackground: true };
const STATUS_GROUPS: PaseoAgent["status"][][] = [["running", "initializing"], ["idle", "error", "closed"]];
const MAX_BUFFERED_AGENTS = 4096;
type ProviderEntry = Readonly<{ provider: string; extends?: string }>;
const providerBases = (entries: readonly ProviderEntry[]): ProviderBases =>
  new Map(entries.flatMap(({ provider, extends: base }) => typeof base === "string" && base.length ? [[provider, base]] : []));
const sameBases = (left: ProviderBases, right: ProviderBases): boolean =>
  left.size === right.size && [...left].every(([provider, base]) => right.get(provider) === base);
type StoredAgent = Pick<PaseoAgent, "id" | "archivedAt" | "status" | "updatedAt" | "title" | "provider" | "persistence">;
const storedAgent = ({ id, archivedAt, status, updatedAt, title, provider, persistence }: PaseoAgent): StoredAgent =>
  ({ id, archivedAt, status, updatedAt, title, provider, persistence });
type Candidate = Readonly<Pick<PaseoAgent, "id" | "archivedAt" | "status">>;
type Fact = Candidate & Readonly<{
  updatedAt: string;
  title: string | null;
  native?: { provider: string; sessionId: string };
  mirror?: { world: string; akuId: string };
}>;
type MirrorListener = (id: string, fact: Fact | undefined) => void;
type Generation = {
  controller: AbortController;
  subscription?: OwnedSubscription<PaseoAgentListResult>;
  unsubscribe?: () => void;
  subscriptionId?: string;
  complete: boolean;
  bases: ProviderBases;
  providerRevision: number;
  agents: Map<string, StoredAgent>;
  facts: Map<string, Fact>;
  members: Map<string, Set<string>>;
  revisions: Map<string, number>;
  buffered: Map<string, StoredAgent | undefined>;
  listeners: Set<MirrorListener>;
  seed: Promise<void>;
};

export class StaleDirectory extends Error {
  constructor(message = "Paseo directory evidence changed") { super(message); }
}

function fact(agent: StoredAgent, bases: ProviderBases): Fact {
  const native = persistedNativeIdentity(agent, bases);
  const mirror = persistedMirrorIdentity(agent);
  return { id: agent.id, archivedAt: agent.archivedAt, status: agent.status, updatedAt: agent.updatedAt,
    title: agent.title ?? null,
    ...(native ? { native } : {}),
    ...(mirror ? { mirror } : {}),
  };
}
const nativeKey = (provider: string, sessionId: string) => JSON.stringify(["native", provider, sessionId]);
const mirrorKey = (akuId: string) => JSON.stringify(["mirror", akuId]);
const keys = (value: Fact) => [
  ...(value.native ? [nativeKey(value.native.provider, value.native.sessionId)] : []),
  ...(value.mirror ? [mirrorKey(value.mirror.akuId)] : []),
];
const identity = ({ updatedAt: _updatedAt, status: _status, title: _title, ...value }: Fact) => JSON.stringify(value);

function membersOf(generation: Generation, key: string): Fact[] {
  return [...generation.members.get(key) ?? []].map(id => generation.facts.get(id)!);
}

async function matchingMirrors(values: Fact[], world: string, akuId: string): Promise<Candidate[]> {
  const matching: Candidate[] = [];
  for (const value of values) {
    let canonical: string;
    try { canonical = await realpath(value.mirror!.world); }
    catch { throw new Error(`unreadable mirror World for ${akuId}`); }
    if (canonical === world) matching.push(value);
  }
  return matching;
}

/** One activation owns this directory, independently of registration handoff. */
export function createDirectoryIndex(activation?: PaseoApi) {
  let current: Generation | undefined;
  let externalBases: ProviderBases | undefined;
  let closed = false;
  const jobs = new Set<Promise<unknown>>();
  const track = <T>(job: Promise<T>): Promise<T> => {
    jobs.add(job);
    void job.finally(() => jobs.delete(job)).catch(() => {});
    return job;
  };
  const release = (subscription: OwnedSubscription<PaseoAgentListResult>) => track(subscription.release().catch((error: unknown) => {
    console.warn(`Keiyaku directory subscription cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
  }));
  function retire(generation: Generation, reason: unknown = new StaleDirectory()): void {
    if (current === generation) current = undefined;
    generation.complete = false;
    generation.controller.abort(reason);
    generation.unsubscribe?.();
    delete generation.unsubscribe;
    const subscription = generation.subscription;
    delete generation.subscription;
    if (subscription) void release(subscription);
    generation.buffered.clear();
  }
  const connected = (generation: Generation) => Boolean(generation.subscriptionId) &&
    generation.subscription?.subscriptionId === generation.subscriptionId;

  function check(generation: Generation): void {
    generation.controller.signal.throwIfAborted();
    if (!connected(generation)) {
      retire(generation);
      throw new StaleDirectory("Paseo directory connection changed");
    }
  }
  function replace(generation: Generation, id: string, value?: Fact, nativeOnly = false): void {
    const prior = generation.facts.get(id);
    if (nativeOnly) {
      const oldKey = prior?.native && nativeKey(prior.native.provider, prior.native.sessionId);
      const newKey = value?.native && nativeKey(value.native.provider, value.native.sessionId);
      if (oldKey === newKey) return;
      if (oldKey) {
        const members = generation.members.get(oldKey)!;
        members.delete(id);
        if (!members.size) generation.members.delete(oldKey);
        generation.revisions.set(oldKey, (generation.revisions.get(oldKey) ?? 0) + 1);
      }
      if (newKey) {
        let members = generation.members.get(newKey);
        if (!members) generation.members.set(newKey, members = new Set());
        members.add(id);
        generation.revisions.set(newKey, (generation.revisions.get(newKey) ?? 0) + 1);
      }
      if (value && keys(value).length) generation.facts.set(id, value);
      else generation.facts.delete(id);
      return;
    }
    if (prior && value && identity(prior) === identity(value)) {
      generation.facts.set(id, value);
      return;
    }
    const affected = new Set([...(prior ? keys(prior) : []), ...(value ? keys(value) : [])]);
    if (prior) for (const key of keys(prior)) {
      const members = generation.members.get(key)!;
      members.delete(id);
      if (!members.size) generation.members.delete(key);
    }
    generation.facts.delete(id);
    if (value && keys(value).length) {
      generation.facts.set(id, value);
      for (const key of keys(value)) {
        let members = generation.members.get(key);
        if (!members) generation.members.set(key, members = new Set());
        members.add(id);
      }
    }
    for (const key of affected) generation.revisions.set(key, (generation.revisions.get(key) ?? 0) + 1);
  }
  async function bootstrap(generation: Generation, paseo: PaseoApi): Promise<void> {
    const signal = AbortSignal.any([generation.controller.signal, AbortSignal.timeout(4000)]);
    try {
      if (externalBases !== undefined) generation.bases = externalBases;
      else {
        const snapshot = await raceAbort(signal, () => paseo.providers.snapshot());
        generation.controller.signal.throwIfAborted();
        generation.bases = externalBases ?? providerBases((snapshot.entries ?? []) as readonly ProviderEntry[]);
      }
      // The owned stream covers the filter, regardless of this bounded page.
      const result = await raceAbort(signal, () => track(paseo.agents.list({ filter: FILTER,
        page: { limit: 1 }, subscribe: {}, signal: generation.controller.signal }).then((result) => {
        if (generation.controller.signal.aborted) {
          void release(result.subscription);
          throw new StaleDirectory();
        }
        generation.subscription = result.subscription;
        return result;
      })));
      const unsubscribe = result.subscription.subscribe({
        snapshot(snapshot) {
          if (generation.controller.signal.aborted) return;
          if (generation.subscriptionId !== undefined) { retire(generation); return; }
          generation.subscriptionId = snapshot.subscriptionId;
        },
        update(message) {
          if (generation.controller.signal.aborted || message.type !== "agent_update") return;
          try {
            check(generation);
            const update = message.payload;
            const id = update.kind === "upsert" ? update.agent.id : update.agentId;
            const stored = update.kind === "upsert" ? storedAgent(update.agent) : undefined;
            if (generation.complete) {
              if (stored?.persistence) generation.agents.set(id, stored);
              else generation.agents.delete(id);
              const value = stored && fact(stored, generation.bases);
              replace(generation, id, value);
              for (const listener of generation.listeners) listener(id, value);
            } else {
              generation.buffered.set(id, stored);
              if (generation.buffered.size > MAX_BUFFERED_AGENTS) retire(generation, new StaleDirectory("Paseo directory bootstrap update overflow"));
            }
          } catch (error) { retire(generation, error); }
        },
        error(error) { retire(generation, error); },
      });
      generation.unsubscribe = unsubscribe;
      if (generation.controller.signal.aborted) { unsubscribe(); delete generation.unsubscribe; }
      check(generation);
      const staged = new Map<string, StoredAgent>();
      for (const statuses of STATUS_GROUPS) {
        const seen = new Set<string>();
        let cursor: string | undefined;
        for (;;) {
          const page = await raceAbort(signal, () => paseo.agents.list({ filter: { ...FILTER, statuses }, signal,
            page: { limit: 200, ...(cursor ? { cursor } : {}) } }));
          check(generation);
          for (const { agent } of page.entries) {
            const value = storedAgent(agent);
            const prior = staged.get(value.id);
            if (!prior || Date.parse(value.updatedAt) >= Date.parse(prior.updatedAt)) staged.set(value.id, value);
          }
          if (!page.pageInfo.hasMore) break;
          const next = page.pageInfo.nextCursor;
          if (!next || seen.has(next)) throw new Error("incomplete Paseo agent directory pagination");
          seen.add(next);
          cursor = next;
        }
      }
      for (const [id, value] of generation.buffered) {
        if (!value) {
          if (staged.has(id)) throw new StaleDirectory("unordered Paseo directory removal during bootstrap");
        } else {
          const prior = staged.get(id);
          // OwnedSubscription replays updates from before page reads. Never let
          // an older replay undo a newer page; equal conflicting facts cannot prove identity.
          if (prior) {
            const order = Date.parse(value.updatedAt) - Date.parse(prior.updatedAt);
            if (order < 0) continue;
            if (!(order > 0) && identity(fact(prior, generation.bases)) !== identity(fact(value, generation.bases)))
              throw new StaleDirectory("conflicting Paseo directory bootstrap facts");
          }
          staged.set(id, value);
        }
      }
      check(generation);
      for (const value of staged.values()) {
        if (value.persistence) generation.agents.set(value.id, value);
        replace(generation, value.id, fact(value, generation.bases));
      }
      generation.buffered.clear();
      generation.complete = true;
    } catch (error) {
      retire(generation, error);
      throw error;
    }
  }
  return {
    setProviders(entries: readonly ProviderEntry[]): void {
      externalBases = providerBases(entries);
      if (current && !sameBases(current.bases, externalBases)) {
        current.bases = externalBases;
        current.providerRevision++;
        if (current.complete) for (const [id, agent] of current.agents)
          replace(current, id, fact(agent, current.bases), true);
      }
    },
    async read(paseo: PaseoApi, signal: AbortSignal) {
      signal.throwIfAborted();
      if (closed) throw new Error("Keiyaku directory index is closed");
      if (current?.complete) {
        try { check(current); } catch { /* Ordinary demand rebuilds disconnected evidence. */ }
      }
      if (!current) {
        const generation: Generation = { controller: new AbortController(), complete: false, bases: new Map(),
          providerRevision: 0, agents: new Map(), facts: new Map(),
          members: new Map(), revisions: new Map(), buffered: new Map(), listeners: new Set(), seed: Promise.resolve() };
        current = generation;
        generation.seed = track(bootstrap(generation, activation ?? paseo));
      }
      const generation = current;
      await raceAbort(signal, () => generation.seed);
      check(generation);
      const watched = new Map<string, { revision: number; count: number }>();
      let watchedProviderRevision: number | undefined;
      function assertCurrent(): void {
        signal.throwIfAborted();
        check(generation);
        if (watchedProviderRevision !== undefined && watchedProviderRevision !== generation.providerRevision) throw new StaleDirectory();
        for (const [key, { revision }] of watched) if ((generation.revisions.get(key) ?? 0) !== revision) throw new StaleDirectory();
      }
      function candidates(key: string): Fact[] {
        assertCurrent();
        const members = generation.members.get(key);
        watched.set(key, { revision: generation.revisions.get(key) ?? 0, count: members?.size ?? 0 });
        return membersOf(generation, key);
      }
      function changed(message: string): never {
        assertCurrent();
        retire(generation);
        throw new StaleDirectory(message);
      }
      return {
        signal: generation.controller.signal,
        assertCurrent,
        nativeIdentity(agent: PaseoAgent) {
          watchedProviderRevision ??= generation.providerRevision;
          assertCurrent();
          return persistedNativeIdentity(agent, generation.bases);
        },
        recoveryMirrors() {
          assertCurrent();
          return [...generation.facts.values()].flatMap(({ id, mirror, status, archivedAt }) =>
            mirror && !archivedAt ? [{ id, status, ...mirror }] : []);
        },
        onMirrorChange(listener: MirrorListener) {
          assertCurrent();
          generation.listeners.add(listener);
          return () => generation.listeners.delete(listener);
        },
        current(id: string) {
          assertCurrent();
          return generation.facts.get(id);
        },
        native(provider: string, sessionId: string): readonly Candidate[] {
          watchedProviderRevision ??= generation.providerRevision;
          return candidates(nativeKey(provider, sessionId));
        },
        async mirrors(world: string, akuId: string): Promise<readonly Candidate[]> {
          const matching = await matchingMirrors(candidates(mirrorKey(akuId)), world, akuId);
          assertCurrent();
          return matching;
        },
        async refresh(id: string, role: "parent" | "mirror"): Promise<PaseoAgent> {
          const result = await raceAbort(signal, () => paseo.agents.ref(id).refresh());
          assertCurrent();
          if (!result) return changed(`${role} ${id} ${role === "parent" ? "does not exist" : "disappeared"}`);
          if (result.agent.id !== id) return changed(`${role} ${id} changed identity`);
          return result.agent;
        },
        changed,
        created(agent: PaseoAgent): void {
          signal.throwIfAborted();
          check(generation);
          const value = fact(agent, generation.bases);
          const ownKey = mirrorKey(value.mirror!.akuId);
          for (const [key, { revision, count }] of watched) {
            const latest = generation.revisions.get(key) ?? 0;
            if (latest === revision) continue;
            // The host may publish our creation before its response. Accept only
            // that single addition, preserving every other watched identity.
            const members = generation.members.get(key);
            const published = generation.facts.get(value.id);
            if (key !== ownKey || latest !== revision + 1 || !published || identity(published) !== identity(value) ||
              members?.size !== count + 1) throw new StaleDirectory();
          }
          if (agent.persistence) generation.agents.set(agent.id, storedAgent(agent));
          else generation.agents.delete(agent.id);
          replace(generation, agent.id, value);
          watched.set(ownKey, { revision: generation.revisions.get(ownKey) ?? 0, count: generation.members.get(ownKey)!.size });
          assertCurrent();
        },
      };
    },
    /** Local discovery only. Never bootstrap or reconnect on a board read. */
    async peekMirror(world: string, akuId: string): Promise<string | undefined> {
      const generation = current;
      if (!generation?.complete || !connected(generation)) return undefined;
      const key = mirrorKey(akuId);
      const revision = generation.revisions.get(key);
      const matches = await matchingMirrors(membersOf(generation, key), world, akuId).catch(() => []);
      if (!generation.complete || !connected(generation) ||
        generation.revisions.get(key) !== revision || matches.length !== 1) return undefined;
      return matches[0]!.archivedAt ? undefined : matches[0]!.id;
    },
    async close(): Promise<void> {
      closed = true;
      if (current) retire(current, new Error("Keiyaku directory index is closed"));
      while (jobs.size) await Promise.allSettled([...jobs]);
    },
  };
}
export type DirectoryIndex = ReturnType<typeof createDirectoryIndex>;
export type DirectoryEvidence = Awaited<ReturnType<DirectoryIndex["read"]>>;
