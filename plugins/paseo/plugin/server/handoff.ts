import type { PaseoApi } from "@getpaseo/client";
import type { PluginHookContext, PluginServerContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";

type ObservedSession = Readonly<{
  observe(reannounce?: boolean): Promise<void>;
  registered?(signal: AbortSignal): Promise<void>;
}>;
type Attempt = {
  agentId: string;
  reason: PluginSessionOpenRequest["reason"];
  controller: AbortController;
  timer: ReturnType<typeof setTimeout>;
  unsubscribeContext: () => void;
  subscription?: Awaited<ReturnType<PaseoApi["agents"]["list"]>>["subscription"];
  session?: ObservedSession;
  ready: boolean;
  syncing: boolean;
  active: boolean;
  cleanup?: Promise<void>;
};
const ATTEMPT_TIMEOUT_MS = 90_000;

export function registerRegistrationHooks(server: Pick<PluginServerContext, "before" | "on" | "addHook">,
  handoff: ReturnType<typeof createRegistrationHandoff>): () => void {
  const removeBefore = server.before("agent.session_open", ({ request }, context) => handoff.beforeOpen(request, context));
  const removeCreated = server.addHook("agent.create.after", async ({ agent }) => {
    if (agent.provider === "keiyaku") await handoff.created(agent.id);
  });
  const removeArchived = server.on("agent.archived", ({ agent }) => handoff.closed(agent.id));
  const removeClosed = server.on("agent.closed", ({ agent }) => handoff.closed(agent.id));
  return () => { removeBefore(); removeCreated(); removeArchived(); removeClosed(); };
}

export function createRegistrationHandoff() {
  const attempts = new Map<string, Attempt>();
  const release = (attempt: Attempt): Promise<void> => {
    if (attempt.cleanup) return attempt.cleanup;
    if (!attempt.active) return Promise.resolve();
    attempt.active = false;
    clearTimeout(attempt.timer);
    attempt.controller.abort();
    attempt.unsubscribeContext();
    if (attempts.get(attempt.agentId) === attempt) attempts.delete(attempt.agentId);
    attempt.cleanup = attempt.subscription?.release().catch((error: unknown) => {
      console.warn(`Keiyaku mirror registration subscription cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
    }) ?? Promise.resolve();
    return attempt.cleanup;
  };
  const synchronize = async (attempt: Attempt): Promise<void> => {
    const { session } = attempt;
    if (!attempt.active || attempt.syncing || !attempt.ready || !session) return;
    attempt.syncing = true;
    try {
      if (session.registered) await session.registered(attempt.controller.signal);
      else await session.observe(true);
    } catch (error) {
      console.warn(`Keiyaku mirror registration synchronization failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally { await release(attempt); }
  };
  const update = (attempt: Attempt, message: SessionOutboundMessage): void => {
    if (!attempt.active || !attempt.ready || attempt.syncing || message.type !== "agent_update" || message.payload.kind !== "upsert") return;
    const { agent } = message.payload;
    if (agent.id !== attempt.agentId || agent.provider !== "keiyaku" || agent.status !== "idle" || agent.archivedAt) return;
    // The host emits idle just before subscribing to the provider session.
    queueMicrotask(() => { void synchronize(attempt); });
  };

  return {
    async beforeOpen(request: PluginSessionOpenRequest, context: PluginHookContext): Promise<void> {
      if (request.provider !== "keiyaku") return;
      const agentId = request.agentId;
      if (!agentId) return;
      const prior = attempts.get(agentId);
      if (prior) await release(prior);
      const controller = new AbortController();
      let attempt!: Attempt;
      const abortFromContext = () => { void release(attempt); };
      context.signal.addEventListener("abort", abortFromContext, { once: true });
      attempt = {
        agentId, reason: request.reason, controller, timer: setTimeout(() => release(attempt), ATTEMPT_TIMEOUT_MS),
        unsubscribeContext: () => context.signal.removeEventListener("abort", abortFromContext),
        ready: false, syncing: false, active: true,
      };
      attempts.set(agentId, attempt);
      if (context.signal.aborted) {
        await release(attempt);
        return;
      }
      try {
        const result = await context.paseo.agents.list({ filter: { includeArchived: true, includeBackground: true },
          page: { limit: 1 }, subscribe: {}, signal: controller.signal });
        const subscription = result.subscription;
        if (!subscription) throw new Error("Paseo did not establish the agent directory subscription");
        attempt.subscription = subscription;
        if (!attempt.active) {
          await subscription.release();
          return;
        }
        subscription.subscribe({ snapshot: () => {}, update: (message) => update(attempt, message) });
      } catch (error) {
        // Fresh creation still has the post-registration hook if directory
        // observation could not be established.
        if (attempt.reason !== "create") await release(attempt);
        console.warn(`Keiyaku mirror registration observation unavailable: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
    bind(agentId: string | undefined, session: ObservedSession) {
      const attempt = agentId ? attempts.get(agentId) : undefined;
      if (!attempt?.active || attempt.session) return;
      attempt.session = session;
      return { signal: attempt.controller.signal, ready: () => { attempt.ready = true; } };
    },
    async created(agentId: string): Promise<void> {
      const attempt = attempts.get(agentId);
      if (attempt?.reason === "create" && attempt.session?.registered) await synchronize(attempt);
    },
    providerClosed(agentId: string | undefined, session: ObservedSession): Promise<void> {
      const attempt = agentId ? attempts.get(agentId) : undefined;
      return attempt?.session === session ? release(attempt) : Promise.resolve();
    },
    closed(agentId: string): Promise<void> {
      const attempt = attempts.get(agentId);
      return attempt ? release(attempt) : Promise.resolve();
    },
    async close(): Promise<void> {
      await Promise.all([...attempts.values()].map(release));
    },
  };
}
