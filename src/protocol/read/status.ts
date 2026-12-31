import { errorCategory } from "../../errors.js";
import { z } from "zod";
import { contractIdSchema, contractJournalPaths, snapshotIdSchema } from "../../git/identity.js";
import {
  compactUnmetRequirements,
  gateReportSchema,
  gateCurrentSchema,
  requirementReportSchema,
} from "../result-leaves.js";
import type { CompactUnmetRequirement } from "../result-leaves.js";
import {
  contractJournal,
  countActiveContractJournals,
  deliveryTargetObserver,
  observeContractJournals,
  observeContractView,
  observeReadableActiveContracts,
  observeReadableContractJournals,
  withContractReadObservationAt,
} from "../../git/observe.js";
import { decodeContractDocument } from "../../document/decode.js";
import {
  observeBoardWorkspace,
  observeTargetLag,
  observeWorkspace,
  worktreePath,
  type ContractDiffStat,
} from "../../git/workspace.js";
import { readPlaceRegister, type PlaceRegister } from "../../workspace-place.js";
import type { ContractWorkspaceObservation, HandoffReceiptCoordinate } from "../../git/workspace.js";
import type { GitRepository } from "../../git/process.js";
import {
  withGitTargetedReadObservation,
  type GitDecodeChannel,
  type GitReadObservation,
} from "../../git/read-observation.js";
import { gateReports, type GateReport } from "../../core/facts/gate.js";
import { contractState } from "../../core/facts/observation.js";
import { unmetPrerequisites } from "../../core/verbs/placement.js";
import { verificationPositions } from "../../verification/declaration.js";
import {
  targetName,
  type ContractId,
  type ContractState,
  type JournalEntry,
  type SnapshotId,
} from "../../core/facts/types.js";
import { projectBoundedList, type LifecycleSelection } from "../../bounded-list.js";
import { observeCurrentPhysicalIssue } from "./observation.js";

const phaseSchema = z.enum(["bound", "claimed", "abandoned"]);
export type ContractPhase = z.output<typeof phaseSchema>;

export function contractLifecycle(phase: ContractPhase): "active" | "settled" {
  return phase === "bound" ? "active" : "settled";
}

export const contractJournalSummarySchema = z
  .strictObject({
    title: z.string().min(1).exactOptional(),
    phase: phaseSchema,
    gates: z.array(gateReportSchema).min(1).readonly().exactOptional(),
  })
  .readonly();
export type ContractJournalSummary = z.output<typeof contractJournalSummarySchema>;

export const contractSummarySchema = contractJournalSummarySchema
  .unwrap()
  .omit({ gates: true })
  .extend({ id: contractIdSchema, delivered: z.literal(true).exactOptional() })
  .readonly();
export type ContractSummary = z.output<typeof contractSummarySchema>;

export const contractCatalogueSchema = z
  .strictObject({
    kind: z.literal("contract-catalogue"),
    rows: z.array(contractSummarySchema).min(1).readonly().exactOptional(),
    more: z.literal(true).exactOptional(),
    skipped: z.number().int().positive().exactOptional(),
  })
  .readonly();
export type ContractCatalogue = z.output<typeof contractCatalogueSchema>;

const statusGateSchema = requirementReportSchema
  .unwrap()
  .extend({ gate: gateReportSchema.unwrap().shape.gate, index: z.number().int().positive().exactOptional() })
  .readonly();

export const contractAfterEdgeSchema = z
  .strictObject({ contractId: contractIdSchema, state: z.enum(["active", "abandoned", "missing"]) })
  .readonly();

export const contractDetailSchema = contractJournalSummarySchema
  .unwrap()
  .extend({
    kind: z.literal("contract"),
    id: contractIdSchema,
    worktree: z.string().min(1).exactOptional(),
    worktreeState: z.enum(["clean", "dirty", "unavailable", "unappointed"]),
    conflicts: z.array(z.string()).readonly().exactOptional(),
    target: z.string().exactOptional(),
    targetBehind: z.union([z.number().int().nonnegative(), z.literal("unknown")]).exactOptional(),
    targetHead: snapshotIdSchema.exactOptional(),
    expectedTargetHead: snapshotIdSchema.exactOptional(),
    delivered: snapshotIdSchema.exactOptional(),
    integration: snapshotIdSchema.exactOptional(),
    gateDetails: z.array(statusGateSchema).min(1).readonly().exactOptional(),
    blockedBy: z.array(contractAfterEdgeSchema).min(1).readonly().exactOptional(),
    abandonNote: z.string().exactOptional(),
    warnings: z.array(z.string()).min(1).readonly().exactOptional(),
  })
  .readonly();
export type ContractDetail = z.output<typeof contractDetailSchema>;
export type ContractGate = z.output<typeof gateReportSchema>;
export type ContractGateCurrent = z.output<typeof gateCurrentSchema>;
export type ContractGateReport = z.output<typeof statusGateSchema>;
export type { ContractWorkspaceObservation };
export type ContractAfterEdge = NonNullable<ContractDetail["blockedBy"]>[number];
export type ContractObservation = Readonly<{ kind: "missing"; id: ContractId }> | ContractDetail;

export type ContractMembership = Readonly<{
  id: ContractId;
  phase: ContractPhase;
  workspace: Readonly<{ kind: "unappointed" }> | Readonly<{ kind: "present"; path: string }>;
}>;

export function readContractCount(observation: GitReadObservation): number {
  return countActiveContractJournals(observation);
}

/** Selection observes journals and appointments, never physical state or dependencies. */
export async function readContractMembership(
  observation: GitReadObservation,
  ids?: readonly ContractId[],
): Promise<readonly ContractMembership[]> {
  const contracts = await observeContractJournals(observation, ids ?? "active");
  const register = await readPlaceRegister(observation.repository);
  return [...contracts.values()].flatMap(({ state }) => {
    if (state === null) return [];
    const appointed = appointedWorkspace(observation.repository, register, state);
    return [
      {
        id: state.id,
        phase: phaseFor(state),
        workspace:
          appointed === undefined
            ? { kind: "unappointed" as const }
            : { kind: "present" as const, path: appointed.workspace },
      },
    ];
  });
}

export function readContractMembershipAt(
  repository: GitRepository,
  channel: GitDecodeChannel,
  ids?: readonly ContractId[],
): Promise<readonly ContractMembership[]> {
  return withGitTargetedReadObservation(
    repository,
    channel,
    ids === undefined ? { subtrees: ["contracts/active"] } : { paths: ids.flatMap(contractJournalPaths) },
    (observation) => readContractMembership(observation, ids),
  );
}

function documentFor(state: ContractState): ReturnType<typeof decodeContractDocument> | undefined {
  try {
    return decodeContractDocument(state.terms.document.bytes, { allowLegacySections: true });
  } catch (error) {
    if (errorCategory(error) === "invalid-input") return undefined;
    throw error;
  }
}

function titleFor(document: ReturnType<typeof decodeContractDocument> | undefined): string | undefined {
  const title = document?.title;
  return title === undefined || title.trim() === "" ? undefined : title;
}

function phaseFor(state: ContractState): ContractPhase {
  if (state.terminal?.kind === "claimed") return "claimed";
  if (state.terminal?.kind === "abandoned") return "abandoned";
  return "bound";
}

function lastJournalAtFor(entries: readonly Pick<JournalEntry, "at">[]): string {
  const last = entries.at(-1);
  if (last === undefined) throw new Error("present Contract journal is empty");
  return last.at;
}

function compactGate({ gate, current }: GateReport): ContractGate {
  return { gate, current: current.kind === "attested" ? current.verdict : current.kind };
}

export function journalSummaryFor(state: ContractState): ContractJournalSummary {
  const title = titleFor(documentFor(state));
  const gates = gateReports(state).reports.map(compactGate);
  return {
    ...(title === undefined ? {} : { title }),
    phase: phaseFor(state),
    ...(gates.length === 0 ? {} : { gates }),
  };
}

function summaryFor(state: ContractState, document: ReturnType<typeof documentFor>): ContractSummary {
  const title = titleFor(document);
  return {
    id: state.id,
    ...(title === undefined ? {} : { title }),
    phase: phaseFor(state),
    ...(state.delivery === null ? {} : { delivered: true }),
  };
}

function appointedWorkspace(
  repository: GitRepository,
  register: PlaceRegister,
  state: ContractState,
): HandoffReceiptCoordinate | undefined {
  const place = register.get(state.id);
  return place === undefined ? undefined : { contractId: state.id, place, workspace: worktreePath(repository, place) };
}

type RawTargetObservation = Readonly<{ head: SnapshotId | null; drift: boolean }> | null;

async function managedWorkspaceFacts(
  repository: GitRepository,
  state: ContractState,
  appointed: HandoffReceiptCoordinate | undefined,
  targetObservation: RawTargetObservation,
): Promise<Pick<ContractDetail, "worktree" | "worktreeState" | "conflicts" | "targetBehind" | "warnings">> {
  if (appointed === undefined) {
    return {
      worktreeState: "unappointed",
      ...(state.terminal !== null || state.coordinates.target === undefined ? {} : { targetBehind: "unknown" }),
    };
  }
  const path = appointed.workspace;
  const [workspace, lag] = await Promise.all([
    observeWorkspace(repository, path),
    observeTargetLag(repository, path, targetObservation?.head),
  ]);
  return {
    worktree: path,
    worktreeState: workspace.kind === "failed" ? "unavailable" : workspace.kind,
    ...(workspace.kind === "failed" ? { warnings: [`workspace unavailable: ${workspace.diagnostic}`] } : {}),
    ...((workspace.kind === "clean" || workspace.kind === "dirty") && workspace.conflicts !== undefined
      ? { conflicts: workspace.conflicts }
      : {}),
    ...(lag.kind === "counted"
      ? { targetBehind: lag.behind }
      : lag.kind === "unknown"
        ? { targetBehind: "unknown" }
        : {}),
  };
}

function targetSnapshotFacts(
  state: ContractState,
  observed: RawTargetObservation,
): Pick<ContractDetail, "target" | "targetHead" | "expectedTargetHead"> {
  if (state.coordinates.target === undefined) return {};
  const integration = state.currentIntegration;
  const expected = state.terminal?.kind === "claimed" ? integration?.snapshot : integration?.predecessor;
  return {
    target: targetName(state.coordinates.target),
    ...(observed?.head == null ? {} : { targetHead: observed.head }),
    ...(expected === undefined ? {} : { expectedTargetHead: expected }),
  };
}

/** Read current reverse prerequisite edges from active journals, without physical observations. */
export async function readDirectActiveDependents(
  observation: GitReadObservation,
  id: ContractId,
): Promise<Readonly<{ ids: readonly ContractId[]; skipped: number }>> {
  const { journals, skipped } = await observeReadableContractJournals(observation, "active");
  const ids: ContractId[] = [];
  for (const [dependent, { state }] of journals) {
    if (state?.terms.after.includes(id)) ids.push(dependent);
  }
  return { ids, skipped };
}

/** Observe one Contract and its target from one fresh ref epoch. */
export async function readContractObservation(
  observation: GitReadObservation,
  id: ContractId,
): Promise<ContractObservation> {
  const { decision } = await observeContractView(observation, [id], { after: true });
  const state = contractState(decision, id);
  if (state === null) return { kind: "missing", id };
  const repository = observation.repository;
  const register = await readPlaceRegister(repository);
  const workspace = appointedWorkspace(repository, register, state);
  const rawTargetObservation = await deliveryTargetObserver(observation)(state);
  const after = unmetPrerequisites(state.terms.after, decision);
  const document = documentFor(state);
  const indexes = verificationPositions(document?.verification);
  const facts = await managedWorkspaceFacts(repository, state, workspace, rawTargetObservation);
  const reports = gateReports(state).reports;
  const gates = reports.map(compactGate);
  const gateDetails = reports.flatMap(({ gate, requirements }) =>
    requirements.map((requirement) => {
      const index = gate === "verified" ? indexes.get(requirement.requirement) : undefined;
      return { gate, ...requirement, ...(index === undefined ? {} : { index }) };
    }),
  );
  const title = titleFor(document);
  const integration = state.currentIntegration;
  const row: ContractDetail = {
    kind: "contract",
    id: state.id,
    ...(title === undefined ? {} : { title }),
    phase: phaseFor(state),
    ...facts,
    ...targetSnapshotFacts(state, rawTargetObservation),
    ...(state.delivery === null
      ? {}
      : {
          delivered: state.delivery.data.tenderSnapshot,
          integration: (integration ?? state.delivery.data.integration).snapshot,
        }),
    ...(gates.length === 0 ? {} : { gates }),
    ...(gateDetails.length === 0 ? {} : { gateDetails }),
    ...(after.length === 0 ? {} : { blockedBy: after }),
    ...(state.terminal?.kind === "abandoned" && state.terminal.data.note !== undefined
      ? { abandonNote: state.terminal.data.note }
      : {}),
  };
  return await selectedDetailWithIssue(repository, state, row, rawTargetObservation);
}

type SelectedContractState = Readonly<{
  state: ContractState;
  lastJournalAt: string;
}>;

function compareRecentContracts(left: SelectedContractState, right: SelectedContractState): number {
  return (
    right.lastJournalAt.localeCompare(left.lastJournalAt) ||
    Buffer.compare(Buffer.from(left.state.id), Buffer.from(right.state.id))
  );
}

function selectedContractStates(
  contracts: ReadonlyMap<ContractId, Readonly<{ state: ContractState | null; entries: readonly JournalEntry[] }>>,
): SelectedContractState[] {
  return [...contracts.values()].flatMap((record) =>
    record.state === null
      ? []
      : [
          {
            state: record.state,
            lastJournalAt: lastJournalAtFor(record.entries),
          },
        ],
  );
}

/**
 * Observe selected lifecycle classes under one recent-journal order and bound,
 * from one immutable journal observation. No row observes physical state.
 */
export async function readContractCatalogue(
  observation: GitReadObservation,
  limit?: number,
  selection: LifecycleSelection = "active",
  ids?: ReadonlySet<ContractId>,
): Promise<ContractCatalogue> {
  const journalSelection = selection === "all" ? undefined : selection === "active" ? "active" : "terminal";
  const { journals: contracts, skipped } = await observeReadableContractJournals(observation, journalSelection, ids);
  const matching = selectedContractStates(contracts)
    .filter(
      ({ state }) =>
        (selection === "all" || contractLifecycle(phaseFor(state)) === selection) &&
        (ids === undefined || ids.has(state.id)),
    )
    .sort(compareRecentContracts);
  const selected = limit === undefined ? { rows: matching, hasMore: false } : projectBoundedList(matching, limit);
  const rows = selected.rows.map(({ state }) => summaryFor(state, documentFor(state)));
  return {
    kind: "contract-catalogue",
    ...(rows.length === 0 ? {} : { rows }),
    ...(selected.hasMore ? { more: true as const } : {}),
    ...(skipped === 0 ? {} : { skipped }),
  };
}

type BoardGate = Readonly<{
  gate: GateReport["gate"];
  requirementCount: number;
  unmet?: readonly CompactUnmetRequirement[];
}>;

type BoardPrerequisite = Readonly<{ contractId: ContractId; state: ContractAfterEdge["state"] | "unknown" }>;
export type ContractBoardRow = ContractSummary &
  Readonly<{
    deliveredAt?: string;
    lastActivityAt?: string;
    diffStat?: ContractDiffStat;
    gates?: readonly BoardGate[];
    prerequisites?: readonly BoardPrerequisite[];
  }>;

function latestTimestamp(first: string, second: string | undefined): string {
  if (second === undefined) return first;
  const firstMs = Date.parse(first);
  const secondMs = Date.parse(second);
  return Number.isFinite(secondMs) && (!Number.isFinite(firstMs) || secondMs > firstMs) ? second : first;
}

async function mapBounded<Item, Value>(
  items: readonly Item[],
  concurrency: number,
  run: (item: Item) => Promise<Value>,
): Promise<Value[]> {
  const results = new Array<Value>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (next < items.length) {
        const index = next;
        next += 1;
        results[index] = await run(items[index]!);
      }
    }),
  );
  return results;
}

function boardGates(state: ContractState, document: ReturnType<typeof documentFor>): readonly BoardGate[] {
  const positions = verificationPositions(document?.verification);
  return gateReports(state).reports.map((report): BoardGate => {
    const unmet = compactUnmetRequirements(report, positions);
    return {
      gate: report.gate,
      requirementCount: report.requirements.length,
      ...(unmet.length === 0 ? {} : { unmet }),
    };
  });
}

/** Complete readable active membership and compact evidence from one journal observation. */
export async function readContractBoard(observation: GitReadObservation) {
  const [{ journals, endpoints, skipped, prerequisiteFailure }, register] = await Promise.all([
    observeReadableActiveContracts(observation),
    readPlaceRegister(observation.repository).catch(() => new Map() as PlaceRegister),
  ]);
  const unresolved = new Map(
    unmetPrerequisites([...endpoints.keys()], endpoints).map((edge) => [edge.contractId, edge]),
  );
  const ordered = selectedContractStates(journals).sort(compareRecentContracts);
  const rows = await mapBounded(ordered, 6, async ({ state, lastJournalAt }): Promise<ContractBoardRow> => {
    const document = documentFor(state);
    const gates = boardGates(state, document);
    const prerequisites = state.terms.after.flatMap((contractId): readonly BoardPrerequisite[] => {
      if (!endpoints.has(contractId)) return [{ contractId, state: "unknown" }];
      const edge = unresolved.get(contractId);
      return edge === undefined ? [] : [edge];
    });
    const appointed = appointedWorkspace(observation.repository, register, state);
    const targetRef = typeof state.coordinates.target === "string" ? state.coordinates.target : undefined;
    const workspace = await observeBoardWorkspace(observation.repository, {
      ...(appointed === undefined ? {} : { workspace: appointed.workspace }),
      start: state.coordinates.start,
      ...(targetRef === undefined ? {} : { targetRef }),
      ...(state.delivery === null ? {} : { delivered: state.delivery.data.tenderSnapshot }),
    });
    return {
      ...summaryFor(state, document),
      ...(state.delivery === null ? {} : { deliveredAt: state.delivery.at }),
      lastActivityAt: latestTimestamp(lastJournalAt, workspace.activityAt),
      ...(workspace.diffStat === undefined ? {} : { diffStat: workspace.diffStat }),
      ...(gates.length === 0 ? {} : { gates }),
      ...(prerequisites.length === 0 ? {} : { prerequisites }),
    };
  });
  return { rows, skipped, prerequisiteFailure };
}

/**
 * Observe only a Contract's phase from one immutable git observation, without
 * workspace or target reads.
 */
export async function readContractPhase(
  observation: GitReadObservation,
  id: ContractId,
): Promise<ContractPhase | null> {
  const { state } = contractJournal(await observeContractJournals(observation, [id]), id);
  return state === null ? null : phaseFor(state);
}

/** The exact selected read carries its physical issue; only that physical read can turn unavailable. */
async function selectedDetailWithIssue(
  repository: GitRepository,
  state: ContractState,
  row: ContractDetail,
  targetObservation: RawTargetObservation,
): Promise<ContractDetail> {
  const delivery = state.delivery;
  if (delivery === null) return row;
  const integration = state.currentIntegration ?? delivery.data.integration;
  try {
    const issue = await observeCurrentPhysicalIssue(
      repository,
      {
        phase: row.phase,
        target: state.coordinates.target,
        integration: row.integration,
        observedHead: targetObservation?.head ?? null,
      },
      integration.predecessor,
    );
    return issue === undefined ? row : { ...row, warnings: [...(row.warnings ?? []), issue] };
  } catch (error) {
    return {
      ...row,
      warnings: [
        ...(row.warnings ?? []),
        `checkout unavailable: ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  }
}

/** Observe one Contract and its target from one fresh ref epoch. */
export async function readContractObservationAt(
  repository: GitRepository,
  channel: GitDecodeChannel,
  id: ContractId,
): Promise<ContractObservation> {
  return withContractReadObservationAt(
    repository,
    channel,
    id,
    async (observation) => await readContractObservation(observation, id),
  );
}
