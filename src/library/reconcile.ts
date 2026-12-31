/** @architectureCompositionRoot */
import { projectContractWorktree } from "../contract-worktree.js";
import type { ContractId, ContractState } from "../core/facts/types.js";
import type { WorktreeHooks } from "../git/hooks.js";
import { observeContractJournals } from "../git/observe.js";
import { withGitDecodeChannel, withGitReadObservation, type GitDecodeChannel } from "../git/read-observation.js";
import { cleanupTerminalContract, withContractEffectLock, type ReconcileResult } from "../git/reconcile.js";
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
  invocationDiagnostics,
  recoverySnapshots,
  type Diagnostics,
  type InvocationEffect,
  type MovementEffect,
  type RecoverySnapshot,
  withOutcomeReceipt,
  project,
} from "./outcome.js";
export { reconcileLagScope, reconcileLagIsFailure } from "./outcome.js";
export type { ReconcileLagScope } from "./outcome.js";

export type RepoContractReconcileReport = Readonly<{
  contractId: ContractId;
  effects?: readonly MovementEffect[];
  recoverySnapshots?: readonly RecoverySnapshot[];
}> &
  Diagnostics;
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
  const recordFileLag = (path: string, error: unknown): void => {
    if (!isOperationalFailure(error) || (scope.signal?.aborted && error === scope.signal.reason)) throw error;
    accumulator.recordReconciliation(contractId, {
      lag: [{ kind: "contract-file-failed", path, diagnostic: diagnostic(error) }],
    });
  };
  const physical = {
    repository: scope,
    channel,
    contractId,
    hooks: input.hooks,
    retryHooks: input.retryHooks,
    followTarget: !accumulator.placed(contractId),
    attestedSnapshots: (state: ContractState) =>
      state.attestations.flatMap(({ data }) => attestedVerificationSnapshots(data)),
    onPhysical: (report: ReconcileResult) => accumulator.recordPhysical(contractId, report),
  };
  const repair = await withContractEffectLock(
    scope,
    contractId,
    async (repairEffects) => {
      const before = await stateOperation(input);
      if (before === null) return null;
      try {
        if (before.terminal === null && !(await readPlaceRegister(scope)).has(contractId)) {
          await appointManagedWorktrees(scope, [contractId]);
        }
      } catch (error) {
        recordFileLag(placeRegisterPath(scope), error);
        return;
      }
      const { state, workspace, handoffSafe } = await repairEffects(physical, before);
      if (state === undefined) return;
      scope.signal?.throwIfAborted();
      if (workspace === undefined) return { state, handoffSafe };
      const path = worktreePath(scope, workspace.get(contractId)!);
      try {
        accumulator.recordReconciliation(contractId, await projectContractWorktree(scope, state, workspace));
      } catch (error) {
        recordFileLag(path, error);
      }
      return { state, handoffSafe, worktreePath: path };
    },
    physical.onPhysical,
  );
  if (repair === null) return null;
  if (repair === undefined) return {};
  scope.signal?.throwIfAborted();
  const witnessed = repair.worktreePath === undefined ? {} : { worktreePath: repair.worktreePath };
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
  // The first terminal cleanup may remove the invocation's own worktree.
  const primary = scope.effectiveCwd === scope.primaryWorktree ? scope : { ...scope, effectiveCwd: scope.primaryWorktree };
  const reconcile = async (channel: GitDecodeChannel): Promise<string | undefined> => {
    let witnessedPath: string | undefined;
    const options = { scope: primary, channel, hooks, retryHooks: false, accumulator };
    for (const contract of [...new Set([contractId, ...accumulator.snapshot().affected])]) {
      try {
        primary.signal?.throwIfAborted();
        accumulator.observe({ kind: "stage", contractId: contract, stage: "reconciliation", state: "started" });
        try {
          const reconciliation = await reconcileContractWork({ ...options, contractId: contract });
          if (contract === contractId) witnessedPath = reconciliation?.worktreePath;
        } finally {
          accumulator.observe({ kind: "stage", contractId: contract, stage: "reconciliation", state: "finished" });
        }
      } catch (error) {
        if (!isOperationalStop(error, primary.signal)) throw error;
        accumulator.recordStop(executionStop(contract, error, primary.signal));
      }
    }
    return witnessedPath;
  };
  return primary === scope ? await reconcile(channel) : await withGitDecodeChannel(primary, reconcile);
}

function compactReconcile(contractId: ContractId, records: readonly InvocationEffect[]): RepoContractReconcileReport {
  const movements = records.flatMap((record) => (record.kind === "movement" ? [record.effect] : []));
  return {
    contractId,
    ...(movements.length === 0 ? {} : { effects: movements }),
    ...recoverySnapshots(records, contractId),
    ...invocationDiagnostics(records, contractId),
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
    .filter(
      (row) =>
        row.effects !== undefined ||
        row.warnings !== undefined ||
        row.errors !== undefined ||
        row.recoverySnapshots !== undefined,
    );
}

export function reconcileException(error: unknown, accumulator: InvocationAccumulator, contractId?: ContractId): never {
  if (contractId === undefined) {
    const contracts = observedReconcileContracts(accumulator);
    throw withOutcomeReceipt(error, { kind: "world", ...(contracts.length === 0 ? {} : { contracts }) });
  }
  const result = project(accumulator.snapshot(), { kind: "failed", contract: contractId, error });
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
