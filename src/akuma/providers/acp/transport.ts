import type * as AcpSdk from "@agentclientprotocol/sdk";
import { Readable, Writable } from "node:stream";
import { spawnStdioProcess, type StdioProcess } from "../../../runtime/proc/stdio.js";
import { abortable } from "../../abort.js";
import {
  launchPrompt,
  refuseTellImages,
  type AttemptCustody,
  type DriveInput,
  type LaunchTell,
} from "../../provider.js";
import type { ProviderExecution } from "../../provider-recipe.js";
import { akumaExecutionEnvironment } from "../execution-environment.js";

type AcpModule = typeof import("@agentclientprotocol/sdk");

export type AcpDependencies = Readonly<{ spawnProcess?: typeof spawnStdioProcess }>;

export type AcpLaunch = {
  argv: readonly [string, ...string[]];
  env: ProviderExecution["env"];
  spawnProcess: AcpDependencies["spawnProcess"];
};

export function acpDiagnostic(acp: AcpModule, error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  if (!(error instanceof acp.RequestError) || error.data === undefined) return error.message;
  let data: string;
  try {
    data = typeof error.data === "string" ? error.data : JSON.stringify(error.data);
  } catch {
    data = String(error.data);
  }
  return data.length === 0 ? `${error.message} [${error.code}]` : `${error.message} [${error.code}]: ${data}`;
}

function ownAcpTransport(
  acp: AcpModule,
  child: StdioProcess,
  custody: AttemptCustody,
  hooks: {
    stop?(diagnostic: string): void;
    cancel?(): Promise<void> | undefined;
    beforeClose?(): Promise<void>;
  },
) {
  let retainRetirement!: (operation: Promise<void>) => void;
  const retired = new Promise<void>((resolve) => {
    retainRetirement = resolve;
  });
  let connection: AcpSdk.ClientConnection | undefined;
  let closing: Promise<void> | undefined;
  let forcing: Promise<void> | undefined;
  let cancelling: Promise<void> | undefined;
  const beforeClose = () => hooks.beforeClose?.() ?? Promise.resolve();
  const close = (force: boolean): Promise<void> => {
    if (force) forcing ??= Promise.resolve().then(() => child.close(true));
    if (closing === undefined) {
      closing = (forcing ?? beforeClose().then(() => child.endInputAndDrain())).finally(async () => {
        connection?.close();
        await connection?.closed;
      });
      retainRetirement(closing);
    }
    return force ? Promise.all([closing, forcing]).then(() => undefined) : closing;
  };
  custody.own({
    async abort() {
      try {
        await (cancelling = hooks.cancel?.());
      } finally {
        hooks.stop?.("ACP turn cancelled");
        if (closing === undefined && hooks.beforeClose) await beforeClose();
        await close(true);
      }
    },
    forceDispose() {
      hooks.stop?.("ACP turn force-disposed");
      return close(true);
    },
    closed: retired.finally(async () => {
      await child.exited;
      await Promise.all([forcing, cancelling]);
    }),
  });
  return {
    connect(client: AcpSdk.ClientApp): AcpSdk.ClientContext {
      connection = client.connect(
        acp.ndJsonStream(
          Writable.toWeb(child.input) as WritableStream<Uint8Array>,
          Readable.toWeb(child.output) as ReadableStream<Uint8Array>,
        ),
      );
      return connection.agent;
    },
    close,
  };
}

export type AcpObserver = {
  update(update: AcpSdk.SessionUpdate): void;
  stop(diagnostic: string): void;
  readonly terminal: boolean;
};

type AcpClientHooks = {
  configure?(acp: AcpModule, client: AcpSdk.ClientApp, attached: (id: string) => boolean): void;
  closeSession?: true;
};

export async function connectAcp(
  launch: AcpLaunch,
  input: Pick<DriveInput, "cwd" | "execution">,
  custody: AttemptCustody,
  observer?: AcpObserver,
  hooks?: AcpClientHooks,
) {
  const acp = await import("@agentclientprotocol/sdk");
  const { signal } = custody;
  signal.throwIfAborted();
  const child = (launch.spawnProcess ?? spawnStdioProcess)({
    argv: launch.argv,
    cwd: input.cwd,
    env: akumaExecutionEnvironment(process.env, launch.env, [], input.execution),
  });
  let sessionId: string | undefined;
  let capabilities: AcpSdk.InitializeResponse["agentCapabilities"];
  const attached = (id: string) => id === sessionId && observer !== undefined && !observer.terminal;
  const transport = ownAcpTransport(acp, child, custody, {
    stop: (diagnostic) => observer?.stop(diagnostic),
    cancel: () =>
      sessionId !== undefined && attached(sessionId)
        ? agent.notify(acp.methods.agent.session.cancel, { sessionId })
        : undefined,
    ...(hooks?.closeSession
      ? {
          async beforeClose() {
            if (sessionId === undefined || !capabilities?.sessionCapabilities?.close) return;
            // An optional native close cannot retain the owned child indefinitely.
            await abortable(
              agent.request(acp.methods.agent.session.close, { sessionId }),
              AbortSignal.timeout(1_000),
            ).catch(() => undefined);
          },
        }
      : {}),
  });
  const client = acp.client({ name: "keiyaku" }).onNotification(acp.methods.client.session.update, ({ params }) => {
    if (attached(params.sessionId)) observer?.update(params.update);
  });
  hooks?.configure?.(acp, client, attached);
  const agent = transport.connect(client);
  const initialized = await abortable(
    agent.request(acp.methods.agent.initialize, {
      protocolVersion: acp.PROTOCOL_VERSION,
      clientInfo: { name: "keiyaku", version: "4" },
    }),
    signal,
  );
  signal.throwIfAborted();
  capabilities = initialized.agentCapabilities;
  return {
    acp,
    agent,
    capabilities,
    signal,
    exited: child.exited,
    attach(id: string) {
      sessionId = id;
    },
    close: () => transport.close(false),
  };
}

export type AcpConnection = Awaited<ReturnType<typeof connectAcp>>;

export function successfulAcpStop(reason: AcpSdk.StopReason): boolean {
  return reason === "end_turn" || reason === "max_tokens" || reason === "max_turn_requests";
}

export function assertAcpPromptImages({ capabilities }: AcpConnection, tells: readonly LaunchTell[]): void {
  if (capabilities?.promptCapabilities?.image !== true)
    refuseTellImages(tells, "ACP session does not support image attachments");
}

export function promptAcp(connection: AcpConnection, sessionId: string, tells: readonly LaunchTell[]) {
  assertAcpPromptImages(connection, tells);
  const { acp, agent } = connection;
  const text = launchPrompt(tells);
  const images = tells.flatMap((tell) => tell.images ?? []);
  const prompt: AcpSdk.ContentBlock[] = [
    ...(text.length > 0 || images.length === 0 ? [{ type: "text" as const, text }] : []),
    ...images.map(({ bytes, mimeType }) => ({
      type: "image" as const,
      data: Buffer.from(bytes).toString("base64"),
      mimeType,
    })),
  ];
  return agent.request(acp.methods.agent.session.prompt, { sessionId, prompt });
}

type Selection = readonly [id: string | undefined, value: string | undefined];

export async function selectAcpOptions(
  { acp, agent, signal }: AcpConnection,
  sessionId: string,
  options: AcpSdk.SessionConfigOption[] | null | undefined,
  selections: readonly Selection[],
  { provider, cumulative }: { provider: string; cumulative?: true },
): Promise<typeof options> {
  const required = new Map<string, string>();
  for (const [id, value] of selections) {
    if (id === undefined || value === undefined) continue;
    const option = options?.find((item) => item.id === id);
    if (option?.type !== "select") throw new Error(`${provider} option '${id}' is unavailable`);
    if (!cumulative) required.clear();
    required.set(id, value);
    if (option.currentValue === value) continue;
    const choices = option.options.flatMap((item) => ("options" in item ? item.options : [item]));
    if (!choices.some((choice) => choice.value === value))
      throw new Error(`${provider} ${id} value '${value}' is unavailable`);
    signal.throwIfAborted();
    const updated = await abortable(
      agent.request(acp.methods.agent.session.setConfigOption, { sessionId, configId: id, value }),
      signal,
    );
    options = updated.configOptions;
    // The reply replaces the full list and can invalidate an earlier selection.
    for (const [key, expected] of required) {
      if (options.find((item) => item.id === key)?.currentValue !== expected)
        throw new Error(`${provider} did not confirm ${key} '${expected}'`);
    }
  }
  return options;
}
