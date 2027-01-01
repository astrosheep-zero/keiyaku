import { realpath } from "node:fs/promises";
import type { PaseoAgent, PaseoApi } from "@getpaseo/client";
import { z } from "zod";
import { raceAbort, type AliasBinding, type AliasesReader } from "./transport.js";

const antigravityPersistence = z.object({
  version: z.literal(1),
  data: z.object({
    conversationId: z.string().min(1).optional(),
    sessionId: z.string().min(1).optional(),
  }),
});

export type ProviderBases = ReadonlyMap<string, string>;

export function resolveProvider(provider: string, bases?: ProviderBases): string | undefined {
  const seen = new Set<string>();
  while (bases?.has(provider)) {
    if (seen.has(provider)) return undefined;
    seen.add(provider);
    provider = bases.get(provider)!;
  }
  return provider;
}

export function persistedNativeIdentity(agent: Pick<PaseoAgent, "persistence">, bases?: ProviderBases) {
  const persistence = agent.persistence;
  if (!persistence) return undefined;
  const raw = persistence.metadata?.provider ?? persistence.provider;
  if (typeof raw !== "string") return undefined;
  const provider = resolveProvider(raw, bases);
  if (provider === undefined) return undefined;
  if (provider === "antigravity") {
    // Paseo's sessionId is an opaque plugin resume handle for this provider.
    const parsed = antigravityPersistence.safeParse(persistence.metadata?.pluginProviderPersistence);
    if (!parsed.success) return undefined;
    const { conversationId, sessionId } = parsed.data.data;
    // Legacy Stream JSON and ACP persist the same native identity under different keys.
    if (conversationId !== undefined && sessionId !== undefined && conversationId !== sessionId) return undefined;
    const nativeId = sessionId ?? conversationId;
    return nativeId === undefined ? undefined : { provider, sessionId: nativeId };
  }
  return persistence.sessionId ? { provider, sessionId: persistence.sessionId } : undefined;
}

const mirrorPersistence = z.object({ version: z.literal(1),
  data: z.object({ world: z.string(), akuId: z.string() }) });

export function persistedMirrorIdentity(agent: Pick<PaseoAgent, "provider" | "persistence">): { world: string; akuId: string } | undefined {
  if (agent.provider !== "keiyaku" || agent.persistence?.provider !== "keiyaku") return undefined;
  const parsed = mirrorPersistence.safeParse(agent.persistence.metadata?.pluginProviderPersistence);
  return parsed.success && parsed.data.data.world.length > 0 && parsed.data.data.akuId.length > 0
    ? parsed.data.data : undefined;
}

export async function matchesCanonicalMirror(agent: PaseoAgent, world: string, akuId: string, includeArchived = false): Promise<boolean> {
  if (agent.archivedAt && !includeArchived) return false;
  const identity = persistedMirrorIdentity(agent);
  if (!identity || identity.akuId !== akuId) return false;
  try {
    return await realpath(identity.world) === world;
  } catch {
    return false;
  }
}

export function formatMirrorTitle(akuId: string, bindings: readonly AliasBinding[]): string {
  const bound = bindings.filter(binding => binding.akumaId === akuId).map(binding => binding.alias);
  return bound.length ? `${bound.join(", ")} (${akuId})` : akuId;
}

export async function resolveMirrorTitle(world: string, akuId: string, readAliases: AliasesReader | undefined,
  signal: AbortSignal): Promise<string | undefined> {
  if (!readAliases) return undefined;
  try {
    return formatMirrorTitle(akuId, await raceAbort(signal, () => readAliases(world, [akuId], signal)));
  } catch (error) {
    console.warn(`Keiyaku mirror aliases unavailable for ${akuId}: ${String(error)}`);
    return undefined;
  }
}

export async function syncMirrorTitle(paseo: PaseoApi, agent: Pick<PaseoAgent, "id" | "title">,
  world: string, akuId: string, readAliases: AliasesReader | undefined, signal: AbortSignal): Promise<void> {
  if (!readAliases || signal.aborted) return;
  try {
    // Paseo 0.23.2+ exposes update; 0.22.x still supplies the rest of the handle.
    const handle = paseo.agents.ref(agent.id) as ReturnType<PaseoApi["agents"]["ref"]> &
      Readonly<{ update?(patch: Readonly<{ title?: string }>): Promise<void> }>;
    if (!handle.update) return;
    const title = await resolveMirrorTitle(world, akuId, readAliases, signal);
    if (title !== undefined && title !== agent.title)
      await raceAbort(signal, () => handle.update?.({ title }));
  } catch (error) {
    console.warn(`Keiyaku mirror title update failed for ${akuId}: ${String(error)}`);
  }
}
