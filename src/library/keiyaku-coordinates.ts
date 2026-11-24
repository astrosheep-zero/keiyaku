import { KeiyakuError, isKeiyakuError } from "../errors.js";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { World, type WorldRoot } from "../world.js";
import { Repo } from "./repo.js";
import type { ContractId } from "../core/facts/types.js";

export function usageError(message: string): KeiyakuError {
  return new KeiyakuError("invalid-input", message, { code: "usage" });
}

declare module "../errors.js" {
  interface KeiyakuError {
    readonly contract?: ContractId;
  }
  interface KeiyakuErrorOptions extends Pick<KeiyakuError, "contract"> {}
}
export function arcDocumentError(contract: ContractId, cause: Error): KeiyakuError {
  return new KeiyakuError("invalid-input", cause.message, { code: "arc-document", cause, contract });
}

export type InvocationCoordinates = Readonly<{
  cwd: string;
  repo?: Repo;
  contractWorktree?: string;
  world: WorldRoot | null;
  candidateWorld: WorldRoot | null;
  establishWorld: () => Promise<WorldRoot>;
}>;

type RepoDiscovery = Readonly<{ kind: "present"; repo: Repo }> | Readonly<{ kind: "absent"; error: KeiyakuError }>;

function contractCoordinates(
  repo: Repo | undefined,
  invocation: Repo | undefined,
): Pick<InvocationCoordinates, "repo" | "contractWorktree"> {
  if (repo === undefined) return {};
  return invocation?.root === repo.root ? { repo, contractWorktree: invocation.cwd } : { repo };
}

async function discoverRepo(path: string, gitPath?: string): Promise<RepoDiscovery> {
  try {
    return { kind: "present", repo: await Repo.at(path, { ...(gitPath === undefined ? {} : { gitPath }) }) };
  } catch (error) {
    if (isKeiyakuError(error, "no-git-world")) return { kind: "absent", error };
    throw error;
  }
}

export async function invocationCoordinates(
  input: Readonly<{
    cwd: string;
    repo?: string;
    environment: Readonly<Record<string, string | undefined>>;
    use: "none" | "optional" | "required";
    contractWait?: boolean;
  }>,
): Promise<InvocationCoordinates> {
  const gitPath = input.environment.KEIYAKU_GIT_PATH;
  if (gitPath !== undefined && gitPath.trim() === "") throw usageError("KEIYAKU_GIT_PATH requires a nonblank value");
  let cwd: string;
  try {
    cwd = await realpath(input.cwd);
  } catch {
    throw usageError(`invocation cwd is not an existing directory: ${input.cwd}`);
  }
  const invocation = input.contractWait === true ? undefined : await discoverRepo(cwd, gitPath);
  const selected =
    input.repo === undefined && invocation !== undefined
      ? invocation
      : await discoverRepo(input.repo === undefined ? cwd : resolve(cwd, input.repo), gitPath);
  if (input.use === "required" && selected.kind === "absent") throw selected.error;
  const repo = input.use !== "none" && selected.kind === "present" ? selected.repo : undefined;
  if (input.contractWait === true) {
    return {
      cwd,
      ...(repo === undefined ? {} : { repo }),
      world: null,
      candidateWorld: null,
      establishWorld: async () => {
        throw new Error("Contract wait has no World");
      },
    };
  }
  const worldRepo = invocation?.kind === "present" ? invocation.repo : undefined;
  try {
    const world = await World.resolve({ cwd, ...(worldRepo === undefined ? {} : { repositoryRoot: worldRepo.root }) });
    return {
      cwd,
      ...contractCoordinates(repo, worldRepo),
      world: world.root,
      candidateWorld: world.candidate,
      establishWorld: async () => {
        try {
          return await world.establish();
        } catch (error) {
          if (isKeiyakuError(error, "invalid-world")) throw usageError(error.message);
          throw error;
        }
      },
    };
  } catch (error) {
    if (isKeiyakuError(error, "invalid-world")) throw usageError(error.message);
    throw error;
  }
}
