import { createLeanHostClient } from "@getpaseo/client/node/lean";
import type { KeiyakuPlugin } from "@astrosheep/keiyaku/plugin";
type HostClient = ReturnType<typeof createLeanHostClient>;
type DirectoryPage = Awaited<ReturnType<HostClient["fetchAgents"]>>;
type Client = Pick<HostClient, "invokePluginRpc" | "updateAgent" | "close"> & {
    fetchAgents(options: Pick<NonNullable<Parameters<HostClient["fetchAgents"]>[0]>, "filter" | "page" | "signal">): Promise<Pick<DirectoryPage, "pageInfo"> & {
        entries: {
            agent: Pick<DirectoryPage["entries"][number]["agent"], "id" | "provider" | "persistence" | "title">;
        }[];
    }>;
};
export declare function syncMirrorTitles(client: Pick<Client, "fetchAgents" | "updateAgent">, path: string, akuId?: string, signal?: AbortSignal): Promise<number>;
export declare function backfillMirrorTitles(path: string, akuId?: string, signal?: AbortSignal, openClient?: (signal: AbortSignal) => Promise<Client>): Promise<number>;
export declare function createForwarder(openClient?: (signal: AbortSignal) => Promise<Client>): KeiyakuPlugin;
declare const _default: Readonly<{
    manifest: import("@astrosheep/keiyaku/plugin").PluginManifest;
    activate(context: import("@astrosheep/keiyaku/plugin").PluginContext, cancellation?: AbortSignal): Promise<import("@astrosheep/keiyaku/plugin").PluginInstance> | import("@astrosheep/keiyaku/plugin").PluginInstance;
}>;
export default _default;
