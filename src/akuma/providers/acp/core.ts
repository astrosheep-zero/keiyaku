import type * as AcpSdk from "@agentclientprotocol/sdk";
import { spawnStdioProcess } from "../../../runtime/proc/stdio.js";
import { abortable } from "../../abort.js";
import {
  AgentEventChannel,
  launchPrompt,
  type AttemptCustody,
  type ProviderAdapter,
  type Session,
  type TurnResult,
} from "../../provider.js";
import { akumaExecutionEnvironment } from "../execution-environment.js";
import { providerTurn } from "../turn.js";
import { acpDiagnostic, loadAcp, ownAcpTransport, type AcpModule } from "./transport.js";
import { createAcpEventState, emitAcpUpdate, flushAcpEvents } from "./events.js";

export type AcpStartInput =
  | Parameters<ProviderAdapter["start"]>[0]
  | Parameters<NonNullable<ProviderAdapter["resume"]>>[0];

export type AcpDependencies = Readonly<{
  spawnProcess?: typeof spawnStdioProcess;
}>;

type AcpLaunch = Readonly<{
  argv: readonly [string, ...string[]];
  env?: Readonly<Record<string, string>>;
  sessionOptions?: readonly Readonly<{ field: "model" | "effort"; id: string; value: string }>[];
}>;

function promptResult(response: AcpSdk.PromptResponse, answer: string): TurnResult {
  if (
    response.stopReason === "end_turn" ||
    response.stopReason === "max_tokens" ||
    response.stopReason === "max_turn_requests"
  ) {
    return { kind: "answered", answer };
  }
  return { kind: "failed", diagnostic: `ACP prompt ended ${response.stopReason}` };
}

async function establishSession(
  acp: AcpModule,
  agent: AcpSdk.ClientContext,
  input: AcpStartInput,
  selections: NonNullable<AcpLaunch["sessionOptions"]>,
): Promise<string> {
  const initialized = await agent.request(acp.methods.agent.initialize, {
    protocolVersion: acp.PROTOCOL_VERSION,
    clientInfo: { name: "keiyaku", version: "4" },
  });
  if (input.session.kind === "resume" && initialized.agentCapabilities?.loadSession !== true) {
    throw new Error("ACP agent does not advertise session/load");
  }
  let sessionId: string;
  let configOptions: AcpSdk.SessionConfigOption[] | null | undefined;
  if (input.session.kind === "fresh") {
    const created = await agent.request(acp.methods.agent.session.new, {
      cwd: input.cwd,
      mcpServers: [],
    });
    sessionId = created.sessionId;
    configOptions = created.configOptions;
  } else {
    const coordinate = input.session.coordinate.sessionId;
    if (coordinate === undefined) throw new Error("ACP resume coordinate has no session id");
    sessionId = coordinate;
    const loaded = await agent.request(acp.methods.agent.session.load, {
      cwd: input.cwd,
      mcpServers: [],
      sessionId,
    });
    configOptions = loaded.configOptions;
  }
  for (const selection of selections) {
    const selected = configOptions?.find((option) => option.id === selection.id);
    if (selected?.type !== "select") throw new Error(`ACP ${selection.field} option '${selection.id}' is unavailable`);
    const choices = selected.options.flatMap((option) => ("options" in option ? option.options : [option]));
    if (selected.currentValue === selection.value) continue;
    if (!choices.some((option) => option.value === selection.value)) {
      throw new Error(`ACP ${selection.field} value '${selection.value}' is unavailable`);
    }
    const updated = await agent.request(acp.methods.agent.session.setConfigOption, {
      sessionId,
      configId: selection.id,
      value: selection.value,
    });
    configOptions = updated.configOptions;
    if (configOptions.find((option) => option.id === selection.id)?.currentValue !== selection.value) {
      throw new Error(`ACP ${selection.field} option '${selection.id}' did not select '${selection.value}'`);
    }
  }
  return sessionId;
}

export async function startAcpSession(
  launch: AcpLaunch,
  input: AcpStartInput,
  dependencies: AcpDependencies,
  custody: AttemptCustody,
): Promise<Session> {
  const acp = await loadAcp();
  const { signal } = custody;
  signal.throwIfAborted();
  const events = new AgentEventChannel();
  const emit = events.emit.bind(events);
  const narration = createAcpEventState(emit);
  const turn = providerTurn(events, () => flushAcpEvents(narration, emit));
  const child = (dependencies.spawnProcess ?? spawnStdioProcess)({
    argv: launch.argv,
    cwd: input.cwd,
    env: akumaExecutionEnvironment(globalThis.process.env, launch.env, [], input.execution),
  });
  let agent: AcpSdk.ClientContext | undefined;
  let sessionId: string | undefined;
  const finish = (result: TurnResult): void => {
    if (turn.finish(result)) void transport.close(false);
  };
  const transport = ownAcpTransport(acp, child, custody, {
    stop: (diagnostic) => turn.finish({ kind: "failed", diagnostic }),
    cancel: () =>
      sessionId === undefined || turn.terminal
        ? undefined
        : agent!.notify(acp.methods.agent.session.cancel, { sessionId }),
  });
  try {
    agent = transport.connect((notification) => {
      if (turn.terminal || notification.sessionId !== sessionId) return;
      try {
        emitAcpUpdate(notification.update, narration, emit);
      } catch (error) {
        if (turn.fail(error)) void transport.close(false);
      }
    });
    sessionId = await abortable(establishSession(acp, agent, input, launch.sessionOptions ?? []), signal);
    signal.throwIfAborted();
    events.emit({ type: "session", coordinate: { sessionId } });
    void agent
      .request(acp.methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: "text", text: launchPrompt(input.launchTells) }],
      })
      .then(
        (response) => finish(promptResult(response, narration.answer)),
        (error: unknown) => {
          if (error instanceof acp.RequestError) finish({ kind: "failed", diagnostic: acpDiagnostic(acp, error) });
          else if (turn.fail(error)) void transport.close(false);
        },
      );
    void child.exited.then((exit) =>
      finish({
        kind: "failed",
        diagnostic: exit.stderr || `ACP process exited${exit.code === null ? "" : ` with code ${exit.code}`}`,
      }),
    );
    return { admission: { fence: sessionId }, events, completion: turn.completion };
  } catch (error) {
    turn.fail(error);
    throw error;
  }
}
