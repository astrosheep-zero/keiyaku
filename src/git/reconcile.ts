import { isKeiyakuError } from "../errors.js";
import { lstat, mkdir, readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  acquireSqliteTransactionLock,
  SqliteTransactionLockError,
  type HeldSqliteTransactionLock,
} from "../coordination/sqlite-transaction-lock.js";
import {
  targetName,
  type ContractHead,
  type ContractId,
  type ContractState,
  type SnapshotId,
} from "../core/facts/types.js";
import { readPlaceRegister, withPlaceAuthorityFence, type PlaceRegister } from "../workspace-place.js";
import { runCreateHooks, type WorktreeHookLag, type WorktreeHooks } from "./hooks.js";
import { contractLocator, contractPhysicalName, gitObjectIdForSnapshot } from "./identity.js";
import { observeContractAt } from "./observe.js";
import { GitPrivateStateSeatContentionError, withPrivateStatePublicationSeat } from "./private-state-seat.js";
import { executeGit, GitPlumbingError, type GitRepository } from "./process.js";
import type { GitDecodeChannel } from "./read-observation.js";
import {
  CANDIDATE_PIN_REF_NAMESPACE,
  DELIVERY_REF_NAMESPACE,
  associateVerificationSnapshot,
  pathExists,
  registeredWorktreePaths,
  verificationSnapshotRef,
} from "./repository.js";
import { removeCollectableScratchWorktrees } from "./scratch.js";
import {
  acquireTargetPlacementFence,
  recoverTargetPlacement,
  type TargetCheckoutLag,
  type TargetWorkspaceLag,
} from "./target-placement.js";
import {
  canonicalWorktreeDirectory,
  managedWorktreeDirectoryKind,
  removeEmptyWorktreeDirectory,
  removeSealedTerminalWorktree,
  releaseTerminalCustody,
  repairDetachedTerminalCustody,
  updateRef,
} from "./terminal-reconcile.js";
import type { UnsealedBytes } from "./terminal-seal.js";
import { retireConflictHandoff, worktreePath } from "./workspace.js";

class WorktreeCustodyError extends Error {
  constructor(
    message: string,
    readonly retryable = false,
  ) {
    super(message);
  }
}

export type Effect =
  | Readonly<{ kind: "worktree"; path: string; action: "created" | "removed" | "unchanged" }>
  | Readonly<{ kind: "worktree-hooks"; phase: "create"; path: string; hooks: readonly string[] }>
  | Readonly<{ kind: "recovery-snapshot"; snapshot: SnapshotId }>
  | Readonly<{ kind: "target-checkout"; path: string; target: string }>
  | Readonly<{ kind: "ref"; name: string; before: string | null; after: string | null }>;
export type ReconcileLag =
  | Readonly<{ kind: "worktree-retained"; path: string; diagnostic?: string }>
  | UnsealedBytes
  | TargetCheckoutLag
  | TargetWorkspaceLag
  | WorktreeHookLag
  | Readonly<{ kind: "reconcile-failed"; diagnostic: string; retryable?: true }>;
export type ReconcileResult = Readonly<{ effects: readonly Effect[]; lag: readonly ReconcileLag[] }>;
type ReconcileInput = Readonly<{
  repository: GitRepository;
  channel: GitDecodeChannel;
  contractId: ContractId;
  hooks: WorktreeHooks;
  retryHooks: boolean;
  followTarget: boolean;
  attestedSnapshots: (state: ContractState) => readonly SnapshotId[];
  onPhysical?: (report: ReconcileResult) => void;
}>;
export type ReconcileAccumulation = Readonly<{
  report: ReconcileResult;
  recordEffect(effect: Effect): void;
  recordLag(lag: ReconcileLag): void;
  recordFailure(error: unknown): void;
}>;

function operational(error: unknown): error is Error {
  return (
    error instanceof WorktreeCustodyError ||
    error instanceof GitPrivateStateSeatContentionError ||
    error instanceof GitPlumbingError ||
    error instanceof SqliteTransactionLockError ||
    (error instanceof Error &&
      !(
        isKeiyakuError(error, "authority-corruption") ||
        error instanceof TypeError ||
        error instanceof RangeError ||
        error instanceof ReferenceError ||
        error instanceof SyntaxError
      ) &&
      "code" in error &&
      typeof error.code === "string" &&
      /^E[A-Z0-9]+$/u.test(error.code))
  );
}

function failureLag(error: unknown): ReconcileLag {
  if (!operational(error)) throw error;
  const retryable =
    error instanceof GitPrivateStateSeatContentionError ||
    (error instanceof SqliteTransactionLockError && error.reason === "timeout") ||
    (error instanceof WorktreeCustodyError && error.retryable);
  return { kind: "reconcile-failed", diagnostic: error.message, ...(retryable ? { retryable: true } : {}) };
}

/** Publish each delta before another observation or retirement can fail. */
function reconcileAccumulation(
  repository: GitRepository,
  onPhysical?: ReconcileInput["onPhysical"],
): ReconcileAccumulation {
  const effects: Effect[] = [];
  const lag: ReconcileLag[] = [];
  const recordLag = (issue: ReconcileLag): void => {
    lag.push(issue);
    onPhysical?.({ effects: [], lag: [issue] });
  };
  return {
    report: { effects, lag },
    recordLag,
    recordEffect(effect) {
      effects.push(effect);
      onPhysical?.({ effects: [effect], lag: [] });
    },
    recordFailure(error) {
      if (repository.signal?.aborted && error === repository.signal.reason) throw error;
      recordLag(failureLag(error));
    },
  };
}

async function withReconcileLock<Value>(
  acquire: () => Promise<HeldSqliteTransactionLock>,
  acc: ReconcileAccumulation,
  work: () => Promise<Value>,
): Promise<Value | undefined> {
  let held: HeldSqliteTransactionLock | undefined;
  let exceptional = false;
  try {
    held = await acquire();
    return await work();
  } catch (error) {
    exceptional = true;
    acc.recordFailure(error);
    exceptional = false;
    return undefined;
  } finally {
    try {
      held?.close();
    } catch (error) {
      // A close lag is independent of the action; it must not replace an exceptional cause.
      if (!exceptional || operational(error)) acc.recordFailure(error);
    }
  }
}

function acquireEffectLock(repository: GitRepository, contract: ContractId): Promise<HeldSqliteTransactionLock> {
  const locator = contractLocator(contract);
  return acquireSqliteTransactionLock({
    path: join(
      repository.commonDirectory,
      "keiyaku",
      "locks",
      "reconcile",
      locator.slice(0, 2),
      `${locator.slice(2)}.sqlite`,
    ),
    mode: "immediate",
    ...(repository.signal === undefined ? {} : { signal: repository.signal }),
  });
}

type RepairOptions = Omit<ReconcileInput, "repository" | "contractId" | "onPhysical">;

/** Scope the Library's appointment and projection around Git repair, not Settlement. */
export function withContractEffectLock<Value>(
  repository: GitRepository,
  contractId: ContractId,
  work: (
    repair: (options: RepairOptions, before: ContractState) => ReturnType<typeof repairContractEffects>,
  ) => Promise<Value>,
  onPhysical?: ReconcileInput["onPhysical"],
): Promise<Value | undefined> {
  const acc = reconcileAccumulation(repository, onPhysical);
  return withReconcileLock(
    () => acquireEffectLock(repository, contractId),
    acc,
    () => work((options, before) => repairContractEffects({ ...options, repository, contractId }, before, acc)),
  );
}

function custodyRefs(id: ContractId) {
  const name = contractPhysicalName(id);
  return { ref: `${DELIVERY_REF_NAMESPACE}/${name}`, pin: `${CANDIDATE_PIN_REF_NAMESPACE}/${name}` };
}

async function collectScratch(
  repository: GitRepository,
  paths: Set<string>,
  acc: ReconcileAccumulation,
  terminal?: ContractId,
) {
  await removeCollectableScratchWorktrees(repository, paths, terminal, (removal) => {
    if (removal.retained)
      acc.recordLag({
        kind: "worktree-retained",
        path: removal.path,
        ...(removal.diagnostic === undefined ? {} : { diagnostic: removal.diagnostic }),
      });
    else acc.recordEffect({ kind: "worktree", path: removal.path, action: "removed" });
  });
}

async function ensureWorktree(
  repository: GitRepository,
  paths: Set<string>,
  path: string,
  desired: SnapshotId,
  acc: ReconcileAccumulation,
) {
  if (paths.has(path)) {
    const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (info?.isDirectory()) return false;
    if (info !== undefined) throw new WorktreeCustodyError(`delivery worktree path is occupied: ${path}`);
    await executeGit(repository, ["worktree", "remove", path]);
  }
  if (await pathExists(path)) throw new WorktreeCustodyError(`delivery worktree path is occupied: ${path}`);
  await mkdir(dirname(path), { recursive: true });
  await executeGit(repository, ["worktree", "add", "--detach", path, gitObjectIdForSnapshot(desired)]);
  acc.recordEffect({ kind: "worktree", path, action: "created" });
  return true;
}

async function reconcileVerificationRefs(input: ReconcileInput, state: ContractState, acc: ReconcileAccumulation) {
  const { repository } = input;
  for (const snapshot of new Set(input.attestedSnapshots(state))) {
    try {
      if (state.terminal !== null) {
        await updateRef(repository, verificationSnapshotRef(state.id, snapshot), null, acc);
        continue;
      }
      const result = await associateVerificationSnapshot(repository, state.id, snapshot, "repair");
      if ("diagnostic" in result)
        acc.recordLag({
          kind: "reconcile-failed",
          diagnostic: result.diagnostic,
          ...(result.kind === "publication-failed" ? { retryable: true } : {}),
        });
      else if (result.kind === "associated" && result.effect !== undefined) acc.recordEffect(result.effect);
    } catch (error) {
      acc.recordFailure(error);
    }
  }
}

async function repairPins(
  input: ReconcileInput,
  state: ContractState,
  acc: ReconcileAccumulation,
  terminalWithoutWorkspace: boolean,
) {
  const { repository, channel } = input;
  const { ref, pin } = custodyRefs(state.id);
  let exceptional: { error: unknown } | undefined;
  let repaired = false;
  try {
    await withPrivateStatePublicationSeat(repository, async () => {
      try {
        const current = (await observeContractAt(repository, channel, state.id)).state;
        if (current?.head !== state.head) throw moved(state.id);
        if (state.terminal === null) await reconcileVerificationRefs(input, state, acc).catch(acc.recordFailure);
        if (terminalWithoutWorkspace && state.delivery !== null) {
          await repairDetachedTerminalCustody({ repository, channel, state, ref, pin, acc });
        } else {
          await updateRef(repository, ref, state.delivery?.data.tenderSnapshot ?? state.coordinates.start, acc);
          const integration =
            state.delivery === null
              ? null
              : (state.currentIntegration?.snapshot ?? state.delivery.data.integration.snapshot);
          if (integration !== null || state.terminal === null) await updateRef(repository, pin, integration, acc);
        }
        repaired = true;
      } catch (error) {
        try {
          acc.recordFailure(error);
        } catch (cause) {
          // The seat owns close, but cannot replace the original exceptional cause.
          exceptional = { error: cause };
        }
      }
    });
  } catch (error) {
    repaired = false;
    if (exceptional === undefined || operational(error)) acc.recordFailure(error);
  }
  if (exceptional !== undefined) throw exceptional.error;
  return repaired;
}

function moved(id: ContractId): WorktreeCustodyError {
  return new WorktreeCustodyError(`Contract moved during reconciliation: ${id}`, true);
}

async function retireHandoff(
  input: ReconcileInput,
  state: ContractState,
  place: string,
  path: string,
  acc: ReconcileAccumulation,
) {
  const handoff = await retireConflictHandoff(input.repository, {
    contractId: state.id,
    place,
    workspace: path,
    consumeUnconsumed: state.terminal !== null,
  });
  if (handoff.kind === "retained" && (state.terminal !== null || handoff.consumed !== false)) {
    acc.recordLag({
      kind: "reconcile-failed",
      diagnostic: `conflict handoff retirement retained: ${handoff.reason}`,
    });
    return false;
  }
  return true;
}

async function reconcileCreateHooks(path: string, hooks: WorktreeHooks, acc: ReconcileAccumulation): Promise<void> {
  if (hooks.create.length === 0) return;
  const { completed, lag } = await runCreateHooks(path, hooks);
  if (completed.length > 0) acc.recordEffect({ kind: "worktree-hooks", phase: "create", path, hooks: completed });
  if (lag !== null) acc.recordLag(lag);
}

async function repairContractEffects(input: ReconcileInput, before: ContractState, acc: ReconcileAccumulation) {
  const { repository, channel, contractId } = input;
  let state: ContractState | undefined;
  let workspace: PlaceRegister | undefined;
  let handoffSafe = false;
  const target = before.coordinates.target;
  if (input.followTarget && before.terminal?.kind === "claimed" && target !== undefined && before.delivery !== null) {
    await withReconcileLock(
      () => acquireTargetPlacementFence(repository, targetName(target)),
      acc,
      async () => {
        await recoverTargetPlacement(repository, before, (delta) => {
          for (const effect of delta.effects) acc.recordEffect(effect);
          for (const lag of delta.lag) acc.recordLag(lag);
        });
      },
    );
  }
  await withReconcileLock(
    () => acquireTargetPlacementFence(repository, contractId),
    acc,
    async () => {
      const current = (await observeContractAt(repository, channel, contractId)).state;
      if (current === null || current.head !== before.head) throw moved(contractId);
      state = current;
      const paths = new Set(await registeredWorktreePaths(repository));
      const register = await readPlaceRegister(repository);
      const place = register.get(contractId);
      if (current.terminal === null) await collectScratch(repository, paths, acc);
      if (place === undefined) {
        if (current.terminal === null) throw new WorktreeCustodyError(`managed Contract is unappointed: ${contractId}`);
        return;
      }
      const path = worktreePath(repository, place);
      const terminalWithoutWorkspace = current.terminal !== null && !(paths.has(path) && (await pathExists(path)));
      if (terminalWithoutWorkspace && current.delivery === null && !paths.has(path)) return;
      if (!(await repairPins(input, current, acc, terminalWithoutWorkspace))) return;
      if (current.terminal !== null) {
        if (!terminalWithoutWorkspace) handoffSafe = await retireHandoff(input, current, place, path, acc);
        return;
      }
      const desired = current.delivery?.data.tenderSnapshot ?? current.coordinates.start;
      const created = await ensureWorktree(repository, paths, path, desired, acc);
      workspace = register;
      await retireHandoff(input, current, place, path, acc);
      if (created || input.retryHooks) await reconcileCreateHooks(path, input.hooks, acc);
    },
  );
  return { state, workspace, handoffSafe };
}

export async function cleanupTerminalContract(
  input: ReconcileInput & { expectedHead: ContractHead | null; handoffSafe: boolean },
) {
  const { channel, contractId, expectedHead } = input;
  const repository = { ...input.repository, effectiveCwd: input.repository.primaryWorktree };
  const acc = reconcileAccumulation(repository, input.onPhysical);
  let appointedPathAbsent = false;
  await withReconcileLock(
    () => acquireEffectLock(repository, contractId),
    acc,
    async () => {
      await withReconcileLock(
        () => acquireTargetPlacementFence(repository, contractId),
        acc,
        async () => {
          const state = (await observeContractAt(repository, channel, contractId)).state;
          if (state === null || state.head !== expectedHead || state.terminal === null) throw moved(contractId);
          const paths = new Set(await registeredWorktreePaths(repository));
          const place = (await readPlaceRegister(repository)).get(contractId);
          await collectScratch(repository, paths, acc, contractId);
          // The exact terminal head was proved under effect custody; it cannot admit new testimony.
          await reconcileVerificationRefs({ ...input, repository }, state, acc);
          if (place !== undefined) {
            const path = worktreePath(repository, place);
            if (paths.has(path) && (await pathExists(path))) {
              if (!input.handoffSafe) {
                acc.recordLag({ kind: "worktree-retained", path });
                return;
              }
              if (!(await retireHandoff({ ...input, repository }, state, place, path, acc))) return;
            }
            if (
              !(await removeSealedTerminalWorktree({
                repository,
                channel,
                paths,
                path,
                state,
                hooks: input.hooks,
                acc,
              }))
            )
              return;
            appointedPathAbsent = true;
          }
          await releaseTerminalCustody({ repository, channel, state, ...custodyRefs(contractId), acc });
        },
      );
    },
  );
  return { appointedPathAbsent, report: acc.report };
}

export type OrphanWorktreeObservations = Readonly<{ removed: string[]; warnings: string[] }>;

async function readWorktreeDirectory(directory: string): Promise<string[]> {
  try {
    return await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

async function reconcileOrphanEntry(repository: GitRepository, path: string, report: OrphanWorktreeObservations) {
  try {
    const result = await removeEmptyWorktreeDirectory(path);
    if (result === "removed") report.removed.push(path);
    if (result === "retained") report.warnings.push(`orphan worktree retained: ${path}`);
  } catch (error) {
    if (!operational(error) || (repository.signal?.aborted && error === repository.signal.reason)) throw error;
    report.warnings.push(`orphan worktree retained: ${path}: ${error.message}`);
  }
}

/** Record each observation before the next entry or fence release can fail. */
export async function reconcileOrphanWorktrees(repository: GitRepository, report: OrphanWorktreeObservations) {
  await withPlaceAuthorityFence(repository, async () => {
    const directory = worktreePath(repository, "");
    const kind = await managedWorktreeDirectoryKind(directory);
    if (kind === "other") {
      report.warnings.push(`orphan worktree scan skipped: not a real managed directory: ${directory}`);
      return;
    }
    const canonical = await canonicalWorktreeDirectory(directory);
    const registered = new Set(
      (await registeredWorktreePaths(repository))
        .filter((path) => dirname(path) === canonical)
        .map((path) => basename(path)),
    );
    const appointed = new Set<string>();
    for (const place of (await readPlaceRegister(repository)).values()) {
      appointed.add(place);
      appointed.add(basename(await canonicalWorktreeDirectory(worktreePath(repository, place))));
    }
    const entries = kind === "absent" ? [] : await readWorktreeDirectory(directory);
    for (const name of [...new Set([...entries, ...registered])].sort()) {
      if (appointed.has(name)) continue;
      const path = join(directory, name);
      if (registered.has(name)) report.warnings.push(`orphan worktree retained: ${path}`);
      else await reconcileOrphanEntry(repository, path, report);
    }
  });
}

export function reconcileEffectFailure(error: unknown): ReconcileResult {
  return { effects: [], lag: [failureLag(error)] };
}
