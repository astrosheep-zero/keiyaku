import { type ResumeCoordinate } from "./coordinate.js";
import type { ExecutionCoordinate } from "./providers/execution-environment.js";
import type { ProviderOptions } from "./provider-recipe.js";

/* eslint-disable max-lines-per-function -- Provider custody is the single owner boundary for its public protocol. */
export type { ResumeCoordinate } from "./coordinate.js";

const AGENT_EVENT_TEXT_LIMIT = 16_384;
const AGENT_THOUGHT_TEXT_LIMIT = 4_000;
const OBSERVED_TEXT_TRUNCATION_MARKER = "\n…[truncated]";
export const AGENT_EVENT_QUEUE_LIMIT = 256;

export { decodeAgentEvent } from "./heart/facts.js";
export type {
  AgentEvent,
  McpToolIdentity,
  PermissionRequest,
  SearchScope,
  ToolCall,
  ToolInput,
  ToolResult,
} from "./heart/facts.js";
import type { AgentEvent, TellImage, ToolCall, ToolInput, ToolResult } from "./heart/facts.js";

// An already bounded adapter preview carries its loss into the event, not its JSON.
const clippedToolCalls = new WeakSet<ToolCall>();

function boundedToolCall(call: ToolCall): Readonly<{ value: ToolCall; truncated: boolean }> {
  switch (call.kind) {
    case "run":
      return {
        value: { kind: call.kind, command: boundedEventText(call.command) },
        truncated: call.command.length > AGENT_EVENT_TEXT_LIMIT,
      };
    case "read":
      return {
        value: {
          kind: call.kind,
          path: boundedEventText(call.path),
          ...(call.offset === undefined ? {} : { offset: call.offset }),
          ...(call.limit === undefined ? {} : { limit: call.limit }),
        },
        truncated: call.path.length > AGENT_EVENT_TEXT_LIMIT,
      };
    case "search":
      return {
        value: {
          kind: call.kind,
          query: boundedEventText(call.query),
          ...(call.scope === undefined ? {} : { scope: call.scope }),
          ...(call.path === undefined ? {} : { path: boundedEventText(call.path) }),
          ...(call.glob === undefined ? {} : { glob: boundedEventText(call.glob) }),
        },
        truncated:
          call.query.length > AGENT_EVENT_TEXT_LIMIT ||
          (call.path !== undefined && call.path.length > AGENT_EVENT_TEXT_LIMIT) ||
          (call.glob !== undefined && call.glob.length > AGENT_EVENT_TEXT_LIMIT),
      };
    case "fetch": {
      const url = boundedObservedText(call.url);
      const prompt = call.prompt === undefined ? undefined : boundedObservedText(call.prompt);
      return {
        value: { kind: "fetch", url: url.value, ...(prompt === undefined ? {} : { prompt: prompt.value }) },
        truncated: url.truncated || prompt?.truncated === true,
      };
    }
    case "fileChange": {
      let truncated = false;
      const changes = call.changes.map((change) => {
        const path = boundedEventText(change.path);
        truncated ||= path !== change.path;
        const value = { ...change, path };
        for (const field of ["patch", "content", "oldText", "newText"] as const) {
          const text = change[field];
          if (text === undefined) continue;
          const bounded = boundedObservedText(text);
          value[field] = bounded.value;
          truncated ||= bounded.truncated;
        }
        return value;
      });
      return { value: { kind: "fileChange", changes }, truncated };
    }
    case "other": {
      const input = boundedToolInput(call.input);
      return {
        value: { kind: "other", ...(input === undefined ? {} : { input: input.value }) },
        truncated: clippedToolCalls.has(call) || input?.truncated === true,
      };
    }
    default:
      return call satisfies never;
  }
}

function boundedToolResult(result: ToolResult): Readonly<{ value: ToolResult; truncated: boolean }> {
  const output = result.output === undefined ? undefined : boundedObservedText(result.output);
  return {
    value: {
      status: result.status,
      ...(result.message === undefined ? {} : { message: boundedEventText(result.message) }),
      ...(output === undefined ? {} : { output: output.value }),
      ...(result.exitCode === undefined ? {} : { exitCode: result.exitCode }),
    },
    truncated:
      (result.message !== undefined && result.message.length > AGENT_EVENT_TEXT_LIMIT) || output?.truncated === true,
  };
}

export function encodeAgentEvent(event: AgentEvent): AgentEvent {
  const marked = <T extends AgentEvent>(value: T, changed: boolean): T =>
    changed || ("truncated" in event && event.truncated === true) ? { ...value, truncated: true } : value;
  switch (event.type) {
    case "session": {
      const coordinate =
        "sessionFile" in event.coordinate
          ? event.coordinate.sessionId === undefined
            ? { sessionFile: event.coordinate.sessionFile }
            : { sessionFile: event.coordinate.sessionFile, sessionId: event.coordinate.sessionId }
          : { sessionId: event.coordinate.sessionId };
      return { type: event.type, coordinate };
    }
    case "model":
      return event.model === undefined
        ? { type: event.type }
        : { type: event.type, model: boundedEventText(event.model) };
    case "permission":
      return marked(
        {
          type: event.type,
          requests: event.requests.slice(0, 32).map((request) => ({
            id: request.id,
            action: boundedEventText(request.action),
            resources: request.resources.slice(0, 32).map(boundedEventText),
            ...(request.tool === undefined ? {} : { tool: boundedEventText(request.tool) }),
          })),
        },
        event.requests.length > 32 ||
          event.requests.some(
            (request) =>
              request.action.length > AGENT_EVENT_TEXT_LIMIT ||
              (request.tool !== undefined && request.tool.length > AGENT_EVENT_TEXT_LIMIT) ||
              request.resources.length > 32 ||
              request.resources.some((resource) => resource.length > AGENT_EVENT_TEXT_LIMIT),
          ),
      );
    case "assistant":
      return marked(
        { type: event.type, text: boundedEventText(event.text) },
        event.text.length > AGENT_EVENT_TEXT_LIMIT,
      );
    case "thought":
      return marked(
        { type: event.type, text: boundedThoughtText(event.text) },
        event.text.length > AGENT_THOUGHT_TEXT_LIMIT,
      );
    case "note":
      return marked(
        { type: event.type, text: boundedEventText(event.text) },
        event.text.length > AGENT_EVENT_TEXT_LIMIT,
      );
    case "unknown":
      return marked(
        { type: event.type, kind: boundedEventText(event.kind) },
        event.kind.length > AGENT_EVENT_TEXT_LIMIT,
      );
    case "tool": {
      const call = boundedToolCall(event.call);
      const name = boundedEventText(event.name);
      const result = event.phase === "completed" ? boundedToolResult(event.result) : undefined;
      const fields = {
        type: event.type,
        id: event.id,
        name,
        call: call.value,
        ...(event.mcp === undefined ? {} : { mcp: { server: event.mcp.server, tool: event.mcp.tool } }),
      };
      return marked(
        result === undefined
          ? { ...fields, phase: "started" }
          : { ...fields, phase: "completed", result: result.value },
        name !== event.name || call.truncated || result?.truncated === true,
      );
    }
    default:
      return event satisfies never;
  }
}

/** Build one generic call from the provider's invocation evidence, never its result. */
export function otherToolCall(input?: unknown): Extract<ToolCall, { kind: "other" }> {
  const bounded = boundedToolInput(input);
  const call = { kind: "other", ...(bounded === undefined ? {} : { input: bounded.value }) } as const;
  if (bounded?.truncated) clippedToolCalls.add(call);
  return call;
}

function jsonSize(value: ToolInput): number {
  return Buffer.byteLength(JSON.stringify(value));
}

function fitJsonString(value: string, budget: number): string {
  let length = 0;
  let remaining = budget - 2; // quotes
  for (const point of value) {
    remaining -= jsonSize(point) - 2;
    if (remaining < 0) break;
    length += point.length;
  }
  return value.slice(0, length);
}

function fitToolInput(value: ToolInput, size: number, budget: number, depth: number): ToolInput {
  if (typeof value === "string") return size <= budget ? value : fitJsonString(value, budget);
  if (value === null || typeof value !== "object") return value;
  const array = Array.isArray(value);
  if (depth === 0) return array ? [] : {};
  let remaining = budget - 2; // brackets or braces
  const entries = [];
  for (const [key, child] of Object.entries<ToolInput>(value)) {
    const size = jsonSize(child);
    // Strings and containers can shrink; other scalars need their full budget.
    const minimum = child !== null && (typeof child === "string" || typeof child === "object") ? 2 : size;
    const overhead = (array ? 0 : jsonSize(key) + 1) + Number(entries.length > 0);
    if (overhead + minimum > remaining) {
      if (array) break;
      continue;
    }
    remaining -= overhead + minimum;
    entries.push({ key, child, size, minimum, value: child });
  }
  // Reserve each selected sibling's slot, then fund small values first without
  // changing the original ordering or letting a single large value use every slot.
  const bySize = [...entries].sort((a, b) => a.size - b.size);
  for (const [index, entry] of bySize.entries()) {
    const allowance = entry.minimum + Math.floor(remaining / (bySize.length - index));
    entry.value = fitToolInput(entry.child, entry.size, allowance, depth - 1);
    remaining -= jsonSize(entry.value) - entry.minimum;
  }
  return array
    ? entries.map((entry) => entry.value)
    : Object.fromEntries(entries.map(({ key, value }) => [key, value]));
}

/** Admit a bounded JSON snapshot of native invocation arguments. */
export function boundedToolInput(input: unknown): Readonly<{ value: ToolInput; truncated: boolean }> | undefined {
  let json: string | undefined;
  try {
    json = JSON.stringify(input);
  } catch {
    return undefined;
  }
  if (json === undefined) return undefined;
  const value = JSON.parse(json) as ToolInput;
  const size = Buffer.byteLength(json);
  if (size <= AGENT_EVENT_TEXT_LIMIT) return { value, truncated: false };
  return { value: fitToolInput(value, size, AGENT_EVENT_TEXT_LIMIT, 8), truncated: true };
}

function boundedEventText(value: string): string {
  return value.slice(0, AGENT_EVENT_TEXT_LIMIT);
}

/**
 * Bound one observed result text or patch. Observed content carries its own
 * visible truncation marker inside the same budget: a cut diff that still looks
 * complete is worse than a marked one, and the marker is part of that bound so
 * re-encoding an already bounded value changes nothing. The cut lands on a
 * complete code point, never a UTF-16 surrogate half.
 */
function boundedObservedText(value: string): Readonly<{ value: string; truncated: boolean }> {
  if (value.length <= AGENT_EVENT_TEXT_LIMIT) return { value, truncated: false };
  const budget = AGENT_EVENT_TEXT_LIMIT - OBSERVED_TEXT_TRUNCATION_MARKER.length;
  return {
    value: `${value.slice(0, cutBeforeSurrogate(value, budget))}${OBSERVED_TEXT_TRUNCATION_MARKER}`,
    truncated: true,
  };
}

function cutBeforeSurrogate(value: string, budget: number): number {
  const lastKept = value.charCodeAt(budget - 1);
  return lastKept >= 0xd800 && lastKept <= 0xdbff ? budget - 1 : budget;
}

function boundedThoughtText(value: string): string {
  return value.slice(0, AGENT_THOUGHT_TEXT_LIMIT);
}

/**
 * One provider-neutral runtime-model observation. Adapters emit it only from
 * native evidence that names an actual model; `undefined` reports a known
 * model change whose replacement the native surface did not identify.
 */
export function modelEvent(model?: string): Extract<AgentEvent, { type: "model" }> {
  return model === undefined ? { type: "model" } : { type: "model", model: boundedEventText(model) };
}

export function noteEvent(note: string): Extract<AgentEvent, { type: "note" }> {
  return { type: "note", text: note.replace(/\s+/g, " ").trim() };
}

type EventWaiter = Readonly<{ resolve(value: IteratorResult<AgentEvent>): void }>;

type StampedEvent = Readonly<{ ordinal: number; event: AgentEvent }>;

// Narration is disposable; state and the loss marker each reserve one slot.
// Only the loss marker uses the reserved note key; emitted notes stay in FIFO.
export class AgentEventChannel implements AsyncIterable<AgentEvent> {
  private readonly queued: StampedEvent[] = [];
  private readonly reserved = new Map<AgentEvent["type"], StampedEvent>();
  private readonly waiters: EventWaiter[] = [];
  private ordinal = 0;
  private overflowCount = 0;
  private ended = false;

  emit(event: AgentEvent): void {
    if (this.ended) return;
    const entry = { ordinal: ++this.ordinal, event };
    const waiter = this.waiters.shift();
    if (waiter !== undefined) {
      waiter.resolve({ done: false, value: event });
    } else if (event.type === "session" || event.type === "model" || event.type === "permission") {
      this.reserved.set(event.type, entry);
    } else {
      if (this.queued.length === AGENT_EVENT_QUEUE_LIMIT) {
        this.queued.shift();
        this.reserved.set("note", {
          ordinal: this.reserved.get("note")?.ordinal ?? entry.ordinal,
          event: noteEvent(`Agent event queue overflow: ${++this.overflowCount} ordinary narration events dropped`),
        });
      }
      this.queued.push(entry);
    }
  }

  end(): void {
    this.ended = true;
    for (const waiter of this.waiters.splice(0)) waiter.resolve({ done: true, value: undefined });
  }

  [Symbol.asyncIterator](): AsyncIterator<AgentEvent> {
    return {
      next: () => {
        let entry = this.queued[0];
        for (const reserved of this.reserved.values()) {
          if (entry === undefined || reserved.ordinal <= entry.ordinal) entry = reserved;
        }
        if (entry !== undefined) {
          if (entry === this.queued[0]) {
            this.queued.shift();
          } else {
            this.reserved.delete(entry.event.type);
            if (entry.event.type === "note") this.overflowCount = 0;
          }
          return Promise.resolve({ done: false, value: entry.event });
        }
        if (this.ended) return Promise.resolve({ done: true, value: undefined });
        return new Promise((resolve) => this.waiters.push({ resolve }));
      },
    };
  }
}

export type TurnResult =
  | Readonly<{ kind: "answered"; answer: string; historyId?: string }>
  | Readonly<{ kind: "failed"; diagnostic: string }>;

type ProviderFence = string;
export type TellReceipt =
  | Readonly<{ evidence: "exact"; tellId: string; kind: string }>
  | Readonly<{ evidence: "fence"; fence: ProviderFence; kind: string }>;
export type TellSubmission = Readonly<{ kind: "accepted"; fence: ProviderFence }> | Readonly<{ kind: "turn-ended" }>;

type TellWaiter = Readonly<{ id: string; resolve(value: TellSubmission): void; reject(error: unknown): void }>;

export type TellRegistry<Key> = Readonly<{
  register(key: Key, id: string): Promise<TellSubmission>;
  /** Native evidence naming the booked tell resolves its wait; false when none was booked. */
  accept(key: Key): boolean;
  fail(key: Key, error: unknown): void;
  end(): void;
}>;

/**
 * One live-tell receipt book, keyed by whatever evidence proves acceptance: a
 * native message identity or the tell id itself, with `fenceOf` naming the
 * receipt. Register before the text reaches the native surface. Ending the
 * turn ends every remaining wait, and every later registration too.
 */
export function tellRegistry<Key>(fenceOf: (id: string) => string = (id) => id): TellRegistry<Key> {
  const waiting = new Map<Key, TellWaiter>();
  let ended = false;
  const take = (key: Key): TellWaiter | undefined => {
    const waiter = waiting.get(key);
    if (waiter !== undefined) waiting.delete(key);
    return waiter;
  };
  return {
    register(key, id) {
      if (ended) return Promise.resolve({ kind: "turn-ended" });
      if (waiting.has(key)) throw new Error("duplicate live tell");
      return new Promise<TellSubmission>((resolve, reject) => waiting.set(key, { id, resolve, reject }));
    },
    accept(key) {
      const waiter = take(key);
      waiter?.resolve({ kind: "accepted", fence: fenceOf(waiter.id) });
      return waiter !== undefined;
    },
    fail(key, error) {
      take(key)?.reject(error);
    },
    end() {
      ended = true;
      for (const waiter of waiting.values()) waiter.resolve({ kind: "turn-ended" });
      waiting.clear();
    },
  };
}

export type LaunchTell = Readonly<{ id: string; text: string; images?: readonly TellImage[] }>;

// This is pre-submission evidence, never a generic native prompt error.
export class ImageTellRefusal extends Error {
  constructor(
    readonly tellIds: readonly string[],
    diagnostic: string,
  ) {
    super(diagnostic);
  }
}

export function refuseTellImages(tells: readonly LaunchTell[], diagnostic: string): void {
  const ids = tells.filter((tell) => tell.images?.length).map((tell) => tell.id);
  if (ids.length > 0) throw new ImageTellRefusal(ids, diagnostic);
}

export function launchPrompt(tells: readonly Readonly<{ text: string }>[]): string {
  return tells
    .map((tell) => tell.text)
    .filter((text) => text.length > 0)
    .join("\n\n");
}

export type Session = Readonly<{
  admission: Readonly<{ fence: ProviderFence }>;
  events: AsyncIterable<AgentEvent>;
  receipts?: AsyncIterable<TellReceipt>;
  completion: Promise<TurnResult>;
  tell?(tell: LaunchTell): Promise<TellSubmission>;
}>;

/**
 * Synchronous custody for one provider establishment or fork attempt.
 * `closed` is the sole proof that every resource created by the attempt retired.
 */
export type ProviderAttempt<Result> = Readonly<{
  result: Promise<Result>;
  closed: Promise<void>;
  abort(): Promise<void>;
  forceDispose(): Promise<void>;
}>;

type AttemptResource = Readonly<{
  /** Resolves only when this physical resource has retired. */
  closed: Promise<void>;
  abort?(): Promise<void>;
  forceDispose(): Promise<void>;
}>;

export type AttemptCustody = Readonly<{
  signal: AbortSignal;
  /** Register a resource in the attempt before awaiting further setup work. */
  own(resource: AttemptResource): void;
}>;

/**
 * Starts provider work after its caller has received custody.  The input signal
 * remains a cancellation notification; this attempt owns its own controller
 * and any resulting native resource controls.
 */
export function createProviderAttempt<Result>(
  parentSignal: AbortSignal | undefined,
  establish: (custody: AttemptCustody) => Promise<Result>,
): ProviderAttempt<Result> {
  const parent = parentSignal ?? new AbortController().signal;
  const controller = new AbortController();
  type OwnedResource = {
    resource: AttemptResource;
    abort?: Promise<void>;
    forceDispose?: Promise<void>;
  };
  const resources: OwnedResource[] = [];
  const ownedResources = new Map<AttemptResource, OwnedResource>();
  const cleanupFailures: unknown[] = [];
  const cleanupOperations: Promise<void>[] = [];
  let setupComplete!: () => void;
  const setupSettled = new Promise<void>((resolve) => {
    setupComplete = resolve;
  });
  let establishmentSettled = false;
  let retiring: "abort" | "forceDispose" | undefined;

  const remember = (operation: Promise<void>, reportFailure: boolean): Promise<void> => {
    const observed = operation.catch((error: unknown) => {
      if (reportFailure) cleanupFailures.push(error);
    });
    cleanupOperations.push(observed);
    return operation;
  };
  const observeBackgroundRetirement = (operation: Promise<void>): void => {
    void operation.catch(() => undefined);
  };
  const startRetirement = (owned: OwnedResource, kind: "abort" | "forceDispose"): Promise<void> => {
    if (kind === "abort" && owned.resource.abort === undefined) {
      const force = startRetirement(owned, "forceDispose");
      owned.abort = force;
      return force;
    }
    const existing = owned[kind];
    if (existing !== undefined) return existing;
    const graceful = kind === "abort";
    const dispose = graceful ? owned.resource.abort! : owned.resource.forceDispose;
    const operation = remember(
      Promise.resolve().then(() => dispose()),
      !graceful,
    );
    owned[kind] = operation;
    return operation;
  };
  const retire = (kind: "abort" | "forceDispose"): Promise<void> => {
    if (kind === "forceDispose" || retiring === undefined) retiring = kind;
    const pending = resources.map((resource) => startRetirement(resource, kind));
    return Promise.all(pending).then(() => undefined);
  };
  const own = (resource: AttemptResource): void => {
    if (establishmentSettled) throw new Error("cannot own a resource after provider establishment settles");
    if (ownedResources.has(resource)) return;
    const owned = { resource };
    resources.push(owned);
    ownedResources.set(resource, owned);
    void resource.closed.catch((error: unknown) => {
      cleanupFailures.push(error);
    });
    if (retiring !== undefined) observeBackgroundRetirement(startRetirement(owned, retiring));
  };
  const cancelFromParent = (): void => {
    if (!controller.signal.aborted) controller.abort(parent.reason);
    void retire("abort").catch(() => {
      observeBackgroundRetirement(retire("forceDispose"));
    });
  };
  parent.addEventListener("abort", cancelFromParent, { once: true });
  if (parent.aborted) cancelFromParent();

  const result = Promise.resolve()
    .then(() => establish({ signal: controller.signal, own }))
    .catch((error: unknown) => {
      if (!controller.signal.aborted) observeBackgroundRetirement(retire("forceDispose"));
      throw error;
    })
    .finally(() => {
      establishmentSettled = true;
      parent.removeEventListener("abort", cancelFromParent);
    });

  void result.then(
    () => setupComplete(),
    () => setupComplete(),
  );
  const closed = (async (): Promise<void> => {
    await setupSettled;
    for (;;) {
      const operations = [...cleanupOperations];
      const retired = resources.map((resource) => resource.resource.closed);
      await Promise.allSettled([...operations, ...retired]);
      if (operations.length === cleanupOperations.length) break;
    }
    if (cleanupFailures.length > 0) throw cleanupFailures[0];
  })();
  void closed.catch(() => undefined);
  const control = async (operation: "abort" | "forceDispose"): Promise<void> => {
    if (!controller.signal.aborted) controller.abort(new Error("provider attempt retired"));
    await retire(operation);
  };
  return {
    result,
    closed,
    abort: async () => await control("abort"),
    forceDispose: async () => await control("forceDispose"),
  };
}

export type DriveInput = Readonly<{
  launchTells: readonly LaunchTell[];
  cwd: string;
  options: ProviderOptions;
  /** Fresh execution context, never part of the persisted personality recipe. */
  runtimeInstructions?: string;
  signal: AbortSignal;
  execution?: ExecutionCoordinate;
}>;

export type ProviderOptionAdmission =
  | Readonly<{ kind: "admitted"; options: ProviderOptions }>
  | Readonly<{ kind: "refused"; diagnostic: string }>;

export type ForkInput = Readonly<{
  session: ResumeCoordinate;
  at: string;
  cwd: string;
  signal?: AbortSignal;
}>;

export type ProviderAdapter = Readonly<{
  admitOptions(options: ProviderOptions): ProviderOptionAdmission;
  fork?(input: ForkInput): ProviderAttempt<Readonly<{ session: ResumeCoordinate }>>;
  start(input: DriveInput & Readonly<{ session: Readonly<{ kind: "fresh" }> }>): ProviderAttempt<Session>;
  resume?(
    input: DriveInput &
      Readonly<{
        session: Readonly<{ kind: "resume"; coordinate: ResumeCoordinate }>;
      }>,
  ): ProviderAttempt<Session>;
}>;
