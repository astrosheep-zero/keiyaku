import { authorityCorruptionError } from "../core/facts/errors.js";
import type { Preparation } from "../core/decide.js";
import type { ChangeId, ContractCoordinates, SnapshotId } from "../core/facts/types.js";
import { gitObjectId, gitObjectIdForSnapshot, mintChangeId, mintSnapshotId, type GitObjectId } from "./identity.js";
import { currentBranch, decodeGitNameOnly, decodeGitNumstat, readRef } from "./repository.js";
import { executeGit, GitPlumbingError, runGitPipe, type GitRepository } from "./process.js";
import {
  deliveryEnvironment,
  materializeSnapshotCommit,
  type DeliveryCommitMetadata,
  type DeliveryTender,
} from "./tender.js";
import {
  installConflictHandoffBase,
  recordConflictHandoff,
  retireConflictHandoff,
  workspaceMergeHead,
  workspaceMergeStatePresent,
  type WorkspaceTree,
} from "./workspace.js";
import { readLiteralObjects } from "./read-observation.js";
import { observeTarget, type TargetObservation, type TargetWorkspaceRefusal } from "./target.js";

type IntegrationTender = Pick<WorkspaceTree, "head" | "tree">;

async function runAllowingNonzero(
  repository: GitRepository,
  args: readonly string[],
  input?: string,
): Promise<Readonly<{ stdout: Buffer; stderr: Buffer; status: number | null }>> {
  try {
    return { stdout: await executeGit(repository, args, input), stderr: Buffer.alloc(0), status: 0 };
  } catch (error) {
    if (!(error instanceof GitPlumbingError)) throw error;
    return { stdout: error.stdout, stderr: error.stderr, status: error.status };
  }
}

export type IntegrationPreparationRefusal =
  | Readonly<{ kind: "integration-unsupported" }>
  | Readonly<{
      kind: "integration-failed";
      reason: "not-based-on-target" | "unrelated-histories";
      targetHead: SnapshotId;
    }>
  | Readonly<{
      kind: "integration-failed";
      reason: "conflict";
      targetHead: SnapshotId;
      conflictPaths: readonly string[];
    }>;
type IntegrationCoordinates = Readonly<{
  coordinates: ContractCoordinates;
}>;

type IntegrationPlan = Readonly<{
  predecessor: SnapshotId;
  tree: GitObjectId;
}>;

/** Mint the one worktree-content identity shared by review and delivery. */
export async function worktreeChangeId(
  repository: GitRepository,
  input: IntegrationCoordinates,
  tender: Pick<WorkspaceTree, "tree">,
): Promise<ChangeId> {
  const result = await runGitPipe(
    repository,
    [
      "-c",
      "core.quotePath=false",
      "-c",
      "core.abbrev=40",
      "-c",
      "diff.algorithm=myers",
      "-c",
      "diff.renames=false",
      "-c",
      "diff.indentHeuristic=false",
      "-c",
      "diff.suppressBlankEmpty=false",
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-indent-heuristic",
      "--no-renames",
      "--full-index",
      "--binary",
      "--no-color",
      "--diff-algorithm=myers",
      "--unified=3",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      "--inter-hunk-context=0",
      "--no-relative",
      "--ignore-submodules=none",
      "--submodule=short",
      gitObjectIdForSnapshot(input.coordinates.start),
      tender.tree,
    ],
    ["patch-id", "--verbatim"],
  );
  const id = result.toString("utf8").trim().split(/\s/, 1)[0] ?? "";
  return mintChangeId(id === "" ? "0000000000000000000000000000000000000000" : id);
}

/** Reuse only recorded commits with this exact tree and sole predecessor. */
export async function reusableIntegrationSnapshot(
  repository: GitRepository,
  tree: GitObjectId,
  parent: SnapshotId,
  recordedSnapshots: readonly SnapshotId[],
): Promise<SnapshotId | undefined> {
  for (const snapshot of new Set(recordedSnapshots)) {
    const oid = gitObjectIdForSnapshot(snapshot);
    const object = (await readLiteralObjects(repository, [oid])).get(oid)!;
    if (object.kind === "missing") continue;
    if (object.type !== "commit") {
      throw authorityCorruptionError(`recorded integration snapshot is not a Git commit: ${snapshot}`);
    }
    const headers = object.bytes.toString("utf8").split("\n\n", 1)[0]!.split("\n");
    const parents = headers.filter((line) => line.startsWith("parent "));
    if (headers[0] === `tree ${tree}` && parents.length === 1 && parents[0] === `parent ${parent}`) {
      return snapshot;
    }
  }
  return undefined;
}

/** Materialize the exact integration tree against its observed predecessor. */
export async function materializeIntegrationSnapshot(
  repository: GitRepository,
  tree: GitObjectId,
  parent: SnapshotId,
  metadata: DeliveryCommitMetadata,
): Promise<SnapshotId> {
  return await materializeSnapshotCommit(repository, tree, [parent], metadata.message, deliveryEnvironment(metadata));
}

export async function persistedTender(repository: GitRepository, snapshot: SnapshotId): Promise<IntegrationTender> {
  const tree = (await executeGit(repository, ["show", "-s", "--format=%T", gitObjectIdForSnapshot(snapshot)]))
    .toString("ascii")
    .trim();
  return { head: snapshot, tree: gitObjectId(tree, "persisted tender tree") };
}

export async function materializeReintegrationSnapshot(
  repository: GitRepository,
  tree: GitObjectId,
  parent: SnapshotId,
  template: SnapshotId,
): Promise<SnapshotId> {
  const templateObject = gitObjectIdForSnapshot(template);
  let raw: Buffer;
  try {
    raw = await executeGit(repository, ["cat-file", "commit", templateObject]);
  } catch (error) {
    if (error instanceof GitPlumbingError) {
      throw authorityCorruptionError(`recorded delivery snapshot cannot be read: ${template}`);
    }
    throw error;
  }
  const separator = raw.indexOf(Buffer.from("\n\n"));
  if (separator < 0) throw authorityCorruptionError(`recorded delivery snapshot has no commit message: ${template}`);
  const message = raw.subarray(separator + 2);
  let fields: readonly string[];
  try {
    const formatted = (
      await executeGit(repository, ["show", "-s", "--format=%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI", templateObject])
    )
      .toString("utf8")
      .replace(/\n$/u, "");
    fields = formatted.split("\0");
  } catch (error) {
    if (error instanceof GitPlumbingError) {
      throw authorityCorruptionError(`recorded delivery snapshot metadata cannot be read: ${template}`);
    }
    throw error;
  }
  if (fields.length !== 6 || fields.some((field) => field.length === 0)) {
    throw authorityCorruptionError(`recorded delivery snapshot metadata is malformed: ${template}`);
  }
  const [authorName, authorEmail, authorDate, committerName, committerEmail, committerDate] = fields;
  return await materializeSnapshotCommit(repository, tree, [parent], message!, {
    GIT_AUTHOR_NAME: authorName!,
    GIT_AUTHOR_EMAIL: authorEmail!,
    GIT_AUTHOR_DATE: authorDate!,
    GIT_COMMITTER_NAME: committerName!,
    GIT_COMMITTER_EMAIL: committerEmail!,
    GIT_COMMITTER_DATE: committerDate!,
  });
}

async function isAncestor(repository: GitRepository, ancestor: SnapshotId, descendant: SnapshotId): Promise<boolean> {
  const result = await runAllowingNonzero(repository, [
    "merge-base",
    "--is-ancestor",
    gitObjectIdForSnapshot(ancestor),
    gitObjectIdForSnapshot(descendant),
  ]);
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  throw new GitPlumbingError({
    stderr: result.stderr,
    status: result.status,
    message: "git merge-base --is-ancestor failed",
  });
}

async function commonAncestor(
  repository: GitRepository,
  left: SnapshotId,
  right: SnapshotId,
): Promise<SnapshotId | null> {
  const result = await runAllowingNonzero(repository, [
    "merge-base",
    gitObjectIdForSnapshot(left),
    gitObjectIdForSnapshot(right),
  ]);
  if (result.status === 1) return null;
  if (result.status !== 0) {
    throw new GitPlumbingError({
      stderr: result.stderr,
      status: result.status,
      message: "git merge-base failed",
    });
  }
  return mintSnapshotId(result.stdout.toString("utf8").trim());
}

async function supportsMergeTree(repository: GitRepository): Promise<boolean> {
  return (await runAllowingNonzero(repository, ["merge-tree", "--write-tree", "--stdin"], "")).status === 0;
}

function nulFields(output: Buffer): readonly string[] {
  const fields = output.toString("utf8").split("\0");
  if (fields.at(-1) !== "") throw new Error("Git merge-tree output is not NUL terminated");
  return fields.slice(0, -1);
}

async function mergedTree(
  repository: GitRepository,
  base: SnapshotId,
  targetHead: SnapshotId,
  tenderTree: GitObjectId,
): Promise<Preparation<GitObjectId, IntegrationPreparationRefusal>> {
  if (!(await supportsMergeTree(repository))) {
    return { kind: "refused", refusal: { kind: "integration-unsupported" } };
  }
  const result = await runAllowingNonzero(repository, [
    "merge-tree",
    "--write-tree",
    "--no-messages",
    "-z",
    "--name-only",
    "--merge-base",
    gitObjectIdForSnapshot(base),
    gitObjectIdForSnapshot(targetHead),
    tenderTree,
  ]);
  const fields = nulFields(result.stdout);
  if (result.status === 0) {
    if (fields.length !== 1) throw new Error("successful Git merge-tree output has unexpected fields");
    return { kind: "prepared", data: gitObjectId(fields[0]!, "integration tree") };
  }
  if (result.status === 1) {
    if (fields.length < 2) throw new Error("conflicted Git merge-tree output is missing paths");
    return {
      kind: "refused",
      refusal: {
        kind: "integration-failed",
        reason: "conflict",
        targetHead,
        conflictPaths: Object.freeze([...new Set(fields.slice(1))].sort()),
      },
    };
  }
  throw new GitPlumbingError({
    stderr: result.stderr,
    status: result.status,
    message: "git merge-tree --write-tree failed",
  });
}

/** Project the already-judged conflict as `git merge --no-commit <targetHead>`. */
export async function materializeJudgedConflict(
  repository: GitRepository,
  workspace: string,
  targetHead: SnapshotId,
): Promise<boolean> {
  try {
    await executeGit(repository, [
      "-C",
      workspace,
      "merge",
      "--no-commit",
      "--no-overwrite-ignore",
      gitObjectIdForSnapshot(targetHead),
    ]);
    return true;
  } catch (error) {
    // A conflicted merge exits 1 while establishing MERGE_HEAD: that is a live handoff. A native
    // refusal before any merge operation (for example, due to later local edits) exits 1 or 2
    // without MERGE_HEAD and must not be reported as materialized.
    if (!(error instanceof GitPlumbingError) || (error.status !== 1 && error.status !== 2)) throw error;
    return (await workspaceMergeHead(repository, workspace)) === targetHead;
  }
}

/** Project only the judged conflict, preserving the later live worktree bytes. */
export async function projectTenderConflict(
  repository: GitRepository,
  tender: DeliveryTender,
  handoffBase: SnapshotId,
  mergeHead: SnapshotId,
): Promise<"merge-state-present" | "workspace-moved" | "projected" | "refused"> {
  const { workspace, head } = tender;
  if (await workspaceMergeStatePresent(repository, workspace)) return "merge-state-present";
  if (
    (await currentBranch(repository, workspace)) !== null ||
    (await readRef({ ...repository, effectiveCwd: workspace }, "HEAD")) !== gitObjectIdForSnapshot(head)
  )
    return "workspace-moved";
  if (head !== handoffBase) await installConflictHandoffBase(repository, workspace, head, handoffBase);
  await recordConflictHandoff(repository, { ...tender, head: handoffBase, mergeHead });
  if (await materializeJudgedConflict(repository, workspace, mergeHead)) return "projected";
  await retireConflictHandoff(repository, { ...tender, consumeUnconsumed: true });
  return "refused";
}

export async function planIntegration(
  repository: GitRepository,
  coordinates: ContractCoordinates,
  tender: IntegrationTender,
  requireBranchesToBeUpToDate: boolean,
  observedTarget?: TargetObservation,
): Promise<
  Preparation<
    IntegrationPlan,
    Readonly<{ kind: "target-missing" }> | IntegrationPreparationRefusal | TargetWorkspaceRefusal
  >
> {
  const { target, start } = coordinates;
  if (target === undefined) {
    return {
      kind: "prepared",
      data: {
        predecessor: start,
        tree: tender.tree,
      },
    };
  }
  const observed = observedTarget ?? (await observeTarget(repository, target));
  if (observed.kind === "refused") return observed;
  const targetHead = observed.head;
  if (targetHead === null) return { kind: "refused", refusal: { kind: "target-missing" } };
  let tree: GitObjectId;
  if (requireBranchesToBeUpToDate) {
    if (!(await isAncestor(repository, targetHead, tender.head))) {
      return {
        kind: "refused",
        refusal: {
          kind: "integration-failed",
          reason: "not-based-on-target",
          targetHead,
        },
      };
    }
    tree = tender.tree;
  } else {
    const base = await commonAncestor(repository, tender.head, targetHead);
    if (base === null) {
      return {
        kind: "refused",
        refusal: {
          kind: "integration-failed",
          reason: "unrelated-histories",
          targetHead,
        },
      };
    }
    const merged = await mergedTree(repository, base, targetHead, tender.tree);
    if (merged.kind === "refused") return merged;
    tree = merged.data;
  }
  return {
    kind: "prepared",
    data: {
      predecessor: targetHead,
      tree,
    },
  };
}

async function deliverySnapshotAvailability(
  repository: GitRepository,
  predecessor: SnapshotId,
  candidate: SnapshotId,
): Promise<"available" | "unavailable"> {
  const objects = [gitObjectIdForSnapshot(predecessor), gitObjectIdForSnapshot(candidate)] as const;
  const types = (
    await executeGit(repository, ["cat-file", "--batch-check=%(objectname) %(objecttype)"], `${objects.join("\n")}\n`)
  )
    .toString("ascii")
    .trimEnd()
    .split("\n")
    .map((record) => record.split(" ")[1]);
  if (types.includes("missing")) return "unavailable";
  if (types.some((type) => type !== "commit")) {
    throw authorityCorruptionError("recorded delivery snapshot is not a Git commit");
  }
  return "available";
}

export type DeliveryDiffScope = Readonly<{
  filesChanged: number;
  insertions: number;
  deletions: number;
  paths?: readonly string[];
}>;

export async function readDeliveryScope(
  repository: GitRepository,
  predecessor: SnapshotId,
  candidate: SnapshotId,
  includePaths: boolean,
): Promise<DeliveryDiffScope> {
  const scope = decodeGitNumstat(
    await executeGit(repository, [
      "diff",
      "--numstat",
      "-z",
      gitObjectIdForSnapshot(predecessor),
      gitObjectIdForSnapshot(candidate),
    ]),
  );
  if (!includePaths) return scope;
  return {
    ...scope,
    paths: decodeGitNameOnly(
      await executeGit(repository, [
        "diff",
        "--name-only",
        "--no-renames",
        "-z",
        gitObjectIdForSnapshot(predecessor),
        gitObjectIdForSnapshot(candidate),
      ]),
    ),
  };
}

/** Read a recorded integration pair's patch, or null when Git no longer has it. */
export async function readDeliveryDiff(
  repository: GitRepository,
  predecessor: SnapshotId,
  candidate: SnapshotId,
): Promise<string | null> {
  if ((await deliverySnapshotAvailability(repository, predecessor, candidate)) === "unavailable") return null;
  try {
    return (
      await executeGit(repository, [
        "diff",
        "--no-ext-diff",
        "--no-color",
        gitObjectIdForSnapshot(predecessor),
        gitObjectIdForSnapshot(candidate),
      ])
    ).toString("utf8");
  } catch (error) {
    if ((await deliverySnapshotAvailability(repository, predecessor, candidate)) === "unavailable") return null;
    throw error;
  }
}

/** Read the compact stat for a confirmed integration pair while its snapshots are in custody. */
export async function readPlacementDiffStat(
  repository: GitRepository,
  predecessor: SnapshotId,
  candidate: SnapshotId,
): Promise<string | null> {
  if ((await deliverySnapshotAvailability(repository, predecessor, candidate)) === "unavailable") return null;
  try {
    return (
      await executeGit(repository, [
        "diff",
        "--no-ext-diff",
        "--no-color",
        "--stat=80",
        "--stat-count=15",
        gitObjectIdForSnapshot(predecessor),
        gitObjectIdForSnapshot(candidate),
      ])
    )
      .toString("utf8")
      .replace(/\n$/u, "");
  } catch (error) {
    if ((await deliverySnapshotAvailability(repository, predecessor, candidate)) === "unavailable") return null;
    throw error;
  }
}
