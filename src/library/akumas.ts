import {
  akumaWithLauncher,
  captureAkumaHostDiagnostic,
  type Akuma,
  type AkumaHostOptions,
} from "../akuma/akuma-instance.js";
import { listAkumaNameDefinitions, type AkumaNameCatalog, type AkumaNameCatalogInput } from "../akuma/archetype.js";
import type { AkumaCaller } from "../akuma/caller.js";
import { readOrigins, type ExecutionAttribution } from "../attribution/index.js";
import type { AkumaBoardActivity, AkumaBoardRow, AkumaRosterInput } from "../akuma/akuma.js";
import {
  observeAkumaBoard,
  observeAkumaRoster,
  reconcileAkumaHeart,
  reconcileAkumaHearts,
  rosterInput,
  type HeartReconcileSummary,
} from "../akuma/akuma.js";
import { boundedListLimit, type LifecycleSelection } from "../bounded-list.js";
import { observeDispatchesAt, type DispatchProjection } from "../dispatch/index.js";
import { KeiyakuError } from "../errors.js";
import { withGitDecodeChannel, withGitReadObservation, type GitReadObservation } from "../git/read-observation.js";
import { Repo, scopeForRepo } from "./repo.js";
import type { AkumaKanshiRow, AkumaKanshiWorld, Section } from "../kanshi/report.js";
import type { z } from "zod";
import type { akumaCatalogueSchema } from "../akuma/selection-observation.js";
import { captureAkumaHost } from "../body-host.js";
import type { BodyLauncher } from "../akuma/body-launch.js";
import { readAliases, type AliasBinding } from "../alias/index.js";
import { parseAkumaId, type AkumaId } from "../akuma/identity.js";
import type { DispatchAssociation } from "../akuma/dispatch-association.js";
import { World, type WorldRoot } from "../world.js";
import { sweepInactiveAkumas } from "./akuma-retention.js";
import { emitPluginSignal, stderrPluginDiagnostic } from "../plugin/akuma-signals.js";
import { resolveAkumaAlias, type AkumaAddressInput } from "./address.js";
import type { ForkInput, ForkResult, SpawnInput, SpawnResult } from "./akuma-creation.js";
import { spawnAkumas, forkAkumas, type SpawnCoordinates } from "./akuma-creation.js";
import { nonblank, normalizedList, optionalNonblank, optionalSignal, requireInput } from "./input.js";
import {
  admitAkumaHistory,
  admitKill,
  admitTell,
  historyAkuma,
  killAkuma,
  statusAkuma,
  tellAkuma,
  waitAkuma,
  type AkumaHistoryInput,
  type AkumaHistoryResult,
  type AkumaKillInput,
  type AkumaKillResult,
  type AkumaObservation,
  type AkumaTellInput,
  type AkumaTellResult,
  type AkumaWaitInput,
  type AkumaWaitResult,
} from "./selection.js";

export type { AkumaAddressInput } from "./address.js";
export type { ForkInput, SpawnInput } from "./akuma-creation.js";
export type { AkumaHistoryInput, AkumaKillInput, AkumaTellInput, AkumaWaitInput } from "./selection.js";
export type {
  AliasBinding,
  AkumaHistoryResult,
  AkumaKillResult,
  AkumaObservation,
  AkumaTellResult,
  AkumaWaitResult,
  DispatchAssociation,
  ForkResult,
  SpawnResult,
};
export type Akumas = AkumasHandle;

export type AkumaAliasesInput = Readonly<{ akumaIds: readonly string[] }>;
export type AkumaListInput = AkumaRosterInput & Readonly<{ repo?: Repo }>;
export type AkumaList = z.output<typeof akumaCatalogueSchema>;
export type AkumaNamesInput = Omit<AkumaNameCatalogInput, "cwd">;
export type AkumaReconcileInput = Readonly<{ akuma?: string; signal?: AbortSignal }>;
export type AkumaReconcileResult =
  | Readonly<{ kind: "akuma"; akumaId: AkumaId; upgraded: boolean }>
  | (Readonly<{ kind: "world" }> & HeartReconcileSummary);

class AkumasHandle {
  #world: WorldRoot;
  #spawn: BodyLauncher;
  #reportDiagnostic: AkumaHostOptions["reportDiagnostic"];
  #births: ReturnType<typeof akumaBirths>;

  constructor(world: WorldRoot, spawn: BodyLauncher, host?: AkumaHostOptions) {
    this.#world = world;
    this.#spawn = spawn;
    this.#reportDiagnostic = captureAkumaHostDiagnostic(host);
    this.#births = akumaBirths(world, {
      spawn,
      ...(this.#reportDiagnostic === undefined ? {} : { reportDiagnostic: this.#reportDiagnostic }),
    });
    Object.freeze(this);
  }

  akuma(id: string): Akuma {
    return akumaWithLauncher(
      this.#world,
      id,
      this.#spawn,
      this.#reportDiagnostic === undefined ? undefined : { reportDiagnostic: this.#reportDiagnostic },
    );
  }

  async akumaNames(input: AkumaNamesInput = {}): Promise<AkumaNameCatalog> {
    const values = requireInput(input, "Akumas.akumaNames input", ["home", "limit"]);
    return listAkumaNameDefinitions({ ...values, cwd: this.#world });
  }

  async list(input: AkumaListInput = {}): Promise<AkumaList> {
    const { repo, ...native } = requireInput(input, "Akumas.list input", [
      "repo",
      "akumaName",
      "caller",
      "selection",
      "limit",
    ]);
    if (repo !== undefined && !(repo instanceof Repo))
      throw new KeiyakuError("invalid-input", "Akumas.list repo must be a Repo");
    return listAkumas(this.#world, {
      ...rosterInput(native, true),
      ...(input.limit === undefined ? {} : { limit: input.limit }),
      ...(repo === undefined ? {} : { repo }),
    });
  }

  async aliases(input: AkumaAliasesInput): Promise<readonly AliasBinding[]> {
    const values = requireInput(input, "Akumas.aliases input", ["akumaIds"]);
    if (!Array.isArray(values.akumaIds)) throw new KeiyakuError("invalid-input", "akumaIds must be an array");
    const selected = new Set(normalizedList(values.akumaIds, "akumaIds", (value) => parseAkumaId(value).id));
    const path = await World.prove(this.#world);
    return (await readAliases(path)).filter((binding) => selected.has(binding.akumaId));
  }

  reconcile(input: AkumaReconcileInput & { akuma: string }): Promise<Extract<AkumaReconcileResult, { kind: "akuma" }>>;
  reconcile(input?: AkumaReconcileInput & { akuma?: never }): Promise<Extract<AkumaReconcileResult, { kind: "world" }>>;
  reconcile(input: AkumaReconcileInput): Promise<AkumaReconcileResult>;
  async reconcile(input: AkumaReconcileInput = {}): Promise<AkumaReconcileResult> {
    const values = requireInput(input, "Akumas.reconcile input", ["akuma", "signal"]);
    const selector = optionalNonblank(values.akuma, "akuma");
    const signal = optionalSignal(values.signal);
    return reconcileAkumas(this.#world, selector, signal, this.#reportDiagnostic);
  }

  spawn(input: SpawnInput): Promise<SpawnResult> {
    return this.#births.spawn(creationInput(input, "Akumas.spawn input"));
  }

  fork(input: ForkInput): Promise<ForkResult> {
    return this.#births.fork(creationInput(input, "Akumas.fork input"));
  }

  async status(input: AkumaAddressInput): Promise<AkumaObservation> {
    const { akuma, repo } = requireInput(input, "Akumas.status input", ["akuma", "repo"]);
    if (repo !== undefined) scopeForRepo(repo);
    return statusAkuma(this.#world, { ...input, akuma: nonblank(akuma, "akuma") }, this.#reportDiagnostic);
  }

  async tell(input: AkumaTellInput): Promise<AkumaTellResult> {
    return tellAkuma(this.#world, admitTell(input), this.#spawn, this.#reportDiagnostic);
  }

  wait(input: AkumaWaitInput): Promise<AkumaWaitResult> {
    return waitAkuma(this.#world, input, this.#reportDiagnostic);
  }

  async kill(input: AkumaKillInput): Promise<AkumaKillResult> {
    return killAkuma(this.#world, admitKill(input));
  }

  async history(input: AkumaHistoryInput): Promise<AkumaHistoryResult> {
    const { akuma, options } = admitAkumaHistory(input);
    return historyAkuma(this.#world, akuma, options, this.#reportDiagnostic);
  }
}

function creationInput<Input>(input: Input, label: string): Input {
  if (Object.hasOwn(requireInput(input, label), "path"))
    throw new KeiyakuError("invalid-input", `${label} does not accept path; select World with Akumas.of`);
  return input;
}

export async function reconcileAkumas(
  world: WorldRoot,
  selector: string,
  signal?: AbortSignal,
): Promise<Extract<AkumaReconcileResult, { kind: "akuma" }>>;
export async function reconcileAkumas(
  world: WorldRoot,
  selector: undefined,
  signal?: AbortSignal,
): Promise<Extract<AkumaReconcileResult, { kind: "world" }>>;
export async function reconcileAkumas(
  world: WorldRoot,
  selector: string | undefined,
  signal?: AbortSignal,
  reportDiagnostic?: AkumaHostOptions["reportDiagnostic"],
): Promise<AkumaReconcileResult>;
export async function reconcileAkumas(
  world: WorldRoot,
  selector: string | undefined,
  signal?: AbortSignal,
  reportDiagnostic?: AkumaHostOptions["reportDiagnostic"],
): Promise<AkumaReconcileResult> {
  signal?.throwIfAborted();
  const path = await World.prove(world);
  if (selector === undefined) {
    const hearts = await reconcileAkumaHearts(path, signal);
    await sweepRetention(path, reportDiagnostic, { bypassMetadataBound: true });
    return { kind: "world", ...hearts };
  }
  const akumaId = selector.startsWith("@") ? await resolveAkumaAlias(path, selector) : parseAkumaId(selector).id;
  return { kind: "akuma", akumaId, upgraded: await reconcileAkumaHeart(path, akumaId, signal) };
}

export async function listAkumas(
  world: WorldRoot,
  { repo, akumaName, caller, selection, limit }: AkumaListInput,
): Promise<AkumaList> {
  const bounded = boundedListLimit(limit);
  const path = await World.prove(world);
  const [roster, aliases] = await Promise.all([
    thinAkumaRowsAt(path, bounded, akumaName, caller, selection),
    aliasesAt(path),
  ]);
  if (repo === undefined) return joinedAkumas(roster, aliases, { kind: "absent" });
  const scope = scopeForRepo(repo);
  return withGitDecodeChannel(scope, (channel) =>
    withGitReadObservation(scope, channel, async (observation) =>
      joinedAkumas(roster, aliases, await dispatchesAt(observation)),
    ),
  );
}

/** Retention and its notifications do not change the triggering operation's result. */
async function sweepRetention(
  world: WorldRoot,
  reportDiagnostic?: AkumaHostOptions["reportDiagnostic"],
  options?: Parameters<typeof sweepInactiveAkumas>[1],
): Promise<void> {
  try {
    const retired = await sweepInactiveAkumas(world, options);
    const emission = { world, reportDiagnostic: reportDiagnostic ?? stderrPluginDiagnostic };
    await Promise.all(retired.map((akumaId) => emitPluginSignal(emission, { kind: "akuma.retired", akumaId })));
  } catch (error) {
    try {
      reportDiagnostic?.(`akuma retention sweep failed: ${error instanceof Error ? error.message : String(error)}`);
    } catch {
      // A diagnostic sink failure cannot change the ordinary operation.
    }
  }
}

export function diagnostic(error: unknown): string {
  const source = error instanceof Error ? error.message : String(error);
  const line = source.replaceAll(/\s+/gu, " ").trim();
  return line.length <= 240 ? line : `${line.slice(0, 239)}…`;
}
export async function aliasesAt(world: WorldRoot | null): Promise<Section<readonly AliasBinding[]>> {
  if (world === null) return { kind: "absent" };
  try {
    return { kind: "present", value: await readAliases(world) };
  } catch (error) {
    return { kind: "failed", failure: { message: diagnostic(error) } };
  }
}
export type DispatchSection = Section<DispatchProjection>;
export async function dispatchesAt(observation: GitReadObservation): Promise<DispatchSection> {
  try {
    return { kind: "present", value: await observeDispatchesAt(observation) };
  } catch (error) {
    if (observation.repository.signal?.aborted) throw error;
    return { kind: "failed", failure: { message: diagnostic(error) } };
  }
}
export function dispatchWarnings(dispatches: DispatchSection): readonly string[] {
  if (dispatches.kind === "failed") return [`akuma association unavailable: ${dispatches.failure.message}`];
  const partial = dispatches.kind === "present" ? dispatches.value.partial : undefined;
  if (partial === undefined) return [];
  const { count, diagnostic } = partial;
  return [
    `akuma association partial: ${count} bad Dispatch slot${count === 1 ? "" : "s"}; unmatched links unknown · ${diagnostic}`,
  ];
}
function projectRosterRow(row: AkumaBoardRow, caller?: AkumaCaller): AkumaKanshiRow {
  if (row.kind === "unborn") {
    const { kind: _kind, diagnostic, work: _work, ...summary } = row;
    return { ...summary, ...(diagnostic === undefined ? {} : { warnings: [diagnostic] }) };
  }
  const { kind: _kind, work, ...facts } = row;
  return {
    ...facts,
    ...(caller?.kind === "akuma" ? { parentAkumaId: caller.akumaId } : {}),
    ...(work === undefined
      ? {}
      : { work: work.kind === "unavailable" ? { kind: work.kind, diagnostic: diagnostic(work.cause) } : work }),
  };
}

async function projectRoster(world: WorldRoot, rows: readonly AkumaBoardRow[]) {
  try {
    const origins = await readOrigins(
      world,
      rows.filter(({ kind }) => kind === "born").map(({ id }) => id),
    );
    return { rows: rows.map((row) => projectRosterRow(row, origins.get(row.id)?.caller)) };
  } catch (error) {
    return {
      rows: rows.map((row) => projectRosterRow(row)),
      warnings: [`attribution unavailable: ${diagnostic(error)}`],
    };
  }
}

async function thinAkumaRowsAt(
  world: WorldRoot,
  limit: number,
  name?: string,
  caller?: AkumaCaller,
  selection?: LifecycleSelection,
): Promise<AkumaList> {
  const { rows: source, ...extent } = await observeAkumaRoster(world, limit, name, caller, selection);
  const { rows, warnings } = await projectRoster(world, source ?? []);
  return {
    ...extent,
    kind: "akuma-catalogue",
    ...(rows.length === 0 ? {} : { rows }),
    ...(warnings === undefined ? {} : { warnings }),
  };
}

/** Kanshi observes bounded active rows with full visible work snapshots, exact total, and active/faulted index. */
export async function akumaRowsAt(
  world: WorldRoot,
  limit: number,
): Promise<Readonly<{ board: AkumaKanshiWorld; active: ReadonlyMap<AkumaId, AkumaBoardActivity> }>> {
  const { observedAt: _observedAt, rows: source, total, skipped, more, active } = await observeAkumaBoard(world, limit);
  const { rows, warnings } = await projectRoster(world, source ?? []);
  return {
    board: {
      ...(rows.length === 0 ? {} : { rows }),
      ...(total === undefined ? {} : { total }),
      ...(skipped === undefined ? {} : { skipped }),
      ...(warnings === undefined ? {} : { warnings }),
      ...(more === true ? { more: true } : {}),
    },
    active,
  };
}
export function joinedAkumas<T extends AkumaKanshiWorld>(
  product: T,
  aliases: Section<readonly AliasBinding[]>,
  dispatches: DispatchSection,
): T {
  const byId = new Map(dispatches.kind === "present" ? dispatches.value.facts.map((item) => [item.akumaId, item]) : []);
  const rows = (product.rows ?? []).map((row): AkumaKanshiRow => {
    const dispatch = byId.get(row.id);
    const names =
      aliases.kind === "present"
        ? aliases.value.filter((binding) => binding.akumaId === row.id).map((binding) => binding.alias)
        : [];
    return {
      ...row,
      ...(names.length === 0 ? {} : { aliases: names }),
      ...(dispatches.kind === "failed"
        ? { warnings: [...(row.warnings ?? []), "contract association unavailable"] }
        : dispatch === undefined
          ? {}
          : { contract: dispatch.contractId }),
    };
  });
  const warnings = [
    ...dispatchWarnings(dispatches),
    ...(aliases.kind === "failed" ? [`aliases unavailable: ${aliases.failure.message}`] : []),
  ];
  return {
    ...product,
    ...(rows.length === 0 ? {} : { rows }),
    ...(warnings.length === 0 ? {} : { warnings: [...(product.warnings ?? []), ...warnings] }),
  };
}

/** One host and retention point for both birth paths. Only an in-flight sweep is coalesced. */
export function akumaBirths(world: WorldRoot, { spawn, reportDiagnostic } = captureAkumaHost()) {
  let maintenance: Promise<void> | undefined;
  const maintain = () =>
    (maintenance ??= sweepRetention(world, reportDiagnostic).finally(() => {
      maintenance = undefined;
    }));
  return {
    async spawn(input: SpawnInput, proved?: SpawnCoordinates, execution?: ExecutionAttribution) {
      const result = await spawnAkumas({ ...input, path: world }, spawn, reportDiagnostic, proved, execution);
      await maintain();
      return result;
    },
    async fork(input: ForkInput, execution?: ExecutionAttribution) {
      const result = await forkAkumas({ ...input, path: world }, spawn, reportDiagnostic, execution);
      if ("childAkumaId" in result) await maintain();
      return result;
    },
  };
}

/** Internal host composition for an explicitly owned launcher. */
export function akumasWithLauncher(world: WorldRoot, spawn: BodyLauncher, host?: AkumaHostOptions): Akumas {
  if (typeof world !== "string") throw new KeiyakuError("invalid-input", "Akumas.of world must be a WorldRoot");
  return new AkumasHandle(world, spawn, host);
}

export const Akumas = Object.freeze({
  akumaNames: listAkumaNameDefinitions,
  of(world: WorldRoot, host?: AkumaHostOptions): Akumas {
    const { spawn, reportDiagnostic } = captureAkumaHost(host);
    return akumasWithLauncher(world, spawn, reportDiagnostic === undefined ? undefined : { reportDiagnostic });
  },
});
