import type { KeiyakuPlugin, PluginContext, PluginHooks, PluginSignal, PluginWaitDeferralInput } from "@astrosheep/keiyaku/plugin";
import squarePlugin from "@astrosheep/keiyaku-plugin-square";
const hooks: PluginHooks = {
  "akuma.outcome-observed": (observed) => {
    observed.akumaId.toUpperCase();
    observed.historyId.toUpperCase();
    observed.observer?.toUpperCase();
    // @ts-expect-error Outcome observation carries no answer body.
    observed.outcome;
  },
  "akuma.turn-outcome": (turn) => {
    turn.turnSequence.toFixed();
    if (turn.outcome.kind === "answered") turn.outcome.text.toUpperCase();
    else if (turn.outcome.kind === "failed") turn.outcome.reason.toUpperCase();
    else {
      const canceled: "canceled" = turn.outcome.kind;
      void canceled;
      // @ts-expect-error Cancellation carries no failure diagnostic.
      turn.outcome.reason;
    }
  },
};
const callWait: PluginWaitDeferralInput = { akumaIds: ["aku/worker/1234abcd"] };
const waitInput: PluginWaitDeferralInput = callWait;
waitInput.akumaIds.forEach(id => id.toUpperCase());
const observingPlugin: KeiyakuPlugin = {
  manifest: { id: "consumer", apiVersion: 1 },
  activate() {
    return {
      signals: hooks,
      waitDeferral(input) {
        input.akumaIds.forEach(id => id.toUpperCase());
        return { close() {} };
      },
    };
  },
};
void observingPlugin;
const installedPlugin: KeiyakuPlugin = squarePlugin;
void installedPlugin;
