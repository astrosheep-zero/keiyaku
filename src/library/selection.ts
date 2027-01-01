import { akumaObservationError, akumaNotBornError } from "../akuma/akuma-errors.js";
import { isKeiyakuError, KeiyakuError } from "../errors.js";
import { z } from "zod";
import { HeartUnbornError } from "../akuma/heart/facts.js";
import {
  AkumaOwner,
  historyInputSchemas,
  type AkumaHistoryResult,
  type AkumaHistoryOptions,
} from "../akuma/akuma-owner.js";
export type { AkumaHistoryResult } from "../akuma/akuma-owner.js";
import { durationSchema, validateTellObservation, validateAkumaInput } from "../akuma/call-input.js";
import type { BodyLauncher } from "../akuma/body-launch.js";
import { executeKillAkuma, executeTellAkuma, type TellObserver } from "../akuma/akuma-selection-execution.js";
import { executeWaitAkuma } from "../akuma/akuma-wait.js";
import type { AkumaStatus } from "../akuma/akuma.js";
import type {
  AkumaKillResult,
  AkumaObservation,
  AkumaTellResult,
  AkumaWaitResult,
} from "../akuma/selection-observation.js";
import type { DispatchAssociation } from "../akuma/dispatch-association.js";
import { observeDispatchAssociations } from "../dispatch/index.js";
import { World, type WorldRoot } from "../world.js";
import { outcomePluginObserver, stderrPluginDiagnostic, withAkumaWaitDeferrals } from "../plugin/akuma-signals.js";
import { bornAkumaAt, addressAkumaSet, type AkumaAddressInput, type AkumaSetAddressInput } from "./address.js";
import { nonblank, optionalBoolean, optionalNonblank, optionalSignal, requireInput } from "./input.js";
import { scopeForRepo, type Repo } from "./repo.js";

export type AkumaWaitInput = AkumaSetAddressInput &
  Readonly<{
    completion?: "any" | "all";
    timeoutMs?: number;
    signal?: AbortSignal;
  }>;

export type AkumaTellInput = Omit<AkumaAddressInput, "repo"> &
  Readonly<{
    prompt: string;
    wait?: boolean;
    timeoutMs?: number;
    observe?: TellObserver;
    interrupt?: boolean;
    initiator?: string;
    signal?: AbortSignal;
  }>;
export type {
  AkumaKillResult,
  AkumaObservation,
  AkumaTellResult,
  AkumaWaitResult,
} from "../akuma/selection-observation.js";
export type AkumaKillInput = Omit<AkumaAddressInput, "repo"> & Readonly<{ initiator?: string; signal?: AbortSignal }>;
export type AkumaHistoryInput = Omit<AkumaAddressInput, "repo"> &
  Readonly<{
    id?: string;
    before?: number;
    since?: number;
    limit?: number;
    last?: boolean;
    full?: boolean;
  }>;
const historySelectionSchemas = [
  ...historyInputSchemas.map((branch) => branch.extend({ last: z.literal(false).exactOptional() })),
  z.strictObject({ last: z.literal(true) }),
] as const;
const historySelectionSchema = z.union(historySelectionSchemas);

function observationError(id: AkumaStatus["id"], error: unknown): Error {
  if (isKeiyakuError(error, "akuma-not-born") || isKeiyakuError(error, "akuma-observation")) return error;
  return akumaObservationError(id, error instanceof Error ? error.message : String(error));
}

export async function dispatchAssociations(
  repo: Repo | undefined,
  ids: readonly AkumaStatus["id"][],
): Promise<ReadonlyMap<AkumaStatus["id"], DispatchAssociation>> {
  return await observeDispatchAssociations(repo === undefined ? undefined : scopeForRepo(repo), ids);
}

async function observeAkuma(status: AkumaStatus, repo?: Repo): Promise<AkumaObservation> {
  const contract = (await dispatchAssociations(repo, [status.id])).get(status.id)!;
  const { birth: _birth, ...native } = status;
  return {
    ...native,
    ...(contract.kind === "associated" ? { contract: contract.contractId } : {}),
    ...(contract.kind === "failed"
      ? { warnings: [...(native.warnings ?? []), `Contract association unavailable: ${contract.diagnostic}`] }
      : {}),
  };
}

function timeout(value: unknown): number | undefined {
  return validateAkumaInput(durationSchema.optional(), value);
}

async function observeSelected<T>(
  world: WorldRoot,
  selector: string,
  reportDiagnostic: (message: string) => void,
  read: (owner: AkumaOwner) => Promise<T>,
): Promise<T> {
  const { path, id } = await bornAkumaAt(await World.prove(world), selector);
  try {
    return await read(new AkumaOwner(id, path, outcomePluginObserver({ world: path, reportDiagnostic })));
  } catch (error) {
    throw observationError(id, error);
  }
}

export function statusAkuma(
  world: WorldRoot,
  { akuma, repo }: AkumaAddressInput,
  reportDiagnostic = stderrPluginDiagnostic,
): Promise<AkumaObservation> {
  return observeSelected(world, akuma, reportDiagnostic, async (owner) => observeAkuma(await owner.status(), repo));
}

function completionMode(value: unknown): "any" | "all" {
  // An omitted mode is any: a plural wait returns when any selected Akuma is complete.
  if (value === undefined) return "any";
  if (value !== "any" && value !== "all") throw new KeiyakuError("invalid-input", "completion must be any or all");
  return value;
}

async function localWait(
  addressed: Awaited<ReturnType<typeof addressAkumaSet>>,
  input: Readonly<{
    completion: "any" | "all";
    timeoutMs?: number;
    signal?: AbortSignal;
    reportDiagnostic: (message: string) => void;
  }>,
): Promise<AkumaWaitResult> {
  try {
    const native = await executeWaitAkuma({
      path: addressed.path,
      ids: addressed.orderedIds,
      completion: input.completion,
      ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      outcomeObserved: outcomePluginObserver({ world: addressed.path, reportDiagnostic: input.reportDiagnostic }),
    });
    return { kind: "akuma", reason: native.reason, results: native.results };
  } catch (error) {
    if (input.signal?.aborted === true || addressed.orderedIds.length !== 1) throw error;
    throw observationError(addressed.orderedIds[0]!, error);
  }
}

export async function waitAkuma(
  world: WorldRoot,
  input: AkumaWaitInput,
  reportDiagnostic: (message: string) => void = stderrPluginDiagnostic,
): Promise<AkumaWaitResult> {
  const values = requireInput(input, "Akumas.wait input", ["akuma", "completion", "timeoutMs", "signal"]);
  const selected = completionMode(values.completion);
  const timeoutMs = timeout(values.timeoutMs);
  const callerSignal = optionalSignal(values.signal);
  if (!Array.isArray(values.akuma) || values.akuma.length === 0)
    throw new KeiyakuError("invalid-input", "akuma must be a nonempty selector array");
  const addressed = await addressAkumaSet(await World.prove(world), values.akuma);
  return await withAkumaWaitDeferrals(
    { world: addressed.path, reportDiagnostic },
    { akumaIds: addressed.orderedIds },
    callerSignal,
    async () => {
      return await localWait(addressed, {
        completion: selected,
        reportDiagnostic,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        ...(callerSignal === undefined ? {} : { signal: callerSignal }),
      });
    },
  );
}

export function admitKill(input: AkumaKillInput): AkumaKillInput {
  const { akuma, initiator, signal } = requireInput(input, "Akumas.kill input", ["akuma", "initiator", "signal"]);
  nonblank(akuma, "akuma");
  optionalNonblank(initiator, "initiator");
  optionalSignal(signal);
  return input;
}

export async function killAkuma(
  world: WorldRoot,
  { akuma, initiator, signal }: AkumaKillInput,
  onNewStop?: (id: AkumaStatus["id"]) => void,
): Promise<AkumaKillResult> {
  const addressed = await addressAkumaSet(await World.prove(world), [akuma]);
  return await executeKillAkuma(
    {
      path: addressed.path,
      ids: addressed.orderedIds,
      ...(initiator === undefined ? {} : { initiator }),
      ...(signal === undefined ? {} : { signal }),
    },
    onNewStop,
  ).catch((error: unknown) => {
    if (error instanceof HeartUnbornError) throw akumaNotBornError(error.id);
    throw error;
  });
}

export async function surveilAkuma(path: WorldRoot, akuma: string, owner: string, off: boolean, signal?: AbortSignal) {
  const addressed = await bornAkumaAt(await World.prove(path), akuma);
  return await new AkumaOwner(addressed.id, addressed.path).surveil(owner, off, signal);
}

export function admitTell(input: AkumaTellInput): AkumaTellInput {
  const values = requireInput(input, "Akumas.tell input", [
    "akuma",
    "prompt",
    "interrupt",
    "initiator",
    "signal",
    "wait",
    "timeoutMs",
    "observe",
  ]);
  if (typeof values.prompt !== "string") throw new KeiyakuError("invalid-input", "prompt must be a string");
  optionalBoolean(values.interrupt, "interrupt");
  validateTellObservation(values);
  optionalSignal(values.signal);
  nonblank(values.akuma, "akuma");
  return input;
}

export async function tellAkuma(
  world: WorldRoot,
  input: AkumaTellInput,
  spawn: BodyLauncher,
  reportDiagnostic: (message: string) => void = stderrPluginDiagnostic,
): Promise<AkumaTellResult> {
  const { signal } = input;
  const addressed = await bornAkumaAt(await World.prove(world), input.akuma);
  const execution = {
    spawn,
    path: addressed.path,
    id: addressed.id,
    body: input.prompt,
    ...(input.wait === undefined ? {} : { wait: input.wait }),
    ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
    ...(input.observe === undefined ? {} : { onObserve: input.observe }),
    outcomeObserved: outcomePluginObserver({ world: addressed.path, reportDiagnostic }),
    ...(input.interrupt === true ? { interrupt: true } : {}),
    ...(input.initiator === undefined ? {} : { initiator: input.initiator }),
    ...(signal === undefined ? {} : { signal }),
  };
  return input.wait === true
    ? await withAkumaWaitDeferrals(
        { world: addressed.path, reportDiagnostic },
        { akumaIds: [addressed.id] },
        signal,
        () => executeTellAkuma(execution),
      )
    : await executeTellAkuma(execution);
}

export function admitAkumaHistory(input: AkumaHistoryInput) {
  const { akuma, ...selection } = requireInput(input, "Akumas.history input");
  const { last, ...options } = validateAkumaInput(historySelectionSchema, selection);
  return { akuma: nonblank(akuma, "akuma"), options: last === true ? { id: "answer" } : options };
}

export function historyAkuma(
  world: WorldRoot,
  akuma: string,
  options: AkumaHistoryOptions,
  reportDiagnostic = stderrPluginDiagnostic,
): Promise<AkumaHistoryResult> {
  return observeSelected(world, akuma, reportDiagnostic, (owner) => owner.historyResult(options));
}
