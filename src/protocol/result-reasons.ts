import { z } from "zod";
import type { ContractId, SnapshotId } from "../core/facts/types.js";
import type { IntegrationPreparationRefusal } from "../git/integration.js";
import { targetWorkspaceCauseSchema, type TargetWorkspaceRefusal } from "../git/target.js";
import type { MechanicalPreparationRefusal } from "./deliver.js";
import type { ProtocolTerminal } from "./run.js";

export const executionIssueSchema = z
  .strictObject({
    kind: z.literal("execution-stopped"),
    reason: z.enum(["cancelled", "failed"]),
    diagnostic: z.string().min(1),
  })
  .readonly();
export type ExecutionIssue = z.output<typeof executionIssueSchema>;
export type ActiveReason = Readonly<{ kind: "contract-missing" | "terminal" }>;
export type DeclarationReason = Readonly<{ kind: "verification-declaration-invalid" }>;
export type TargetLifecycleReason = Readonly<{
  kind: "target-contract-missing" | "target-contract-terminal";
  targetContractId: ContractId;
}>;
export type TargetWorkspaceReason = Readonly<{
  kind: "target-workspace-unavailable";
  targetContractId: ContractId;
  reason: z.output<typeof targetWorkspaceCauseSchema>;
}>;
export type Retry =
  | Readonly<{ kind: "retry"; reason: "exhausted" | "collision" }>
  | Readonly<{ kind: "retry"; reason: "publication-failed"; diagnostic: string }>;
export function compactRetry(reason: ProtocolTerminal): Retry {
  return reason.kind === "publication-failed"
    ? { kind: "retry", reason: reason.kind, diagnostic: reason.diagnostic }
    : { kind: "retry", reason: reason.kind };
}
export type IntegrationProblem =
  | Readonly<{ kind: "not-based-on-target" | "unrelated-histories"; targetHead: SnapshotId }>
  | Readonly<{
      kind: "integration-conflict";
      targetHead: SnapshotId;
      conflictPaths: readonly string[];
    }>
  | Readonly<{ kind: "integration-unsupported" }>;
export type WorktreeMissingReason = Readonly<{ kind: "worktree-missing" }>;
export type PreparationReason =
  | TargetWorkspaceReason
  | Readonly<{ kind: "target-missing" }>
  | WorktreeMissingReason
  | Readonly<{
      kind: "dirty-workspace";
      paths?: readonly string[];
      submodules?: readonly string[];
    }>
  | IntegrationProblem;
export type CheckoutCollision = Readonly<{
  kind: "checkout-not-followable";
  target: string;
  path: string;
  paths: readonly string[];
}>;

type IntegrationFailure = Extract<IntegrationPreparationRefusal, { kind: "integration-failed" }>;
type IntegrationReason = Exclude<IntegrationProblem, { kind: "integration-unsupported" }>;

/** Only the two reasons whose evidence changes at the public boundary. */
export function compactReason(reason: TargetWorkspaceRefusal): TargetWorkspaceReason;
export function compactReason(
  reason: TargetWorkspaceRefusal | IntegrationFailure,
): TargetWorkspaceReason | IntegrationReason;
export function compactReason(
  reason: TargetWorkspaceRefusal | IntegrationFailure,
): TargetWorkspaceReason | IntegrationReason {
  if (reason.kind === "target-workspace-unavailable")
    return { kind: reason.kind, targetContractId: reason.contractId, reason: reason.reason };
  if (reason.reason === "conflict")
    return { kind: "integration-conflict", targetHead: reason.targetHead, conflictPaths: reason.conflictPaths };
  return { kind: reason.reason, targetHead: reason.targetHead };
}

export function compactPreparationReason(reason: MechanicalPreparationRefusal): PreparationReason {
  return reason.kind === "target-workspace-unavailable" || reason.kind === "integration-failed"
    ? compactReason(reason)
    : reason;
}
