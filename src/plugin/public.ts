import type { WorldRoot } from "../world.js";

export type PluginManifest = Readonly<{
  id: string;
  apiVersion: 1;
  writablePaths?: readonly Readonly<{ name: string; path: string }>[];
}>;

export type PluginOutcome =
  | Readonly<{ kind: "answered"; text: string }>
  | Readonly<{ kind: "failed"; reason: string }>
  | Readonly<{ kind: "canceled" }>;

export type PluginBodyEnd = "exited" | "broke-off" | "put-down" | "hung";

export type PluginAkumaOrigin = Readonly<{ kind: "direct" }> | Readonly<{ kind: "fork"; parent: string; at: string }>;

export type PluginAkumaCaller =
  | Readonly<{ kind: "akuma"; world: string; akumaId: string }>
  | Readonly<{ kind: "external"; integration: string; id: string }>
  | Readonly<{ kind: "unknown" }>;

export type PluginSignalMap = Readonly<{
  "akuma.born": Readonly<{
    akumaId: string;
    bodySequence: number;
    origin: PluginAkumaOrigin;
    caller: PluginAkumaCaller;
    initiator?: string;
    contractId?: string;
  }>;
  "akuma.alias-moved": Readonly<{
    alias: string;
    akumaId: string;
    previousAkumaId?: string;
  }>;
  "akuma.retired": Readonly<{
    akumaId: string;
  }>;
  "akuma.outcome-observed": Readonly<{
    akumaId: string;
    historyId: string;
    observer?: string;
  }>;
  "akuma.reported": Readonly<{
    akumaId: string;
    bodySequence: number;
    turnSequence: number;
    reportSequence: number;
    text: string;
    at: string;
    audience?: readonly string[];
  }>;
  "akuma.turn-started": Readonly<{
    akumaId: string;
    turnSequence: number;
    initiator?: string;
  }>;
  "akuma.turn-outcome": Readonly<{
    akumaId: string;
    bodySequence: number;
    turnSequence: number;
    /** Durable completion time; older external emitters may omit it. */
    at?: string;
    audience?: readonly string[];
    outcome: PluginOutcome;
    contractId?: string;
  }>;
  "akuma.body-ended": Readonly<{
    akumaId: string;
    bodySequence: number;
    end: PluginBodyEnd;
    /** Durable body-end time; older external emitters may omit it. */
    at?: string;
    audience?: readonly string[];
    diagnostic?: string;
    contractId?: string;
  }>;
}>;

export type PluginSignal = {
  [K in keyof PluginSignalMap]: Readonly<{ kind: K }> & PluginSignalMap[K];
}[keyof PluginSignalMap];

export type PluginHooks = Readonly<{
  [K in keyof PluginSignalMap]?: (
    signal: Readonly<{ kind: K }> & PluginSignalMap[K],
    cancellation?: AbortSignal,
  ) => Promise<void> | void;
}>;

export type PluginContext = Readonly<{
  world: WorldRoot;
  config: unknown;
  writablePath(name: string): string;
}>;

export type KeiyakuPlugin = Readonly<{
  manifest: PluginManifest;
  activate(context: PluginContext, cancellation?: AbortSignal): Promise<PluginInstance> | PluginInstance;
}>;

export type PluginWaitDeferralInput = Readonly<{
  akumaIds: readonly string[];
}>;

export type PluginWaitDeferral = Readonly<{
  close(cancellation?: AbortSignal): Promise<void> | void;
}>;

export type PluginInstance = Readonly<{
  signals?: PluginHooks;
  waitDeferral?: (
    input: PluginWaitDeferralInput,
    cancellation?: AbortSignal,
  ) => Promise<PluginWaitDeferral | undefined> | PluginWaitDeferral | undefined;
}>;
