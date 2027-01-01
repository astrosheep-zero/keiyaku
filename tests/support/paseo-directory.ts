import type { OwnedSubscription, PaseoAgent, PaseoAgentListOptions, PaseoAgentListResult, SubscriptionObserver } from "@getpaseo/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";

type Snapshot = Awaited<OwnedSubscription<PaseoAgentListResult>["ready"]>;
type Options = Parameters<DaemonClient["observeAgents"]>[0];
const state = () => ({ snapshot: undefined as Snapshot | undefined,
  observers: new Set<SubscriptionObserver<Snapshot>>(), disposed: false });
type State = ReturnType<typeof state>;

export function page(options: PaseoAgentListOptions, entries: readonly PaseoAgent[]): PaseoAgentListResult {
  const offset = Number(options.page?.cursor ?? 0), limit = options.page?.limit ?? 200, hasMore = offset + limit < entries.length;
  return { requestId: "page", entries: entries.slice(offset, offset + limit).map(agent => ({ agent, project: null })),
    pageInfo: { hasMore, nextCursor: hasMore ? String(offset + limit) : null, prevCursor: null } };
}

/** Current owned-directory contract: reconnect replaces the snapshot and ID;
 * ready resolves once, and late listeners receive the current snapshot. */
export function directorySubscriptions(fetch: (options: Options) => Promise<PaseoAgentListResult>) {
  let serial = 0, releases = 0;
  const active = new Set<State>();
  function observeAgents(options: Options): OwnedSubscription<PaseoAgentListResult> {
    const current = state();
    const ready = fetch(options).then(result => {
      const snapshot = { ...result, subscriptionId: `directory-${++serial}` };
      if (!current.disposed) {
        current.snapshot = snapshot;
        for (const observer of current.observers) observer.snapshot(snapshot);
      }
      return snapshot;
    });
    active.add(current);
    const abort = () => { void subscription.release(); };
    const subscription: OwnedSubscription<PaseoAgentListResult> = {
      get subscriptionId() { return current.snapshot?.subscriptionId ?? null; },
      ready,
      subscribe(observer) {
        if (current.disposed) throw new Error("Subscription released");
        current.observers.add(observer);
        if (current.snapshot) observer.snapshot(current.snapshot);
        return () => { current.observers.delete(observer); };
      },
      async release() {
        if (current.disposed) return;
        current.disposed = true;
        releases++;
        active.delete(current);
        current.observers.clear();
        current.snapshot = undefined;
        options?.signal?.removeEventListener("abort", abort);
      },
    };
    void ready.catch(abort);
    if (options?.signal?.aborted) abort();
    else options?.signal?.addEventListener("abort", abort, { once: true });
    return subscription;
  }
  return {
    observeAgents,
    async getProvidersSnapshot() { return { entries: [] }; },
    update(payload: Extract<SessionOutboundMessage, { type: "agent_update" }>["payload"]) {
      for (const { snapshot, observers } of active) {
        if (!snapshot) continue;
        for (const observer of observers) observer.update({
          type: "agent_update", payload: { ...payload, subscriptionId: snapshot.subscriptionId },
        });
      }
    },
    disconnect() { active.forEach(current => { current.snapshot = undefined; }); },
    reconnect() {
      active.forEach(current => {
        current.snapshot = { requestId: "reconnected", subscriptionId: `directory-${++serial}`, entries: [],
          pageInfo: { hasMore: true, nextCursor: "partial", prevCursor: null } };
        [...current.observers].forEach(observer => observer.snapshot(current.snapshot!));
      });
    },
    error(error: unknown) { active.forEach(current => current.observers.forEach(observer => observer.error?.(error))); },
    releases: () => releases,
    listeners: () => [...active].reduce((count, current) => count + current.observers.size, 0),
  };
}
