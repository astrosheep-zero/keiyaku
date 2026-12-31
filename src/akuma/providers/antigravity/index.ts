import { spawnStdioProcess } from "../../../runtime/proc/stdio.js";
import { createProviderAttempt, type ProviderAdapter } from "../../provider.js";
import type { ProviderExecution } from "../../provider-recipe.js";
import { providerLifecycle } from "../lifecycle.js";
import { antigravityArgv, decodeAntigravityConfig } from "./config.js";
import { forkSession } from "./native.js";
import { startSession } from "./session.js";

export function createAntigravityProvider(
  execution: ProviderExecution,
  dependencies: { spawnProcess?: typeof spawnStdioProcess } = {},
): ProviderAdapter {
  const config = decodeAntigravityConfig(execution.config);
  const launch = {
    argv: antigravityArgv(execution, config),
    env: execution.env,
    config,
    spawn: dependencies.spawnProcess ?? spawnStdioProcess,
  };
  return {
    admitOptions(options) {
      if (options.network !== undefined)
        return { kind: "refused", diagnostic: "Antigravity does not support the network option" };
      if (options.systemPrompt && options.systemPromptMode === "replace")
        return { kind: "refused", diagnostic: "Antigravity cannot replace the system prompt" };
      return { kind: "admitted", options: Object.freeze({ ...options }) };
    },
    ...providerLifecycle((input, custody) => startSession(launch, input, custody)),
    fork: (input) => createProviderAttempt(input.signal, (custody) => forkSession(launch, input, custody)),
  };
}
