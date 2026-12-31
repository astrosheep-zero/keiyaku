import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { KeiyakuError } from "../errors.js";
import { currentBranch, repositoryAt } from "../git/repository.js";
import type { RepositoryScope } from "../protocol/operations.js";
import { optionalNonblank, requireInput } from "./input.js";

/** One explicit worktree coordinate. The caller resolves relative and ambient spellings, never this edge. */
export type RepoAtOptions = Readonly<{ gitPath?: string }>;

const REPO_HANDLE = Symbol("Repo handle");
const REPO_SCOPES = new WeakMap<object, RepositoryScope>();

async function resolvePinnedScope(values: Record<string, unknown>): Promise<RepositoryScope> {
  const path = values.path;
  if (typeof path !== "string" || path.trim().length === 0)
    throw new KeiyakuError("invalid-input", "repository path must be a nonblank string");
  if (!isAbsolute(path)) throw new KeiyakuError("invalid-input", `repository path must be absolute: ${path}`);
  const gitPath = optionalNonblank(values.gitPath, "Git executable path");
  return await repositoryAt(await realpath(path), gitPath);
}

/** One Git world shared by its worktrees; it is coordinate proof and branch observation only. */
export class Repo {
  readonly root: string;
  readonly cwd: string;

  private constructor(token: typeof REPO_HANDLE, scope: RepositoryScope) {
    if (token !== REPO_HANDLE) throw new TypeError("Repo handles are created by Repo.at");
    this.root = scope.primaryWorktree;
    this.cwd = scope.invocationWorktree;
    REPO_SCOPES.set(this, scope);
    Object.freeze(this);
  }

  static async at(path: string, options?: RepoAtOptions): Promise<Repo> {
    const values = options === undefined ? {} : requireInput(options, "Repo.at options", ["gitPath"]);
    return new Repo(REPO_HANDLE, await resolvePinnedScope({ ...values, path }));
  }

  async currentBranch(): Promise<string | null> {
    return await currentBranch(scopeForRepo(this));
  }
}

export function scopeForRepo(value: unknown): RepositoryScope {
  if (!(value instanceof Repo)) throw new KeiyakuError("invalid-input", "repo must be a Repo");
  const scope = REPO_SCOPES.get(value);
  if (scope === undefined) throw new TypeError("repo must be a Repo");
  return scope;
}
