import type * as Acp from "@agentclientprotocol/sdk";
import { z } from "zod";
import type { spawnStdioProcess } from "../../../runtime/proc/stdio.js";
import { abortable } from "../../abort.js";
import type { AttemptCustody, DriveInput, ProviderAdapter, ResumeCoordinate } from "../../provider.js";
import type { ProviderExecution } from "../../provider-recipe.js";
import { loadAcp, ownAcpTransport } from "../acp/transport.js";
import { nonblank, object } from "../decode.js";
import { akumaExecutionEnvironment } from "../execution-environment.js";
import type { AntigravityConfig } from "./config.js";
import { currentModel } from "./events.js";

export type Launch = {
  argv: readonly [string, ...string[]];
  env: ProviderExecution["env"];
  config: AntigravityConfig;
  spawn: typeof spawnStdioProcess;
};
export type StartInput =
  | Parameters<ProviderAdapter["start"]>[0]
  | Parameters<NonNullable<ProviderAdapter["resume"]>>[0];
type ForkInput = Parameters<NonNullable<ProviderAdapter["fork"]>>[0];

// The SDK's default permission parser strips agy's args before the handler runs.
const permissionRequest = z.object({
  sessionId: z.string(),
  toolCall: z.object({
    toolCallId: z.string(),
    name: z.string().nullish(),
    title: z.string().nullish(),
    kind: z.string().nullish(),
    locations: z.array(z.object({ path: z.string() })).nullish(),
    rawInput: z.unknown().optional(),
    args: z.unknown().optional(),
  }),
  options: z.array(z.object({ kind: z.string(), optionId: z.string() })),
});
export type PermissionHandler = Acp.ClientRequestHandler<
  z.output<typeof permissionRequest>,
  Acp.RequestPermissionResponse
>;

type Observer = {
  update(update: Acp.SessionUpdate): void;
  permission: PermissionHandler;
  stop(diagnostic: string): void;
  readonly terminal: boolean;
};

export async function connect(
  launch: Launch,
  input: Pick<DriveInput, "cwd" | "execution">,
  custody: AttemptCustody,
  observer?: Observer,
) {
  const acp = await loadAcp();
  const { signal } = custody;
  signal.throwIfAborted();
  const child = launch.spawn({
    argv: launch.argv,
    cwd: input.cwd,
    env: akumaExecutionEnvironment(process.env, launch.env, [], input.execution),
  });
  let sessionId: string | undefined;
  let capabilities: Acp.AgentCapabilities | null | undefined;
  const transport = ownAcpTransport(acp, child, custody, {
    stop: (diagnostic) => observer?.stop(diagnostic),
    cancel: () =>
      sessionId && observer && !observer.terminal
        ? agent.notify(acp.methods.agent.session.cancel, { sessionId })
        : undefined,
    async beforeClose() {
      if (!sessionId || !capabilities?.sessionCapabilities?.close) return;
      // The optional RPC cannot keep the owned child alive indefinitely.
      await abortable(agent.request(acp.methods.agent.session.close, { sessionId }), AbortSignal.timeout(1_000)).catch(
        () => undefined,
      );
    },
  });
  const agent = transport.connect(
    (notification) => {
      if (notification.sessionId === sessionId) observer?.update(notification.update);
    },
    (client) =>
      client.onRequest(acp.methods.client.session.requestPermission, permissionRequest, (context) => {
        if (!observer || context.params.sessionId !== sessionId || observer.terminal || signal.aborted)
          return { outcome: { outcome: "cancelled" } };
        return observer.permission(context);
      }),
  );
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

type Connection = Awaited<ReturnType<typeof connect>>;

function requireId(coordinate: ResumeCoordinate): string {
  const id = nonblank(coordinate.sessionId);
  if (!id) throw new Error("Antigravity requires a native session id");
  return id;
}

function instructions(append?: string) {
  return append ? { _meta: { antigravity: { systemPrompt: { append } } } } : {};
}

export async function openSession(native: Connection, input: StartInput, config: AntigravityConfig) {
  const { acp, agent, capabilities, signal } = native;
  const vendor = object(capabilities?._meta?.antigravity);
  const fresh = input.session.kind === "fresh";
  if ((input.options.systemPrompt || input.runtimeInstructions) && object(vendor?.systemPrompt)?.append !== true)
    throw new Error("Antigravity does not advertise systemPrompt.append");
  if ((!fresh || input.runtimeInstructions) && !capabilities?.sessionCapabilities?.resume)
    throw new Error("Antigravity does not advertise session/resume");

  const base = { cwd: input.cwd, mcpServers: [] };
  let sessionId: string;
  let opened: Acp.ResumeSessionResponse | undefined;
  if (input.session.kind === "fresh") {
    const created = await abortable(
      agent.request(acp.methods.agent.session.new, {
        ...base,
        ...instructions(input.options.systemPrompt),
      }),
      signal,
    );
    sessionId = requireId(created);
    native.attach(sessionId);
    opened = created;
  } else {
    sessionId = requireId(input.session.coordinate);
  }
  // Only new persists the append. Reattach in this process to keep the actor ephemeral.
  if (!opened || input.runtimeInstructions) {
    signal.throwIfAborted();
    opened = await abortable(
      agent.request(acp.methods.agent.session.resume, {
        ...base,
        sessionId,
        ...instructions(input.runtimeInstructions),
      }),
      signal,
    );
    native.attach(sessionId);
  }
  const model = await selectOptions(native, sessionId, opened, input, config);
  signal.throwIfAborted();
  return { sessionId, model };
}

async function selectOptions(
  native: Connection,
  sessionId: string,
  opened: Acp.ResumeSessionResponse,
  input: StartInput,
  config: AntigravityConfig,
) {
  const { acp, agent, signal } = native;
  const selections = [
    ["model", input.options.model],
    ["thought_level", input.options.effort],
    ["mode", config.mode],
  ] as const;
  let options = opened.configOptions;
  const required = new Map<string, string>();
  for (const [id, value] of selections) {
    if (value === undefined) continue;
    const option = options?.find((item) => item.id === id);
    if (option?.type !== "select") throw new Error(`Antigravity option '${id}' is unavailable`);
    required.set(id, value);
    if (option.currentValue === value) continue;
    const choices = option.options.flatMap((item) => ("options" in item ? item.options : [item]));
    if (!choices.some((choice) => choice.value === value))
      throw new Error(`Antigravity ${id} value '${value}' is unavailable`);
    signal.throwIfAborted();
    const response = await abortable(
      agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId,
        configId: id,
        value,
      }),
      signal,
    );
    options = response.configOptions;
    // Each update replaces the full option list. Earlier choices must still hold.
    for (const [key, expected] of required) {
      if (options.find((item) => item.id === key)?.currentValue !== expected)
        throw new Error(`Antigravity did not confirm ${key} '${expected}'`);
    }
  }
  return currentModel(options) ?? nonblank(object(object(opened)?.models)?.currentModelId);
}

export async function forkSession(launch: Launch, input: ForkInput, custody: AttemptCustody) {
  const sessionId = requireId(input.session);
  if (!nonblank(input.at)) throw new Error("Antigravity fork requires a native message id");
  const native = await connect(launch, input, custody);
  const { acp, agent, capabilities, signal } = native;
  if (!capabilities?.sessionCapabilities?.fork) throw new Error("Antigravity does not advertise session/fork");
  const forked = await abortable(
    agent.request(acp.methods.agent.session.fork, {
      sessionId,
      cwd: input.cwd,
      _meta: { jetbrains: { air: { fork: { messageId: input.at } } } },
    }),
    signal,
  );
  const id = requireId(forked);
  if (id === sessionId) throw new Error("Antigravity fork reused the source session id");
  native.attach(id);
  signal.throwIfAborted();
  void native.close();
  return { session: { sessionId: id } };
}
