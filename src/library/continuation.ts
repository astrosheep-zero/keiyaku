import { contractState } from "../core/facts/observation.js";
import type { ContractId, ContractState } from "../core/facts/types.js";
import { debtPrioritySchema, type DebtPriority } from "../debt/document.js";
import { debtIdSchema, type DebtId } from "../debt/identity.js";
import { observeActiveContractWorld, observeContractAt } from "../git/observe.js";
import { withGitReadObservation, type GitDecodeChannel } from "../git/read-observation.js";
import {
  completeCandidate,
  unmetPrerequisitesSchema,
  type PlacementStop,
  type PlacementStopEvidence,
  type PlacementReceipt,
} from "../protocol/completion.js";
import { executionIssue, isOperationalStop, type ProtocolProgress } from "../protocol/progress.js";
import type { RepositoryScope } from "../protocol/operations.js";
import { contractIdSchema } from "../protocol/operations.js";
import { unmetRequirementsSchema } from "../protocol/result-leaves.js";
import { z } from "zod";

const dependent = { contractId: contractIdSchema, diagnostic: z.string().exactOptional() };
const normalStop = z.union([
  z.strictObject({ ...dependent, reason: z.literal("gates-unsatisfied"), unmet: unmetRequirementsSchema }).readonly(),
  z
    .strictObject({ ...dependent, reason: z.literal("prerequisites-unsatisfied"), blockedBy: unmetPrerequisitesSchema })
    .readonly(),
  z
    .strictObject({
      ...dependent,
      reason: z.enum([
        "contract-missing",
        "delivery-missing",
        "integration-conflict",
        "integration-unsupported",
        "not-based-on-target",
        "physical-lag",
        "target-content-identical",
        "target-contract-missing",
        "target-contract-terminal",
        "target-missing",
        "target-moved",
        "target-workspace-unavailable",
        "terminal",
        "unrelated-histories",
      ]),
    })
    .readonly(),
]);
const dependentIds = z.array(contractIdSchema).min(1).readonly().exactOptional();
const unlockedDebtSchema = z
  .strictObject({ id: debtIdSchema, priority: debtPrioritySchema, title: z.string() })
  .readonly();
export const continuationNormalReportSchema = z
  .strictObject({
    claimed: dependentIds,
    stopped: z.array(normalStop).min(1).readonly().exactOptional(),
    undelivered: dependentIds,
    unlockedDebts: z.array(unlockedDebtSchema).min(1).readonly().exactOptional(),
  })
  .readonly();
type DependentStop = Readonly<{ contractId: ContractId }> & PlacementStopEvidence;
export type UnlockedDebt = Readonly<{ id: DebtId; priority: DebtPriority; title: string }>;
export type ContinuationReport = Readonly<{
  claimed?: readonly ContractId[];
  stopped?: readonly DependentStop[];
  undelivered?: readonly ContractId[];
  unlockedDebts?: readonly UnlockedDebt[];
}>;
export function compactContinuationStop(contractId: ContractId, stop: PlacementStop): DependentStop {
  const base = { contractId, ...(stop.diagnostic === undefined ? {} : { diagnostic: stop.diagnostic }) };
  if (stop.reason === "gates-unsatisfied") return { ...base, reason: stop.reason, unmet: stop.unmet };
  if (stop.reason === "prerequisites-unsatisfied") return { ...base, reason: stop.reason, blockedBy: stop.blockedBy };
  return { ...base, reason: stop.reason };
}

function reverseDependents(world: Awaited<ReturnType<typeof observeActiveContractWorld>>) {
  const index = new Map<ContractId, ContractState[]>();
  for (const { state } of world.journals.values()) {
    if (state === null || state.terminal !== null) continue;
    for (const prerequisite of state.terms.after) {
      const dependents = index.get(prerequisite) ?? [];
      dependents.push(state);
      index.set(prerequisite, dependents);
    }
  }
  for (const dependents of index.values()) dependents.sort((a, b) => a.id.localeCompare(b.id));
  return index;
}

type ContinuationInput = Readonly<{
  scope: RepositoryScope;
  channel: GitDecodeChannel;
  primary: ContractId;
  progress: ProtocolProgress;
  signal?: AbortSignal;
}>;

async function attemptDependent(input: ContinuationInput, id: ContractId): Promise<PlacementReceipt> {
  let placement: PlacementStop;
  try {
    input.signal?.throwIfAborted();
    const observed = await observeContractAt(input.scope, input.channel, id);
    if (observed.state !== null) {
      const completed = await completeCandidate({
        repository: input.scope,
        channel: input.channel,
        checkpoint: { state: observed.state, journal: observed.entries },
        progress: input.progress,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      });
      return completed.placement;
    }
    placement = { placed: false, reason: "contract-missing" };
  } catch (error) {
    if (!isOperationalStop(error, input.signal)) throw error;
    const stop = executionIssue(error, input.signal);
    placement = { placed: false, reason: stop.kind, diagnostic: `${stop.reason}: ${stop.diagnostic}` };
  }
  input.progress.recordCandidate(id, placement);
  return placement;
}

/** One bounded invocation-local walk. Discovery is scheduling input, never placement authority. */
export async function continueDeliveredDependents(input: ContinuationInput): Promise<ContinuationReport> {
  const { primary } = input;
  const claimed: ContractId[] = [];
  const stopped: DependentStop[] = [];
  const undelivered: ContractId[] = [];
  try {
    input.signal?.throwIfAborted();
    const world = await withGitReadObservation(input.scope, input.channel, observeActiveContractWorld);
    const dependents = reverseDependents(world);
    const visited = new Set<ContractId>();
    // Set iteration visits new claims in insertion order, including those added during the walk.
    const newlyClaimed = new Set<ContractId>([primary]);
    for (const parent of newlyClaimed) {
      input.signal?.throwIfAborted();
      for (const candidate of dependents.get(parent) ?? []) {
        const id = candidate.id;
        if (
          visited.has(id) ||
          !candidate.terms.after.every(
            (dependency) =>
              newlyClaimed.has(dependency) || contractState(world.decision, dependency)?.terminal?.kind === "claimed",
          )
        )
          continue;
        input.signal?.throwIfAborted();
        visited.add(id);
        if (candidate.delivery === null) {
          undelivered.push(id);
          continue;
        }
        const placement = await attemptDependent(input, id);
        if (placement.placed) {
          claimed.push(id);
          newlyClaimed.add(id);
        } else stopped.push(compactContinuationStop(id, placement));
      }
    }
  } catch (error) {
    if (!isOperationalStop(error, input.signal)) throw error;
    input.progress.recordStop({ contractId: primary, ...executionIssue(error, input.signal) });
  }
  return {
    ...(claimed.length === 0 ? {} : { claimed }),
    ...(stopped.length === 0 ? {} : { stopped }),
    ...(undelivered.length === 0 ? {} : { undelivered }),
  };
}
