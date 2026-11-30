import { realpath, stat } from "node:fs/promises";
import { isAbsolute, normalize } from "node:path";
import { contractId } from "../core/facts/types.js";
import { KeiyakuError } from "../errors.js";
import { withGitDecodeChannel } from "../git/read-observation.js";
import type { RepositoryScope } from "../protocol/operations.js";
import { readContractMembershipAt, type ContractMembership } from "../protocol/read/status.js";
import type { ContractResolution, ContractResolveInput } from "./contract-types.js";
import { requireInput } from "./input.js";
import { readContractValue } from "./outcome.js";

function matchContractWorktree(rows: readonly ContractMembership[], cwd: string): readonly ContractMembership[] {
  return rows.filter(
    (row) => row.phase === "bound" && "path" in row.workspace && normalize(row.workspace.path) === cwd,
  );
}

function readContractCandidates(scope: RepositoryScope): Promise<readonly ContractMembership[]> {
  return withGitDecodeChannel(scope, (channel) => readContractMembershipAt(scope, channel));
}

export async function resolveContract(
  scope: RepositoryScope,
  input: ContractResolveInput,
): Promise<ContractResolution> {
  const values = requireInput(input, "Keis.resolve input", ["selector", "cwd"]);
  const selector = values.selector;
  if (selector !== undefined && typeof selector !== "string")
    throw new KeiyakuError("invalid-input", "selector must be a string");
  const suppliedCwd = values.cwd;
  if (suppliedCwd !== undefined && (typeof suppliedCwd !== "string" || !isAbsolute(suppliedCwd)))
    throw new KeiyakuError("invalid-input", "cwd must be an absolute directory coordinate");
  let cwd = scope.invocationWorktree;
  if (typeof suppliedCwd === "string") {
    try {
      cwd = await realpath(suppliedCwd);
      if (!(await stat(cwd)).isDirectory()) throw new TypeError("cwd must be a directory");
    } catch (cause) {
      throw new KeiyakuError("invalid-input", "cwd must be an absolute directory coordinate", { cause });
    }
  }
  if (selector !== undefined) {
    try {
      return { kind: "resolved", id: contractId(selector) };
    } catch (error) {
      return {
        kind: "refused",
        refusal: {
          kind: "invalid-selector",
          selector,
          diagnostic: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }
  const rows = await readContractValue(() => readContractCandidates(scope));
  const candidates = matchContractWorktree(rows, cwd);
  if (candidates.length === 1) return { kind: "resolved", id: candidates[0]!.id };
  return {
    kind: "refused",
    refusal: candidates.length === 0 ? { kind: "no-contextual-match", cwd } : { kind: "ambiguous-selector", cwd },
  };
}
