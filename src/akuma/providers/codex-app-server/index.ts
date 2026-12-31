import { LineRpcProcess } from "../../../runtime/proc/line-rpc.js";
import {
  AgentEventChannel,
  createProviderAttempt,
  launchPrompt,
  modelEvent,
  type AttemptCustody,
  type ForkInput,
  type Session,
  type ProviderAdapter,
  type TurnResult,
} from "../../provider.js";
import { nonblank, object } from "../decode.js";
import { akumaActorEnvironment, akumaExecutionEnvironment } from "../execution-environment.js";
import { providerLifecycle } from "../lifecycle.js";
import { ToolObservations } from "../tool-observations.js";
import { providerTurn } from "../turn.js";
import type { ProviderExecution } from "../../provider-recipe.js";
import { codexNotificationResult, type CodexTurnState } from "./events.js";

type StartInput = Parameters<ProviderAdapter["start"]>[0] | Parameters<NonNullable<ProviderAdapter["resume"]>>[0];

async function initializeCodex(server: LineRpcProcess): Promise<void> {
  await server.request("initialize", {
    clientInfo: { name: "keiyaku", title: "keiyaku", version: "4" },
    capabilities: { experimentalApi: true, requestAttestation: false },
  });
  server.notify("initialized");
}

function diagnostic(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function threadId(result: unknown, fallback?: string): string {
  const value = object(result);
  const thread = object(value?.thread) ?? value;
  const id = nonblank(thread?.id) ?? fallback;
  if (id === undefined) throw new Error("codex app-server did not return a thread id");
  return id;
}

function turnId(result: unknown): string {
  const value = object(result);
  const turn = object(value?.turn) ?? value;
  const id = nonblank(turn?.id);
  if (id === undefined) throw new Error("codex app-server did not return a turn id");
  return id;
}

/** Thread admission answers with the model the server actually loaded. */
function emitAdmittedModel(result: unknown, events: AgentEventChannel): void {
  const model = nonblank(object(result)?.model);
  if (model !== undefined) events.emit(modelEvent(model));
}

async function steerTurn(
  server: LineRpcProcess,
  state: CodexTurnState,
  tell: Readonly<{ id: string; text: string }>,
): ReturnType<NonNullable<Session["tell"]>> {
  if (state.settled) return { kind: "turn-ended" };
  if (state.threadId === undefined || state.turnId === undefined)
    throw new Error("codex app-server turn is not admitted");
  let reply: unknown;
  try {
    reply = await server.request("turn/steer", {
      threadId: state.threadId,
      expectedTurnId: state.turnId,
      input: [{ type: "text", text: tell.text }],
      clientUserMessageId: tell.id,
    });
  } catch (error) {
    if (state.settled || steerTransportClosed(error)) return { kind: "turn-ended" };
    throw error;
  }
  const response = object(reply);
  const accepted = nonblank(response?.turnId);
  if (accepted === undefined) throw new Error("codex app-server steer did not return a turn id");
  if (accepted !== state.turnId) throw new Error("codex app-server steer acknowledged a different turn");
  return { kind: "accepted", fence: `${accepted}:${tell.id}` };
}

function steerTransportClosed(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  return (
    code === "EPIPE" || code === "ERR_STREAM_DESTROYED" || code === "ERR_STREAM_WRITE_AFTER_END" ||
    /^line RPC process (?:is closed|exited(?: with code -?[0-9]+)?)$/u.test(error.message)
  );
}

function isLocalMcpServer(config: Readonly<Record<string, unknown>>): boolean {
  return (
    typeof config.command === "string" &&
    config.url === undefined &&
    config.enabled !== false &&
    (config.environment_id === undefined || config.environment_id === "local")
  );
}

function forwardedEnvVars(
  declared: Readonly<Record<string, unknown>> | undefined,
  resolved: Readonly<Record<string, unknown>> | undefined,
  identity: Readonly<Record<string, string>>,
): readonly unknown[] | undefined {
  const declaredVars = declared?.env_vars;
  const vars = declaredVars !== undefined ? declaredVars : resolved?.env_vars;
  if (vars !== undefined && !Array.isArray(vars)) return undefined;
  const names = new Set(
    (vars ?? []).flatMap((entry) => {
      if (typeof entry === "string") return [entry];
      const name = object(entry)?.name;
      return typeof name === "string" ? [name] : [];
    }),
  );
  const additions = Object.keys(identity).filter((name) => !names.has(name));
  return additions.length === 0 ? undefined : [...(vars ?? []), ...additions];
}

async function codexThreadConfig(
  server: LineRpcProcess,
  input: StartInput,
  config?: Readonly<Record<string, unknown>>,
): Promise<Readonly<Record<string, unknown>> | undefined> {
  if (input.execution === undefined) return config;
  const authored = object(config?.mcp_servers);
  if (config?.mcp_servers !== undefined && authored === undefined) return config;
  const resolved = object(object(await server.request("config/read", { cwd: input.cwd }))?.config);
  const existing = object(resolved?.mcp_servers);
  const overlays = new Map(Object.entries(authored ?? {}));
  const identity = akumaActorEnvironment(input.execution);
  for (const name of Object.keys({ ...existing, ...authored })) {
    const declared = object(overlays.get(name));
    if (overlays.has(name) && declared === undefined) continue;
    if (!isLocalMcpServer({ ...object(existing?.[name]), ...declared })) continue;
    const envVars = forwardedEnvVars(declared, object(existing?.[name]), identity);
    if (envVars === undefined) continue;
    overlays.set(name, { ...declared, env_vars: envVars });
  }
  return overlays.size === 0 ? config : { ...config, mcp_servers: Object.fromEntries(overlays) };
}

async function admitTurn(
  server: LineRpcProcess,
  input: StartInput,
  state: CodexTurnState,
  events: AgentEventChannel,
  config?: Readonly<Record<string, unknown>>,
): Promise<void> {
  await initializeCodex(server);
  const threadConfig = await codexThreadConfig(server, input, config);
  input.signal?.throwIfAborted();
  const threadParams = {
    cwd: input.cwd,
    ...(threadConfig === undefined ? {} : { config: threadConfig }),
    ...(input.options.model === undefined ? {} : { model: input.options.model }),
    ...(input.options.systemPrompt === undefined || input.options.systemPrompt.length === 0
      ? {}
      : input.options.systemPromptMode === "replace"
        ? { baseInstructions: input.options.systemPrompt }
        : { developerInstructions: input.options.systemPrompt }),
  };
  if (input.session.kind === "fresh") {
    const admitted = await server.request("thread/start", threadParams);
    state.threadId = threadId(admitted);
    emitAdmittedModel(admitted, events);
  } else {
    const resumed = input.session.coordinate.sessionId;
    const admitted = await server.request("thread/resume", { threadId: resumed, ...threadParams });
    state.threadId = threadId(admitted, resumed);
    emitAdmittedModel(admitted, events);
  }
  input.signal?.throwIfAborted();
  events.emit({ type: "session", coordinate: { sessionId: state.threadId } });
  state.turnId = turnId(
    await server.request("turn/start", {
      threadId: state.threadId,
      input: [
        {
          type: "text",
          text: launchPrompt(input.launchTells),
        },
      ],
      ...(input.options.model === undefined ? {} : { model: input.options.model }),
      ...(input.options.effort === undefined ? {} : { effort: input.options.effort }),
      approvalPolicy: "never",
      ...(input.runtimeInstructions === undefined
        ? {}
        : { additionalContext: { keiyaku_execution: { kind: "application", value: input.runtimeInstructions } } }),
    }),
  );
}

async function forkCodex(
  execution: ProviderExecution,
  input: ForkInput,
  custody: AttemptCustody,
): Promise<Readonly<{ session: { sessionId: string } }>> {
  if (!("sessionId" in input.session)) throw new Error("Codex app-server fork requires sessionId");
  const { signal } = custody;
  signal.throwIfAborted();
  const server = new LineRpcProcess({
    argv: [execution.executable ?? "codex", "app-server", "--listen", "stdio://"],
    cwd: input.cwd,
    env: akumaExecutionEnvironment(process.env, execution.env),
  });
  let retire!: () => void;
  const closed = new Promise<void>((resolve) => { retire = resolve; }).then(() => server.endInputAndDrain());
  custody.own({
    closed,
    abort: () => { retire(); return closed; },
    forceDispose: () => server.close(true),
  });
  try {
    await initializeCodex(server);
    signal.throwIfAborted();
    const reply = await server.request("thread/fork", {
      threadId: input.session.sessionId,
      lastTurnId: input.at,
    });
    const child = threadId(reply);
    if (child === input.session.sessionId) throw new Error("Codex app-server fork reused the source thread id");
    return { session: { sessionId: child } };
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    retire();
  }
}

function codexServer(execution: ProviderExecution, input: StartInput): LineRpcProcess {
  return new LineRpcProcess({
    argv: [execution.executable ?? "codex", "app-server", "--listen", "stdio://"],
    cwd: input.cwd,
    env: akumaExecutionEnvironment(process.env, execution.env, [], input.execution),
  });
}

async function startCodex(execution: ProviderExecution, input: StartInput, custody: AttemptCustody): Promise<Session> {
  const { signal } = custody;
  if (input.session.kind === "resume" && !("sessionId" in input.session.coordinate))
    throw new Error("Codex app-server resume requires sessionId");
  signal.throwIfAborted();
  const turn = providerTurn(new AgentEventChannel());
  const server = codexServer(execution, input);
  let retainRetirement!: (operation: Promise<void>) => void;
  const retired = new Promise<void>((resolve) => {
    retainRetirement = resolve;
  });
  const state: CodexTurnState = {
    get settled() {
      return turn.terminal;
    },
    tools: new ToolObservations((event) => turn.events.emit(event)),
  };
  const finish = (result: TurnResult): void => {
    if (turn.finish(result)) retainRetirement(server.endInputAndDrain());
  };
  const stop = (diagnostic: string): Promise<void> => {
    const won = turn.finish({ kind: "failed", diagnostic });
    const closing = server.close(true);
    if (won) retainRetirement(closing);
    return closing;
  };
  custody.own({
    closed: retired.finally(() => server.exited),
    abort: () => stop("codex app-server interrupted"),
    forceDispose: () => stop("codex app-server force-disposed"),
  });
  server.onNotification((notification) => {
    if (turn.terminal) return;
    try {
      const result = codexNotificationResult(notification, state, turn.events);
      if (result !== undefined) finish(result);
    } catch (error) {
      if (turn.fail(error)) retainRetirement(server.endInputAndDrain());
    }
  });
  void server.exited.then(
    ({ code, signal, stderr }) => finish({
      kind: "failed",
      diagnostic: stderr || `codex app-server exited before completion (${code ?? signal ?? "unknown"})`,
    }),
    (error: unknown) => finish({ kind: "failed", diagnostic: diagnostic(error) }),
  );
  server.onServerRequest((request) =>
    finish({
      kind: "failed",
      diagnostic: `codex app-server made forbidden interactive request ${request.method}`,
    }),
  );
  try {
    await admitTurn(server, input, state, turn.events, execution.config);
    signal.throwIfAborted();
  } catch (error) {
    if (turn.fail(error)) retainRetirement(server.close(true));
    if (signal.aborted) throw signal.reason;
    throw error instanceof Error ? error : new Error(diagnostic(error));
  }
  return {
    admission: { fence: state.turnId! },
    events: turn.events,
    completion: turn.completion,
    tell: (tell) => steerTurn(server, state, tell),
  };
}

export function createCodexAppServerProvider(input: string | ProviderExecution = "codex"): ProviderAdapter {
  const execution: ProviderExecution =
    typeof input === "string" ? { name: "codex-app-server", kind: "codex-app-server", executable: input } : input;
  return {
    admitOptions(options) {
      return {
        kind: "admitted",
        options: Object.freeze({ ...options }),
      };
    },
    fork: (input) => createProviderAttempt(input.signal, (custody) => forkCodex(execution, input, custody)),
    ...providerLifecycle((input, custody) => startCodex(execution, input, custody)),
  };
}
