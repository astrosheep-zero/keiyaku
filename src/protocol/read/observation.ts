import type { ContractState, SnapshotId } from "../../core/facts/types.js";
import type { GitRepository } from "../../git/process.js";
import { observeTargetCheckoutShape } from "../../git/target-placement.js";
import type { ContractDetail } from "./status.js";

export type CurrentPhysicalIssue = Readonly<{ kind: "target-checkout-retained" }>;

/** Selected-only pure projection of retained target checkout state. */
export async function observeCurrentPhysicalIssue(
  repository: GitRepository,
  row: Readonly<{
    phase: ContractDetail["phase"];
    target: ContractState["coordinates"]["target"];
    integration: ContractDetail["integration"];
    observedHead: SnapshotId | null;
  }>,
  predecessor?: SnapshotId,
): Promise<CurrentPhysicalIssue | undefined> {
  const target = row.target;
  const integration = row.integration;
  if (row.phase !== "claimed" || target === undefined || integration === undefined || predecessor === undefined)
    return undefined;
  if (row.observedHead !== integration) return undefined;
  const shape = await observeTargetCheckoutShape(repository, { target, predecessor, candidate: integration });
  return shape === "retained" ? { kind: "target-checkout-retained" } : undefined;
}
