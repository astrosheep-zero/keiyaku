/** @architectureCompositionRoot */
import {
  akumaWithLauncher,
  captureAkumaHostDiagnostic,
  type Akuma,
  type AkumaHostOptions,
} from "../akuma/akuma-instance.js";
import { listAkumaNameDefinitions, type AkumaNameCatalog, type AkumaNameCatalogInput } from "../akuma/archetype.js";
import type { AkumaCaller } from "../akuma/caller.js";
import { readOrigins, type ExecutionAttribution } from "../attribution/index.js";
import type { AkumaBoardActivity, AkumaRosterInput, AkumaRosterRow } from "../akuma/akuma.js";
import {
  observeAkumaBoard,
  observeAkumaRoster,
  readAkumaWork,
  reconcileAkumaHeart,
  reconcileAkumaHearts,
  rosterInput,
  type HeartReconcileSummary,
} from "../akuma/akuma.js";
import { boundedListLimit, type LifecycleSelection } from "../bounded-list.js";
import { boundedMap } from "../akuma/read-pool.js";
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
import type { ForkInput, ForkResult, SpawnInput, SpawnResult, SpawnWaitHead } from "./akuma-creation.js";
import { spawnAkumas, forkAkumas, type SpawnCoordinates } from "./akuma-creation.js";
import { normalizedList, optionalNonblank, optionalSignal, requireInput } from "./input.js";
import {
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
  SpawnWaitHead,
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
  #maintenance: Promise<void> | undefined;

  constructor(world: WorldRoot, spawn: BodyLauncher, host?: AkumaHostOptions) {
    this.#world = world;
    this.#spawn = spawn;
    this.#reportDiagnostic = captureAkumaHostDiagnostic(host);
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
    const selection = rosterInput(native, true);
    const limit = boundedListLimit(native.limit);
    const path = await World.prove(this.#world);
    const [roster, aliases] = await Promise.all([
      thinAkumaRowsAt(path, limit, selection.akumaName, selection.caller, selection.selection),
      aliasesAt(path),
    ]);
    if (repo === undefined) return joinedAkumas(roster, aliases, { kind: "absent" });
    return withGitDecodeChannel(scopeForRepo(repo), (channel) =>
      withGitReadObservation(scopeForRepo(repo), channel, async (observation) =>
        joinedAkumas(roster, aliases, await dispatchesAt(observation)),
      ),
    );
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
    signal?.throwIfAborted();
    const world = await World.prove(this.#world);
    if (selector === undefined) return { kind: "world", ...(await reconcileAkumaHearts(world, signal)) };
    const akumaId = selector.startsWith("@") ? await resolveAkumaAlias(world, selector) : parseAkumaId(selector).id;
    const upgraded = await reconcileAkumaHeart(world, akumaId, signal);
    return { kind: "akuma", akumaId, upgraded };
  }

  spawn(input: SpawnInput): Promise<SpawnResult> {
    const pending = spawnAkumas(this.withWorld(input, "Akumas.spawn input"), this.#spawn, this.#reportDiagnostic);
    return pending.then(async (result) => {
      await this.maintain();
      return result;
    });
  }

  fork(input: ForkInput): Promise<ForkResult> {
    const pending = forkAkumas(this.withWorld(input, "Akumas.fork input"), this.#spawn, this.#reportDiagnostic);
    return pending.then(async (result) => {
      if ("childAkumaId" in result) await this.maintain();
      return result;
    });
  }

  status(input: AkumaAddressInput): Promise<AkumaObservation> {
    return statusAkuma(this.withWorld(input, "Akumas.status input"), this.#reportDiagnostic);
  }

  tell(input: AkumaTellInput): Promise<AkumaTellResult> {
    return tellAkuma(this.withWorld(input, "Akumas.tell input"), this.#spawn, this.#reportDiagnostic);
  }

  wait(input: AkumaWaitInput): Promise<AkumaWaitResult> {
    return waitAkuma(this.withWorld(input, "Akumas.wait input"), this.#reportDiagnostic);
  }

  kill(input: AkumaKillInput): Promise<AkumaKillResult> {
    return killAkuma(this.withWorld(input, "Akumas.kill input"));
  }

  history(input: AkumaHistoryInput): Promise<AkumaHistoryResult> {
    return historyAkuma(this.withWorld(input, "Akumas.history input"), this.#reportDiagnostic);
  }

  /**
   * The one write-side maintenance point: a successful birth is already durable,
   * so one best-effort sweep may follow it. Only an in-flight sweep is
   * coalesced; a completed or failed sweep leaves the next successful birth free
   * to start a fresh one. It never changes the birth result or any observation.
   */
  private maintain(): Promise<void> {
    const inFlight = this.#maintenance;
    if (inFlight !== undefined) return inFlight;
    const pending = sweepRetention(this.#world, this.#reportDiagnostic).finally(() => {
      this.#maintenance = undefined;
    });
    this.#maintenance = pending;
    return pending;
  }

  private withWorld<Input>(input: Input, label: string): Input & Readonly<{ path: WorldRoot }> {
    const values = requireInput(input, label);
    if (Object.hasOwn(values, "path"))
      throw new KeiyakuError("invalid-input", `${label} does not accept path; select World with Akumas.of`);
    return { ...values, path: this.#world } as Input & Readonly<{ path: WorldRoot }>;
  }
}

/** One best-effort retention sweep; only a durable birth or fork may request it. */
async function sweepRetention(world: WorldRoot, reportDiagnostic?: (message: string) => void): Promise<void> {
  try {
    const retired = await sweepInactiveAkumas(world);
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
function projectRosterRow(row: AkumaRosterRow, caller?: AkumaCaller): AkumaKanshiRow {
  if (row.kind === "unborn") {
    const { kind: _kind, diagnostic, ...summary } = row;
    return { ...summary, ...(diagnostic === undefined ? {} : { warnings: [diagnostic] }) };
  }
  const { kind: _kind, ...facts } = row;
  return { ...facts, ...(caller?.kind === "akuma" ? { parentAkumaId: caller.akumaId } : {}) };
}

async function projectRoster(world: WorldRoot, rows: readonly AkumaRosterRow[]) {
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
  const { rows: visible, warnings } = await projectRoster(world, source ?? []);
  const activeIndex = new Map(active);
  const rows = await boundedMap(visible, async (row): Promise<AkumaKanshiRow> => {
    if (row.life === "unborn" || row.life === "stillborn") return row;
    try {
      const work = await readAkumaWork(world, row.id);
      if (row.life === "running" && work.kind === "open" && work.turnTiming?.lastActivityAt) {
        const current = activeIndex.get(row.id);
        const candidate = work.turnTiming.lastActivityAt;
        if (
          current !== undefined &&
          (current.activityAt === undefined || Date.parse(candidate) > Date.parse(current.activityAt))
        )
          activeIndex.set(row.id, { ...current, activityAt: candidate });
      }
      return { ...row, work };
    } catch (error) {
      return { ...row, work: { kind: "unavailable", diagnostic: diagnostic(error) } };
    }
  });
  return {
    board: {
      ...(rows.length === 0 ? {} : { rows }),
      ...(total === undefined ? {} : { total }),
      ...(skipped === undefined ? {} : { skipped }),
      ...(warnings === undefined ? {} : { warnings }),
      ...(more === true ? { more: true } : {}),
    },
    active: activeIndex,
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

/** Internal composition: one birth from coordinates the invoking facet already proved. */
export async function spawnAkumaAt(
  input: SpawnInput,
  proved: SpawnCoordinates,
  execution?: ExecutionAttribution,
): Promise<SpawnResult> {
  const { spawn, reportDiagnostic } = captureAkumaHost();
  const result = await spawnAkumas(input, spawn, reportDiagnostic, proved, execution);
  await sweepRetention(proved.path, reportDiagnostic);
  return result;
}

export async function forkAkumaAt(
  world: WorldRoot,
  input: ForkInput,
  execution?: ExecutionAttribution,
): Promise<ForkResult> {
  const { spawn, reportDiagnostic } = captureAkumaHost();
  const result = await forkAkumas({ ...input, path: world }, spawn, reportDiagnostic, execution);
  if ("childAkumaId" in result) await sweepRetention(world, reportDiagnostic);
  return result;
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
