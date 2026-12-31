import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { harnessOwner } from "@astrosheep/square";
import { registerKeiyakuStatus } from "./status.js";
import { renderKeiyakuCall, renderKeiyakuResult } from "./presentation.js";
import { describeModelTools } from "../library/model-tools.js";
import { callModelTool } from "../mcp/call.js";
import { installedPackageVersion } from "../cli/version.js";
import { serverDescription, serverInstructions } from "../mcp/description.js";

const namespace = {
  name: "keiyaku",
  description: serverDescription(await installedPackageVersion()),
  instructions: serverInstructions(),
};

function invocationContext(ctx: ExtensionContext, pi: ExtensionAPI) {
  const environment = Object.freeze({ ...process.env });
  const home = environment.KEIYAKU_HOME?.trim() || undefined;
  const id = ctx.model?.id?.trim();
  const modelProvider = ctx.model?.provider?.trim();
  const model = id ? (modelProvider ? `${modelProvider}/${id}` : id) : undefined;
  const effort = ctx.thinkingLevel?.trim() || pi.getThinkingLevel?.()?.trim() || undefined;
  return {
    cwd: ctx.cwd,
    environment,
    identity: {
      owner: harnessOwner({ channel: "pi", session: ctx.sessionManager.getSessionId() }),
      execution: {
        provider: "pi",
        ...(model === undefined ? {} : { model }),
        ...(effort === undefined ? {} : { effort }),
      },
    },
    ...(home === undefined ? {} : { home }),
  };
}

/** Register the shipped presentation and native tools without exposing execution internals. */
export function registerKeiyakuExtension(pi: ExtensionAPI): void {
  registerKeiyakuTools(pi);
  registerKeiyakuStatus(pi, (ctx) => invocationContext(ctx, pi));
}

/** Register the native codemode integration; execution remains on the invocation facet. */
export function registerKeiyakuTools(pi: ExtensionAPI): void {
  for (const entry of describeModelTools()) {
    const name = entry.verb;
    pi.registerTool({
      name: `keiyaku_${entry.name}`,
      label: `Keiyaku ${entry.name}`,
      description: entry.description,
      exposure: "deferred",
      namespace,
      annotations: entry.annotations,
      parameters: entry.inputSchema,
      ...(entry.outputSchema === undefined ? {} : { outputSchema: entry.outputSchema }),
      async execute(_id, args, signal, _onUpdate, ctx) {
        const recordArgs = args as Record<string, unknown>;
        const { disposition, value, owner, ...result } = await callModelTool(
          name,
          recordArgs,
          invocationContext(ctx, pi),
          signal,
        );
        const details =
          name === "kanshi" && !result.isError && value !== undefined
            ? { disposition, board: value, ...(owner === undefined ? {} : { owner }) }
            : { disposition };
        return { ...result, details };
      },
      renderCall(args, theme) {
        return renderKeiyakuCall(name, args as Record<string, unknown> | undefined, theme);
      },
      renderResult(result, options, theme) {
        return renderKeiyakuResult(name, result, options, theme);
      },
    });
  }
  pi.on("session_start", (_event, ctx) => {
    const codemode = pi.getAllTools().find((tool) => tool.name === "codemode" && tool.reachesTools);
    if (codemode === undefined) {
      ctx.ui.notify("Keiyaku tools are callable only from codemode; codemode is not loaded.", "warning");
      return;
    }
    const active = pi.getActiveTools();
    if (!active.includes(codemode.name)) pi.setActiveTools([...active, codemode.name]);
  });
}
