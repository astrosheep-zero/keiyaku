import { isKeiyakuError } from "../errors.js";
import { access, lstat, realpath, rm } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import type { ContractId } from "../core/facts/types.js";
import {
  nukeEmptyPlaceAuthority,
  readPlaceRegister,
  releaseManagedWorktrees,
  withPlaceAuthorityFence,
} from "../workspace-place.js";
import type { WorldRoot } from "../world.js";
import { GitPlumbingError, executeGit, type GitRepository } from "./process.js";
import {
  confirmPrivateStatePublication,
  withPrivateStatePublicationSeat,
  type PrivateStateSeatOutcome,
} from "./private-state-seat.js";
import {
  CANDIDATE_PIN_REF_NAMESPACE,
  DELIVERY_REF_NAMESPACE,
  GIT_REF,
  VERIFICATION_REF_NAMESPACE,
  readRef,
  registeredWorktrees,
  repositoryAt,
  worktreeGitDirectory,
} from "./repository.js";
import { worktreePath } from "./workspace.js";

export class GitResetStopError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitResetStopError";
  }
}

type ManagedEntry = Readonly<{ contract: ContractId; path: string }>;

async function managedCustody(repository: GitRepository): Promise<Readonly<{ entries: readonly ManagedEntry[] }>> {
  const register = await readPlaceRegister(repository);
  return {
    entries: [...register].map(([contract, place]) => ({ contract, path: worktreePath(repository, place) })),
  };
}

function underCommonDirectory(commonDirectory: string, administrationDirectory: string): boolean {
  const suffix = relative(commonDirectory, administrationDirectory);
  return suffix.length > 0 && suffix !== ".." && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix);
}

async function unregisteredResidueBelongsToRepository(repository: GitRepository, path: string): Promise<boolean> {
  let physical;
  try {
    physical = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
  if (!physical.isDirectory() || physical.isSymbolicLink()) return false;
  let administrationDirectory: string;
  try {
    administrationDirectory = await worktreeGitDirectory(repository, path);
  } catch {
    return false;
  }
  try {
    const [common, administration] = await Promise.all([
      realpath(repository.commonDirectory),
      realpath(administrationDirectory),
    ]);
    return underCommonDirectory(common, administration);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** Residue presence follows access: a path whose target is gone is already removed. */
async function residuePresent(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function removeUnregisteredResidue(repository: GitRepository, entry: ManagedEntry): Promise<boolean> {
  if (!(await residuePresent(entry.path))) return true;
  if (!(await unregisteredResidueBelongsToRepository(repository, entry.path))) {
    throw new GitResetStopError(`managed Place path has foreign custody: ${entry.path}`);
  }
  await rm(entry.path, { recursive: true, force: true });
  if (!(await residuePresent(entry.path))) return true;
  throw new GitResetStopError(`managed Place worktree remains present: ${entry.path}`);
}

async function removeManagedWorktree(repository: GitRepository, entry: ManagedEntry): Promise<boolean> {
  const registered = (await registeredWorktrees(repository)).find((candidate) => candidate.path === entry.path);
  if (registered === undefined) return await removeUnregisteredResidue(repository, entry);
  if (registered.branch !== null) return false;
  await executeGit(repository, ["worktree", "remove", "--force", entry.path]);
  if ((await registeredWorktrees(repository)).some((candidate) => candidate.path === entry.path)) {
    throw new GitResetStopError(`managed Place worktree remains registered: ${entry.path}`);
  }
  if (!(await residuePresent(entry.path))) return true;
  throw new GitResetStopError(`managed Place worktree remains present: ${entry.path}`);
}

async function deleteRefAt(repository: GitRepository, ref: string, expectedOid: string): Promise<void> {
  await executeGit(repository, ["update-ref", "--no-deref", "-d", ref, expectedOid]);
}

async function deleteObservedStateRef(
  repository: GitRepository,
  expectedOid: string,
  seat: import("./private-state-seat.js").PrivateStatePublicationSeat,
): Promise<void> {
  try {
    await deleteRefAt(repository, GIT_REF, expectedOid);
    confirmPrivateStatePublication(seat);
    return;
  } catch (error) {
    if (!(error instanceof GitPlumbingError) || error.pid === null || error.pid <= 0 || error.status !== null)
      throw error;
  }
  if ((await readRef(repository, GIT_REF)) === null) {
    confirmPrivateStatePublication(seat);
    return;
  }
  throw new GitResetStopError("state-ref deletion outcome is unknown");
}

async function removeOwnedRefs(repository: GitRepository, onRemoved?: (count: number) => void): Promise<number> {
  let removed = 0;
  const roots = [DELIVERY_REF_NAMESPACE, CANDIDATE_PIN_REF_NAMESPACE, VERIFICATION_REF_NAMESPACE] as const;
  for (const root of roots) {
    const refs = (await executeGit(repository, ["for-each-ref", "--format=%(refname)", root]))
      .toString("utf8")
      .split("\n")
      .filter((ref) => ref.length > root.length && ref.startsWith(`${root}/`));
    for (const ref of refs) {
      const oid = await readRef(repository, ref);
      if (oid !== null) {
        await deleteRefAt(repository, ref, oid);
        removed += 1;
        onRemoved?.(1);
      }
    }
  }
  return removed;
}

export async function nukeGit(
  world: WorldRoot,
  gitPath = "git",
  options?: Readonly<Pick<GitRepository, "onPrivateStateSeatContention" | "onPrivateStateSeatClose">>,
  progress?: (confirmed: Readonly<{ refs?: number; worktrees?: number }>) => void,
): Promise<PrivateStateSeatOutcome<Readonly<{ refs: number; worktrees: number }>>> {
  let repository: GitRepository;
  try {
    repository = { ...(await repositoryAt(world, gitPath)), ...options };
  } catch (error) {
    if (isKeiyakuError(error, "no-git-world")) return { value: { refs: 0, worktrees: 0 } };
    throw error;
  }
  return await withPlaceAuthorityFence(repository, async (placeFence) => {
    const custody = await managedCustody(repository);
    return await withPrivateStatePublicationSeat(repository, async (seat) => {
      let refs = 0;
      let worktrees = 0;
      const state = await readRef(repository, GIT_REF);
      if (state !== null) {
        await deleteObservedStateRef(repository, state, seat);
        refs += 1;
        progress?.({ refs: 1 });
      }

      for (const entry of custody.entries) {
        if (await removeManagedWorktree(repository, entry)) {
          worktrees += 1;
          progress?.({ worktrees: 1 });
          await releaseManagedWorktrees(repository, [entry.contract], placeFence);
        }
      }
      await nukeEmptyPlaceAuthority(repository, placeFence);
      const ownedRefs = await removeOwnedRefs(repository, (count) => progress?.({ refs: count }));
      refs += ownedRefs;
      return { refs, worktrees };
    });
  });
}
