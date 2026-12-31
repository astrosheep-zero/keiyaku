import { authorityCorruptionError } from "../core/facts/errors.js";
import { randomUUID } from "node:crypto";
import { access, lstat, readFile, realpath, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { ContractId, SnapshotId } from "../core/facts/types.js";
import {
  contractPhysicalName,
  gitObjectId,
  gitObjectIdForSnapshot,
  mintSnapshotId,
  type GitObjectId,
} from "./identity.js";
import { executeGit, GitPlumbingError, withPrivateGitIndex, type GitRepository } from "./process.js";
import {
  decodeGitNameOnly,
  decodeGitNumstat,
  HANDOFF_RECEIPT_REF_NAMESPACE,
  readBlob,
  readRef,
  readRefs,
  worktreeGitDirectory,
  writeBlob,
  type GitRefUpdate,
} from "./repository.js";
import type { GitReadObservation } from "./read-observation.js";

const WORKTREE_DIRECTORY = [".keiyaku", "wt"] as const;

type WorkspaceChanges = Readonly<{
  staged: readonly string[];
  unstaged: readonly string[];
  untracked: readonly string[];
  submodules: readonly string[];
}>;

export type WorkspaceTree = Readonly<{
  tree: GitObjectId;
  head: SnapshotId;
  at: string;
  dirty: boolean;
  changes: WorkspaceChanges;
  unmergedPaths: readonly string[];
}>;

export function worktreePath(repository: GitRepository, place: string): string {
  return resolve(repository.primaryWorktree, ...WORKTREE_DIRECTORY, place);
}

/** Install the captured handoff base without overwriting live worktree bytes. */
export async function installConflictHandoffBase(
  repository: GitRepository,
  workspace: string,
  previous: SnapshotId,
  snapshot: SnapshotId,
): Promise<void> {
  await executeGit(repository, ["-C", workspace, "update-ref", "--no-deref", "HEAD", snapshot, previous]);
  await executeGit(repository, ["-C", workspace, "read-tree", snapshot]);
}

function workspaceAdminArgs(workspace: string, admin: string): readonly string[] {
  return ["-C", workspace, "--git-dir", admin, "--work-tree", workspace];
}

async function workspaceRevision(
  repository: GitRepository,
  workspaceArgs: readonly string[],
  revision: string,
): Promise<SnapshotId | null> {
  try {
    const value = (await executeGit(repository, [...workspaceArgs, "rev-parse", "--verify", "--quiet", revision]))
      .toString("utf8")
      .trim();
    return value.length === 0 ? null : mintSnapshotId(value);
  } catch (error) {
    if (error instanceof GitPlumbingError && error.status === 1) return null;
    throw error;
  }
}

/** Prove the appointed linked admin directory, not a containing checkout. */
async function linkedWorkspaceAdmin(repository: GitRepository, workspace: string): Promise<string | null> {
  const admin = await worktreeGitDirectory(repository, workspace);
  if (
    dirname(admin) !== join(repository.commonDirectory, "worktrees") ||
    (await realpath(workspace)) !== resolve(workspace)
  ) return null;
  const reverse = (await readFile(join(admin, "gitdir"), "utf8")).trim();
  return (await realpath(resolve(admin, reverse))) === join(workspace, ".git") ? admin : null;
}

async function requireWorkspaceIndex(index: string): Promise<void> {
  // Git treats a missing index as empty; it is not evidence of a conflict-free workspace.
  if (!(await stat(index)).isFile()) throw new Error(`Cannot read linked Git index at ${index}`);
}

async function workspaceOperationState(
  repository: GitRepository,
  workspace: string,
  gitDirectory: string,
): Promise<Readonly<{ other: boolean; unmerged: boolean }>> {
  const paths = ["rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD", "REVERT_HEAD"];
  const other = await Promise.all(
    paths.map(async (path) => {
      try {
        await access(join(gitDirectory, path));
        return true;
      } catch {
        return false;
      }
    }),
  );
  const unmerged = (
    await executeGit(repository, [...workspaceAdminArgs(workspace, gitDirectory), "ls-files", "--unmerged", "-z"])
  ).length > 0;
  return { other: other.some(Boolean), unmerged };
}

function fields(record: string, count: number): readonly string[] {
  const result: string[] = [];
  let start = 0;
  while (result.length < count - 1) {
    const separator = record.indexOf(" ", start);
    if (separator < 0) throw new Error(`malformed workspace status record: ${record}`);
    result.push(record.slice(start, separator));
    start = separator + 1;
  }
  result.push(record.slice(start));
  return result;
}

type WorkspaceStatus = WorkspaceChanges & Readonly<{ unmergedPaths: readonly string[] }>;

async function workspaceStatus(repository: GitRepository, workspace: string): Promise<WorkspaceStatus> {
  const records = (
    await executeGit(
      repository,
      ["-C", workspace, "status", "--porcelain=v2", "-z", "--untracked-files=all", "--ignore-submodules=none"],
      undefined,
      { GIT_OPTIONAL_LOCKS: "0" },
    )
  )
    .toString("utf8")
    .split("\0");
  const staged = new Set<string>();
  const unstaged = new Set<string>();
  const untracked = new Set<string>();
  const submodules = new Set<string>();
  const unmerged = new Set<string>();

  for (let index = 0; index < records.length - 1; index += 1) {
    const record = records[index]!;
    const kind = record[0];
    if (kind === "?") {
      untracked.add(fields(record, 2)[1]!);
      continue;
    }
    if (kind === "1" || kind === "2" || kind === "u") {
      const parts = fields(record, kind === "1" ? 9 : kind === "2" ? 10 : 11);
      const xy = parts[1]!;
      const sub = parts[2]!;
      const path = parts.at(-1)!;
      if (kind === "u") unmerged.add(path);
      if (xy[0] !== ".") staged.add(path);
      if (xy[1] !== ".") unstaged.add(path);
      if (sub.startsWith("S") && (sub[2] !== "." || sub[3] !== ".")) submodules.add(path);
      if (kind === "2") {
        const origin = records[index + 1];
        if (origin === undefined) throw new Error("renamed workspace status record is missing its origin path");
        if (xy[0] !== ".") staged.add(origin);
        if (xy[1] !== ".") unstaged.add(origin);
        index += 1;
      }
      continue;
    }
    throw new Error(`unknown workspace status record: ${record}`);
  }

  return {
    staged: [...staged].sort(),
    unstaged: [...unstaged].sort(),
    untracked: [...untracked].sort(),
    submodules: [...submodules].sort(),
    unmergedPaths: [...unmerged].sort(),
  };
}

/** Observe MERGE_HEAD in an appointed workspace, or undefined when absent. */
export async function workspaceMergeHead(
  repository: GitRepository,
  workspace: string,
): Promise<SnapshotId | undefined> {
  try {
    return mintSnapshotId(
      (await executeGit(repository, ["-C", workspace, "rev-parse", "-q", "--verify", "MERGE_HEAD"]))
        .toString("utf8")
        .trim(),
    );
  } catch (error) {
    if (error instanceof GitPlumbingError && error.status === 1) return undefined;
    throw error;
  }
}

/** True when the appointed workspace already has Git MERGE_HEAD. */
export async function workspaceMergeStatePresent(repository: GitRepository, workspace: string): Promise<boolean> {
  if ((await workspaceMergeHead(repository, workspace)) !== undefined) return true;
  const gitDirectory = await worktreeGitDirectory(repository, workspace);
  const operation = await workspaceOperationState(repository, workspace, gitDirectory);
  return operation.other || operation.unmerged;
}

/** Sorted unique unmerged index paths from porcelain status. */
export async function unmergedWorkspacePaths(repository: GitRepository, workspace: string): Promise<readonly string[]> {
  return (await workspaceStatus(repository, workspace)).unmergedPaths;
}

export type ConflictRecovery = Readonly<{
  materialize: Readonly<{ kind: "deliver"; materializeConflict: true; includeDirty: true }>;
  deliver: Readonly<{ kind: "deliver"; includeDirty: true }>;
}>;

export const conflictRecovery: ConflictRecovery = Object.freeze({
  materialize: { kind: "deliver", materializeConflict: true, includeDirty: true },
  deliver: { kind: "deliver", includeDirty: true },
});

export type WorktreeWorkspace = Readonly<{ kind: "worktree"; path: string }>;
export type ContractWorkspaceObservation =
  | Readonly<{ kind: "clean" | "dirty"; conflicts?: readonly string[] }>
  | Readonly<{ kind: "unavailable" }>
  | Readonly<{ kind: "failed"; diagnostic: string }>;
export type ContractTargetLag =
  | Readonly<{ kind: "none" }>
  | Readonly<{ kind: "unknown"; subject?: WorktreeWorkspace }>
  | Readonly<{ kind: "counted"; behind: number; subject?: WorktreeWorkspace }>;

export async function observeWorkspace(
  repository: GitRepository,
  workspace: string,
): Promise<ContractWorkspaceObservation> {
  let index: string;
  try {
    const admin = await linkedWorkspaceAdmin(repository, workspace);
    if (admin === null) throw new Error(`Cannot prove linked Git worktree at ${workspace}`);
    index = join(admin, "index");
    await requireWorkspaceIndex(index);
  } catch (error) {
    if (error instanceof GitPlumbingError) return { kind: "unavailable" };
    return { kind: "failed", diagnostic: error instanceof Error ? error.message : String(error) };
  }
  try {
    const status = await workspaceStatus(repository, workspace);
    const head = await workspaceMergeHead(repository, workspace);
    try {
      await requireWorkspaceIndex(index);
    } catch (error) {
      return { kind: "failed", diagnostic: error instanceof Error ? error.message : String(error) };
    }
    const dirty = Object.values(status).some((paths) => paths.length > 0);
    return {
      kind: dirty ? "dirty" : "clean",
      ...(head === undefined && status.unmergedPaths.length === 0 ? {} : { conflicts: status.unmergedPaths }),
    };
  } catch (error) {
    if (!(error instanceof GitPlumbingError)) throw error;
    return { kind: "unavailable" };
  }
}

export async function observeTargetLag(
  repository: GitRepository,
  workspace: string,
  head: SnapshotId | null | undefined,
): Promise<ContractTargetLag> {
  if (head === undefined) return { kind: "none" };
  const subject = { kind: "worktree" as const, path: resolve(workspace) };
  if (head === null) return { kind: "unknown", subject };
  try {
    const text = (await executeGit(repository, ["-C", workspace, "rev-list", "--count", `HEAD..${head}`]))
      .toString("utf8")
      .trim();
    if (!/^[0-9]+$/u.test(text)) return { kind: "unknown", subject };
    return { kind: "counted", behind: Number(text), subject };
  } catch (error) {
    if (!(error instanceof GitPlumbingError)) throw error;
    return { kind: "unknown", subject };
  }
}

/** Capture tracked and untracked workspace bytes without changing its real index. */
export async function captureWorkspaceTree(repository: GitRepository, workspace: string): Promise<WorkspaceTree> {
  const identities = (await executeGit(repository, ["-C", workspace, "show", "-s", "--format=%H%n%T%n%cI", "HEAD"]))
    .toString("utf8")
    .split("\n");
  if (
    identities.length !== 4 ||
    identities[0] === undefined ||
    identities[1] === undefined ||
    identities[2] === undefined ||
    identities[3] !== ""
  ) {
    throw new Error("workspace HEAD/tree/time resolution returned an unexpected shape");
  }
  const head = mintSnapshotId(identities[0]);
  const tree = gitObjectId(identities[1], "workspace tree");
  const at = identities[2];
  if (Number.isNaN(Date.parse(at))) throw new Error("workspace HEAD has an invalid committer timestamp");
  const { unmergedPaths, ...changes } = await workspaceStatus(repository, workspace);
  const dirty = changes.staged.length > 0 || changes.unstaged.length > 0 || changes.untracked.length > 0;
  const capture = { head, at, dirty, changes, unmergedPaths };
  if (!dirty) return { tree, ...capture };

  return await withPrivateGitIndex(async (environment) => {
    await executeGit(
      repository,
      ["-C", workspace, "-c", "core.splitIndex=false", "read-tree", gitObjectId(head)],
      undefined,
      environment,
    );
    await executeGit(
      repository,
      ["-C", workspace, "-c", "core.splitIndex=false", "add", "--all"],
      undefined,
      environment,
    );
    return {
      tree: gitObjectId(
        (
          await executeGit(
            repository,
            ["-C", workspace, "-c", "core.splitIndex=false", "write-tree"],
            undefined,
            environment,
          )
        )
          .toString("utf8")
          .trim(),
        "workspace tree",
      ),
      ...capture,
    };
  });
}

const handoffRefFor = (contractId: ContractId, place: string) =>
  `${HANDOFF_RECEIPT_REF_NAMESPACE}/${contractPhysicalName(contractId)}/${place}`;

type HandoffReceipt = Readonly<{
  version: 1;
  contractId: ContractId;
  place: string;
  workspace: string;
  head: SnapshotId;
  mergeHead: SnapshotId;
  consumed: boolean;
  /** Opaque identity of this one issuance; older receipts predate it. */
  issuance?: string;
}>;
type StoredHandoffReceipt = Readonly<{ receipt: HandoffReceipt; ref: string; oid: string }>;

export type HandoffReceiptCoordinate = Readonly<{
  contractId: ContractId;
  place: string;
  workspace: string;
}>;

export type ConflictHandoff = Readonly<{ base: SnapshotId; mergeHead: SnapshotId }>;

type HandoffRetirement =
  | Readonly<{ kind: "absent" | "active" | "orphan-retired" | "retired" }>
  | Readonly<{ kind: "retained"; reason: "receipt-mismatch" | "operation-in-progress"; consumed?: boolean }>;

function receiptFor(value: unknown): HandoffReceipt {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("handoff receipt is malformed");
  const record = value as Record<string, unknown>;
  if (
    record.version !== 1 ||
    typeof record.contractId !== "string" ||
    typeof record.place !== "string" ||
    typeof record.workspace !== "string" ||
    typeof record.head !== "string" ||
    typeof record.mergeHead !== "string" ||
    (record.issuance !== undefined && (typeof record.issuance !== "string" || record.issuance.length === 0)) ||
    (record.consumed !== undefined && record.consumed !== true)
  ) {
    throw new Error("handoff receipt is malformed");
  }
  return {
    version: 1,
    contractId: record.contractId as ContractId,
    place: record.place,
    workspace: resolve(record.workspace),
    head: mintSnapshotId(record.head),
    mergeHead: mintSnapshotId(record.mergeHead),
    consumed: record.consumed === true,
    ...(record.issuance === undefined ? {} : { issuance: record.issuance }),
  };
}

function handoffReceiptBytes(receipt: HandoffReceipt, consumed: boolean): string {
  return `${JSON.stringify({
    version: receipt.version,
    contractId: receipt.contractId,
    place: receipt.place,
    workspace: receipt.workspace,
    head: receipt.head,
    mergeHead: receipt.mergeHead,
    ...(receipt.issuance === undefined ? {} : { issuance: receipt.issuance }),
    ...(consumed ? { consumed: true } : {}),
  })}\n`;
}

function receiptMatches(receipt: HandoffReceipt, coordinate: HandoffReceiptCoordinate): boolean {
  return (
    receipt.contractId === coordinate.contractId &&
    receipt.place === coordinate.place &&
    receipt.workspace === resolve(coordinate.workspace)
  );
}

async function removeHandoffReceipt(repository: GitRepository, stored: StoredHandoffReceipt): Promise<void> {
  await executeGit(repository, ["update-ref", "--no-deref", "-d", stored.ref, stored.oid]);
}

export async function recordConflictHandoff(
  repository: GitRepository,
  input: Readonly<{
    contractId: ContractId;
    place: string;
    workspace: string;
    head: SnapshotId;
    mergeHead: SnapshotId;
  }>,
): Promise<void> {
  const ref = handoffRefFor(input.contractId, input.place);
  const existing = await readRef(repository, ref);
  if (existing !== null) throw new Error("a conflict handoff receipt is already active");
  const receipt: HandoffReceipt = {
    version: 1,
    contractId: input.contractId,
    place: input.place,
    workspace: resolve(input.workspace),
    head: input.head,
    mergeHead: input.mergeHead,
    consumed: false,
    issuance: randomUUID(),
  };
  const oid = await writeBlob(repository, handoffReceiptBytes(receipt, false));
  await executeGit(repository, ["update-ref", "--no-deref", ref, oid, "0".repeat(oid.length)]);
}

/** Read selected handoff refs once and decode their receipts through the call's blob channel. */
export async function readConflictHandoffs(
  repository: GitRepository,
  readBlobs: GitReadObservation["readBlobs"],
  coordinates: readonly HandoffReceiptCoordinate[],
): Promise<ReadonlyMap<ContractId, ConflictHandoff>> {
  const byRef = new Map<string, HandoffReceiptCoordinate>();
  for (const coordinate of coordinates) byRef.set(handoffRefFor(coordinate.contractId, coordinate.place), coordinate);
  if (byRef.size === 0) return new Map();
  const resolved = await readRefs(repository, [...byRef.keys()]);
  const present = [...resolved].flatMap(([ref, oid]) => (oid === null ? [] : [{ ref, oid }]));
  const blobs = await readBlobs(present.map(({ oid }) => oid));
  const handoffs = new Map<ContractId, ConflictHandoff>();
  for (const { ref, oid } of present) {
    const result = blobs.get(oid);
    if (result?.kind !== "present") throw authorityCorruptionError(`Git handoff receipt is missing: ${ref}`);
    const receipt = receiptFor(JSON.parse(result.bytes.toString("utf8")));
    const coordinate = byRef.get(ref)!;
    if (!receiptMatches(receipt, coordinate)) continue;
    handoffs.set(coordinate.contractId, { base: receipt.head, mergeHead: receipt.mergeHead });
  }
  return handoffs;
}

type ObservedHandoff =
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "active"; stored: StoredHandoffReceipt; gitDirectory: string }>
  | Readonly<{ kind: "orphan"; stored: StoredHandoffReceipt }>
  | Extract<HandoffRetirement, { kind: "retained" }>;

/** Classify receipt ownership without retiring the merge or its receipt. */
export async function observeConflictHandoff(
  repository: GitRepository,
  input: HandoffReceiptCoordinate,
  captured?: Pick<HandoffReceipt, "head" | "mergeHead">,
): Promise<ObservedHandoff> {
  const ref = handoffRefFor(input.contractId, input.place);
  const oid = await readRef(repository, ref);
  if (oid === null) return { kind: "absent" };
  const gitDirectory = await linkedWorkspaceAdmin(repository, input.workspace).catch((error: unknown) => {
    repository.signal?.throwIfAborted();
    if (error instanceof GitPlumbingError || (error instanceof Error && "syscall" in error)) return null;
    throw error;
  });
  // A matching ref name alone does not authorize reading the receipt or inspecting Git operation state.
  if (gitDirectory === null) return { kind: "retained", reason: "receipt-mismatch" };
  const receipt = receiptFor(JSON.parse((await readBlob(repository, oid)).toString("utf8")));
  if (!receiptMatches(receipt, input)) {
    return { kind: "retained", reason: "receipt-mismatch", consumed: receipt.consumed };
  }
  const stored = { receipt, ref, oid };
  const operation = await workspaceOperationState(repository, input.workspace, gitDirectory);
  if (operation.other) return { kind: "retained", reason: "operation-in-progress", consumed: receipt.consumed };
  const args = workspaceAdminArgs(input.workspace, gitDirectory);
  const [head, mergeHead] = await Promise.all([
    workspaceRevision(repository, args, "HEAD"),
    workspaceRevision(repository, args, "MERGE_HEAD"),
  ]);
  if (mergeHead === null) {
    // A consumed receipt proves its own admission, and an absent merge operation means the matching
    // effect is settled. `merge --quit` removes MERGE_HEAD and leaves the caller's unstaged-resolution
    // index entries in place, so that retained user state may not block deleting our own consumed
    // receipt; an unconsumed receipt keeps its operation-in-progress reading, and any foreign
    // operation marker still retains this one.
    if (operation.unmerged && !receipt.consumed)
      return { kind: "retained", reason: "operation-in-progress", consumed: receipt.consumed };
    return { kind: "orphan", stored };
  }
  if (
    head !== receipt.head ||
    mergeHead !== receipt.mergeHead ||
    (captured !== undefined && (captured.head !== head || captured.mergeHead !== mergeHead))
  )
    return { kind: "retained", reason: "receipt-mismatch", consumed: receipt.consumed };
  return { kind: "active", stored, gitDirectory };
}

export async function retireConflictHandoff(
  repository: GitRepository,
  input: HandoffReceiptCoordinate & Readonly<{ consumeUnconsumed: boolean }>,
): Promise<HandoffRetirement> {
  const observed = await observeConflictHandoff(repository, input);
  if (observed.kind === "absent" || observed.kind === "retained") return observed;
  if (observed.kind === "orphan") {
    await removeHandoffReceipt(repository, observed.stored);
    return { kind: "orphan-retired" };
  }
  if (!observed.stored.receipt.consumed && !input.consumeUnconsumed) return { kind: "active" };
  await executeGit(repository, [...workspaceAdminArgs(input.workspace, observed.gitDirectory), "merge", "--quit"]);
  await removeHandoffReceipt(repository, observed.stored);
  return { kind: "retired" };
}

export type ConflictHandoffWitness = Readonly<{
  ref: string;
  oid: string;
  consumedOid: string;
  head: SnapshotId;
  mergeHead: SnapshotId;
}>;

export type ConflictHandoffOwnership =
  | Readonly<{ kind: "unowned" }>
  | Readonly<{ kind: "owned"; witness?: ConflictHandoffWitness }>;

/**
 * Prove the captured operation is this Contract's own handoff and, while it is still unconsumed,
 * materialize the exact consumed receipt that admission publishes atomically.
 */
export async function witnessConflictHandoff(
  repository: GitRepository,
  input: HandoffReceiptCoordinate,
  captured: Readonly<{ head: SnapshotId; mergeHead: SnapshotId }>,
): Promise<ConflictHandoffOwnership> {
  const observed = await observeConflictHandoff(repository, input, captured);
  if (observed.kind !== "active") return { kind: "unowned" };
  const { receipt, ref, oid } = observed.stored;
  if (receipt.consumed) return { kind: "owned" };
  const consumedOid = await writeBlob(repository, handoffReceiptBytes(receipt, true));
  return { kind: "owned", witness: { ref, oid, consumedOid, head: captured.head, mergeHead: captured.mergeHead } };
}

/**
 * Re-prove one captured unconsumed receipt as the live operation it witnessed and prepare the
 * atomic transition to its durable consumed proof. Publication by the admitting delivery consumes it.
 */
export async function consumeConflictHandoff(
  repository: GitRepository,
  input: HandoffReceiptCoordinate,
  captured: ConflictHandoffWitness,
): Promise<Readonly<{ kind: "consume"; update: GitRefUpdate }> | Readonly<{ kind: "skip" }>> {
  const observed = await observeConflictHandoff(repository, input, {
    head: captured.head,
    mergeHead: captured.mergeHead,
  });
  if (
    observed.kind !== "active" ||
    observed.stored.receipt.consumed ||
    observed.stored.ref !== captured.ref ||
    observed.stored.oid !== captured.oid
  )
    return { kind: "skip" };
  return {
    kind: "consume",
    update: { ref: captured.ref, newOid: captured.consumedOid, expectedOid: captured.oid },
  };
}

export type ContractDiffStat = Readonly<{
  insertions: number;
  deletions: number;
}>;

export type BoardWorkspaceInput = Readonly<{
  workspace?: string;
  start: SnapshotId;
  targetRef?: string;
  delivered?: SnapshotId;
}>;

export type BoardWorkspaceObservation = Readonly<{
  diffStat?: ContractDiffStat;
  activityAt?: string;
}>;

const MAX_UNTRACKED_BOARD_FILES = 500;
const MAX_UNTRACKED_TEXT_BYTES = 1_048_576;
const READ_ONLY_GIT_ENV = { GIT_OPTIONAL_LOCKS: "0" } as const;

function countTextLines(bytes: Buffer): number {
  if (bytes.length === 0 || bytes.includes(0)) return 0;
  let lines = 0;
  for (const byte of bytes) if (byte === 0x0a) lines += 1;
  return bytes[bytes.length - 1] === 0x0a ? lines : lines + 1;
}

function latestIso(first: string | undefined, second: string | undefined): string | undefined {
  if (first === undefined) return second;
  if (second === undefined) return first;
  const firstMs = Date.parse(first);
  const secondMs = Date.parse(second);
  if (!Number.isFinite(firstMs)) return second;
  if (!Number.isFinite(secondMs)) return first;
  return secondMs > firstMs ? second : first;
}

async function resolveBoardDiffBase(
  repository: GitRepository,
  workspace: string,
  startOid: string,
  headOid: string,
  targetRef: string | undefined,
): Promise<string> {
  if (targetRef === undefined || headOid === startOid) return startOid;
  try {
    const mergeBase = (
      await executeGit(repository, ["-C", workspace, "merge-base", targetRef, "HEAD"], undefined, READ_ONLY_GIT_ENV)
    )
      .toString("utf8")
      .trim();
    if (mergeBase.length === 0 || mergeBase === startOid) return startOid;
    await executeGit(
      repository,
      ["-C", workspace, "merge-base", "--is-ancestor", startOid, mergeBase],
      undefined,
      READ_ONLY_GIT_ENV,
    );
    return mergeBase;
  } catch {
    return startOid;
  }
}

async function observeUntrackedAndDirty(
  workspace: string,
  dirtyPaths: readonly string[],
  untrackedPaths: readonly string[],
): Promise<Readonly<{ untrackedInsertions: number; mtimeAt?: string }>> {
  let maxMtimeMs = -1;
  let untrackedInsertions = 0;
  const recordMtime = (ms: number): void => {
    if (Number.isFinite(ms) && ms > maxMtimeMs) maxMtimeMs = ms;
  };
  await Promise.all(
    dirtyPaths.slice(0, MAX_UNTRACKED_BOARD_FILES).map(async (relative) => {
      try {
        const info = await lstat(join(workspace, relative));
        recordMtime(info.mtimeMs);
      } catch {
        // Deleted or transient path has no readable mtime.
      }
    }),
  );
  await Promise.all(
    untrackedPaths.slice(0, MAX_UNTRACKED_BOARD_FILES).map(async (relative) => {
      const full = join(workspace, relative);
      try {
        const info = await lstat(full);
        recordMtime(info.mtimeMs);
        if (info.isFile() && info.size > 0 && info.size <= MAX_UNTRACKED_TEXT_BYTES) {
          untrackedInsertions += countTextLines(await readFile(full));
        }
      } catch {
        // Unreadable or transient untracked file is skipped without failing the board.
      }
    }),
  );
  return {
    untrackedInsertions,
    ...(maxMtimeMs > 0 ? { mtimeAt: new Date(maxMtimeMs).toISOString() } : {}),
  };
}

/**
 * Best-effort read-only observation of a Contract's live workspace diffstat and latest activity
 * for the World board. Missing or unreadable workspaces never fail the surrounding board read.
 */
export async function observeBoardWorkspace(
  repository: GitRepository,
  input: BoardWorkspaceInput,
): Promise<BoardWorkspaceObservation> {
  const startOid = gitObjectIdForSnapshot(input.start);
  if (input.workspace !== undefined) {
    try {
      const headRaw = (
        await executeGit(
          repository,
          ["-C", input.workspace, "log", "-1", "--format=%H%n%cI", "HEAD"],
          undefined,
          READ_ONLY_GIT_ENV,
        )
      )
        .toString("utf8")
        .trim();
      const [headOid, commitIsoRaw] = headRaw.split("\n");
      if (headOid !== undefined && headOid.length > 0) {
        const commitAt =
          headOid !== startOid && commitIsoRaw !== undefined && Number.isFinite(Date.parse(commitIsoRaw))
            ? new Date(commitIsoRaw).toISOString()
            : undefined;
        const base = await resolveBoardDiffBase(repository, input.workspace, startOid, headOid, input.targetRef);
        const [numstatRaw, dirtyRaw, untrackedRaw] = await Promise.all([
          executeGit(
            repository,
            ["-C", input.workspace, "diff", "--numstat", "-z", base],
            undefined,
            READ_ONLY_GIT_ENV,
          ),
          executeGit(
            repository,
            ["-C", input.workspace, "diff", "--name-only", "-z", "HEAD"],
            undefined,
            READ_ONLY_GIT_ENV,
          ),
          executeGit(
            repository,
            ["-C", input.workspace, "ls-files", "--others", "--exclude-standard", "-z"],
            undefined,
            READ_ONLY_GIT_ENV,
          ),
        ]);
        const tracked = decodeGitNumstat(numstatRaw);
        const dirty = decodeGitNameOnly(dirtyRaw);
        const untracked = decodeGitNameOnly(untrackedRaw);
        const { untrackedInsertions, mtimeAt } = await observeUntrackedAndDirty(input.workspace, dirty, untracked);
        const activityAt = latestIso(commitAt, mtimeAt);
        return {
          diffStat: { insertions: tracked.insertions + untrackedInsertions, deletions: tracked.deletions },
          ...(activityAt === undefined ? {} : { activityAt }),
        };
      }
    } catch {
      // Fall through to delivered-snapshot fallback when workspace is absent or unreadable.
    }
  }
  if (input.delivered === undefined) return {};
  try {
    const stat = decodeGitNumstat(
      await executeGit(
        repository,
        ["diff", "--numstat", "-z", startOid, gitObjectIdForSnapshot(input.delivered)],
        undefined,
        READ_ONLY_GIT_ENV,
      ),
    );
    return { diffStat: { insertions: stat.insertions, deletions: stat.deletions } };
  } catch {
    return {};
  }
}
