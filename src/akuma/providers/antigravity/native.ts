import type * as Acp from "@agentclientprotocol/sdk";
import { z } from "zod";
import { abortable } from "../../abort.js";
import type { AttemptCustody, DriveInput, ForkInput, ResumeCoordinate } from "../../provider.js";
import {
  connectAcp,
  selectAcpOptions,
  type AcpConnection,
  type AcpLaunch,
  type AcpObserver,
} from "../acp/transport.js";
import type { DriveSessionInput } from "../lifecycle.js";
import { nonblank, object } from "../decode.js";
import type { AntigravityConfig } from "./config.js";
import { currentModel } from "./events.js";

export type Launch = AcpLaunch & { config: AntigravityConfig };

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

type Observer = AcpObserver & { permission: PermissionHandler };

export function connect(
  launch: Launch,
  input: Pick<DriveInput, "cwd" | "execution">,
  custody: AttemptCustody,
  observer?: Observer,
) {
  return connectAcp(launch, input, custody, observer, {
    closeSession: true,
    configure(acp, client, attached) {
      client.onRequest(acp.methods.client.session.requestPermission, permissionRequest, (context) => {
        if (!observer || !attached(context.params.sessionId) || custody.signal.aborted)
          return { outcome: { outcome: "cancelled" } };
        return observer.permission(context);
      });
    },
  });
}

function requireId(coordinate: ResumeCoordinate): string {
  const id = nonblank(coordinate.sessionId);
  if (!id) throw new Error("Antigravity requires a native session id");
  return id;
}

function instructions(append?: string) {
  return append ? { _meta: { antigravity: { systemPrompt: { append } } } } : {};
}

export async function openSession(native: AcpConnection, input: DriveSessionInput, config: AntigravityConfig) {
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
  const options = await selectAcpOptions(
    native,
    sessionId,
    opened.configOptions,
    [
      ["model", input.options.model],
      ["thought_level", input.options.effort],
      ["mode", config.mode],
    ],
    { provider: "Antigravity", cumulative: true },
  );
  signal.throwIfAborted();
  const model = currentModel(options) ?? nonblank(object(object(opened)?.models)?.currentModelId);
  return { sessionId, model };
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
  void native.close();
  return { session: { sessionId: id } };
}
