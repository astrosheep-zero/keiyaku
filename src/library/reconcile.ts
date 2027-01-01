import { projectContractWorktree } from "../contract-worktree.js";
import type { ContractId, ContractState } from "../core/facts/types.js";
import type { WorktreeHooks } from "../git/hooks.js";
import { observeContractJournals } from "../git/observe.js";
import { withGitDecodeChannel, withGitReadObservation, type GitDecodeChannel } from "../git/read-observation.js";
import {
  cleanupTerminalContract,
  reconcileOrphanWorktrees,
  withContractEffectLock,
  type OrphanWorktreeObservations,
  type ReconcileResult,
} from "../git/reconcile.js";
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
import { InvocationAccumulator, type AddressedInvocation, type ContractInvocation } from "./invocation.js";
import {
  invocationDiagnostics,
  recoverySnapshots,
  type Diagnostics,
  type InvocationEffect,
  type MovementEffect,
  type RecoverySnapshot,
  withOutcomeReceipt,
  finishInvocation,
} from "./outcome.js";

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
  | Readonly<{
      kind: "world";
      contracts?: readonly RepoContractReconcileReport[];
      orphanWorktreesRemoved?: readonly string[];
      warnings?: readonly string[];
    }>
  | Readonly<{ kind: "world-observation-failed"; diagnostic: string }>;

type ReconcileOptions = ContractInvocation & Readonly<{ hooks: WorktreeHooks; retryHooks: boolean }>;

function diagnostic(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).trim();
}

async function reconcileContractWork(
  input: ReconcileOptions & { contractId: ContractId },
): Promise<Readonly<{ worktreePath?: string }> | null> {
  const { progress: accumulator, channel, contractId, scope } = input;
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
  { progress, contractId, scope, channel }: AddressedInvocation,
  hooks: WorktreeHooks,
): Promise<string | undefined> {
  // The first terminal cleanup may remove the invocation's own worktree.
  const primary =
    scope.effectiveCwd === scope.primaryWorktree ? scope : { ...scope, effectiveCwd: scope.primaryWorktree };
  const reconcile = async (channel: GitDecodeChannel): Promise<string | undefined> => {
    let witnessedPath: string | undefined;
    const options = { scope: primary, channel, hooks, retryHooks: false, progress };
    for (const contract of [...new Set([contractId, ...progress.snapshot().affected])]) {
      try {
        primary.signal?.throwIfAborted();
        progress.observe({ kind: "stage", contractId: contract, stage: "reconciliation", state: "started" });
        try {
          const reconciliation = await reconcileContractWork({ ...options, contractId: contract });
          if (contract === contractId) witnessedPath = reconciliation?.worktreePath;
        } finally {
          progress.observe({ kind: "stage", contractId: contract, stage: "reconciliation", state: "finished" });
        }
      } catch (error) {
        if (!isOperationalStop(error, primary.signal)) throw error;
        progress.recordStop(executionStop(contract, error, primary.signal));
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

function observedReconcileContracts(accumulator: InvocationAccumulator) {
  const grouped = new Map<ContractId, InvocationEffect[]>();
  for (const record of accumulator.snapshot().effects) {
    const own = grouped.get(record.contract);
    if (own === undefined) grouped.set(record.contract, [record]);
    else own.push(record);
  }
  return new Map([...grouped].map(([id, records]) => [id, compactReconcile(id, records)]));
}

function worldReport(
  progress: InvocationAccumulator,
  { removed, warnings }: OrphanWorktreeObservations = { removed: [], warnings: [] },
): Extract<RepoReconcileReport, { kind: "world" }> {
  const contracts = [...observedReconcileContracts(progress).values()];
  return {
    kind: "world",
    ...(contracts.length === 0 ? {} : { contracts }),
    ...(removed.length === 0 ? {} : { orphanWorktreesRemoved: removed }),
    ...(warnings.length === 0 ? {} : { warnings }),
  };
}

export function reconcileLocal(
  scope: RepositoryScope,
  hooks: WorktreeHooks,
  retryHooks: boolean,
  contractId: ContractId,
): Promise<ReconcileCompletion>;
export function reconcileLocal(
  scope: RepositoryScope,
  hooks: WorktreeHooks,
  retryHooks: boolean,
): Promise<RepoReconcileReport>;
export function reconcileLocal(
  scope: RepositoryScope,
  hooks: WorktreeHooks,
  retryHooks: boolean,
  contractId?: ContractId,
): Promise<ReconcileCompletion | RepoReconcileReport>;
export async function reconcileLocal(
  scope: RepositoryScope,
  hooks: WorktreeHooks,
  retryHooks: boolean,
  contractId?: ContractId,
): Promise<ReconcileCompletion | RepoReconcileReport> {
  // Reconciliation can retire the worktree that supplied the Repo coordinate.
  const primary = { ...scope, effectiveCwd: scope.primaryWorktree };
  const progress = new InvocationAccumulator();
  const orphans: OrphanWorktreeObservations = { removed: [], warnings: [] };
  try {
    return await withGitDecodeChannel<ReconcileCompletion | RepoReconcileReport>(primary, async (channel) => {
      const options = { scope: primary, hooks, retryHooks, progress, channel };
      if (contractId === undefined) return await completeRepoReconcile(options, orphans);
      if ((await reconcileContractWork({ ...options, contractId })) === null) return { kind: "missing", contractId };
      return { kind: "contract", ...(observedReconcileContracts(progress).get(contractId) ?? { contractId }) };
    });
  } catch (error) {
    return reconcileException(error, progress, contractId, orphans);
  }
}

export function reconcileException(
  error: unknown,
  progress: InvocationAccumulator,
  contractId?: ContractId,
  orphans?: OrphanWorktreeObservations,
): never {
  if (contractId === undefined) throw withOutcomeReceipt(error, worldReport(progress, orphans));
  return finishInvocation<never>(progress.snapshot(), { contract: contractId, error });
}

async function completeRepoReconcile(
  input: ReconcileOptions,
  orphans: OrphanWorktreeObservations,
): Promise<RepoReconcileReport> {
  let ids: readonly ContractId[];
  try {
    const journals = await withGitReadObservation(input.scope, input.channel, observeContractJournals);
    ids = [...journals.keys()];
  } catch (error) {
    if (!isOperationalFailure(error)) throw error;
    return { kind: "world-observation-failed", diagnostic: diagnostic(error) };
  }
  for (const contractId of ids) await reconcileContractWork({ ...input, contractId });
  try {
    await reconcileOrphanWorktrees(input.scope, orphans);
  } catch (error) {
    const { signal } = input.scope;
    if (!isOperationalFailure(error) || (signal?.aborted && error === signal.reason)) throw error;
    orphans.warnings.push(`orphan worktree scan failed: ${diagnostic(error)}`);
  }
  return worldReport(input.progress, orphans);
}
