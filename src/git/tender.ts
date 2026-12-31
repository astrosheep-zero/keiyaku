import { access } from "node:fs/promises";
import type { Preparation } from "../core/decide.js";
import type { ContractId, SnapshotId } from "../core/facts/types.js";
import { gitObjectIdForSnapshot, mintSnapshotId, type GitObjectId } from "./identity.js";
import { registeredWorktreePaths } from "./repository.js";
import { executeGit, GitPlumbingError, type GitRepository } from "./process.js";
import {
  captureWorkspaceTree,
  observeConflictHandoff,
  retireConflictHandoff,
  witnessConflictHandoff,
  workspaceMergeHead,
  workspaceMergeStatePresent,
  type ConflictHandoffWitness,
  type HandoffReceiptCoordinate,
  type WorkspaceTree,
} from "./workspace.js";

export type DirtyWorkspaceRefusal = Readonly<{
  kind: "dirty-workspace";
  paths?: readonly string[];
  submodules?: readonly string[];
}>;
export type TenderCapture = WorkspaceTree & Readonly<{ mergeHead?: SnapshotId }>;

async function workspaceExists(repository: GitRepository, path: string): Promise<boolean> {
  const exists = await access(path).then(
    () => true,
    () => false,
  );
  return exists && (await registeredWorktreePaths(repository)).includes(path);
}

/** Capture the complete workspace tree through Git's private index mechanics. */
export async function captureTender(
  repository: GitRepository,
  workspace: string | undefined,
): Promise<Preparation<WorkspaceTree, Readonly<{ kind: "worktree-missing" }>>> {
  if (workspace === undefined || !(await workspaceExists(repository, workspace))) {
    return { kind: "refused", refusal: { kind: "worktree-missing" } };
  }
  return { kind: "prepared", data: await captureWorkspaceTree(repository, workspace) };
}

export type DeliveryTender = TenderCapture &
  HandoffReceiptCoordinate &
  Readonly<{
    ownedHandoff: boolean;
    handoff?: ConflictHandoffWitness;
  }>;
export type DeliveryCaptureRefusal =
  | DirtyWorkspaceRefusal
  | Readonly<{ kind: "worktree-missing" }>
  | Readonly<{ kind: "merge-state-present"; worktreePath: string }>;

/** Preview and delivery share one capture; only delivery can retire or witness handoff custody. */
export async function captureDeliveryTender(
  repository: GitRepository,
  coordinate: HandoffReceiptCoordinate | undefined,
  {
    targeted,
    includeDirty,
    mode,
  }: Readonly<{
    targeted: boolean;
    includeDirty: boolean;
    mode: "observe" | "deliver" | "materialize";
  }>,
): Promise<Preparation<DeliveryTender, DeliveryCaptureRefusal>> {
  if (coordinate === undefined) return { kind: "refused", refusal: { kind: "worktree-missing" } };
  const { workspace } = coordinate;
  const result = await captureTender(repository, workspace);
  if (result.kind === "refused") return result;
  const { data } = result;
  let mergeHead = await workspaceMergeHead(repository, workspace);
  if (mode === "materialize") {
    const retired = await retireConflictHandoff(repository, { ...coordinate, consumeUnconsumed: true });
    if (retired.kind === "retained" || (await workspaceMergeStatePresent(repository, workspace)))
      return { kind: "refused", refusal: { kind: "merge-state-present", worktreePath: workspace } };
    // Retirement changes operation metadata only; the captured tree still applies.
    mergeHead = undefined;
  }
  if (((data.dirty || mergeHead !== undefined) && !includeDirty) || data.changes.submodules.length > 0)
    return { kind: "refused", refusal: dirtyTenderRefusal(data) };
  const observed =
    targeted && mergeHead !== undefined
      ? await observeConflictHandoff(repository, coordinate, { head: data.head, mergeHead })
      : undefined;
  const ownedHandoff = observed?.kind === "active";
  const handoff = ownedHandoff && mode !== "observe" ? await witnessConflictHandoff(repository, observed) : undefined;
  return {
    kind: "prepared",
    data: {
      ...coordinate,
      ...data,
      ownedHandoff,
      ...(mergeHead === undefined ? {} : { mergeHead }),
      ...(handoff === undefined ? {} : { handoff }),
    },
  };
}

function dirtyTenderRefusal(tender: WorkspaceTree): DirtyWorkspaceRefusal {
  const paths = [...new Set([...tender.changes.staged, ...tender.changes.unstaged, ...tender.changes.untracked])];
  return {
    kind: "dirty-workspace",
    ...(paths.length === 0 ? {} : { paths }),
    ...(tender.changes.submodules.length === 0 ? {} : { submodules: tender.changes.submodules }),
  };
}

type GitCommitIdentity = Readonly<{ name: string; email: string }>;

export type DeliveryCommitMetadata = Readonly<{
  message: string;
  at: string;
  identity: GitCommitIdentity;
}>;

async function effectiveConfig(
  repository: GitRepository,
  key: "user.name" | "user.email",
): Promise<string | undefined> {
  try {
    const value = (await executeGit(repository, ["config", "--get", key])).toString("utf8").trim();
    return value.length === 0 ? undefined : value;
  } catch (error) {
    if (error instanceof GitPlumbingError && error.status === 1) return undefined;
    throw error;
  }
}

function contractBody(bytes: string): string {
  return `${bytes.replace(/(?:\r\n|\r|\n)+$/u, "")}\n`;
}

export async function prepareDeliveryCommitMetadata(
  repository: GitRepository,
  input: Readonly<{
    contractId: ContractId;
    title: string;
    document: string;
    at: string;
    message?: string;
  }>,
): Promise<DeliveryCommitMetadata> {
  const [name, email] = await Promise.all([
    effectiveConfig(repository, "user.name"),
    effectiveConfig(repository, "user.email"),
  ]);
  const identity =
    name !== undefined && email !== undefined ? { name, email } : { name: "Keiyaku", email: "keiyaku@localhost" };
  const subject = input.message ?? `${input.contractId}: ${input.title}`;
  return {
    message: `${subject}\n\n${contractBody(input.document)}\nKeiyaku-Contract: ${input.contractId}\n`,
    at: input.at,
    identity,
  };
}

/** The Git identity environment for one delivery snapshot commit. */
export function deliveryEnvironment(commit: DeliveryCommitMetadata): NodeJS.ProcessEnv {
  return {
    GIT_AUTHOR_NAME: commit.identity.name,
    GIT_AUTHOR_EMAIL: commit.identity.email,
    GIT_COMMITTER_NAME: commit.identity.name,
    GIT_COMMITTER_EMAIL: commit.identity.email,
    GIT_AUTHOR_DATE: commit.at,
    GIT_COMMITTER_DATE: commit.at,
  };
}

/** Materialize one delivery snapshot commit over the given parents. */
export async function materializeSnapshotCommit(
  repository: GitRepository,
  tree: GitObjectId,
  parents: readonly SnapshotId[],
  message: string | Uint8Array,
  environment: NodeJS.ProcessEnv,
): Promise<SnapshotId> {
  const args = parents.flatMap((parent) => ["-p", gitObjectIdForSnapshot(parent)]);
  const oid = (await executeGit(repository, ["commit-tree", tree, ...args], message, environment))
    .toString("utf8")
    .trim();
  return mintSnapshotId(oid);
}

/** Materialize the tender tree when it contains admitted dirty workspace bytes. */
export async function materializeTenderSnapshot(
  repository: GitRepository,
  tender: TenderCapture,
  commit: DeliveryCommitMetadata,
): Promise<SnapshotId> {
  if (!tender.dirty && tender.mergeHead === undefined) return tender.head;
  const parents = tender.mergeHead === undefined ? [tender.head] : [tender.head, tender.mergeHead];
  return await materializeSnapshotCommit(repository, tender.tree, parents, commit.message, deliveryEnvironment(commit));
}
