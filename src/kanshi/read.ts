import { isKeiyakuError, KeiyakuError } from "../errors.js";
import { boundedListLimit } from "../bounded-list.js";
import { observeBornAkumaLives } from "../akuma/akuma.js";
import {
  akumaRowsAt,
  joinedAkumas,
  aliasesAt,
  dispatchesAt,
  dispatchWarnings,
  diagnostic,
  type DispatchSection,
} from "../library/akumas.js";
import { type AliasBinding } from "../alias/index.js";
import { decodeContractDocument } from "../document/decode.js";
import { assertRegionPattern } from "../document/region.js";
import { contractId, type ContractId } from "../core/facts/types.js";
import { withGitDecodeChannel, withGitReadObservation, type GitReadObservation } from "../git/read-observation.js";
import { Repo, scopeForRepo } from "../library/repo.js";
import { readDocuments } from "../protocol/read/documents.js";
import {
  readContractBoard,
  readContractObservation,
  readContractPhase,
  readDirectActiveDependents,
} from "../protocol/read/status.js";
import { readDebtHolderProjectionAt, type DebtHolderProjection } from "../settlement/holder.js";
import { contractNeedResolver } from "../settlement/debt-needs.js";
import { observeActiveDebtBoard, type ExternalNeedResolver } from "../debt/operations.js";
import type { WorldRoot } from "../world.js";
import {
  hasKnownContractBlocker,
  hasNegativeContractEvidence,
  type BoardSection,
  type ContractBoardCounts,
  type ContractBoardSection,
  type ContractKanshiRow,
  type DebtKanshiRow,
  type AkumaKanshiRow,
  type ContractKanshiDetail,
  type KanshiContractReport,
  type KanshiRegionSelection,
  type KanshiReport,
  type RegionRead,
  type Section,
} from "./report.js";
import { selectRegion } from "./select.js";

const ROSTER_VISIBLE_ROWS = 10;
const DEBT_VISIBLE_ROWS = 10;

export type KanshiScopeInput = Readonly<{ world?: WorldRoot | null; repo?: Repo | null }>;
export type KanshiBoardOptions = Readonly<{ akumaLimit?: number }>;

export type KanshiCoordinates = Readonly<{ world: WorldRoot | null; repo?: Repo }>;
type KanshiInput = KanshiCoordinates &
  (Readonly<{ contract: ContractId; signal?: AbortSignal }> | Readonly<{ contract?: undefined; signal?: never }>);
type Holders = Section<DebtHolderProjection>;
type AssociationSources = Readonly<{
  holders: Holders;
  dispatches: DispatchSection;
  aliases: Section<readonly AliasBinding[]>;
}>;
const absent = { kind: "absent" } as const;

function failure(error: unknown): Extract<Section<never>, { kind: "failed" }> {
  return {
    kind: "failed",
    failure: {
      message: diagnostic(error),
      ...(isKeiyakuError(error, "debt-authority-corruption") && error.coordinate !== undefined
        ? { coordinate: error.coordinate }
        : {}),
    },
  };
}
function boardFailure(error: unknown): Extract<BoardSection<never>, { kind: "failed" }> {
  const {
    failure: { message, coordinate },
  } = failure(error);
  return { kind: "failed", diagnostic: message, ...(coordinate === undefined ? {} : { coordinate }) };
}
function warning(source: string, section: Section<unknown>): readonly string[] {
  if (section.kind !== "failed") return [];
  const { message, coordinate } = section.failure;
  return [`${source} unavailable: ${coordinate === undefined ? message : `${coordinate}: ${message}`}`];
}
function withWarnings<Row>(section: BoardSection<Row>, warnings: readonly string[]): BoardSection<Row> {
  return warnings.length === 0 ? section : { ...section, warnings: [...(section.warnings ?? []), ...warnings] };
}
function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new KeiyakuError("invalid-input", `kanshi ${label} must be an object`);
  return value as Record<string, unknown>;
}
function exactKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(value))
    if (!allowed.includes(key)) throw new KeiyakuError("invalid-input", `kanshi ${label} has unknown field: ${key}`);
}
export function captureKanshiScope(input: KanshiScopeInput): KanshiCoordinates {
  const value = record(input, "scope");
  exactKeys(value, ["world", "repo"], "scope");
  const world = input.world ?? null;
  const repo = input.repo ?? undefined;
  if (world !== null && (typeof world !== "string" || world.trim().length === 0))
    throw new KeiyakuError("invalid-input", "kanshi world must be a WorldRoot or null");
  if (repo !== undefined && !(repo instanceof Repo))
    throw new KeiyakuError("invalid-input", "kanshi repo must be a Repo");
  return Object.freeze({ world, ...(repo === undefined ? {} : { repo }) });
}
function regionSelection(value: unknown): KanshiRegionSelection {
  const selection = record(value, "region selection");
  if (Object.keys(selection).length === 0) return { kind: "declarations" };
  if (selection.kind === "declarations") {
    exactKeys(selection, ["kind"], "region selection");
    return { kind: "declarations" };
  }
  if (selection.kind === "shared") {
    exactKeys(selection, ["kind"], "region selection");
    return { kind: "shared" };
  }
  if (selection.kind === "contract") {
    exactKeys(selection, ["kind", "contract"], "region selection");
    if (typeof selection.contract !== "string")
      throw new KeiyakuError("invalid-input", "kanshi region contract must be a ContractId");
    try {
      return { kind: "contract", contract: contractId(selection.contract) };
    } catch (cause) {
      throw new KeiyakuError("invalid-input", "kanshi region contract must be a canonical ContractId", { cause });
    }
  }
  if (selection.kind === "path") {
    exactKeys(selection, ["kind", "patterns"], "region selection");
    if (!Array.isArray(selection.patterns) || selection.patterns.length === 0)
      throw new KeiyakuError("invalid-input", "Region query requires one or more path patterns");
    const patterns = selection.patterns.map((pattern) => {
      if (typeof pattern !== "string") throw new KeiyakuError("invalid-input", "Region path patterns must be strings");
      try {
        return assertRegionPattern(pattern);
      } catch (cause) {
        throw new KeiyakuError("invalid-input", cause instanceof Error ? cause.message : String(cause), { cause });
      }
    });
    const [first, ...rest] = patterns;
    if (first === undefined) throw new TypeError("Region query requires one or more path patterns");
    return { kind: "path", patterns: [first, ...rest] };
  }
  throw new KeiyakuError("invalid-input", `kanshi region selection kind is invalid: ${String(selection.kind)}`);
}
async function holdersAt(observation: GitReadObservation): Promise<Holders> {
  try {
    return { kind: "present", value: await readDebtHolderProjectionAt(observation) };
  } catch (error) {
    return failure(error);
  }
}
async function debtRowsAt(
  world: WorldRoot | null,
  resolveExternal?: ExternalNeedResolver,
): Promise<BoardSection<DebtKanshiRow>> {
  if (world === null) return absent;
  try {
    const observed = await observeActiveDebtBoard(world, DEBT_VISIBLE_ROWS, resolveExternal);
    const rows = observed.rows.flatMap((row): readonly DebtKanshiRow[] =>
      row.disposition === "ready" || row.disposition === "blocked" ? [{ ...row, disposition: row.disposition }] : [],
    );
    return {
      ...(rows.length === 0 ? {} : { rows }),
      ...(observed.total === 0 ? {} : { total: observed.total }),
      ...(observed.total > rows.length ? { more: true } : {}),
    };
  } catch (error) {
    return boardFailure(error);
  }
}
function joinedDebts(debts: BoardSection<DebtKanshiRow>, holders: Holders): BoardSection<DebtKanshiRow> {
  const warnings = warning("holder association", holders);
  if ("kind" in debts || debts.rows === undefined) return withWarnings(debts, warnings);
  const byDebt = new Map(
    holders.kind === "present"
      ? [...holders.value.values()]
          .filter((item) => item.disposition === "held")
          .map((item) => [item.debtId, item.contractId])
      : [],
  );
  const rows = debts.rows.map((row) => {
    const id = byDebt.get(row.id);
    return {
      ...row,
      ...(holders.kind === "failed"
        ? { contract: { kind: "unavailable" as const } }
        : id === undefined
          ? {}
          : { contract: { kind: "associated" as const, contractId: id } }),
    };
  });
  return withWarnings({ ...debts, rows }, warnings);
}
type ContractAkumaLink = NonNullable<ContractKanshiDetail["akumas"]>[number];
function contractAssociations({ holders, dispatches, aliases }: AssociationSources) {
  const names = new Map<AliasBinding["akumaId"], AliasBinding["alias"][]>();
  for (const { akumaId, alias } of aliases.kind === "present" ? aliases.value : []) {
    const existing = names.get(akumaId);
    if (existing === undefined) names.set(akumaId, [alias]);
    else existing.push(alias);
  }
  const byContract = new Map<ContractId, ContractAkumaLink[]>();
  for (const { contractId, akumaId } of dispatches.kind === "present" ? dispatches.value.facts : []) {
    const labels = names.get(akumaId);
    const link = { id: akumaId, ...(labels === undefined ? {} : { aliases: labels }) };
    const existing = byContract.get(contractId);
    if (existing === undefined) byContract.set(contractId, [link]);
    else existing.push(link);
  }
  return (id: ContractId): Pick<ContractKanshiDetail, "debt" | "akumas"> => {
    const holder = holders.kind === "present" ? holders.value.get(id) : undefined;
    const akumas = byContract.get(id);
    return {
      ...(holder?.disposition === "held" ? { debt: holder.debtId } : {}),
      ...(akumas === undefined ? {} : { akumas }),
    };
  };
}

function countContractBoard(rows: readonly ContractKanshiRow[]): ContractBoardCounts {
  let delivered = 0;
  let awaitingReview = 0;
  let awaitingVerification = 0;
  let negativeEvidence = 0;
  let blockedOnPrerequisites = 0;
  for (const row of rows) {
    if (hasKnownContractBlocker(row)) blockedOnPrerequisites++;
    if (!row.delivered) continue;
    delivered++;
    for (const { gate, unmet } of row.gates ?? []) {
      if (!unmet?.some(({ state }) => state === "missing")) continue;
      if (gate === "reviewed") awaitingReview++;
      if (gate === "verified") awaitingVerification++;
    }
    if (hasNegativeContractEvidence(row)) negativeEvidence++;
  }
  return {
    delivered,
    undelivered: rows.length - delivered,
    awaitingReview,
    awaitingVerification,
    negativeEvidence,
    blockedOnPrerequisites,
  };
}

function latestActivity(first: string | undefined, second: string | undefined): string | undefined {
  if (first === undefined) return second;
  if (second === undefined) return first;
  const firstMs = Date.parse(first);
  const secondMs = Date.parse(second);
  if (!Number.isFinite(firstMs)) return second;
  if (!Number.isFinite(secondMs)) return first;
  return secondMs > firstMs ? second : first;
}

type ActiveAkumaIndex = ReadonlyMap<
  AkumaKanshiRow["id"],
  Readonly<{ life: AkumaKanshiRow["life"]; activityAt?: string }>
>;

type RawContractBoard =
  | Readonly<{ kind: "present"; value: Awaited<ReturnType<typeof readContractBoard>> }>
  | Readonly<{ kind: "failed"; section: Extract<ContractBoardSection, { kind: "failed" }> }>;

async function rawContractBoardAt(observation: GitReadObservation): Promise<RawContractBoard> {
  try {
    return { kind: "present", value: await readContractBoard(observation) };
  } catch (error) {
    return { kind: "failed", section: boardFailure(error) };
  }
}

function projectContractBoard(
  raw: RawContractBoard,
  links: AssociationSources,
  activeAkumas?: ActiveAkumaIndex,
): ContractBoardSection {
  if (raw.kind === "failed") return raw.section;
  const board = raw.value;
  const associations = contractAssociations(links);
  const rows = board.rows.map((row): ContractKanshiRow => {
    const associated = associations(row.id);
    const akumas =
      activeAkumas === undefined
        ? associated.akumas
        : associated.akumas?.flatMap((link) => {
            const observed = activeAkumas.get(link.id);
            return observed === undefined ? [] : [{ ...link, life: observed.life }];
          });
    let lastActivityAt = row.lastActivityAt;
    if (activeAkumas !== undefined && akumas !== undefined) {
      for (const { id } of akumas) lastActivityAt = latestActivity(lastActivityAt, activeAkumas.get(id)?.activityAt);
    }
    return {
      ...row,
      ...(lastActivityAt === undefined ? {} : { lastActivityAt }),
      ...(associated.debt === undefined ? {} : { debt: associated.debt }),
      ...(akumas === undefined || akumas.length === 0 ? {} : { akumas }),
    };
  });
  return {
    ...(rows.length === 0 ? {} : { rows }),
    counts: countContractBoard(rows),
    ...(board.skipped === 0 ? {} : { skipped: board.skipped }),
    ...(links.dispatches.kind !== "present"
      ? { dispatchUnavailable: true }
      : links.dispatches.value.partial === undefined
        ? {}
        : { dispatchPartial: links.dispatches.value.partial.count }),
    ...(board.prerequisiteFailure === undefined
      ? {}
      : { warnings: warning("prerequisite journals", failure(board.prerequisiteFailure)) }),
  };
}
async function selectedContract(
  observation: GitReadObservation,
  id: ContractId,
  links: AssociationSources,
  world: WorldRoot | null,
): Promise<KanshiContractReport> {
  const [selected, reverse] = await Promise.allSettled([
    readContractObservation(observation, id),
    readDirectActiveDependents(observation, id),
  ]);
  if (selected.status === "rejected") throw selected.reason;
  observation.repository.signal?.throwIfAborted();
  if (selected.value.kind === "missing") return { kind: "contract-missing", id };
  const warnings = [
    ...(selected.value.warnings ?? []),
    ...warning("holder association", links.holders),
    ...dispatchWarnings(links.dispatches),
    ...warning("aliases", links.aliases),
  ];
  let requiredBy: readonly ContractId[] | undefined;
  if (reverse.status === "rejected") {
    warnings.push(`Required by unavailable: ${diagnostic(reverse.reason)}`);
  } else {
    const { ids, skipped } = reverse.value;
    if (skipped > 0) warnings.push(`Required by partial: ${skipped} journal${skipped === 1 ? "" : "s"} skipped`);
    if (skipped === 0 || ids.length > 0) requiredBy = ids;
  }
  const associated = contractAssociations(links)(id);
  let akumas = associated.akumas;
  if (world !== null && akumas !== undefined) {
    const lives = await observeBornAkumaLives(
      world,
      akumas.map(({ id }) => id),
      observation.repository.signal,
    );
    observation.repository.signal?.throwIfAborted();
    akumas = akumas.map((link, index) => {
      const life = lives[index];
      return life === undefined ? link : { ...link, life };
    });
  }
  return {
    ...selected.value,
    ...associated,
    ...(akumas === undefined ? {} : { akumas }),
    ...(requiredBy === undefined ? {} : { requiredBy }),
    ...(warnings.length === 0 ? {} : { warnings }),
  };
}
export async function readKanshiRegion(
  repo: Repo | undefined,
  input: KanshiRegionSelection | Readonly<Record<string, never>> = {},
): Promise<RegionRead> {
  const selection = regionSelection(input);
  if (repo === undefined) return { kind: "absent" };
  try {
    return await withGitDecodeChannel(scopeForRepo(repo), (channel) =>
      withGitReadObservation(scopeForRepo(repo), channel, async (observation) => {
        if (selection.kind === "contract") {
          const phase = await readContractPhase(observation, selection.contract);
          if (phase === null) return { kind: "contract-missing", id: selection.contract };
          if (phase !== "bound") return { kind: "contract-terminal", id: selection.contract };
        }
        const declarations = (await readDocuments(observation))
          .map((item) => ({
            id: item.contract,
            patterns: decodeContractDocument(item.documentBytes).region,
          }))
          .sort((a, b) => a.id.localeCompare(b.id));
        return selectRegion({ declarations, selection });
      }),
    );
  } catch (error) {
    return { kind: "failed", diagnostic: diagnostic(error) };
  }
}
function withParentAliases(
  section: BoardSection<AkumaKanshiRow>,
  aliases: Section<readonly AliasBinding[]>,
): BoardSection<AkumaKanshiRow> {
  if ("kind" in section || section.rows === undefined || aliases.kind !== "present") return section;
  const primary = new Map<AliasBinding["akumaId"], AliasBinding["alias"]>();
  for (const binding of aliases.value) {
    if (!primary.has(binding.akumaId)) primary.set(binding.akumaId, binding.alias);
  }
  const rows = section.rows.map((row): AkumaKanshiRow => {
    const parentAlias = row.parentAkumaId === undefined ? undefined : primary.get(row.parentAkumaId);
    return parentAlias === undefined ? row : { ...row, parentAlias };
  });
  return { ...section, rows };
}

async function observeSelectedContract(
  world: WorldRoot | null,
  repo: Repo | undefined,
  contract: ContractId,
  signal: AbortSignal | undefined,
): Promise<KanshiContractReport> {
  if (repo === undefined) return { kind: "contract-absent", id: contract };
  const aliases = await aliasesAt(world);
  const scope = scopeForRepo(repo);
  const repository = signal === undefined ? scope : { ...scope, signal };
  try {
    return await withGitDecodeChannel(repository, (channel) =>
      withGitReadObservation(repository, channel, async (observation) => {
        const [holders, dispatches] = await Promise.all([holdersAt(observation), dispatchesAt(observation)]);
        return await selectedContract(observation, contract, { holders, dispatches, aliases }, world);
      }),
    );
  } catch (error) {
    if (repository.signal?.aborted) throw error;
    return { kind: "contract-failed", id: contract, diagnostic: failure(error).failure.message };
  }
}

export function observeKanshi(
  input: KanshiInput & Readonly<{ contract: ContractId }>,
  options?: KanshiBoardOptions,
): Promise<KanshiContractReport>;
export function observeKanshi(
  input: KanshiInput & Readonly<{ contract?: undefined }>,
  options?: KanshiBoardOptions,
): Promise<KanshiReport>;
export async function observeKanshi(
  input: KanshiInput,
  options: KanshiBoardOptions = {},
): Promise<KanshiReport | KanshiContractReport> {
  const { world, repo, contract, signal } = input;
  const board = record(options, "board options");
  exactKeys(board, ["akumaLimit"], "board options");
  const akumaLimit = board.akumaLimit === undefined ? ROSTER_VISIBLE_ROWS : boundedListLimit(board.akumaLimit);
  if (contract !== undefined) return observeSelectedContract(world, repo, contract, signal);
  const scope = repo === undefined ? undefined : scopeForRepo(repo);
  const sameWorldHolders = world !== null && scope?.primaryWorktree === world;
  const observedAt = new Date().toISOString();
  let captured: { holders: Holders; dispatches: DispatchSection; rawBoard: RawContractBoard } | undefined;
  const gitBoard =
    scope !== undefined
      ? withGitDecodeChannel(scope, (channel) =>
          withGitReadObservation(scope, channel, async (observation) => {
            const [holders, dispatches, rawBoard] = await Promise.all([
              holdersAt(observation),
              dispatchesAt(observation),
              rawContractBoardAt(observation),
            ]);
            captured = { holders, dispatches, rawBoard };
            return captured;
          }),
        ).then(
          (value) => ({ kind: "present" as const, value }),
          (error: unknown) => ({ kind: "failed" as const, error }),
        )
      : Promise.resolve({ kind: "absent" as const });
  const [aliases, akumaObservation, debts, git] = await Promise.all([
    aliasesAt(world),
    world !== null
      ? akumaRowsAt(world, akumaLimit).then(
          ({ board, active }) => ({ kind: "present" as const, board, active }),
          (error) => ({ kind: "unavailable" as const, section: boardFailure(error) }),
        )
      : Promise.resolve({ kind: "unavailable" as const, section: absent }),
    debtRowsAt(world, contractNeedResolver(scope, world)),
    gitBoard,
  ]);
  const akumaProduct: BoardSection<AkumaKanshiRow> =
    akumaObservation.kind === "present" ? akumaObservation.board : akumaObservation.section;
  const activeAkumas = akumaObservation.kind === "present" ? akumaObservation.active : undefined;
  const worldReport = (
    contracts: ContractBoardSection,
    holders: Holders,
    dispatches: DispatchSection,
  ): KanshiReport => {
    const akumas =
      "kind" in akumaProduct
        ? withWarnings<AkumaKanshiRow>(akumaProduct, [...dispatchWarnings(dispatches), ...warning("aliases", aliases)])
        : withParentAliases(joinedAkumas(akumaProduct, aliases, dispatches), aliases);
    return {
      kind: "world",
      observedAt,
      contracts,
      debts: joinedDebts(debts, sameWorldHolders ? holders : absent),
      akumas,
    };
  };
  if (git.kind === "absent") return worldReport(absent, absent, absent);
  if (git.kind === "failed") {
    const failed = failure(git.error);
    return worldReport(boardFailure(git.error), captured?.holders ?? failed, captured?.dispatches ?? failed);
  }
  const { holders, dispatches, rawBoard } = git.value;
  return worldReport(
    projectContractBoard(rawBoard, { holders, dispatches, aliases }, activeAkumas),
    holders,
    dispatches,
  );
}
