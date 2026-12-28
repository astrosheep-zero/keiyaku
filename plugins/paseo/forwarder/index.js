import { realpath } from "node:fs/promises";
import { createLeanHostClient, parseHostTarget } from "@getpaseo/client/node/lean";
import { resolvePaseoHome, waitForDaemonReady } from "@getpaseo/server/daemon-files";
import { z } from "zod";
import { Akumas, World } from "@astrosheep/keiyaku";
const refreshRpc = { name: "refresh", output: z.object({ woken: z.number().int().nonnegative() }) };
const attachRpc = { name: "attach", output: z.object({ attached: z.boolean() }) };
const mirrorPersistence = z.object({ version: z.literal(1),
    data: z.object({ world: z.string(), akuId: z.string() }) });
// Rename only: this is also the one-shot backfill path for existing mirrors.
export async function syncMirrorTitles(client, path, akuId, signal) {
    const world = await World.prove(await realpath(path));
    signal?.throwIfAborted();
    const mirrors = [];
    let cursor;
    do {
        signal?.throwIfAborted();
        const filter = { includeArchived: true };
        const page = await client.fetchAgents({ filter, ...(signal ? { signal } : {}),
            page: { limit: 200, ...(cursor ? { cursor } : {}) } });
        for (const { agent } of page.entries) {
            if (agent.provider !== "keiyaku" || agent.persistence?.provider !== "keiyaku")
                continue;
            // Paseo exposes our provider's versioned persistence in public snapshot metadata.
            // Do not decode opaque session IDs or inspect the daemon's storage.
            const parsed = mirrorPersistence.safeParse(agent.persistence.metadata?.pluginProviderPersistence);
            if (!parsed.success || (akuId !== undefined && parsed.data.data.akuId !== akuId))
                continue;
            const target = parsed.data.data;
            if (target.world !== world)
                continue;
            mirrors.push({ id: agent.id, akuId: target.akuId, title: agent.title });
        }
        if (!page.pageInfo.hasMore)
            break;
        const next = page.pageInfo.nextCursor;
        if (!next || next === cursor)
            throw new Error("Incomplete mirror directory pagination");
        cursor = next;
    } while (cursor);
    if (mirrors.length === 0)
        return 0;
    const bindings = await Akumas.of(world).aliases({ akumaIds: mirrors.map((mirror) => mirror.akuId) });
    const names = new Map();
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
        if (mirror.title === title)
            continue;
        signal?.throwIfAborted();
        await client.updateAgent(mirror.id, { name: title });
        updated++;
    }
    return updated;
}
async function connect(signal) {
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
    try {
        await client.connect();
        signal.throwIfAborted();
        return client;
    }
    catch (error) {
        await client.close();
        throw error;
    }
    finally {
        signal.removeEventListener("abort", abort);
    }
}
// A title attempt owns its short-lived connection, so canceling it cannot retire
// the successful runtime RPC connection. Close and all in-flight work are awaited.
export async function backfillMirrorTitles(path, akuId, signal = AbortSignal.timeout(30_000), openClient = connect) {
    const connected = await openClient(signal);
    let closing;
    const close = () => closing ??= connected.close();
    const abort = () => { void close().catch(() => { }); };
    signal.addEventListener("abort", abort, { once: true });
    try {
        signal.throwIfAborted();
        return await syncMirrorTitles(connected, path, akuId, signal);
    }
    finally {
        signal.removeEventListener("abort", abort);
        await close();
    }
}
export function createForwarder(openClient = connect) {
    return {
        manifest: { id: "paseo", apiVersion: 1 },
        async activate(context) {
            const world = await realpath(context.world);
            let client;
            const hint = async (rpc, input, cancellation) => {
                const signal = AbortSignal.any([AbortSignal.timeout(1500), ...(cancellation ? [cancellation] : [])]);
                signal.throwIfAborted();
                const pending = client ??= openClient(signal);
                let abort;
                try {
                    return await Promise.race([
                        (async () => {
                            const connected = await pending;
                            signal.throwIfAborted();
                            return rpc.output.parse(await connected.invokePluginRpc("keiyaku-paseo", rpc.name, input));
                        })(),
                        new Promise((_, reject) => {
                            abort = () => reject(signal.reason);
                            signal.addEventListener("abort", abort, { once: true });
                        }),
                    ]);
                }
                catch (error) {
                    if (client === pending)
                        client = undefined;
                    void pending.then((connected) => connected.close()).catch(() => { });
                    // The host owns the single diagnostic and non-authoritative silence.
                    throw error;
                }
                finally {
                    signal.removeEventListener("abort", abort);
                }
            };
            const syncTitles = async (akumaId, cancellation) => {
                const signal = AbortSignal.any([AbortSignal.timeout(1500), ...(cancellation ? [cancellation] : [])]);
                try {
                    await backfillMirrorTitles(world, akumaId, signal, openClient);
                }
                catch (error) {
                    console.warn(`Keiyaku mirror title synchronization failed: ${error instanceof Error ? error.message : String(error)}`);
                }
            };
            const refresh = async (event, unarchive, cancellation) => {
                try {
                    await hint(attachRpc, { world, akuId: event.akumaId }, cancellation);
                }
                finally {
                    try {
                        await hint(refreshRpc, { world, akuId: event.akumaId, ...(unarchive ? { unarchive: true } : {}) }, cancellation);
                    }
                    finally {
                        await syncTitles(event.akumaId, cancellation);
                    }
                }
            };
            return { signals: {
                    "akuma.turn-started": (event, cancellation) => refresh(event, true, cancellation),
                    "akuma.turn-outcome": (event, cancellation) => refresh(event, false, cancellation),
                    async "akuma.body-ended"(event, cancellation) {
                        try {
                            await refresh(event, false, cancellation);
                        }
                        finally {
                            const previous = client;
                            client = undefined;
                            await previous?.then((connected) => connected.close()).catch(() => { });
                        }
                    },
                } };
        },
    };
}
export default createForwarder();
