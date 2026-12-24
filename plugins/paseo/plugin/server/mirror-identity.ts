import { realpath } from "node:fs/promises";
import type { PaseoAgent } from "@getpaseo/client";
import { z } from "zod";

const antigravityPersistence = z.object({
  version: z.literal(1),
  data: z.object({
    conversationId: z.string().min(1).optional(),
    sessionId: z.string().min(1).optional(),
  }),
});

export function persistedNativeIdentity(agent: PaseoAgent) {
  const persistence = agent.persistence;
  if (!persistence) return undefined;
  const provider = persistence.metadata?.provider ?? persistence.provider;
  if (typeof provider !== "string") return undefined;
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

export function persistedMirrorIdentity(agent: PaseoAgent): { world: string; akuId: string } | undefined {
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
