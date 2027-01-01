import type { PaseoApi } from "@getpaseo/client";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { createProvider } from "./server/provider.js";
import { createSdkTransport } from "./server/sdk.js";
import { attach } from "./server/attach.js";
import { attachRpc } from "./shared/attach-rpc.js";
import { refreshRpc } from "./shared/refresh-rpc.js";
import { kanshiBoardRpc, kanshiCountsRpc, kanshiCountsSubscription } from "./shared/kanshi-rpc.js";
import { createCountsHub, readKanshiBoard, readKanshiCounts } from "./server/kanshi.js";
import { createReopener } from "./server/reopen.js";
import { createDirectoryIndex } from "./server/directory.js";
import { matchesCanonicalMirror } from "./server/mirror-identity.js";
import { registerModelCorrection } from "./server/model.js";
import { createRegistrationHandoff, registerRegistrationHooks } from "./server/handoff.js";

// Paseo 0.23.2+ supplies the account and disposes the caller client on RPC return.
type RefreshContext = PluginHandlerContext & { readonly account?: { readonly permissions?: readonly string[] } };

export default function contribute(server: PluginServerContext & { readonly paseo?: PaseoApi }) {
  const service = server.paseo;
  const directory = createDirectoryIndex(service);
  const transport = createSdkTransport();
  const { refreshOrReopen, recover, isReopening } = createReopener(directory, service, transport.aliases);
  const counts = createCountsHub();
  const handoff = createRegistrationHandoff();
  const mirror = createProvider(transport, handoff, isReopening, transport.probeStatus);
  server.registerProvider(mirror.provider);

  const lifetime = new AbortController();
  let recovery: Promise<void> | undefined;
  let unsubscribe: (() => void) | undefined;
  const warn = (error: unknown) => {
    if (!lifetime.signal.aborted) console.warn(`Keiyaku mirror recovery unavailable: ${String(error)}`);
  };
  function start(paseo: PaseoApi) {
    if (recovery || lifetime.signal.aborted) return;
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(30_000)]);
    recovery = recover(paseo, transport.status, mirror.refresh, signal, mirror.hasSession).catch(warn);
  }
  if (service) {
    const published = ({ entries }: { entries: readonly { provider: string }[] }) => {
      directory.setProviders(entries as readonly { provider: string; extends?: string }[]);
      if (entries.some(entry => entry.provider === mirror.provider.id)) start(service);
    };
    // Publication can depend on contribute returning. Subscribe before the
    // snapshot so publication in between cannot be missed.
    unsubscribe = service.providers.subscribe(published);
    void service.providers.snapshot().then(published).catch(warn);
  } else {
    const removeOpen = server.addHook("agent.open.before", async ({ request }, context) => {
      if (request.provider === mirror.provider.id) start(context.paseo);
    });
    const removeCreate = server.addHook("agent.create.before", async ({ request }, context) => {
      if (request.config.provider === mirror.provider.id) start(context.paseo);
    });
    unsubscribe = () => { removeOpen(); removeCreate(); };
  }
  server.handle(refreshRpc, (input, context: RefreshContext) => {
    counts.notify(input.world);
    if (!service && !input.titleOnly) start(context.paseo);
    return refreshOrReopen(context.paseo, input, mirror.refresh, { permissions: context.account?.permissions });
  });
  server.handle(attachRpc, (input, context: RefreshContext) => {
    counts.notify(input.world);
    if (!service) start(context.paseo);
    const permissions = context.account?.permissions;
    return attach(input, context, directory, transport.caller,
      !permissions || permissions.includes("workspace.write") ? transport.aliases : undefined);
  });
  server.handle(kanshiCountsRpc, ({ cwd }) => readKanshiCounts(cwd));
  server.handle(kanshiBoardRpc, ({ cwd }, context) => readKanshiBoard(cwd, directory.peekMirror, async (id, world, akuId) => {
    const current = await context.paseo.agents.ref(id).refresh();
    return current?.agent.id === id && await matchesCanonicalMirror(current.agent, world, akuId);
  }));
  server.handle(kanshiCountsSubscription, counts.subscribe);
  const removeModelCorrection = registerModelCorrection(server, transport.status, transport.aliases);
  const removeHooks = registerRegistrationHooks(server, handoff);
  return async () => {
    lifetime.abort();
    unsubscribe?.();
    counts.close();
    removeHooks();
    removeModelCorrection();
    await Promise.all([directory.close(), handoff.close(), recovery]);
    try { await mirror.close(); } finally { await transport.close(); }
  };
}
