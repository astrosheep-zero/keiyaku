import { realpath } from "node:fs/promises";
import { createLeanHostClient, parseHostTarget } from "@getpaseo/client/node/lean";
import { resolvePaseoHome, waitForDaemonReady } from "@getpaseo/server/daemon-files";
import { z } from "zod";
import type { KeiyakuPlugin, PluginSignal } from "@astrosheep/keiyaku/plugin";
import { Akumas, World } from "@astrosheep/keiyaku";

const refreshRpc = { name: "refresh", output: z.object({ woken: z.number().int().nonnegative() }) };
const attachRpc = { name: "attach", output: z.object({ attached: z.boolean() }) };
type HostClient = ReturnType<typeof createLeanHostClient>;
type DirectoryPage = Awaited<ReturnType<HostClient["fetchAgents"]>>;
type Client = Pick<HostClient, "invokePluginRpc" | "updateAgent" | "close"> & {
  fetchAgents(options: Pick<NonNullable<Parameters<HostClient["fetchAgents"]>[0]>, "filter" | "page" | "signal">):
    Promise<Pick<DirectoryPage, "pageInfo"> & {
      entries: { agent: Pick<DirectoryPage["entries"][number]["agent"], "id" | "provider" | "persistence" | "title"> }[];
    }>;
};
const mirrorPersistence = z.object({ version: z.literal(1),
  data: z.object({ world: z.string(), akuId: z.string() }) });

// Rename only: this is also the one-shot backfill path for existing mirrors.
export async function syncMirrorTitles(client: Pick<Client, "fetchAgents" | "updateAgent">,
  path: string, akuId?: string, signal?: AbortSignal): Promise<number> {
  const world = await World.prove(await realpath(path));
  signal?.throwIfAborted();
  const mirrors: { id: string; akuId: string; title: string | null }[] = [];
  let cursor: string | undefined;
  do {
    signal?.throwIfAborted();
    const filter = { includeArchived: true };
    const page = await client.fetchAgents({ filter, ...(signal ? { signal } : {}),
      page: { limit: 200, ...(cursor ? { cursor } : {}) } });
    for (const { agent } of page.entries) {
      if (agent.provider !== "keiyaku" || agent.persistence?.provider !== "keiyaku") continue;
      // Paseo exposes our provider's versioned persistence in public snapshot metadata.
      // Do not decode opaque session IDs or inspect the daemon's storage.
      const parsed = mirrorPersistence.safeParse(agent.persistence.metadata?.pluginProviderPersistence);
      if (!parsed.success || (akuId !== undefined && parsed.data.data.akuId !== akuId)) continue;
      const target = parsed.data.data;
      if (target.world !== world) continue;
      mirrors.push({ id: agent.id, akuId: target.akuId, title: agent.title });
    }
    if (!page.pageInfo.hasMore) break;
    const next = page.pageInfo.nextCursor;
    if (!next || next === cursor) throw new Error("Incomplete mirror directory pagination");
    cursor = next;
  } while (cursor);
  if (mirrors.length === 0) return 0;
  const bindings = await Akumas.of(world).aliases({ akumaIds: mirrors.map((mirror) => mirror.akuId) });
  const names = new Map<string, string[]>();
  for (const binding of bindings) {
    const current = names.get(binding.akumaId) ?? [];
    current.push(binding.alias);
    names.set(binding.akumaId, current);
  }
  // Finish directory pagination and the one Alias snapshot before any renames.
  let updated = 0;
  for (const mirror of mirrors) {
    const bound = names.get(mirror.akuId);
    const title = bound?.length ? `${bound.join(", ")} (${mirror.akuId})` : mirror.akuId;
    if (mirror.title === title) continue;
    signal?.throwIfAborted();
    await client.updateAgent(mirror.id, { name: title });
    updated++;
  }
  return updated;
}
async function connect(signal: AbortSignal): Promise<Client> {
  const home = resolvePaseoHome({ PASEO_HOME: process.env.PASEO_HOME });
  const { ownerEndpoint } = await waitForDaemonReady(home, { timeoutMs: 1000, signal });
  signal.throwIfAborted();
  if (!ownerEndpoint || parseHostTarget(ownerEndpoint).kind !== "socket") {
    throw new Error("Paseo mirror forwarding requires a local owner socket; upgrade Paseo");
  }
  const client = createLeanHostClient(ownerEndpoint, {
    clientId: "keiyaku-paseo-bridge", clientType: "cli",
    connectTimeoutMs: 1000, reconnect: { enabled: false },
  });
  const abort = () => { void client.close(); };
  signal.addEventListener("abort", abort, { once: true });
  try { await client.connect(); signal.throwIfAborted(); return client; }
  catch (error) { await client.close(); throw error; }
  finally { signal.removeEventListener("abort", abort); }
}

// Manual backfill owns its connection. Close and all in-flight work are awaited.
export async function backfillMirrorTitles(path: string, akuId?: string,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  openClient: (signal: AbortSignal) => Promise<Client> = connect): Promise<number> {
  const connected = await openClient(signal);
  let closing: Promise<void> | undefined;
  const close = () => closing ??= connected.close();
  const abort = () => { void close().catch(() => {}); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    return await syncMirrorTitles(connected, path, akuId, signal);
  } finally {
    signal.removeEventListener("abort", abort);
    await close();
  }
}

export function createForwarder(openClient: (signal: AbortSignal) => Promise<Client> = connect): KeiyakuPlugin {
  return {
    manifest: { id: "paseo", apiVersion: 1 },
    async activate(context) {
      const world = await realpath(context.world);
      type Connection = { client?: Promise<Client>; keepOnFailure?: true };
      const body: Connection = {};
      const close = async (connection: Connection) => {
        const previous = connection.client;
        delete connection.client;
        await previous?.then((connected) => connected.close()).catch(() => {});
      };
      const hint = async (
        connection: Connection,
        rpc: typeof refreshRpc | typeof attachRpc,
        input: { world: string; akuId: string; unarchive?: boolean; titleOnly?: boolean },
        cancellation?: AbortSignal,
      ) => {
        const signal = AbortSignal.any([AbortSignal.timeout(1500), ...(cancellation ? [cancellation] : [])]);
        signal.throwIfAborted();
        const pending = connection.client ??= openClient(signal);
        let abort!: () => void;
        try {
          return await Promise.race([
            (async () => {
              const connected = await pending;
              signal.throwIfAborted();
              return rpc.output.parse(await connected.invokePluginRpc("keiyaku-paseo", rpc.name, input));
            })(),
            new Promise<never>((_, reject) => {
              abort = () => reject(signal.reason);
              signal.addEventListener("abort", abort, { once: true });
            }),
          ]);
        } catch (error) {
          if (!connection.keepOnFailure && connection.client === pending) void close(connection);
          // The host owns the single diagnostic and non-authoritative silence.
          throw error;
        } finally { signal.removeEventListener("abort", abort); }
      };
      const refresh = async (event: PluginSignal, cancellation?: AbortSignal) => {
        // Reports can come from a short-lived process that never sees Body end.
        const report = event.kind === "akuma.reported";
        const connection: Connection = report ? {} : body;
        const target = { world, akuId: event.akumaId };
        try {
          try { await hint(connection, attachRpc, target, cancellation); }
          finally {
            const input = report || event.kind === "akuma.turn-started" ? { ...target, unarchive: !report } : target;
            await hint(connection, refreshRpc, input, cancellation);
          }
        } finally {
          if (report || event.kind === "akuma.body-ended") await close(connection);
        }
      };
      return { signals: {
        async "akuma.alias-moved"({ akumaId, previousAkumaId }, cancellation) {
          const ids = new Set([akumaId, previousAkumaId ?? akumaId]);
          const connection: Connection = { keepOnFailure: true };
          try {
            const results = await Promise.allSettled([...ids].map((akuId) =>
              hint(connection, refreshRpc, { world, akuId, titleOnly: true }, cancellation)));
            for (const result of results) if (result.status === "rejected") throw result.reason;
          } finally { await close(connection); }
        },
        "akuma.turn-started": refresh,
        "akuma.reported": refresh,
        "akuma.turn-outcome": refresh,
        "akuma.body-ended": refresh,
      } };
    },
  };
}
export default createForwarder();
