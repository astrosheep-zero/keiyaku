import { KeiyakuError, isKeiyakuError } from "../errors.js";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { World, type WorldRoot } from "../world.js";
import { Repo } from "./repo.js";
import type { RepoUse } from "./repo-policy.js";

export { acceptsRepo, repoUse, type RepoUse } from "./repo-policy.js";

export function usageError(message: string): KeiyakuError {
  return new KeiyakuError("invalid-input", message, { code: "usage" });
}

export type InvocationCoordinates = Readonly<{
  cwd: string;
  repo?: Repo;
  world: WorldRoot | null;
  establishWorld: () => Promise<WorldRoot>;
}>;

type RepoDiscovery = Readonly<{ kind: "present"; repo: Repo }> | Readonly<{ kind: "absent"; error: KeiyakuError }>;

async function discoverRepo(path: string, gitPath?: string): Promise<RepoDiscovery> {
  try {
    return { kind: "present", repo: await Repo.at(path, { ...(gitPath === undefined ? {} : { gitPath }) }) };
  } catch (error) {
    if (isKeiyakuError(error, "no-git-world")) return { kind: "absent", error };
    throw error;
  }
}

type CoordinateInput = Readonly<{
  cwd: string;
  repo?: string;
  environment: Readonly<Record<string, string | undefined>>;
  use: RepoUse;
  contractWait?: boolean;
}>;

async function selectRepo(input: CoordinateInput, cwd: string, invocation?: RepoDiscovery): Promise<Repo | undefined> {
  if (input.use === "none") return undefined;
  const gitPath = input.environment.KEIYAKU_GIT_PATH;
  const selected =
    input.repo === undefined
      ? (invocation ?? (await discoverRepo(cwd, gitPath)))
      : await discoverRepo(resolve(cwd, input.repo), gitPath);
  if (selected.kind === "present") return selected.repo;
  if (input.use === "required" || input.repo !== undefined) throw selected.error;
  return undefined;
}

export async function invocationCoordinates(input: CoordinateInput): Promise<InvocationCoordinates> {
  const gitPath = input.environment.KEIYAKU_GIT_PATH;
  if (gitPath !== undefined && gitPath.trim() === "") throw usageError("KEIYAKU_GIT_PATH requires a nonblank value");
  let cwd: string;
  try {
    cwd = await realpath(input.cwd);
  } catch {
    throw usageError(`invocation cwd is not an existing directory: ${input.cwd}`);
  }
  const invocation = input.contractWait === true ? undefined : await discoverRepo(cwd, gitPath);
  const repo = await selectRepo(input, cwd, invocation);
  const worldRepo = invocation?.kind === "present" ? invocation.repo : undefined;
  const world =
    input.contractWait === true
      ? undefined
      : await World.resolve({
          cwd,
          ...(worldRepo === undefined ? {} : { repositoryRoot: worldRepo.root }),
        }).catch(worldUsageError);
  if (input.use === "world-or-repo" && repo === undefined && world?.root === null && invocation?.kind === "absent")
    throw invocation.error;
  return {
    cwd,
    ...(repo === undefined ? {} : { repo }),
    world: world?.root ?? null,
    establishWorld: async () => {
      if (world === undefined) throw new Error("Contract wait has no World");
      return world.establish().catch(worldUsageError);
    },
  };
}

function worldUsageError(error: unknown): never {
  if (isKeiyakuError(error, "invalid-world")) throw usageError(error.message);
  throw error;
}
