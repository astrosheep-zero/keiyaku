import { KeiyakuError } from "../../../errors.js";
import { abortable } from "../../abort.js";
import {
  launchPrompt,
  type AttemptCustody,
  type ProviderAdapter,
  type ProviderOptionAdmission,
  type Session,
  type TurnResult,
} from "../../provider.js";
import type { ProviderExecution, ProviderOptions } from "../../provider-recipe.js";
import { providerLifecycle, type DriveSessionInput } from "../lifecycle.js";
import { providerTurn } from "../turn.js";
import { decodeAcpConfig, type AcpExecutionConfig } from "./config.js";
import { createAcpEventState, emitAcpUpdate, flushAcpEvents } from "./events.js";
import {
  acpDiagnostic,
  connectAcp,
  promptAcp,
  selectAcpOptions,
  successfulAcpStop,
  type AcpConnection,
  type AcpDependencies,
  type AcpLaunch,
} from "./transport.js";

export { decodeAcpConfig, type AcpExecutionConfig } from "./config.js";

function optionAdmission(options: ProviderOptions, config: AcpExecutionConfig): ProviderOptionAdmission {
  if (options.network !== undefined) {
    return { kind: "refused", diagnostic: "ACP provider does not support the network option" };
  }
  if (options.model !== undefined && config.modelArg === undefined && config.modelConfigId === undefined) {
    return { kind: "refused", diagnostic: "ACP provider has no model mapping" };
  }
  if (options.effort !== undefined && config.effortArg === undefined && config.effortConfigId === undefined) {
    return { kind: "refused", diagnostic: "ACP provider has no effort mapping" };
  }
  if (options.systemPrompt !== undefined && options.systemPrompt.length > 0) {
    if (config.systemPromptArg === undefined) {
      return { kind: "refused", diagnostic: "ACP provider has no systemPrompt argument mapping" };
    }
    if (options.systemPromptMode !== undefined && options.systemPromptMode !== (config.systemPromptMode ?? "replace")) {
      return {
        kind: "refused",
        diagnostic: "ACP provider systemPromptMode does not match the configured argument mode",
      };
    }
  }
  return {
    kind: "admitted",
    options,
  };
}

function argv(executable: string, config: AcpExecutionConfig, options: ProviderOptions): AcpLaunch["argv"] {
  const args: [string, ...string[]] = [executable, ...config.argvBefore];
  if (options.model !== undefined && config.modelArg !== undefined) args.push(config.modelArg, options.model);
  if (options.effort !== undefined && config.effortArg !== undefined) args.push(config.effortArg, options.effort);
  if (options.systemPrompt !== undefined && config.systemPromptArg !== undefined) {
    args.push(config.systemPromptArg, options.systemPrompt);
  }
  args.push(...config.argvAfter);
  return args;
}

async function establishSession(
  native: AcpConnection,
  input: DriveSessionInput,
  config: AcpExecutionConfig,
): Promise<string> {
  const { acp, agent, capabilities, signal } = native;
  const params = { cwd: input.cwd, mcpServers: [] };
  const sessionId = input.session.kind === "resume" ? input.session.coordinate.sessionId : undefined;
  if (input.session.kind === "resume") {
    if (capabilities?.loadSession !== true) throw new Error("ACP agent does not advertise session/load");
    if (sessionId === undefined) throw new Error("ACP resume coordinate has no session id");
  }
  const opened =
    sessionId === undefined
      ? await abortable(agent.request(acp.methods.agent.session.new, { ...params }), signal)
      : {
          ...(await abortable(agent.request(acp.methods.agent.session.load, { ...params, sessionId }), signal)),
          sessionId,
        };
  await selectAcpOptions(
    native,
    opened.sessionId,
    opened.configOptions,
    [
      [config.modelConfigId, input.options.model],
      [config.effortConfigId, input.options.effort],
    ],
    { provider: "ACP" },
  );
  return opened.sessionId;
}

async function startAcpSession(
  launch: AcpLaunch,
  input: DriveSessionInput,
  config: AcpExecutionConfig,
  custody: AttemptCustody,
): Promise<Session> {
  const turn = providerTurn(() => flushAcpEvents(narration, emit));
  const emit = turn.events.emit.bind(turn.events);
  const narration = createAcpEventState(emit);
  const finish = (result: TurnResult): void => {
    if (turn.finish(result)) void native.close();
  };
  const fail = (error: unknown): void => {
    if (turn.fail(error)) void native.close();
  };
  const native = await connectAcp(launch, input, custody, {
    get terminal() {
      return turn.terminal;
    },
    stop: (diagnostic) => turn.finish({ kind: "failed", diagnostic }),
    update(update): void {
      try {
        emitAcpUpdate(update, narration, emit);
      } catch (error) {
        fail(error);
      }
    },
  });
  const { acp, signal, exited } = native;
  const sessionId = await establishSession(native, input, config);
  signal.throwIfAborted();
  native.attach(sessionId);
  emit({ type: "session", coordinate: { sessionId } });
  void promptAcp(native, sessionId, launchPrompt(input.launchTells)).then(
    ({ stopReason }) =>
      finish(
        successfulAcpStop(stopReason)
          ? { kind: "answered", answer: narration.answer }
          : { kind: "failed", diagnostic: `ACP prompt ended ${stopReason}` },
      ),
    (error: unknown) => {
      if (error instanceof acp.RequestError) finish({ kind: "failed", diagnostic: acpDiagnostic(acp, error) });
      else fail(error);
    },
  );
  void exited.then(({ stderr, code }) =>
    finish({
      kind: "failed",
      diagnostic: stderr || `ACP process exited${code === null ? "" : ` with code ${code}`}`,
    }),
  );
  return turn.session(sessionId);
}

export function createAcpProvider(execution: ProviderExecution, dependencies: AcpDependencies = {}): ProviderAdapter {
  const { executable, env } = execution;
  if (executable === undefined) throw new KeiyakuError("invalid-input", "ACP provider execution requires executable");
  const config = decodeAcpConfig(execution.config);
  return {
    admitOptions: (options) => optionAdmission(options, config),
    ...providerLifecycle((input, custody) => {
      if (input.runtimeInstructions !== undefined) {
        throw new Error(
          "ACP has no verified native runtime-instruction channel; spawn with bare to omit the Keiyaku section",
        );
      }
      return startAcpSession(
        { argv: argv(executable, config, input.options), env, spawnProcess: dependencies.spawnProcess },
        input,
        config,
        custody,
      );
    }),
  };
}
