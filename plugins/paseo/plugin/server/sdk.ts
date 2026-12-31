import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import { historySchema, tellSchema, type History } from "./keiyaku.js";
import { stopAttempt } from "./stop.js";
import { raceAbort, type AkumaTransport, type CallerReader } from "./transport.js";

const DEFAULT_TIMEOUT_MS = 30_000;
const PACKAGE_NAME = "@astrosheep/keiyaku";
const stopEvidence = z.string();
const callerSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("akuma"), world: z.string(), akumaId: z.string() }),
  z.object({ kind: z.literal("external"), integration: z.string(), id: z.string() }),
  z.object({ kind: z.literal("unknown") }),
]);

type PublicAkuma = {
  tell(text: string, options: Readonly<{ signal: AbortSignal }>): Promise<unknown>;
  kill(options: Readonly<{ signal: AbortSignal }>): Promise<unknown>;
  status(): Promise<unknown>;
  stream(options: Readonly<{ signal: AbortSignal }>): AsyncIterable<unknown>;
};
// Paseo checks even type-only edges and rejects imports into the enclosing
// package. Keep only the structural SDK slice consumed here; the transport
// tests check it against the package's public types.
export type KeiyakuRepo = Readonly<{ root: string; cwd: string }>;

type Absent = Readonly<{ kind: "absent" }>;
type CountRead = number | Absent | Readonly<{
  kind: "failed";
  failure: Readonly<{ message: string; coordinate?: string }>;
}>;
export type KanshiCountsReport = Readonly<{
  root: string | null;
  observedAt: string;
  contracts: CountRead;
  akuma: CountRead;
  debts: CountRead;
}>;

type BoardSection<Present> = Readonly<{ warnings?: readonly string[] }> & (
  Present | Absent | Readonly<{ kind: "failed"; diagnostic: string; coordinate?: string }>
);
type BoardRows<Row> = BoardSection<Readonly<{
  rows?: readonly Row[];
  total?: number;
  skipped?: number;
  more?: true;
}>>;
type AkumaLife = "running" | "asleep" | "stranded" | "hung" | "untidy" | "killed" | "unborn" | "stillborn";
type Verdict = "satisfied" | "unsatisfied";
type UnmetRequirement = Readonly<
  | { state: "missing" | "unsatisfied" }
  | { state: "applicability-pending"; priorVerdict: Verdict }
  | { state: "stale"; priorVerdict: Verdict; staleReason?: "candidate-content-changed" | "snapshot-changed" }
>;
type BoardGate = Readonly<{ gate: string; requirementCount: number; unmet?: readonly UnmetRequirement[] }>;
type ContractRow = Readonly<{
  id: string;
  title?: string;
  delivered?: true;
  deliveredAt?: string;
  lastActivityAt?: string;
  diffStat?: Readonly<{ insertions: number; deletions: number }>;
  gates?: readonly BoardGate[];
  akumas?: readonly Readonly<{ id: string; aliases?: readonly string[]; life?: AkumaLife }>[];
  prerequisites?: readonly Readonly<{ contractId: string; state: "active" | "abandoned" | "missing" | "unknown" }>[];
}>;
type ApprovalRequest = Readonly<{ id: string; tool?: string; action: string; resources: readonly string[] }>;
type CurrentWork = Readonly<{ kind: "unavailable"; diagnostic: string }> | Readonly<{
  kind: "open" | "idle";
  turn?: Readonly<{ sequence: number }>;
  turnTiming?: Readonly<{ startedAt: string; lastActivityAt?: string | null }>;
  pending?: readonly Readonly<{ id: number }>[];
  awaiting?: Readonly<{ kind: "permission"; id: number; requests: readonly ApprovalRequest[]; clipped?: true }>;
  outcome?: Readonly<{ verdict: "answered" | "failed" | "canceled"; historyId: string }>;
  summary?: Readonly<{ text: string }>;
}>;
type AkumaRow = Readonly<{
  id: string;
  life: AkumaLife;
  lifeAt?: string;
  lastActivityAt?: string;
  pending?: number;
  aliases?: readonly string[];
  parentAlias?: string;
  parentAkumaId?: string;
  contract?: string;
  work?: CurrentWork;
  warnings?: readonly string[];
}>;
type DebtRow = Readonly<{
  id: string;
  title: string;
  priority: 0 | 1 | 2 | 3;
  disposition: "ready" | "blocked";
  contract?: Readonly<{ kind: "associated"; contractId: string } | { kind: "unavailable" }>;
}>;
export type KanshiReport = Readonly<{
  kind: "world";
  observedAt: string;
  contracts: BoardSection<Readonly<{
    rows?: readonly ContractRow[];
    counts: Readonly<{ delivered: number; undelivered: number }>;
    skipped?: number;
    dispatchPartial?: number;
    dispatchUnavailable?: true;
  }>>;
  akumas: BoardRows<AkumaRow>;
  debts: BoardRows<DebtRow>;
}>;

type Origin = Readonly<{ caller?: z.input<typeof callerSchema> }> | null;

export type KeiyakuSdk = {
  Akuma: {
    prototype: { stream: unknown };
  };
  Akumas: { of(world: string): { akuma(akuId: string): PublicAkuma } };
  Attribution?: { of(world: string): {
    origin(akuId: string): Origin | PromiseLike<Origin>;
  } };
  Repo?: {
    at(path: string): Promise<KeiyakuRepo>;
  };
  World?: {
    locate(input: string | Readonly<{ cwd: string; repositoryRoot?: string }>): Promise<string | null>;
    established(world: string): Promise<boolean>;
  };
  Kanshi?: {
    of(scope: Readonly<{ world?: string | null; repo?: KeiyakuRepo }>): {
      counts(): Promise<KanshiCountsReport>;
      board(): Promise<KanshiReport>;
    };
  };
};
type PackageManifest = Record<string, unknown> & { name?: unknown; version?: unknown };
type PackageRoot = Readonly<{ root: string; manifest: PackageManifest }>;
type ResolvedEntry = Readonly<{ entry: string; version: string }>;
type ActiveScope = Readonly<{
  signal: AbortSignal;
  closeMessage: string;
  abort(reason: unknown): void;
  dispose(): void;
}>;

export type SdkTransportOptions = Readonly<{
  /** An explicit public-entry file or URL; discovery through PATH is the production path. */
  entry?: string;
  /** One request's bound. A mutation that outlives it is uncertain, never retried. */
  timeoutMs?: number;
}>;

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

async function realFile(candidate: string): Promise<string | undefined> {
  try { return await realpath(candidate); } catch { return undefined; }
}

async function findOnPath(name: string): Promise<string | undefined> {
  const extensions = process.platform === "win32" ? [".cmd", ".exe", ".bat", ""] : [""];
  for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
    if (directory === "") continue;
    for (const extension of extensions) {
      const found = await realFile(path.join(directory, name + extension));
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

async function packageRoot(file: string): Promise<PackageRoot | undefined> {
  let directory = path.dirname(file);
  for (;;) {
    try {
      const manifest = JSON.parse(await readFile(path.join(directory, "package.json"), "utf8")) as PackageManifest;
      if (manifest.name === PACKAGE_NAME) return { root: directory, manifest };
    } catch { /* keep walking toward the package root */ }
    const parent = path.dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

function declaredEntry(pkg: PackageRoot): string | undefined {
  const rootExport = record(pkg.manifest.exports)?.["."];
  const conditions = record(rootExport);
  const relative = typeof rootExport === "string" ? rootExport
    : typeof conditions?.import === "string" ? conditions.import
      : typeof conditions?.default === "string" ? conditions.default : undefined;
  const chosen = relative ?? (typeof pkg.manifest.main === "string" ? pkg.manifest.main : undefined);
  return chosen === undefined ? undefined : path.join(pkg.root, chosen);
}

async function resolveEntry(explicit?: string): Promise<ResolvedEntry> {
  if (explicit !== undefined && explicit !== "") {
    const entry = explicit.startsWith("file:") ? fileURLToPath(explicit) : path.resolve(explicit);
    const pkg = await packageRoot(entry);
    return { entry, version: typeof pkg?.manifest.version === "string" ? pkg.manifest.version : "unknown" };
  }
  const bin = await findOnPath("keiyaku");
  if (bin === undefined) throw new Error("the keiyaku executable is not on PATH; the Paseo bridge cannot locate its public package");
  const pkg = await packageRoot(bin);
  if (pkg === undefined) throw new Error(`no ${PACKAGE_NAME} package owns ${bin}`);
  const entry = declaredEntry(pkg);
  if (entry === undefined) throw new Error(`the installed ${PACKAGE_NAME} package declares no public entry`);
  return { entry, version: typeof pkg.manifest.version === "string" ? pkg.manifest.version : "unknown" };
}

function assertSdkSurface(sdk: KeiyakuSdk, version: string): void {
  if (typeof sdk.Akumas?.of !== "function")
    throw new Error(`Installed ${PACKAGE_NAME} version ${version} does not expose Akumas.of`);
  if (typeof sdk.Akuma?.prototype?.stream !== "function")
    throw new Error(`Installed ${PACKAGE_NAME} version ${version} does not expose Akuma.prototype.stream`);
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? "Keiyaku SDK request was cancelled"));
}

let sharedSdkPromise: Promise<KeiyakuSdk> | undefined;

export async function loadInstalledKeiyakuSdk(explicit?: string): Promise<KeiyakuSdk> {
  if (explicit !== undefined) {
    const resolved = await resolveEntry(explicit);
    const loaded = await import(pathToFileURL(resolved.entry).href) as KeiyakuSdk;
    assertSdkSurface(loaded, resolved.version);
    return loaded;
  }
  sharedSdkPromise ??= (async () => {
    const resolved = await resolveEntry();
    const loaded = await import(pathToFileURL(resolved.entry).href) as KeiyakuSdk;
    assertSdkSurface(loaded, resolved.version);
    return loaded;
  })().catch((error: unknown) => {
    sharedSdkPromise = undefined;
    throw error;
  });
  return await sharedSdkPromise;
}

/**
 * Adapt the installed public SDK in this plugin process. Each request owns its
 * cancellation and timeout; a stream owns one signal across its idle frames.
 */
export function createSdkTransport(options: SdkTransportOptions = {}): AkumaTransport & Readonly<{ caller: CallerReader }> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let closed = false;
  let loading: Promise<KeiyakuSdk> | undefined;
  const active = new Set<ActiveScope>();

  async function loadSdk(): Promise<KeiyakuSdk> {
    loading ??= (async () => {
      const resolved = await resolveEntry(options.entry);
      const loaded = await import(pathToFileURL(resolved.entry).href) as KeiyakuSdk;
      assertSdkSurface(loaded, resolved.version);
      return loaded;
    })().catch((error: unknown) => {
      loading = undefined;
      throw error;
    });
    return await loading;
  }

  function createScope(signal: AbortSignal, closeMessage: string): ActiveScope {
    signal.throwIfAborted();
    if (closed) throw new Error("Keiyaku SDK transport is closed");
    const controller = new AbortController();
    const scope: ActiveScope = {
      signal: AbortSignal.any([signal, controller.signal]),
      closeMessage,
      abort(reason) { if (!controller.signal.aborted) controller.abort(reason); },
      dispose() { active.delete(scope); },
    };
    active.add(scope);
    return scope;
  }

  function withTimeout<T>(scope: ActiveScope, tail: string, operation: () => T | PromiseLike<T>): Promise<T> {
    const timer = setTimeout(() => scope.abort(
      new Error(`Keiyaku SDK request timed out after ${timeoutMs}ms; ${tail}`),
    ), timeoutMs);
    return raceAbort(scope.signal, operation, abortReason).finally(() => clearTimeout(timer));
  }

  async function request<T>(
    signal: AbortSignal, operation: (sdk: KeiyakuSdk, signal: AbortSignal) => T | PromiseLike<T>,
  ): Promise<T> {
    const scope = createScope(signal,
      "Keiyaku SDK transport closed while the request was in flight; its outcome is uncertain");
    try {
      return await withTimeout(scope, "any admitted work's outcome is uncertain", async () => {
        const installed = await loadSdk();
        scope.signal.throwIfAborted();
        return await operation(installed, scope.signal);
      });
    } finally {
      scope.dispose();
    }
  }

  const tell: AkumaTransport["tell"] = async (world, akuId, signal, text) => {
    const value = await request(signal, (sdk, requestSignal) =>
      sdk.Akumas.of(world).akuma(akuId).tell(text, { signal: requestSignal }));
    const decoded = tellSchema.parse(value);
    if (decoded.akumaId !== akuId)
      throw new Error("Keiyaku Tell outcome is uncertain: the admission receipt did not name the selected Akuma");
    return decoded;
  };

  const stop: AkumaTransport["stop"] = async (world, akuId, signal) => {
    const value = await request(signal, (sdk, requestSignal) =>
      sdk.Akumas.of(world).akuma(akuId).kill({ signal: requestSignal }));
    return stopAttempt(stopEvidence.parse(value), akuId);
  };

  const status: AkumaTransport["status"] = async (world, akuId, signal) => {
    const fields = record(await request(signal, (sdk) => sdk.Akumas.of(world).akuma(akuId).status()));
    const activeTurn = fields?.life === "running" && typeof fields.turn === "string"
      ? /^turn\/([1-9][0-9]*)$/u.exec(fields.turn) : null;
    return {
      ...(typeof fields?.provider === "string" ? { provider: fields.provider } : {}),
      ...(typeof fields?.model === "string" ? { model: fields.model } : {}),
      ...(typeof fields?.cwd === "string" ? { cwd: fields.cwd } : {}),
      ...(activeTurn ? { activeTurnSequence: Number(activeTurn[1]) } : {}),
    };
  };

  const caller: CallerReader = async (world, akuId, signal) => {
    const value = await request(signal, async (sdk) => {
      if (sdk.Attribution !== undefined) return (await sdk.Attribution.of(world).origin(akuId))?.caller;
      const status = record(await sdk.Akumas.of(world).akuma(akuId).status());
      return record(status?.birth)?.caller;
    });
    return callerSchema.safeParse(value).data;
  };

  const stream: AkumaTransport["stream"] = (world, akuId, signal) => ({
    [Symbol.asyncIterator](): AsyncIterator<History> {
      let scope: ActiveScope | undefined;
      let iterator: AsyncIterator<unknown> | undefined;
      let finished = false;
      let pulling = false;
      const finish = (reason: unknown = new Error("Keiyaku SDK stream observation was released")): void => {
        if (finished) return;
        finished = true;
        const current = iterator;
        iterator = undefined;
        const currentScope = scope;
        scope = undefined;
        if (currentScope !== undefined) {
          currentScope.signal.removeEventListener("abort", abandon);
          currentScope.abort(reason);
          currentScope.dispose();
        }
        try {
          const closing = current?.return?.();
          if (closing !== undefined) void Promise.resolve(closing).catch(() => {});
        } catch { /* the observation is already released */ }
      };
      const abandon = () => finish(scope?.signal.reason);
      const observation = (): ActiveScope => {
        scope ??= createScope(signal,
          "Keiyaku SDK transport closed while the request was in flight; the observation was released");
        scope.signal.addEventListener("abort", abandon, { once: true });
        return scope;
      };
      return {
        async next(): Promise<IteratorResult<History>> {
          if (pulling)
            throw new Error("Keiyaku SDK stream subscription already has a frame in flight; pull one frame at a time");
          if (finished) return { done: true, value: undefined };
          pulling = true;
          try {
            const currentScope = observation();
            if (iterator === undefined) {
              await withTimeout(currentScope, "the observation was released", async () => {
                const installed = await loadSdk();
                currentScope.signal.throwIfAborted();
                iterator = installed.Akumas.of(world).akuma(akuId).stream({ signal: currentScope.signal })[Symbol.asyncIterator]();
              });
            }
            const frame = await raceAbort(currentScope.signal, () => iterator!.next(), abortReason);
            if (frame.done) {
              finish();
              return { done: true, value: undefined };
            }
            return { done: false, value: historySchema.parse(frame.value) };
          } catch (error) {
            finish(error);
            throw error;
          } finally {
            pulling = false;
          }
        },
        async return(): Promise<IteratorResult<History>> {
          finish();
          return { done: true, value: undefined };
        },
        async throw(error?: unknown): Promise<IteratorResult<History>> {
          finish(error);
          throw error;
        },
      };
    },
  });

  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    for (const scope of [...active]) scope.abort(new Error(scope.closeMessage));
  }

  return Object.freeze({ stream, tell, stop, status, caller, close });
}
