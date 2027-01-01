import { z } from "zod";
import { KeiyakuError } from "../../../errors.js";
import type {
  createAgentSessionFromServices,
  createAgentSessionServices,
  createBashToolDefinition,
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  getAgentDir,
  SessionManager,
  CreateAgentSessionOptions,
  CreateAgentSessionFromServicesOptions,
  AgentSessionServices,
  createEventBus,
  InlineExtension,
  LoadExtensionsResult,
} from "@earendil-works/pi-coding-agent";

/* eslint-disable max-lines-per-function -- Native Pi setup and disposal share one custody boundary. */
import type { ProviderExecution, ProviderOptions } from "../../provider-recipe.js";
import type { ResumeCoordinate } from "../../coordinate.js";
import { abortable } from "../../abort.js";
import { akumaExecutionEnvironment } from "../execution-environment.js";
import {
  createProviderAttempt,
  launchPrompt,
  modelEvent,
  noteEvent,
  refuseTellImages,
  tellRegistry,
  type AttemptCustody,
  type ForkInput,
  type LaunchTell,
  type ProviderAdapter,
  type Session,
  type TurnResult,
} from "../../provider.js";
import { providerLifecycle, type DriveSessionInput } from "../lifecycle.js";
import { ToolObservations } from "../tool-observations.js";
import { providerTurn } from "../turn.js";
import { piSessionModel, piTerminalFailure, translatePiEvent, type PiEventState } from "./events.js";

export type PiSdk = Readonly<{
  createAgentSessionFromServices: typeof createAgentSessionFromServices;
  createAgentSessionServices: typeof createAgentSessionServices;
  createBashToolDefinition: typeof createBashToolDefinition;
  createCodemodeExtension?: typeof createCodemodeExtension;
  createEventBus: typeof createEventBus;
  createMcpExtension?: typeof createMcpExtension;
  createToolSearchExtension?: typeof createToolSearchExtension;
  getAgentDir: typeof getAgentDir;
  SessionManager: typeof SessionManager;
}>;

function piBuiltinExtensions(sdk: PiSdk): InlineExtension[] {
  const extensions: InlineExtension[] = [];
  if (sdk.createCodemodeExtension !== undefined) {
    extensions.push({ name: "codemode", factory: sdk.createCodemodeExtension(), replaceable: true, builtin: true });
  }
  if (sdk.createToolSearchExtension !== undefined) {
    extensions.push({
      name: "tool-search",
      factory: sdk.createToolSearchExtension(),
      replaceable: true,
      builtin: true,
    });
  }
  if (sdk.createMcpExtension !== undefined) {
    extensions.push({ name: "mcp", factory: sdk.createMcpExtension(), replaceable: true, builtin: true });
  }
  return extensions;
}

type PiThinkingLevel = NonNullable<CreateAgentSessionOptions["thinkingLevel"]>;
const PI_THINKING_LEVELS = new Set<PiThinkingLevel>(["minimal", "low", "medium", "high", "xhigh", "max"]);
const MODEL_PATTERN = /^[^/\s]+\/[^\s]+$/u;

function admitPiOptions(options: ProviderOptions): ReturnType<ProviderAdapter["admitOptions"]> {
  if (options.network !== undefined)
    return { kind: "refused", diagnostic: "Pi provider does not support the network option" };
  if (options.model !== undefined && !MODEL_PATTERN.test(options.model)) {
    return { kind: "refused", diagnostic: "Pi provider model must use <provider>/<id>" };
  }
  if (options.effort !== undefined && !PI_THINKING_LEVELS.has(options.effort as PiThinkingLevel)) {
    return { kind: "refused", diagnostic: "Pi provider effort must be minimal, low, medium, high, xhigh, or max" };
  }
  return {
    kind: "admitted",
    options: Object.freeze({ ...options }),
  };
}

function piCreateOptions(
  sdk: PiSdk,
  input: DriveSessionInput,
  services: AgentSessionServices,
): CreateAgentSessionFromServicesOptions {
  let model: CreateAgentSessionOptions["model"];
  if (input.options.model !== undefined) {
    const slash = input.options.model.indexOf("/");
    model = services.modelRuntime.getModel(input.options.model.slice(0, slash), input.options.model.slice(slash + 1));
    if (model === undefined) throw new Error(`Pi model '${input.options.model}' is unavailable`);
  }
  const sessionManager =
    input.session.kind === "fresh"
      ? sdk.SessionManager.create(input.cwd)
      : "sessionFile" in input.session.coordinate
        ? sdk.SessionManager.open(input.session.coordinate.sessionFile)
        : (() => {
            throw new Error("Pi resume requires sessionFile");
          })();
  const customTools = [
    sdk.createBashToolDefinition(input.cwd, {
      spawnHook: (context) => ({
        ...context,
        env: akumaExecutionEnvironment(context.env, {}, ["PI_SESSION_ID", "PI_SESSION_FILE"], input.execution),
      }),
    }) as NonNullable<CreateAgentSessionOptions["customTools"]>[number],
  ];
  return {
    services,
    sessionManager,
    ...(model === undefined ? {} : { model }),
    ...(input.options.effort === undefined ? {} : { thinkingLevel: input.options.effort as PiThinkingLevel }),
    customTools,
  };
}

const nonblank = z.string().refine((value) => value.trim() !== "", "must be a nonblank string");
const piConfigSchema = z
  .strictObject({
    extensionFlags: z
      .record(nonblank, z.union([z.string(), z.literal(true)], { error: "must be a string or true" }))
      .readonly()
      .optional(),
  })
  .readonly();

type PiConfig = z.output<typeof piConfigSchema>;

function decodePiConfig(value: unknown = {}): PiConfig {
  const parsed = piConfigSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0]!;
  const detail = [issue.path.join("."), issue.message].filter(Boolean).join(" ");
  throw new KeiyakuError("invalid-input", `Pi provider config ${detail}`, { cause: parsed.error });
}

function piExtensionFlagValues(config: PiConfig): Map<string, boolean | string> | undefined {
  const entries = config.extensionFlags === undefined ? [] : Object.entries(config.extensionFlags);
  return entries.length === 0 ? undefined : new Map(entries);
}

type PiCreatedSession = Awaited<ReturnType<PiSdk["createAgentSessionFromServices"]>>;
type PiSessionSetup = Readonly<{
  created: PiCreatedSession;
  extensionErrors: readonly LoadExtensionsResult["errors"][number][];
  stopActorRequests(): void;
}>;
type PiNativeSession = PiCreatedSession["session"];
type PiNativeMessage = Parameters<PiNativeSession["agent"]["steer"]>[0];
async function createPiSession(sdk: PiSdk, config: PiConfig, input: DriveSessionInput): Promise<PiSessionSetup> {
  const extensionFlagValues = piExtensionFlagValues(config);
  const personality = input.options.systemPrompt;
  const append = [
    ...(input.options.systemPromptMode === "append" && personality !== undefined ? [personality] : []),
    ...(input.runtimeInstructions === undefined ? [] : [input.runtimeInstructions]),
  ];
  const eventBus = sdk.createEventBus();
  const coordinate = input.execution;
  const stopActorRequests = eventBus.on("keiyaku:actor:request", (request: unknown) => {
    if (
      coordinate !== undefined &&
      typeof request === "object" &&
      request !== null &&
      "reply" in request &&
      typeof request.reply === "function"
    )
      request.reply({ world: coordinate.world, akuId: coordinate.akumaId });
  });
  let services: AgentSessionServices | undefined;
  const extensionFactories = piBuiltinExtensions(sdk);
  try {
    services = await sdk.createAgentSessionServices({
      cwd: input.cwd,
      agentDir: sdk.getAgentDir(),
      modelRuntimeSignal: input.signal,
      ...(extensionFlagValues === undefined ? {} : { extensionFlagValues }),
      resourceLoaderOptions: {
        eventBus,
        ...(extensionFactories.length === 0 ? {} : { extensionFactories }),
        ...(personality === undefined || input.options.systemPromptMode === "append"
          ? {}
          : { systemPromptOverride: () => personality }),
        appendSystemPromptOverride: (base: string[]) => [...base, ...append],
      },
    });
    if (extensionFlagValues !== undefined) {
      const flagError = (services.diagnostics ?? []).find(
        (entry) => entry.type === "error" && /^(?:Unknown options?:|Extension flag )/u.test(entry.message),
      );
      if (flagError !== undefined) {
        throw new KeiyakuError("invalid-input", `Pi provider config extensionFlags failed: ${flagError.message}`);
      }
    }
    const extensionErrors = services.resourceLoader.getExtensions().errors ?? [];
    for (const failure of extensionErrors) console.error(`Pi extension load failed: ${failure.path}\n${failure.error}`);
    input.signal?.throwIfAborted();
    const created = await sdk.createAgentSessionFromServices(piCreateOptions(sdk, input, services));
    return { created, extensionErrors, stopActorRequests };
  } catch (error) {
    stopActorRequests();
    // Before a session owns the extension runtime, failed selection/setup must
    // retire registrations and event-bus subscriptions loaded by the services.
    services?.resourceLoader.getExtensions().runtime.invalidate();
    throw error;
  }
}

async function retirePiSession(native: PiNativeSession): Promise<void> {
  let failure: unknown;
  let unsubscribe: (() => void) | undefined;
  try {
    const runner = native.extensionRunner;
    unsubscribe = runner?.onError((error) => {
      if (error.event === "session_shutdown") failure ??= new Error(error.error);
    });
    await runner?.emit({ type: "session_shutdown", reason: "quit" });
  } catch (error) {
    failure ??= error;
  } finally {
    try {
      unsubscribe?.();
    } catch (error) {
      failure ??= error;
    }
    try {
      native.dispose();
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure !== undefined) throw failure;
}

function piImages(native: PiNativeSession, tells: readonly LaunchTell[]) {
  if (!tells.some((tell) => tell.images?.length)) return [];
  const { model, settingsManager } = native;
  if (settingsManager.getBlockImages()) refuseTellImages(tells, "Pi settings block image attachments");
  if (model?.api === "pi-virtual")
    refuseTellImages(tells, "Pi cannot verify image support before virtual model routing");
  if (model?.input.includes("image") !== true)
    refuseTellImages(tells, "Pi session model does not support image attachments");
  return tells.flatMap((tell) =>
    (tell.images ?? []).map(({ bytes, mimeType }) => ({
      type: "image" as const,
      data: Buffer.from(bytes).toString("base64"),
      mimeType,
    })),
  );
}

async function drivePi(
  sdk: PiSdk,
  config: PiConfig,
  input: DriveSessionInput,
  custody: AttemptCustody,
): Promise<Session> {
  const { signal } = custody;
  const { created, extensionErrors, stopActorRequests } = await createPiSession(sdk, config, input);
  const { session: native } = created;
  const { agent } = native;
  const tells = tellRegistry<PiNativeMessage>((id) => `${native.sessionId}:${id}`);
  const subscriptions: Array<() => void> = [];
  let terminalFailure: string | null = null;
  let aborting: Promise<void> | undefined;
  let cleanupFailure: unknown;
  let binding: Promise<void> | undefined;
  let prompting: Promise<void> | undefined;
  let retainRetirement!: (operation: Promise<void>) => void;
  const retired = new Promise<void>((resolve) => {
    retainRetirement = resolve;
  });
  const turn = providerTurn(() => {
    tells.end();
    for (const unsubscribe of subscriptions) {
      try {
        unsubscribe();
      } catch (error) {
        cleanupFailure ??= error;
      }
    }
  });
  const { events } = turn;
  const emit = events.emit.bind(events);
  const eventState: PiEventState = { answer: "", assistantSeen: false, tools: new ToolObservations(emit) };
  const retire = async (): Promise<void> => {
    // Binding may acquire extension resources; dispose only requests abort of
    // outstanding tool work. Both binding and the prompt itself must retire.
    await binding?.catch(() => undefined);
    try {
      await retirePiSession(native);
    } finally {
      stopActorRequests();
      await prompting;
    }
    await aborting;
    if (cleanupFailure !== undefined) throw cleanupFailure;
  };
  const finish = (result: TurnResult): void => {
    if (turn.finish(result)) retainRetirement(retire());
  };
  const fail = (error: unknown): void => {
    if (turn.fail(error)) retainRetirement(retire());
  };
  const aborted: TurnResult = { kind: "failed", diagnostic: "Pi session aborted" };
  custody.own({
    closed: retired,
    async abort() {
      if (!turn.terminal) {
        aborting = Promise.resolve().then(() => native.abort());
        await aborting.catch(() => undefined);
        finish(aborted);
      }
      await retired;
    },
    forceDispose() {
      finish({ kind: "failed", diagnostic: "Pi session force-disposed" });
      return retired;
    },
  });
  let images: ReturnType<typeof piImages>;
  try {
    // Deliver every queued Tell at the next native boundary, not one per Turn.
    agent.steeringMode = "all";
    subscriptions.push(
      agent.subscribe((event) => {
        if (!turn.terminal && event.type === "message_end") tells.accept(event.message);
      }),
    );
    subscriptions.push(
      native.subscribe((event) => {
        if (turn.terminal) return;
        if (event.type === "agent_end" && !event.willRetry) terminalFailure = piTerminalFailure(event.messages);
        translatePiEvent(event, eventState, emit);
      }),
    );
    signal.throwIfAborted();
    if (native.sessionFile === undefined || native.sessionFile.trim().length === 0)
      throw new Error("Pi session admitted without sessionFile");
    binding = Promise.resolve().then(() => {
      signal.throwIfAborted();
      return native.bindExtensions({});
    });
    await abortable(binding, signal);
    signal.throwIfAborted();
    images = piImages(native, input.launchTells);
    events.emit({ type: "session", coordinate: { sessionFile: native.sessionFile, sessionId: native.sessionId } });
    for (const failure of extensionErrors) {
      events.emit(noteEvent(`Pi extension load failed: ${failure.path}: ${failure.error}`));
    }
    const sessionModel = piSessionModel(native.model);
    if (sessionModel !== undefined) events.emit(modelEvent(sessionModel));
  } catch (error) {
    fail(error);
    throw error;
  }
  prompting = Promise.resolve().then(async () => {
    if (signal.aborted || turn.terminal) return;
    try {
      const text = launchPrompt(input.launchTells);
      if (images.length > 0) await native.prompt(text, { images, expandPromptTemplates: false });
      else await native.prompt(text);
      if (turn.terminal) return;
      if (aborting) return finish(aborted);
      if (terminalFailure !== null) return finish({ kind: "failed", diagnostic: terminalFailure });
      if (!eventState.assistantSeen)
        return finish({ kind: "failed", diagnostic: "Pi completed without a native assistant answer" });
      const historyId = native.sessionManager.getLeafId();
      finish({ kind: "answered", answer: eventState.answer, ...(historyId === null ? {} : { historyId }) });
    } catch (error) {
      if (aborting) finish(aborted);
      else fail(error);
    }
  });
  return {
    ...turn.session(native.sessionId),
    async tell(tell) {
      if (turn.terminal) return { kind: "turn-ended" };
      const { text } = tell;
      const images = piImages(native, [tell]);
      const message: PiNativeMessage = {
        role: "user",
        content: [...(text.length > 0 || images.length === 0 ? [{ type: "text" as const, text }] : []), ...images],
        timestamp: new Date().getTime(),
      };
      const submission = tells.register(message, tell.id);
      try {
        agent.steer(message);
      } catch (error) {
        tells.fail(message, error);
      }
      return submission;
    },
  };
}

function piSessionFile(coordinate: ResumeCoordinate): string {
  if (!("sessionFile" in coordinate)) throw new Error("Pi requires sessionFile");
  return coordinate.sessionFile;
}

async function forkPi(sdk: PiSdk, input: ForkInput) {
  const sessionFile = piSessionFile(input.session);
  const manager = sdk.SessionManager.open(sessionFile);
  const child = manager.createBranchedSession(input.at);
  if (child === undefined || child === sessionFile)
    throw new Error("Pi fork did not create a distinct child session file");
  return { session: { sessionFile: child } };
}

async function loadPiSdk(): Promise<PiSdk> {
  const sdk = await import("@earendil-works/pi-coding-agent");
  return {
    createAgentSessionFromServices: sdk.createAgentSessionFromServices,
    createAgentSessionServices: sdk.createAgentSessionServices,
    createBashToolDefinition: sdk.createBashToolDefinition,
    createCodemodeExtension: sdk.createCodemodeExtension,
    createEventBus: sdk.createEventBus,
    createMcpExtension: sdk.createMcpExtension,
    createToolSearchExtension: sdk.createToolSearchExtension,
    getAgentDir: sdk.getAgentDir,
    SessionManager: sdk.SessionManager,
  };
}

export function createPiProvider(
  execution: ProviderExecution = { name: "pi", kind: "pi" },
  load: () => Promise<PiSdk> = loadPiSdk,
): ProviderAdapter {
  if (execution.executable !== undefined)
    throw new KeiyakuError("invalid-input", "Pi provider does not support executable");
  if (execution.env !== undefined && Object.keys(execution.env).length > 0) {
    throw new KeiyakuError("invalid-input", "env injection not supported for provider pi");
  }
  const config = decodePiConfig(execution.config);
  return {
    admitOptions: admitPiOptions,
    ...providerLifecycle(async (input, custody) => {
      if (input.session.kind === "resume") piSessionFile(input.session.coordinate);
      custody.signal.throwIfAborted();
      const sdk = await abortable(load(), custody.signal);
      custody.signal.throwIfAborted();
      return await drivePi(sdk, config, input, custody);
    }),
    fork: (input) =>
      createProviderAttempt(input.signal, async ({ signal }) => {
        signal.throwIfAborted();
        piSessionFile(input.session);
        const sdk = await abortable(load(), signal);
        signal.throwIfAborted();
        return await forkPi(sdk, input);
      }),
  };
}
