/** @architectureCompositionRoot */
import { projectContractWorktree } from "../contract-worktree.js";
import type { ContractId, ContractState } from "../core/facts/types.js";
import type { WorktreeHooks } from "../git/hooks.js";
import { observeContractJournals } from "../git/observe.js";
import { withGitReadObservation, type GitDecodeChannel } from "../git/read-observation.js";
import { cleanupTerminalContract, repairContractEffects, type ReconcileResult } from "../git/reconcile.js";
import { worktreePath } from "../git/workspace.js";
import { stateOperation, type RepositoryScope } from "../protocol/operations.js";
import { isOperationalFailure, isOperationalStop, executionStop } from "../protocol/progress.js";
import { settle } from "../settlement/settle.js";
import { attestedVerificationSnapshots } from "../verification/declaration.js";
import {
  appointManagedWorktrees,
  placeRegisterPath,
  readPlaceRegister,
  releaseManagedWorktrees,
} from "../workspace-place.js";
import type { InvocationAccumulator } from "./invocation.js";
import {
  invocationIssues,
  type InvocationEffect,
  type InvocationIssue,
  type MovementEffect,
  withOutcomeReceipt,
  project,
} from "./outcome.js";
export { reconcileLagScope, reconcileLagIsFailure } from "./outcome.js";
export type { ReconcileLagScope } from "./outcome.js";

export type MeaningfulEffect = Exclude<MovementEffect, { kind: "worktree-followed" }>;
type ReconcilePublicIssue = Exclude<
  InvocationIssue,
  { kind: "execution-stopped" } | { kind: "worktree-follow-retained" }
>;
export type RepoContractReconcileReport = Readonly<{
  contractId: ContractId;
  effects?: readonly MeaningfulEffect[];
  issues?: readonly ReconcilePublicIssue[];
}>;
export type ReconcileCompletion =
  | (RepoContractReconcileReport & Readonly<{ kind: "contract" }>)
  | Readonly<{ kind: "missing"; contractId: ContractId }>;
export type RepoReconcileReport =
  | Readonly<{ kind: "world"; contracts?: readonly RepoContractReconcileReport[] }>
  | Readonly<{ kind: "world-observation-failed"; diagnostic: string }>;

type ReconcileOptions = Readonly<{
  scope: RepositoryScope;
  channel: GitDecodeChannel;
  hooks: WorktreeHooks;
  retryHooks: boolean;
  accumulator: InvocationAccumulator;
}>;

function diagnostic(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).trim();
}

async function reconcileContractWork(
  input: ReconcileOptions & { contractId: ContractId },
): Promise<Readonly<{ worktreePath?: string }> | null> {
  const { accumulator, channel, contractId, scope } = input;
  scope.signal?.throwIfAborted();
  let state: ContractState | null;
  try {
    state = await stateOperation(input);
  } catch (error) {
    if (!isOperationalFailure(error)) throw error;
    accumulator.recordReconciliation(contractId, {
      lag: [{ kind: "reconcile-failed", diagnostic: diagnostic(error) }],
    });
    return {};
  }
  if (state === null) return null;

  const recordFileLag = (path: string, error: unknown): void => {
    if (!isOperationalFailure(error) || (scope.signal?.aborted && error === scope.signal.reason)) throw error;
    accumulator.recordReconciliation(contractId, {
      lag: [{ kind: "contract-file-failed", path, diagnostic: diagnostic(error) }],
    });
  };
  try {
    if (state.terminal === null && !(await readPlaceRegister(scope)).has(contractId)) {
      await appointManagedWorktrees(scope, [contractId]);
    }
  } catch (error) {
    recordFileLag(placeRegisterPath(scope), error);
    return {};
  }

  const physical = {
    repository: scope,
    channel,
    contractId,
    hooks: input.hooks,
    retryHooks: input.retryHooks,
    attestedSnapshots: (state: ContractState) =>
      state.attestations.flatMap(({ data }) => attestedVerificationSnapshots(data)),
    onPhysical: (report: ReconcileResult) => accumulator.recordPhysical(contractId, report),
  };
  const repair = await repairContractEffects(physical);
  if (repair.state === undefined) return {};
  scope.signal?.throwIfAborted();
  if (repair.workspace !== undefined) {
    try {
      accumulator.recordReconciliation(
        contractId,
        await projectContractWorktree(scope, repair.state, repair.workspace),
      );
    } catch (error) {
      recordFileLag(worktreePath(scope, repair.workspace.get(contractId)!), error);
    }
  }
  scope.signal?.throwIfAborted();
  const witnessed =
    repair.workspace === undefined ? {} : { worktreePath: worktreePath(scope, repair.workspace.get(contractId)!) };
  await settle({
    repository: scope,
    channel,
    state: repair.state,
    progress: accumulator,
  });
  if (repair.state.terminal === null) return witnessed;

  const cleanup = await cleanupTerminalContract({
    ...physical,
    expectedHead: repair.state.head,
    handoffSafe: repair.handoffSafe,
  });
  if (cleanup.appointedPathAbsent) {
    try {
      await releaseManagedWorktrees(scope, [contractId]);
    } catch (error) {
      recordFileLag(placeRegisterPath(scope), error);
    }
  }
  return witnessed;
}

/** Post-admission reconciliation observes each affected Contract afresh. */
export async function reconcileAffectedContracts(
  accumulator: InvocationAccumulator,
  contractId: ContractId,
  scope: RepositoryScope,
  channel: GitDecodeChannel,
  hooks: WorktreeHooks,
): Promise<string | undefined> {
  let witnessedPath: string | undefined;
  const options = { scope, channel, hooks, retryHooks: false, accumulator };
  for (const contract of [...new Set([contractId, ...accumulator.snapshot().affected])]) {
    try {
      scope.signal?.throwIfAborted();
      accumulator.observe({ kind: "stage", contractId: contract, stage: "reconciliation", state: "started" });
      try {
        const reconciliation = await reconcileContractWork({ ...options, contractId: contract });
        if (contract === contractId) witnessedPath = reconciliation?.worktreePath;
      } finally {
        accumulator.observe({ kind: "stage", contractId: contract, stage: "reconciliation", state: "finished" });
      }
    } catch (error) {
      if (!isOperationalStop(error, scope.signal)) throw error;
      accumulator.recordStop(executionStop(contract, error, scope.signal));
    }
  }
  return witnessedPath;
}

function compactReconcile(contractId: ContractId, records: readonly InvocationEffect[]): RepoContractReconcileReport {
  const issues = invocationIssues(records, contractId).map((issue) => {
    if (issue.kind === "worktree-follow-retained" || issue.kind === "execution-stopped")
      throw new Error(`unreachable explicit reconcile issue: ${issue.kind}`);
    return issue;
  });
  const movements = records.flatMap((record): MeaningfulEffect[] => {
    if (record.kind !== "movement") return [];
    if (record.effect.kind === "worktree-followed") throw new Error("explicit reconcile cannot follow a dependent");
    return [record.effect];
  });
  return {
    contractId,
    ...(movements.length === 0 ? {} : { effects: movements }),
    ...(issues.length === 0 ? {} : { issues }),
  };
}

function observedReconcileContracts(accumulator: InvocationAccumulator): readonly RepoContractReconcileReport[] {
  const grouped = new Map<ContractId, InvocationEffect[]>();
  for (const record of accumulator.snapshot().effects) {
    const own = grouped.get(record.contract);
    if (own === undefined) grouped.set(record.contract, [record]);
    else own.push(record);
  }
  return [...grouped]
    .map(([id, records]) => compactReconcile(id, records))
    .filter((row) => row.effects !== undefined || row.issues !== undefined);
}

export function reconcileException(error: unknown, accumulator: InvocationAccumulator, contractId?: ContractId): never {
  if (contractId === undefined) {
    const contracts = observedReconcileContracts(accumulator);
    throw withOutcomeReceipt(error, { kind: "world", ...(contracts.length === 0 ? {} : { contracts }) });
  }
  const result = project("abandon", accumulator.snapshot(), { kind: "failed", contract: contractId, error });
  if (result.kind === "failed") throw result.error;
  throw new Error("failed reconciliation produced a normal result");
}

export async function completeReconcile(
  input: ReconcileOptions & { contractId: ContractId },
): Promise<ReconcileCompletion> {
  if ((await reconcileContractWork(input)) === null) return { kind: "missing", contractId: input.contractId };
  return { kind: "contract", ...compactReconcile(input.contractId, input.accumulator.snapshot().effects) };
}

export async function completeRepoReconcile(input: ReconcileOptions): Promise<RepoReconcileReport> {
  let ids: readonly ContractId[];
  try {
    const journals = await withGitReadObservation(input.scope, input.channel, observeContractJournals);
    ids = [...journals.keys()];
  } catch (error) {
    if (!isOperationalFailure(error)) throw error;
    return { kind: "world-observation-failed", diagnostic: diagnostic(error) };
  }
  for (const contractId of ids) await reconcileContractWork({ ...input, contractId });
  const contracts = observedReconcileContracts(input.accumulator);
  return { kind: "world", ...(contracts.length === 0 ? {} : { contracts }) };
}
