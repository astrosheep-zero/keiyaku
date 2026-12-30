import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createProvider } from "./server/provider.js";
import { createSdkTransport } from "./server/sdk.js";
import { attach } from "./server/attach.js";
import { attachRpc } from "./shared/attach-rpc.js";
import { refreshRpc } from "./shared/refresh-rpc.js";
import { kanshiBoardRpc, kanshiCountsRpc } from "./shared/kanshi-rpc.js";
import { readKanshiBoard, readKanshiCounts } from "./server/kanshi.js";
import { createReopener } from "./server/reopen.js";
import { createDirectoryIndex } from "./server/directory.js";
import { registerModelCorrection } from "./server/model.js";
import { createRegistrationHandoff, registerRegistrationHooks } from "./server/handoff.js";

export default function contribute(server: PluginServerContext) {
  const directory = createDirectoryIndex();
  const refreshOrReopen = createReopener(directory);
  const transport = createSdkTransport();
  const handoff = createRegistrationHandoff();
  const mirror = createProvider(transport, handoff);
  server.registerProvider(mirror.provider);
  server.handle(refreshRpc, (input, context) => refreshOrReopen(context.paseo, input, mirror.refresh));
  server.handle(attachRpc, (input, context) => attach(input, context, directory, transport.status));
  server.handle(kanshiCountsRpc, ({ cwd }) => readKanshiCounts(cwd));
  server.handle(kanshiBoardRpc, ({ cwd }) => readKanshiBoard(cwd, directory.peekMirror));
  const removeModelCorrection = registerModelCorrection(server, transport.status);
  const removeHooks = registerRegistrationHooks(server, handoff);
  return async () => {
    removeHooks();
    removeModelCorrection();
    await directory.close();
    await handoff.close();
    try { await mirror.close(); } finally { await transport.close(); }
  };
}
