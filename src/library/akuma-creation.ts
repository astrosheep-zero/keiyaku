/** @architectureCompositionRoot */
import { z } from "zod";
import { contractIdSchema } from "../git/identity.js";
import { tellAnswerResult, type AkumaTellResult } from "../akuma/selection-observation.js";
import { turnHistoryIdSchema } from "../akuma/projection.js";
import type { PublicSessionCoordinate } from "../akuma/coordinate.js";
import { akumaIdSchema, type AkumaId } from "../akuma/identity.js";
import type { ExecutionAttribution } from "../attribution/index.js";
import { decodeAkumaCaller, type AkumaCaller } from "../akuma/caller.js";
import { forkAkuma, prepareAkumaCall, publishAkumaCall } from "../akuma/publication.js";
import type { BodyLauncher } from "../akuma/body-launch.js";
import { executeTellAkuma } from "../akuma/akuma-selection-execution.js";
import { bareOption, canonicalBirthCwd } from "../akuma/call-input.js";
import { moveAlias } from "../alias/index.js";
import { errorCategory, KeiyakuError } from "../errors.js";
import { publishDispatch, readDispatch } from "../dispatch/index.js";
import { akumaAliasSchema, parseSpawnAlias, type AkumaAlias } from "../identity/selector.js";
import { emitPluginSignal, stderrPluginDiagnostic } from "../plugin/akuma-signals.js";
import type { Settings } from "../settings.js";
import { World, type WorldRoot } from "../world.js";
import { addressAkuma } from "./address.js";
import { requireInput, requireMarkdown as text, nonblank, optionalNonblank, optionalSignal } from "./input.js";
import type { Kei } from "./kei.js";
import { seatForKei } from "./kei.js";
import { scopeForRepo, type Repo } from "./repo.js";
import { withSpawnFailureReceipt } from "./outcome.js";
import { worktreePath } from "../git/workspace.js";
import { readPlaceRegister } from "../workspace-place.js";

const warnings = z.array(z.string()).nonempty().readonly().exactOptional();
const spawnFacts = {
  akumaId: akumaIdSchema,
  cwd: z.string(),
  tellId: z.string().exactOptional(),
  turn: turnHistoryIdSchema.exactOptional(),
  contract: contractIdSchema.exactOptional(),
  alias: akumaAliasSchema.exactOptional(),
  previousAkumaId: akumaIdSchema.exactOptional(),
  undelivered: z.literal(true).exactOptional(),
  warnings,
};
export const spawnNormalResultSchema = z
  .strictObject({
    kind: z.enum(["spawned", "failed"]),
    ...spawnFacts,
    errors: z.array(z.string()).nonempty().readonly().exactOptional(),
  })
  .readonly();
type SpawnFacts = Omit<z.output<typeof spawnNormalResultSchema>, "kind" | "errors">;
export type SpawnResult = SpawnFacts &
  (Readonly<{ kind: "spawned" }> | Readonly<{ kind: "failed"; errors: readonly [string, ...string[]] }>);
export const forkNormalResultSchema = z
  .strictObject({
    kind: z.literal("forked"),
    childAkumaId: akumaIdSchema,
    parentAkumaId: akumaIdSchema.exactOptional(),
    alias: akumaAliasSchema.exactOptional(),
    previousAkumaId: akumaIdSchema.exactOptional(),
    tellId: z.string().exactOptional(),
    turn: turnHistoryIdSchema.exactOptional(),
    warnings,
  })
  .readonly();
export type ForkResult =
  | z.output<typeof forkNormalResultSchema>
  | Readonly<{
      kind: "failed";
      childAkumaId?: AkumaId;
      parentAkumaId?: AkumaId;
      alias?: AkumaAlias;
      previousAkumaId?: AkumaId;
      tellId?: string;
      turn?: z.output<typeof turnHistoryIdSchema>;
      undelivered?: true;
      session?: PublicSessionCoordinate;
      errors: readonly [string, ...string[]];
      warnings?: readonly string[];
    }>
  | Readonly<{ kind: "provider-cannot-fork"; parentAkumaId?: AkumaId }>
  | Readonly<{ kind: "unknown-history"; parentAkumaId?: AkumaId }>;

export type SpawnInput = Readonly<{
  akumaName: string;
  prompt?: string;
  cwd?: string;
  home?: string;
  settings?: Settings;
  contract?: Kei;
  alias?: string;
  bare?: boolean;
  initiator?: string;
  caller?: AkumaCaller;
  signal?: AbortSignal;
}>;

export type ForkInput = Readonly<{
  akuma: string;
  at?: string;
  alias?: string;
  prompt?: string;
  bare?: boolean;
  repo?: Repo;
  caller?: AkumaCaller;
  initiator?: string;
  signal?: AbortSignal;
}>;

function settingsOption(value: unknown): Settings | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "object" ||
    value === null ||
    typeof (value as { namespace?: unknown }).namespace !== "function"
  ) {
    throw new KeiyakuError("invalid-input", "settings must be a Settings");
  }
  return value as Settings;
}

function diagnostic(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function integrationFailure(stage: string, error: unknown, primary = error): string {
  return `${stage} failed (${errorCategory(primary) === "authority-corruption" ? "authority-corruption" : "infrastructure"}): ${diagnostic(error)}`;
}

function contractSeat(contract: unknown) {
  if (contract === undefined) return undefined;
  const seat = seatForKei(contract);
  if (seat === null) throw new KeiyakuError("invalid-input", "contract must be a Kei");
  return seat;
}

async function contractWorktreeCwd(seat: NonNullable<ReturnType<typeof contractSeat>>): Promise<string> {
  const place = (await readPlaceRegister(seat.scope)).get(seat.id);
  if (place === undefined) {
    throw new KeiyakuError(
      "invalid-input",
      `contract ${seat.id} has no appointed worktree; reconcile it or pass an explicit workdir`,
    );
  }
  const target = worktreePath(seat.scope, place);
  return await canonicalBirthCwd(
    target,
    `contract ${seat.id} worktree does not exist (${target}); reconcile it or pass an explicit workdir`,
  );
}

type DispatchAnswer = Readonly<{ contract?: SpawnFacts["contract"]; error?: string; warnings?: readonly string[] }>;
async function publishSpawnDispatch(input: Parameters<typeof publishDispatch>[0]): Promise<DispatchAnswer> {
  try {
    const published = await publishDispatch(input);
    const warnings = published.seatClose?.map((lag) => `Dispatch lag: ${lag.diagnostic}`) ?? [];
    if (published.kind === "dispatched") return { warnings, contract: input.contractId };
    const failure = published.failure;
    return {
      warnings,
      error:
        failure.kind === "conflict"
          ? `dispatch failed (conflict): ${failure.current.contractId}`
          : `dispatch failed (${failure.kind}): ${failure.diagnostic}`,
    };
  } catch (error) {
    return { error: integrationFailure("dispatch", error) };
  }
}

async function forkDispatch(
  repository: Parameters<typeof readDispatch>[0],
  parent: AkumaId,
  child: AkumaId,
): Promise<DispatchAnswer> {
  try {
    const association = await readDispatch(repository, parent);
    return association === null
      ? {}
      : await publishSpawnDispatch({ repository, akumaId: child, contractId: association.contractId });
  } catch (error) {
    return { error: integrationFailure("dispatch", error) };
  }
}

type BirthAssociations = {
  alias?: AkumaAlias;
  previousAkumaId?: AkumaId;
  contract?: NonNullable<SpawnFacts["contract"]>;
  errors: string[];
  warnings: string[];
};

async function birthAssociations(
  input: Readonly<{ path: WorldRoot; alias?: AkumaAlias | undefined; signal?: AbortSignal | undefined }>,
  id: AkumaId,
  dispatched: Promise<DispatchAnswer> | undefined,
  reportDiagnostic = stderrPluginDiagnostic,
): Promise<BirthAssociations> {
  const { error, warnings, contract } = (await dispatched) ?? {};
  const evidence: BirthAssociations = { errors: [], warnings: [...(warnings ?? [])] };
  if (contract !== undefined) evidence.contract = contract;
  if (error !== undefined) evidence.errors.push(error);
  else if (input.alias !== undefined) {
    const { path: world, alias, signal } = input;
    try {
      const { previous, closeWarning } = await moveAlias({
        world,
        alias,
        akumaId: id,
        ...(signal === undefined ? {} : { signal }),
      });
      evidence.alias = alias;
      if (previous !== null && previous !== id) evidence.previousAkumaId = previous;
      if (closeWarning !== undefined) evidence.warnings.push(`Alias lag: ${closeWarning}`);
    } catch (error) {
      evidence.errors.push(integrationFailure("alias", error, error instanceof AggregateError ? error.cause : error));
    }
    if (evidence.alias !== undefined) {
      await emitPluginSignal(
        { world, reportDiagnostic },
        {
          kind: "akuma.alias-moved",
          alias,
          akumaId: id,
          ...(evidence.previousAkumaId === undefined ? {} : { previousAkumaId: evidence.previousAkumaId }),
        },
      );
    }
  }
  return evidence;
}

const CALL_INPUT_KEYS = [
  "path",
  "akumaName",
  "prompt",
  "cwd",
  "home",
  "settings",
  "contract",
  "alias",
  "bare",
  "initiator",
  "caller",
  "signal",
] as const;

export type SpawnCoordinates = Readonly<{ path: WorldRoot; cwd?: string }>;
type ResolvedSpawnCoordinates = Readonly<{ path: WorldRoot; cwd: string }>;

type PublishedCall = Awaited<ReturnType<typeof publishAkumaCall>>;
type ParsedCallInput = ReturnType<typeof parseCallInput>;

function parseCallInput(input: SpawnInput, coordinates: ResolvedSpawnCoordinates) {
  const prompt = input.prompt === undefined ? undefined : text(input.prompt, "prompt");
  const akumaName = nonblank(input.akumaName, "akumaName");
  const initiator = input.initiator === undefined ? undefined : text(input.initiator, "initiator");
  const caller = decodeAkumaCaller(input.caller);
  const bare = bareOption(input.bare);
  const signal = optionalSignal(input.signal);
  const home = optionalNonblank(input.home, "home");
  const settings = settingsOption(input.settings);
  const alias = parseSpawnAlias(input.alias);
  return {
    ...coordinates,
    akumaName,
    ...(signal === undefined ? {} : { signal }),
    ...(home === undefined ? {} : { home }),
    ...(settings === undefined ? {} : { settings }),
    ...(alias === undefined ? {} : { alias }),
    ...(bare === undefined ? {} : { bare }),
    ...(caller === undefined ? {} : { caller }),
    ...(initiator === undefined ? {} : { initiator }),
    ...(prompt === undefined
      ? {}
      : { initialTell: { body: prompt, ...(initiator === undefined ? {} : { initiator }) } }),
  };
}

function spawnReceipt(
  parsed: ParsedCallInput,
  { tell: receipt, child: { id }, failure, failureStage }: PublishedCall,
  { errors, warnings, ...associations }: BirthAssociations,
): SpawnResult {
  const tell = receipt === undefined ? undefined : tellAnswerResult(id, receipt);
  if (tell?.kind === "failed") errors.unshift(...tell.errors);
  if (failureStage !== undefined) errors.unshift(integrationFailure(failureStage, failure));
  else if (parsed.initialTell !== undefined && receipt === undefined)
    errors.unshift(`tell failed: Akuma ${id} returned no exact initial Tell receipt`);
  if (receipt?.wake.kind === "pending") warnings.unshift("wake pending");
  if (tell?.warnings !== undefined) warnings.unshift(...tell.warnings);
  const facts = {
    akumaId: id,
    cwd: parsed.cwd,
    ...associations,
    ...(tell === undefined ? {} : { tellId: tell.tellId }),
    ...(tell?.turn === undefined ? {} : { turn: tell.turn }),
    ...(tell?.kind === "failed" && tell.undelivered ? { undelivered: true as const } : {}),
    ...(warnings.length === 0 ? {} : { warnings: Object.freeze(warnings) }),
  };
  const [first, ...rest] = errors;
  return first === undefined
    ? { kind: "spawned", ...facts }
    : { kind: "failed", ...facts, errors: Object.freeze([first, ...rest] as const) };
}

function settleCall(parsed: ParsedCallInput, admitted: PublishedCall, associations: BirthAssociations): SpawnResult {
  const { failure, failureStage } = admitted;
  const result = spawnReceipt(parsed, admitted, associations);
  // The wake's native exception still leads if cancellation also stopped a later association.
  if (failureStage !== undefined && (parsed.initialTell === undefined || failureStage === "wake"))
    throw withSpawnFailureReceipt(failure, result, parsed.signal);
  // Cancellation after the last confirmed stage cannot undo a complete receipt.
  if (result.kind === "failed" && parsed.signal?.aborted)
    throw withSpawnFailureReceipt(parsed.signal.reason, result, parsed.signal);
  return result;
}

/** `proved` carries coordinates the composing boundary already proved for this same birth. */
export async function spawnAkumas(
  input: SpawnInput & Readonly<{ path?: WorldRoot }>,
  spawn: BodyLauncher,
  reportDiagnostic?: (message: string) => void,
  proved?: SpawnCoordinates,
  execution?: ExecutionAttribution,
): Promise<SpawnResult> {
  const values = requireInput(input, "Akumas.spawn input", CALL_INPUT_KEYS);
  const path = proved?.path ?? (await World.prove(nonblank(values.path, "path")));
  const selected = optionalNonblank(values.cwd, "cwd");
  const seat = contractSeat(values.contract);
  const cwd =
    proved?.cwd ??
    (selected !== undefined
      ? await canonicalBirthCwd(selected)
      : seat !== undefined
        ? await contractWorktreeCwd(seat)
        : path);
  const parsed = parseCallInput(input, { path, cwd });
  const prepared = await prepareAkumaCall(
    path,
    {
      ...parsed,
      ...(seat === undefined ? {} : { contractId: seat.id }),
      ...(execution === undefined ? {} : { execution }),
      ...(reportDiagnostic === undefined ? {} : { reportDiagnostic }),
    },
    spawn,
  );
  const admitted = await publishAkumaCall(prepared);
  const id = admitted.child.id;
  const associations = await birthAssociations(
    parsed,
    id,
    seat === undefined
      ? undefined
      : publishSpawnDispatch({
          repository: parsed.signal === undefined ? seat.scope : { ...seat.scope, signal: parsed.signal },
          akumaId: id,
          contractId: seat.id,
          callerWait: true,
        }),
    reportDiagnostic,
  );
  return settleCall(parsed, admitted, associations);
}

function parseForkInput(input: ForkInput & Readonly<{ path: WorldRoot }>) {
  const values = requireInput(input, "Akumas.fork input", [
    "path",
    "akuma",
    "at",
    "alias",
    "prompt",
    "bare",
    "repo",
    "caller",
    "initiator",
    "signal",
  ]);
  const signal = optionalSignal(values.signal);
  signal?.throwIfAborted();
  return {
    path: values.path,
    selector: nonblank(values.akuma, "akuma"),
    at: optionalNonblank(values.at, "at"),
    alias: parseSpawnAlias(values.alias),
    prompt: optionalNonblank(values.prompt, "prompt"),
    bare: bareOption(values.bare),
    repository: values.repo === undefined ? undefined : scopeForRepo(values.repo),
    caller: decodeAkumaCaller(values.caller),
    initiator: values.initiator === undefined ? undefined : text(values.initiator, "initiator"),
    signal,
  };
}

async function tellForkedChild(input: Parameters<typeof executeTellAkuma>[0], errors: string[]) {
  try {
    return await executeTellAkuma(input);
  } catch (error) {
    errors.push(`tell failed: ${diagnostic(error)}`);
    return error instanceof KeiyakuError ? error.tell : undefined;
  }
}

function buildForkResult(
  childAkumaId: AkumaId,
  parent: Readonly<{ parentAkumaId?: AkumaId }>,
  { errors, warnings, contract: _contract, ...association }: BirthAssociations,
  tell?: AkumaTellResult,
): ForkResult {
  if (tell?.warnings !== undefined) warnings.push(...tell.warnings);
  if (tell?.kind === "failed") errors.push(...tell.errors);
  const facts = {
    childAkumaId,
    ...parent,
    ...association,
    ...(tell === undefined ? {} : { tellId: tell.tellId }),
    ...(tell?.turn === undefined ? {} : { turn: tell.turn }),
    ...(warnings.length === 0 ? {} : { warnings }),
  };
  const [first, ...rest] = errors;
  if (first === undefined) return { kind: "forked", ...facts };
  return {
    kind: "failed",
    ...facts,
    ...(tell?.kind === "failed" && tell.undelivered ? { undelivered: true } : {}),
    errors: [first, ...rest],
  };
}

export async function forkAkumas(
  input: ForkInput & Readonly<{ path: WorldRoot }>,
  spawn: BodyLauncher,
  reportDiagnostic?: (message: string) => void,
  execution?: ExecutionAttribution,
): Promise<ForkResult> {
  const parsed = parseForkInput(input);
  const { path, id: akuma } = await addressAkuma({ path: parsed.path, akuma: parsed.selector });
  const parent = parsed.selector === akuma ? {} : { parentAkumaId: akuma };
  parsed.signal?.throwIfAborted();

  const receipt = await forkAkuma(
    path,
    akuma,
    {
      ...(parsed.at === undefined ? {} : { at: parsed.at }),
      ...(parsed.bare === undefined ? {} : { bare: parsed.bare }),
      ...(parsed.caller === undefined ? {} : { caller: parsed.caller }),
      ...(execution === undefined ? {} : { execution }),
      ...(reportDiagnostic === undefined ? {} : { reportDiagnostic }),
      ...(parsed.initiator === undefined ? {} : { initiator: parsed.initiator }),
      awaitAsleep: parsed.prompt !== undefined,
      ...(parsed.signal === undefined ? {} : { signal: parsed.signal }),
    },
    spawn,
  );
  if (receipt.kind === "provider-cannot-fork" || receipt.kind === "unknown-history") return { ...receipt, ...parent };
  if (receipt.kind !== "forked") {
    return {
      kind: "failed",
      ...parent,
      errors: [receipt.diagnostic],
      ...(receipt.kind === "provider-forked-local-birth-failed" ? { session: receipt.session } : {}),
    };
  }
  const associations = await birthAssociations(
    { ...parsed, path },
    receipt.childAkumaId,
    parsed.repository === undefined ? undefined : forkDispatch(parsed.repository, akuma, receipt.childAkumaId),
    reportDiagnostic,
  );
  const told =
    parsed.prompt === undefined || associations.errors.length > 0
      ? undefined
      : await tellForkedChild(
          {
            spawn,
            path,
            id: receipt.childAkumaId,
            body: parsed.prompt,
            ...(parsed.initiator === undefined ? {} : { initiator: parsed.initiator }),
            ...(parsed.signal === undefined ? {} : { signal: parsed.signal }),
          },
          associations.errors,
        );
  return buildForkResult(receipt.childAkumaId, parent, associations, told);
}
