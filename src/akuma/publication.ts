import { attemptAttributionWrite, recordAction, type ExecutionAttribution } from "../attribution/index.js";
import type { AkumaCaller } from "./caller.js";
import { akumaNameError, loadPreparedArchetype } from "./archetype.js";
import { validateAkumaName } from "../identity/normalize.js";
import { errorCategory, KeiyakuError } from "../errors.js";
import { akumaNotBornError } from "./akuma-errors.js";
import {
  HeldAkumaLeash,
  initializeHeart,
  readLatestBody,
  readLastAnsweredTurn,
  readForkPoint,
  readSoul,
  type ResumeCoordinate,
  type SessionFact,
} from "./heart/index.js";
import { acquireLeash } from "./control.js";
import {
  allocateAkumaDirectory,
  pathsForAkumaId,
  type AllocatedAkuma,
  type AkumaId,
  type AkumaPaths,
} from "./identity.js";
import { abortableDelay } from "./abort.js";
import { AkumaOwner, pendingTellReceipt, type TellReceipt } from "./akuma-owner.js";
import { CONTROL_RESPONSE_MS, tellWakeRuntime } from "./body.js";
import type { BodyLauncher, ChildBodyLaunch, LiveBodyLaunch } from "./body-launch.js";
import type { ForkInput, ProviderAdapter } from "./provider.js";
import { resolveProviderExecution } from "./providers/index.js";
import { publicSessionCoordinate, type PublicSessionCoordinate } from "./coordinate.js";
import { Settings } from "../settings.js";
import type { WorldRoot } from "../world.js";

const BIRTH_TIMEOUT_MS = 30_000;
const POLL_MS = 100;
const CUSTODY_HANDOFF_MS = 1_000;

function diagnostic(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

class PublicationError extends KeiyakuError {
  readonly allocated: Readonly<{ id: AllocatedAkuma["id"]; directory: string }>;

  constructor(
    child: AllocatedAkuma,
    readonly verdict: "sealed" | "unresolved",
    cause: unknown,
    signal?: AbortSignal,
  ) {
    super(
      errorCategory(cause, signal),
      `Akuma birth ${verdict}: allocated ${child.id} at ${child.paths.directory}: ${diagnostic(cause)}`,
      { cause },
    );
    this.allocated = Object.freeze({ id: child.id, directory: child.paths.directory });
    Object.freeze(this);
  }
}

async function awaitAsleepBirth(paths: AkumaPaths, signal?: AbortSignal): Promise<void> {
  const leash = await acquireLeash(paths, {
    deadline: performance.now() + BIRTH_TIMEOUT_MS,
    ...(signal === undefined ? {} : { signal }),
  });
  if (leash === null) throw new Error("Akuma did not finish its birth body");
  try {
    const body = await readLatestBody(paths, signal);
    if (body?.end !== "exited" || body.hung !== undefined) {
      throw new Error("Akuma birth body did not exit cleanly");
    }
    signal?.throwIfAborted();
  } finally {
    leash.release();
  }
}

async function cancelUnbornLaunch(owned: LiveBodyLaunch): Promise<void> {
  const timer = new AbortController();
  try {
    await Promise.race([owned.cancel(), abortableDelay(CUSTODY_HANDOFF_MS, timer.signal)]);
  } catch {
    // Neither cancellation failure nor completion decides durable birth.
  } finally {
    timer.abort();
  }
}

type Launch = (allocated: AllocatedAkuma) => Promise<LiveBodyLaunch>;
type ConfirmedBirth = Readonly<{ child: AllocatedAkuma; tell?: never; failure?: unknown; failureStage?: "birth" }>;

async function publishAllocated(
  child: AllocatedAkuma,
  launch: Launch | Readonly<{ stopped: unknown }>,
  signal?: AbortSignal,
  awaitAsleep = false,
): Promise<ConfirmedBirth> {
  const { id, paths } = child;
  let owned: LiveBodyLaunch | undefined;
  const completion: { exit?: { cause: unknown } } = {};
  let failure: { cause: unknown } | undefined;
  let confirmed = false;
  let verdict: PublicationError["verdict"] = "unresolved";
  const observeSoul = async (): Promise<boolean> => {
    const soul = await readSoul(paths);
    if (soul !== null && soul.id !== id)
      throw new KeiyakuError("authority-corruption", `Akuma birth found a different Soul: ${soul.id}`);
    return (confirmed = soul !== null);
  };
  const watchBirth = async () => {
    const deadline = performance.now() + BIRTH_TIMEOUT_MS;
    for (;;) {
      signal?.throwIfAborted();
      if (await observeSoul()) return;
      const leash = await HeldAkumaLeash.try(paths);
      try {
        const seal = leash?.readSeal();
        if (seal != null) throw new Error(seal.evidence);
      } finally {
        leash?.release();
      }
      if (completion.exit !== undefined) throw completion.exit.cause;
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new Error("Akuma birth timed out before Soul admission");
      await abortableDelay(Math.min(POLL_MS, remaining), signal);
    }
  };
  const settleUnborn = async (cause: unknown) => {
    if (await observeSoul()) return;
    if (owned !== undefined && completion.exit === undefined) await cancelUnbornLaunch(owned);
    const leash = await HeldAkumaLeash.try(paths);
    try {
      const judged = await leash?.sealIfUnborn(paths, {
        evidence: diagnostic(cause),
        at: new Date().toISOString(),
      });
      if (judged === "sealed") verdict = "sealed";
      else await observeSoul();
    } finally {
      leash?.release();
    }
  };
  try {
    await initializeHeart(paths);
    signal?.throwIfAborted();
    if (typeof launch !== "function") throw launch.stopped;
    owned = await launch(child);
    const noteExit = (cause: unknown) => {
      completion.exit = { cause };
    };
    void owned.completed.then((end) => noteExit(new Error(end.diagnostic)), noteExit);
    await watchBirth();
    if (awaitAsleep) await awaitAsleepBirth(paths, signal);
  } catch (error) {
    const cause = signal?.aborted === true ? signal.reason : typeof launch === "function" ? error : launch.stopped;
    failure = { cause };
    if (!confirmed)
      await settleUnborn(cause).catch(() => {
        // An unavailable judgment cannot replace the first failure or prove a seal.
      });
  } finally {
    try {
      owned?.release();
    } catch (cause) {
      failure ??= { cause };
    }
  }
  if (failure === undefined) return { child };
  if (!confirmed) throw new PublicationError(child, verdict, failure.cause, signal);
  if (!awaitAsleep && signal?.aborted === true && failure.cause === signal.reason) return { child };
  return { child, failure: failure.cause, failureStage: "birth" };
}

export async function publishAkuma(
  input: Readonly<{
    worldPath: string;
    akumaName: string;
    signal?: AbortSignal;
    awaitAsleep?: boolean;
    launch: Launch;
  }>,
): Promise<ConfirmedBirth> {
  input.signal?.throwIfAborted();
  const child = await allocateAkumaDirectory({ worldRoot: input.worldPath, akumaName: input.akumaName });
  return await publishAllocated(child, input.launch, input.signal, input.awaitAsleep);
}

type BirthContext = Readonly<{
  caller?: AkumaCaller;
  execution?: ExecutionAttribution;
  reportDiagnostic?: (message: string) => void;
  initiator?: string;
  signal?: AbortSignal;
}>;

type InitialTell = Readonly<{ body: string; tellId?: string; initiator?: string }>;

type SpawnBirthInput = BirthContext &
  Readonly<{
    akumaName: string;
    /** Canonical execution directory proved by the composing boundary. */
    cwd: string;
    bare?: boolean;
    home?: string;
    settings?: Settings;
    initialTell?: InitialTell;
    observeAnswer?: boolean;
    contractId?: string;
  }>;

async function admitSpawnOptions(archetype: Awaited<ReturnType<typeof loadPreparedArchetype>>) {
  const invalid = (why: string) => akumaNameError(archetype.name, [archetype.path], why);
  const adapter = await resolveProviderExecution(archetype.provider).catch((error: unknown) => {
    if (errorCategory(error) === "invalid-input") throw invalid(`uses ${diagnostic(error)}`);
    throw error;
  });
  const admitted = adapter.admitOptions(archetype.options);
  if (admitted.kind === "refused") throw invalid(`is unsupported: ${admitted.diagnostic}`);
  return admitted.options;
}

/** Validate the recipe, then reserve exactly one coordinate before observer acquisition. */
export async function prepareAkumaCall(
  world: WorldRoot,
  { akumaName, cwd, bare = false, home, settings, contractId, ...context }: SpawnBirthInput,
  host: BodyLauncher,
) {
  const name = validateAkumaName(akumaName);
  const homeOption = home === undefined ? {} : { home };
  const configuration = settings ?? (await Settings.load({ cwd: world, ...homeOption }));
  const archetype = await loadPreparedArchetype({ name, cwd: world, settings: configuration, ...homeOption });
  const options = await admitSpawnOptions(archetype);
  context.signal?.throwIfAborted();
  const allocated = await allocateAkumaDirectory({ worldRoot: world, akumaName: name });
  const seed: ChildBodyLaunch["seed"] = {
    id: allocated.id,
    akumaName: allocated.akumaName,
    provider: archetype.provider,
    options,
    cwd,
    bare,
    origin: { kind: "direct" },
    ...(archetype.description === undefined ? {} : { description: archetype.description }),
  };
  const spawn: BodyLauncher =
    contractId === undefined ? host : (launch) => host({ ...launch, completion: { contractId } });
  return { world, allocated, seed, context, spawn };
}

type PreparedAkumaCall = Awaited<ReturnType<typeof prepareAkumaCall>>;

/** A canceled observer still owes its allocated coordinate the ordinary birth judgment. */
export async function discardPreparedCall({ allocated, context }: PreparedAkumaCall, reason: unknown): Promise<void> {
  await publishAllocated(allocated, { stopped: reason }, context.signal);
}

async function recordBirth(world: WorldRoot, child: AkumaId, action: "spawn" | "fork", context: BirthContext) {
  await attemptAttributionWrite(
    () =>
      recordAction(world, {
        entityId: child,
        action,
        ...context.execution,
        ...(context.caller === undefined ? {} : { caller: context.caller }),
      }),
    context.reportDiagnostic,
  );
}

type AkumaCallResult =
  | ConfirmedBirth
  | Readonly<{
      child: AllocatedAkuma;
      tell?: TellReceipt;
      failure?: unknown;
      failureStage?: "tell" | "wake";
    }>;

export async function publishAkumaCall({
  world,
  allocated,
  seed,
  context,
  spawn,
}: PreparedAkumaCall): Promise<AkumaCallResult> {
  const { caller, initiator, signal, initialTell } = context;
  const birth = await publishAllocated(
    allocated,
    ({ paths }) =>
      spawn({
        paths,
        seed,
        ...(caller === undefined ? {} : { birthCaller: caller }),
        ...(initiator === undefined ? {} : { birthInitiator: initiator }),
      }),
    signal,
    true,
  );
  const { child } = birth;
  await recordBirth(world, child.id, "spawn", context);
  if (birth.failureStage !== undefined || initialTell === undefined) return birth;
  const owner = new AkumaOwner(child.id, world);
  let tell: TellReceipt | undefined;
  try {
    const control = signal === undefined ? {} : { signal };
    const admitted = await owner.admitTell(initialTell.body, { ...initialTell, ...control });
    if (admitted.kind === "not-born") throw new Error(`Akuma ${child.id} was not born for its initial Tell`);
    if (admitted.kind !== "recorded") throw new Error("Uninterrupting initial Tell refused control");
    tell = pendingTellReceipt(admitted.tell);
    return {
      child,
      tell: await owner.settleTell(admitted, tellWakeRuntime(spawn), {
        ...control,
        mode: context.observeAnswer ? "observe" : "submission",
      }),
    };
  } catch (failure) {
    return tell === undefined
      ? { child, failure, failureStage: "tell" }
      : { child, tell, failure, failureStage: "wake" };
  }
}

export type ForkReceipt =
  | Readonly<{ kind: "forked"; childAkumaId: AkumaId }>
  | Readonly<{ kind: "provider-cannot-fork" }>
  | Readonly<{ kind: "unknown-history" }>
  | Readonly<{ kind: "fork-failed"; diagnostic: string }>
  | Readonly<{ kind: "provider-forked-local-birth-failed"; session: PublicSessionCoordinate; diagnostic: string }>;

function forkedWithoutBirth(session: ResumeCoordinate, diagnostic: string) {
  return { kind: "provider-forked-local-birth-failed" as const, session: publicSessionCoordinate(session), diagnostic };
}

async function forkProvider(fork: NonNullable<ProviderAdapter["fork"]>, input: ForkInput) {
  const { signal } = input;
  try {
    const attempt = fork(input);
    const cancel = () => {
      const force = () => {
        void attempt.forceDispose().catch(() => undefined); // Closure retains failure from forced disposal.
      };
      const timer = setTimeout(force, CONTROL_RESPONSE_MS);
      void attempt
        .abort()
        .then(() => attempt.closed.catch(() => undefined), force)
        .finally(() => clearTimeout(timer));
    };
    // Keep control through closure, even after native fork evidence has arrived.
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    try {
      const [result, closed] = await Promise.allSettled([attempt.result, attempt.closed]);
      const retirement =
        closed.status === "rejected" ? `Provider fork retirement failed: ${diagnostic(closed.reason)}` : undefined;
      if (result.status === "rejected") {
        const primary = diagnostic(result.reason);
        return {
          kind: "fork-failed" as const,
          diagnostic: retirement === undefined ? primary : `${primary}; ${retirement}`,
        };
      }
      return retirement === undefined ? result.value : forkedWithoutBirth(result.value.session, retirement);
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  } catch (error) {
    return { kind: "fork-failed" as const, diagnostic: diagnostic(error) };
  }
}

export async function forkAkuma(
  world: WorldRoot,
  parent: AkumaId,
  input: BirthContext & Readonly<{ at?: string; bare?: boolean; awaitAsleep: boolean }>,
  spawn: BodyLauncher,
): Promise<ForkReceipt> {
  const { signal, caller, initiator } = input;
  signal?.throwIfAborted();
  const paths = pathsForAkumaId(world, parent);
  const source = await readSoul(paths);
  if (source === null) throw akumaNotBornError(parent);
  if (source.id !== parent) throw new Error("Akuma soul does not match its coordinate");
  const adapter = await resolveProviderExecution(source.provider);
  if (adapter.fork === undefined) return { kind: "provider-cannot-fork" };
  const latest = input.at === undefined ? await readLastAnsweredTurn(paths) : null;
  const at = input.at ?? (latest === null ? undefined : `turn/${latest.sequence}`);
  const point = at === undefined ? null : await readForkPoint(paths, at);
  if (at === undefined || point === null) return { kind: "unknown-history" };
  if (point.provider !== source.provider.name) throw new Error(`Akuma fork point ${at} has a mismatched provider`);

  signal?.throwIfAborted();
  const control = signal === undefined ? {} : { signal };
  const upstream = await forkProvider(adapter.fork, {
    session: point.session,
    at: point.historyId,
    cwd: point.cwd,
    ...control,
  });
  if ("kind" in upstream) return upstream;
  const birthSession: Omit<SessionFact, "sequence"> = {
    provider: point.provider,
    coordinate: upstream.session,
    cwd: point.cwd,
    options: point.options,
    admittedAt: new Date().toISOString(),
  };
  const { createdAt: _createdAt, ...frozen } = source;
  let birth: ConfirmedBirth;
  try {
    birth = await publishAkuma({
      worldPath: world,
      akumaName: source.akumaName,
      awaitAsleep: input.awaitAsleep,
      ...control,
      launch: ({ id, paths }) =>
        spawn({
          paths,
          seed: {
            ...frozen,
            id,
            origin: { kind: "fork", parent, at },
            bare: source.bare === true || input.bare === true,
          },
          birthSession,
          ...(caller === undefined ? {} : { birthCaller: caller }),
          ...(initiator === undefined ? {} : { birthInitiator: initiator }),
        }),
    });
  } catch (error) {
    return forkedWithoutBirth(upstream.session, diagnostic(error));
  }
  const { id } = birth.child;
  await recordBirth(world, id, "fork", input);
  if (birth.failureStage !== undefined)
    throw new KeiyakuError(errorCategory(birth.failure), `Forked child ${id}: ${diagnostic(birth.failure)}`, {
      cause: birth.failure,
    });
  return { kind: "forked", childAkumaId: id };
}
