import { KeiyakuError, isKeiyakuError } from "../errors.js";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { World, type WorldRoot } from "../world.js";
import { Repo } from "./repo.js";
import type { ContractId } from "../core/facts/types.js";
import type { VerbName } from "./keiyaku-verbs.js";

export type RepoUse = "none" | "optional" | "required" | "world-or-repo";
type Selection = Readonly<{ selector?: string; selectors?: readonly string[]; contract?: string }>;
type RepoPolicy = RepoUse | ((input: Selection) => RepoUse);
const repoPolicies: Record<VerbName, RepoPolicy> = {
  bind: "required",
  amend: "required",
  arc: "required",
  deliver: "required",
  verify: "required",
  review: "required",
  abandon: "required",
  reconcile: ({ selector }) =>
    selector === undefined ? "world-or-repo" : selector.startsWith("kei/") ? "required" : "none",
  region: "required",
  report: "none",
  surveil: "none",
  tell: "none",
  settings: "none",
  nuke: "none",
  "debt.add": "none",
  "debt.addDocument": "none",
  "debt.update": "none",
  "debt.doctor": "none",
  kanshi: "optional",
  whoami: "optional",
  fork: "optional",
  status: ({ selector }) => (selector === undefined || selector.startsWith("kei/") ? "required" : "optional"),
  show: ({ selector }) => (selector?.startsWith("debt/") ? "none" : "required"),
  ls: ({ selector }) =>
    selector === "kei/" ? "required" : selector === "debt/" || selector === "aku/" ? "none" : "optional",
  history: ({ selector }) => (selector === undefined || selector.startsWith("kei/") ? "required" : "none"),
  kill: "none",
  wait: ({ selectors }) => (selectors?.some((selector) => selector.startsWith("kei/")) ? "required" : "none"),
  spawn: ({ contract }) => (contract === undefined ? "none" : "required"),
};

export function acceptsRepo(name: VerbName): boolean {
  return repoPolicies[name] !== "none";
}

export function repoUse(name: VerbName, input: object): RepoUse {
  const policy = repoPolicies[name];
  return typeof policy === "function" ? policy(input as Selection) : policy;
}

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
  world: WorldRoot | null;
  candidateWorld: WorldRoot | null;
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
    if (input.use === "world-or-repo" && repo === undefined && world.root === null && invocation?.kind === "absent")
      throw invocation.error;
    return {
      cwd,
      ...(repo === undefined ? {} : { repo }),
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
