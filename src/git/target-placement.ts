import { isUtf8 } from "node:buffer";
import { resolve } from "node:path";
import { z } from "zod";
import {
  acquireSqliteTransactionLock,
  type HeldSqliteTransactionLock,
} from "../coordination/sqlite-transaction-lock.js";
import { targetName, type ContractState, type ContractTarget, type SnapshotId } from "../core/facts/types.js";
import { contractIdSchema, gitObjectId, gitRefLocator, mintSnapshotId } from "./identity.js";
import { executeGit, GitPlumbingError, type GitRepository } from "./process.js";
import { commonGitDirectory, decodeGitNameOnly, readRef, registeredWorktrees } from "./repository.js";
import {
  resolveContractTarget,
  targetRef,
  targetRepository,
  targetWorkspaceCauseSchema,
  type TargetWorkspaceRefusal,
} from "./target.js";
import { carryCheckoutEdits } from "./checkout-merge.js";
import { workspaceMergeStatePresent } from "./workspace.js";

export type TargetPlacementRefusal = TargetWorkspaceRefusal;
export const targetCheckoutLagSchema = z
  .object({
    kind: z.literal("target-checkout-retained"),
    path: z.string().refine((value) => value.trim() !== ""),
    target: z.string().refine((value) => value.trim() !== ""),
    diagnostic: z.string().refine((value) => value.trim() !== ""),
  })
  .strict()
  .readonly();
export const targetWorkspaceLagSchema = z
  .object({
    kind: z.literal("target-workspace-retained"),
    targetContractId: contractIdSchema,
    reason: targetWorkspaceCauseSchema,
  })
  .strict()
  .readonly();
type TargetPlacementPhysicalResult = Readonly<{
  effects: readonly Readonly<{ kind: "target-checkout"; path: string; target: string }>[];
  lag: readonly (
    | z.infer<typeof targetCheckoutLagSchema>
    | z.infer<typeof targetWorkspaceLagSchema>
    | { kind: "reconcile-failed"; diagnostic: string }
  )[];
}>;

type Movement = Readonly<{ target: ContractTarget; predecessor: SnapshotId; candidate: SnapshotId }>;

export async function observeTargetHead(repository: GitRepository, target: ContractTarget): Promise<SnapshotId | null> {
  const value = await readRef(targetRepository(repository, target), targetRef(target));
  return value === null ? null : mintSnapshotId(value);
}

async function commitTree(repository: GitRepository, snapshot: SnapshotId) {
  const output = await executeGit(repository, ["show", "-s", "--format=%T", snapshot]);
  return gitObjectId(output.toString("ascii").trim(), "commit tree");
}

export async function observedTreeEqualsCandidate(
  repository: GitRepository,
  observed: SnapshotId | null,
  snapshot: SnapshotId,
) {
  return observed !== null && (await commitTree(repository, observed)) === (await commitTree(repository, snapshot));
}

async function resolveTargetCheckouts(repository: GitRepository, target: ContractTarget) {
  if (typeof target !== "string") {
    const resolved = await resolveContractTarget(repository, target.contractId, target);
    return resolved.kind === "refused" ? resolved : { kind: "resolved" as const, paths: [resolved.path] };
  }
  return {
    kind: "resolved" as const,
    paths: (await registeredWorktrees(repository))
      .filter((worktree) => worktree.branch === target)
      .map((worktree) => worktree.path)
      .sort((left, right) => left.localeCompare(right)),
  };
}

async function movementTrees(repository: GitRepository, movement: Movement) {
  const before = await commitTree(repository, movement.predecessor);
  const after = await commitTree(repository, movement.candidate);
  const changes = await executeGit(repository, [
    "diff",
    "--name-only",
    "--no-renames",
    "--ignore-submodules=none",
    "-z",
    before,
    after,
    "--",
  ]);
  return { ...movement, before, after, changes: isUtf8(changes) ? decodeGitNameOnly(changes) : null };
}

function checkoutReadTree(path: string, { predecessor, candidate }: Movement, dryRun = false) {
  return ["-C", path, "read-tree", "-m", "-u", ...(dryRun ? ["--dry-run"] : []), predecessor, candidate];
}

async function noDiff(repository: GitRepository, args: readonly string[], env: NodeJS.ProcessEnv): Promise<boolean> {
  try {
    await executeGit(repository, args, undefined, env);
    return true;
  } catch (error) {
    if (error instanceof GitPlumbingError && error.status === 1 && !repository.signal?.aborted) return false;
    throw error;
  }
}

type CheckoutShape =
  | Readonly<{ kind: "complete" | "followable" | "local" }>
  | Readonly<{ kind: "retained"; diagnostic: string; edits?: readonly string[] }>;

async function sparseCheckout(repository: GitRepository, path: string): Promise<boolean> {
  const git = (...args: string[]) => executeGit(repository, ["-C", path, ...args]);
  const sparse = await git("config", "--type=bool", "--default=false", "--get", "core.sparseCheckout");
  if (sparse.toString("ascii").trim() === "true") return true;
  const entries = await git("ls-files", "--cached", "--sparse", "-t", "-z");
  return entries[0] === 0x53 || entries.includes("\0S ");
}

async function changedPathIndexState(
  repository: GitRepository,
  path: string,
  tree: string,
  changes: readonly string[],
): Promise<boolean> {
  return await noDiff(
    repository,
    [
      "-C",
      path,
      "--literal-pathspecs",
      "diff-index",
      "--cached",
      "--quiet",
      "--ita-invisible-in-index",
      "--ignore-submodules=none",
      tree,
      "--",
      ...changes,
    ],
    { GIT_OPTIONAL_LOCKS: "0" },
  );
}

async function changedGitlinks(
  repository: GitRepository,
  path: string,
  tree: string,
  changes: readonly string[],
): Promise<readonly string[] | null> {
  const output = await executeGit(repository, [
    "-C",
    path,
    "--literal-pathspecs",
    "ls-tree",
    "-z",
    tree,
    "--",
    ...changes,
  ]);
  const paths: string[] = [];
  let start = 0;
  while (start < output.length) {
    const end = output.indexOf(0, start);
    if (end < 0) return null;
    const record = output.subarray(start, end);
    if (record.subarray(0, 7).toString("ascii") === "160000 ") {
      const tab = record.indexOf(0x09);
      if (tab < 0) return null;
      const name = record.subarray(tab + 1);
      if (!isUtf8(name)) return null;
      paths.push(name.toString("utf8"));
    }
    start = end + 1;
  }
  return paths;
}

async function dirtyChangedGitlinks(
  repository: GitRepository,
  path: string,
  trees: readonly string[],
  changes: readonly string[],
): Promise<boolean | null> {
  const gitlinks = new Set<string>();
  for (const tree of trees) {
    const paths = await changedGitlinks(repository, path, tree, changes);
    if (paths === null) return null;
    for (const name of paths) gitlinks.add(name);
  }
  if (gitlinks.size === 0) return false;
  // Gitlink equality alone misses modifications and untracked files inside a submodule.
  return !(await noDiff(
    repository,
    ["-C", path, "--literal-pathspecs", "diff-files", "--quiet", "--ignore-submodules=none", "--", ...gitlinks],
    { GIT_OPTIONAL_LOCKS: "0" },
  ));
}

async function changedPathEdits(
  repository: GitRepository,
  path: string,
  changes: readonly string[],
): Promise<string[] | null> {
  const output = await executeGit(
    repository,
    [
      "-C",
      path,
      "--literal-pathspecs",
      "--no-optional-locks",
      "status",
      "--porcelain=v1",
      "-z",
      "--no-renames",
      "--ignore-submodules=none",
      "--untracked-files=no",
      "--",
      ...changes,
    ],
    undefined,
    { GIT_OPTIONAL_LOCKS: "0" },
  );
  if (!isUtf8(output)) return null;
  const edits: string[] = [];
  for (const record of decodeGitNameOnly(output)) {
    if (record[1] === " ") continue;
    if (record[1] !== "M" || !changes.includes(record.slice(3))) return null;
    edits.push(record.slice(3));
  }
  return edits;
}

async function nativeCheckoutRefusal(
  repository: GitRepository,
  path: string,
  movement: Awaited<ReturnType<typeof movementTrees>>,
): Promise<string | undefined> {
  try {
    await executeGit(repository, checkoutReadTree(path, movement, true));
    return undefined;
  } catch (error) {
    if (!(error instanceof GitPlumbingError)) throw error;
    repository.signal?.throwIfAborted();
    return error.stderr.toString("utf8").trim() || error.message;
  }
}

async function classifyCheckout(
  repository: GitRepository,
  path: string,
  movement: Awaited<ReturnType<typeof movementTrees>>,
): Promise<CheckoutShape> {
  const { before, after, changes } = movement;
  if (await workspaceMergeStatePresent(repository, path))
    return { kind: "retained", diagnostic: "target checkout has a Git operation or an unmerged index" };
  if (await sparseCheckout(repository, path))
    return { kind: "retained", diagnostic: "target checkout has a sparse checkout or index" };
  if (changes === null) return { kind: "retained", diagnostic: "target checkout cannot prove changed path bytes" };
  if (changes.length === 0) return { kind: "complete" };
  // Changed paths must cohere at one end of the movement; anything else is mixed caller state.
  const atPredecessor = await changedPathIndexState(repository, path, before, changes);
  if (!atPredecessor) {
    if (!(await changedPathIndexState(repository, path, after, changes)))
      return { kind: "retained", diagnostic: "target checkout has mixed or local state on changed paths" };
    return { kind: (await changedPathEdits(repository, path, changes))?.length === 0 ? "complete" : "local" };
  }
  const dirtyGitlinks = await dirtyChangedGitlinks(repository, path, [before, after], changes);
  if (dirtyGitlinks === null)
    return { kind: "retained", diagnostic: "target checkout cannot prove changed submodule paths" };
  if (dirtyGitlinks) return { kind: "retained", diagnostic: "target checkout has dirty changed submodule internals" };
  const refusal = await nativeCheckoutRefusal(repository, path, movement);
  if (refusal === undefined) return { kind: "followable" };
  const edits = await changedPathEdits(repository, path, changes);
  return { kind: "retained", diagnostic: refusal, ...(edits?.length ? { edits } : {}) };
}

function checkoutDiagnostic(repository: GitRepository, error: unknown): string {
  if (error instanceof GitPlumbingError) {
    repository.signal?.throwIfAborted();
    return error.message;
  }
  if (
    error instanceof Error &&
    !(error instanceof TypeError) &&
    "code" in error &&
    typeof error.code === "string" &&
    /^E[A-Z0-9]+$/u.test(error.code)
  )
    return error.message;
  throw error;
}

async function inspectCheckout(
  repository: GitRepository,
  path: string,
  trees: Awaited<ReturnType<typeof movementTrees>>,
): Promise<CheckoutShape> {
  try {
    const shape = await classifyCheckout(repository, path, trees);
    if (
      shape.kind === "retained" &&
      shape.edits &&
      (await carryCheckoutEdits(repository, path, trees, shape.edits, true))
    )
      return { kind: "followable" };
    return shape;
  } catch (error) {
    return { kind: "retained", diagnostic: checkoutDiagnostic(repository, error) };
  }
}

export async function acquireTargetPlacementFence(
  repository: GitRepository,
  target: string,
): Promise<HeldSqliteTransactionLock> {
  const locator = gitRefLocator(target);
  return await acquireSqliteTransactionLock({
    path: resolve(commonGitDirectory(repository), "keiyaku", "locks", "target-placement", `${locator}.sqlite`),
    mode: "immediate",
    timeoutMs: 5_000,
    ...(repository.signal === undefined ? {} : { signal: repository.signal }),
  });
}

export type PreviewTargetMoved = Readonly<{
  kind: "moved";
  ref: string;
  expected: SnapshotId;
  observed: SnapshotId | null;
}>;
export type PreviewTargetFailed = Readonly<{ kind: "failed"; diagnostic: string }>;
type CheckoutObservation =
  | Readonly<{ kind: "followable"; path: string }>
  | Readonly<{ kind: "not-followable"; path: string; diagnostic: string }>;
type PreviewTargetAnswer =
  | Readonly<{ kind: "placeable"; ref: string; head: SnapshotId; checkouts: readonly CheckoutObservation[] }>
  | Readonly<{ kind: "refused"; refusal: TargetWorkspaceRefusal }>
  | PreviewTargetMoved
  | PreviewTargetFailed;

export async function adjudicatePreviewTarget(
  repository: GitRepository,
  movement: Movement,
): Promise<PreviewTargetAnswer> {
  const { target, predecessor: expected } = movement;
  const ref = targetName(target);
  try {
    const head = await observeTargetHead(repository, target);
    if (head !== expected) return { kind: "moved", ref, expected, observed: head };
    const resolved = await resolveTargetCheckouts(repository, target);
    const checkouts: CheckoutObservation[] = [];
    if (resolved.kind === "resolved" && resolved.paths.length > 0) {
      const trees = await movementTrees(repository, movement);
      for (const path of resolved.paths) {
        const shape = await inspectCheckout(repository, path, trees);
        checkouts.push(
          shape.kind === "retained"
            ? { kind: "not-followable", path, diagnostic: shape.diagnostic }
            : { kind: "followable", path },
        );
      }
    }
    const observed = await observeTargetHead(repository, target);
    if (observed !== expected) return { kind: "moved", ref, expected, observed };
    return resolved.kind === "refused" ? resolved : { kind: "placeable", ref, head, checkouts };
  } catch (error) {
    if (!(error instanceof GitPlumbingError)) throw error;
    repository.signal?.throwIfAborted();
    return { kind: "failed", diagnostic: error.message };
  }
}

/** Selected read projection for the current accepted movement. */
export async function observeTargetCheckoutShape(
  repository: GitRepository,
  movement: Movement,
): Promise<CheckoutShape> {
  const resolved = await resolveTargetCheckouts(repository, movement.target);
  if (resolved.kind === "refused") return { kind: "retained", diagnostic: resolved.refusal.reason };
  if (resolved.paths.length === 0) return { kind: "complete" };
  const trees = await movementTrees(repository, movement);
  let result: CheckoutShape = { kind: "complete" };
  for (const path of resolved.paths) {
    const shape = await classifyCheckout(repository, path, trees);
    if (shape.kind === "retained") return shape;
    if (shape.kind === "followable" || result.kind === "complete") result = shape;
  }
  return result;
}

function claimedMovement(state: ContractState) {
  const { target } = state.coordinates;
  const integration = state.currentIntegration;
  if (state.terminal?.kind !== "claimed" || target === undefined || integration === null) return undefined;
  return { target, integration };
}

async function followCheckout(
  repository: GitRepository,
  path: string,
  movement: Awaited<ReturnType<typeof movementTrees>>,
) {
  let shape = await classifyCheckout(repository, path, movement);
  if (shape.kind === "followable") shape = await classifyCheckout(repository, path, movement);
  if (shape.kind === "complete" || shape.kind === "local") return;
  if (shape.kind === "retained") {
    if (!shape.edits || !(await carryCheckoutEdits(repository, path, movement, shape.edits, false))) return shape;
  } else {
    await executeGit(repository, checkoutReadTree(path, movement));
  }
  const followed = await classifyCheckout(repository, path, movement);
  if (followed.kind === "complete" || (shape.kind === "retained" && followed.kind === "local"))
    return { kind: "followed" as const };
  throw new GitPlumbingError({
    status: null,
    stderr: "",
    message: followed.kind === "retained" ? followed.diagnostic : "target checkout did not follow the candidate",
  });
}

/** Follow only the exact durable movement, under the caller's target fence. */
export async function recoverTargetPlacement(
  repository: GitRepository,
  state: ContractState,
  onPhysical?: (report: TargetPlacementPhysicalResult) => void,
): Promise<TargetPlacementPhysicalResult> {
  const claimed = claimedMovement(state);
  const effects: TargetPlacementPhysicalResult["effects"][number][] = [];
  const lag: TargetPlacementPhysicalResult["lag"][number][] = [];
  if (claimed === undefined) return { effects, lag };
  const { target, integration } = claimed;
  const { predecessor, snapshot: candidate } = integration;
  // If the ref is unavailable, still distinguish an unavailable Contract destination from branch drift.
  const current = await observeTargetHead(repository, target);
  if (typeof target === "string" && current !== candidate) return { effects, lag };
  const resolved = await resolveTargetCheckouts(repository, target);
  if (resolved.kind === "refused") {
    const issue = {
      kind: "target-workspace-retained" as const,
      targetContractId: resolved.refusal.contractId,
      reason: resolved.refusal.reason,
    };
    onPhysical?.({ effects: [], lag: [issue] });
    return { effects, lag: [issue] };
  }
  if (current !== candidate || resolved.paths.length === 0) return { effects, lag };
  const trees = movementTrees(repository, { target, predecessor, candidate });
  for (const path of resolved.paths) {
    let result;
    try {
      result = await followCheckout(repository, path, await trees);
    } catch (error) {
      const failure = {
        kind: "reconcile-failed" as const,
        diagnostic: `${path}: ${checkoutDiagnostic(repository, error)}`,
      };
      lag.push(failure);
      onPhysical?.({ effects: [], lag: [failure] });
      continue;
    }
    if (!result) continue;
    if (result.kind === "retained") {
      const retained = {
        kind: "target-checkout-retained" as const,
        path,
        target: targetName(target),
        diagnostic: result.diagnostic,
      };
      lag.push(retained);
      onPhysical?.({ effects: [], lag: [retained] });
    } else {
      const followed = { kind: "target-checkout" as const, path, target: targetName(target) };
      effects.push(followed);
      onPhysical?.({ effects: [followed], lag: [] });
    }
  }
  return { effects, lag };
}
