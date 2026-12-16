import { VERIFIED } from "../verification/declaration.js";
import type { ChangeId, ContractId, SnapshotId } from "../core/facts/types.js";
import {
  compactReason,
  compactPreparationReason,
  type PreparationReason,
  type TargetWorkspaceReason,
} from "./result-reasons.js";
import { adjudicatePreviewTarget, type PreviewTargetFailed, type PreviewTargetMoved } from "../git/target-placement.js";
import { readDeliveryDiff, readDeliveryScope } from "../git/integration.js";
import { contractJournal, observeContractsAt } from "../git/observe.js";
import type { GitDecodeChannel } from "../git/read-observation.js";
import { activeContract, targetContractRefusal } from "../core/facts/observation.js";
import { gateReports } from "../core/facts/gate.js";
import { unmetPrerequisites } from "../core/verbs/placement.js";
import type { ContractState, DeliverData } from "../core/facts/types.js";
import { observeTargetLag, type ContractTargetLag } from "../git/workspace.js";
import { readManagedWorktreeAppointment } from "../workspace-place.js";
import { deliveryIntegrationSnapshots, prepareDelivery } from "./deliver.js";
import type { MechanicalPreparationRefusal } from "./deliver.js";
import { compactScope, type CompactScope } from "./completion.js";
import { unmetGateProblems } from "./result-leaves.js";
import type { RequirementProblem } from "./result-leaves.js";
import type { DocumentDerivation, RepositoryScope } from "./operations.js";

type PlaceableTarget = Readonly<{
  kind: "placeable";
  ref: string;
  head: SnapshotId;
  behind?: number | "unknown";
  checkouts?: readonly Readonly<{ path: string; diagnostic: string }>[];
}>;
type PreviewTarget =
  | PlaceableTarget
  | PreviewTargetMoved
  | Readonly<{ kind: "refused"; reason: TargetWorkspaceReason }>
  | PreviewTargetFailed;
export type DeliveryPreviewReport =
  | Readonly<{
      kind: "ready";
      contractId: ContractId;
      candidate: SnapshotId;
      integration: SnapshotId;
      contentId: ChangeId;
      scope: CompactScope;
      diff?: Readonly<{ kind: "present"; text: string }> | Readonly<{ kind: "unavailable" }>;
      unmetGates?: readonly RequirementProblem[];
      unmetPrerequisites?: readonly Readonly<{
        contractId: ContractId;
        state: "missing" | "active" | "abandoned";
      }>[];
      target?: PreviewTarget;
      previousContentId?: ChangeId;
    }>
  | Readonly<{
      kind: "blocked";
      contractId: ContractId;
      reason: PreparationReason;
    }>;
type ReadyPreview = Extract<DeliveryPreviewReport, { kind: "ready" }>;
type DeliveryPreviewOperationInput = Readonly<{
  scope: RepositoryScope;
  channel: GitDecodeChannel;
  contractId: ContractState["id"];
  deriveDocument: (state: ContractState) => DocumentDerivation;
  requireBranchesToBeUpToDate?: boolean;
  includeDirty?: boolean;
  showDiff?: boolean;
}>;

function deliveryRelation(state: ContractState, candidate: DeliverData): ReadyPreview["previousContentId"] {
  const contentId = state.delivery?.data.integration.changeId;
  return contentId === undefined || contentId === candidate.integration.changeId ? undefined : contentId;
}

async function targetAnswer(
  repository: RepositoryScope,
  state: ContractState,
  candidate: DeliverData,
): Promise<ReadyPreview["target"]> {
  const target = state.coordinates.target;
  if (target === undefined) return undefined;
  const answer = await adjudicatePreviewTarget(repository, {
    target,
    predecessor: candidate.integration.predecessor,
    candidate: candidate.integration.snapshot,
  });
  if (answer.kind === "refused") return { kind: "refused", reason: compactReason(answer.refusal) };
  if (answer.kind !== "placeable") return answer;
  const checkouts = answer.checkouts
    .filter((checkout) => checkout.kind === "not-followable")
    .map(({ path, diagnostic }) => ({ path, diagnostic }));
  return { kind: "placeable", ref: answer.ref, head: answer.head, ...(checkouts.length === 0 ? {} : { checkouts }) };
}

function blockedPreview(contractId: ContractState["id"], reason: MechanicalPreparationRefusal): DeliveryPreviewReport {
  return { kind: "blocked", contractId, reason: compactPreparationReason(reason) };
}

function compactTargetLag(
  lag: ContractTargetLag | undefined,
): Extract<NonNullable<ReadyPreview["target"]>, { kind: "placeable" }>["behind"] {
  if (lag === undefined || lag.kind === "none" || (lag.kind === "counted" && lag.behind === 0)) return undefined;
  return lag.kind === "unknown" ? "unknown" : lag.behind;
}

async function observeReadyPreview(
  input: DeliveryPreviewOperationInput,
  observed: Readonly<{
    state: ContractState;
    candidate: DeliverData;
    workspacePath: string;
    decision: Parameters<typeof unmetPrerequisites>[1];
  }>,
): Promise<ReadyPreview> {
  const { state, candidate, workspacePath, decision } = observed;
  const identity = {
    kind: "ready" as const,
    contractId: state.id,
    candidate: candidate.tenderSnapshot,
    integration: candidate.integration.snapshot,
    contentId: candidate.integration.changeId,
  };
  const prospective = { ...state, currentIntegration: candidate.integration };
  const unmetGates = unmetGateProblems(gateReports(prospective).reports);
  const prerequisites = unmetPrerequisites(state.terms.after, decision);
  const previousContentId = deliveryRelation(state, candidate);
  const requirements = {
    ...(unmetGates.length === 0 ? {} : { unmetGates }),
    ...(prerequisites.length === 0 ? {} : { unmetPrerequisites: prerequisites }),
    ...(previousContentId === undefined ? {} : { previousContentId }),
  };
  const scope = compactScope(
    await readDeliveryScope(
      input.scope,
      candidate.integration.predecessor,
      candidate.integration.snapshot,
      input.showDiff === true,
    ),
  );
  const diff =
    input.showDiff === true
      ? await readDeliveryDiff(input.scope, candidate.integration.predecessor, candidate.integration.snapshot)
      : undefined;
  const detail =
    diff === undefined
      ? {}
      : { diff: diff === null ? { kind: "unavailable" as const } : { kind: "present" as const, text: diff } };
  const target = await targetAnswer(input.scope, state, candidate);
  const lag =
    target?.kind === "placeable" ? await observeTargetLag(input.scope, workspacePath, target.head) : undefined;
  const targetLag = compactTargetLag(lag);
  return {
    ...identity,
    scope,
    ...requirements,
    ...detail,
    ...(target === undefined
      ? {}
      : { target: target.kind === "placeable" && targetLag !== undefined ? { ...target, behind: targetLag } : target }),
  };
}

/** A native read answer, never an admission or an invitation to run Verification. */
export async function previewDeliveryOperation(input: DeliveryPreviewOperationInput) {
  const { scope, channel, contractId } = input;
  scope.signal?.throwIfAborted();
  const observed = await observeContractsAt(scope, channel, [contractId], { after: true });
  const state = activeContract(observed.decision, contractId);
  if ("kind" in state) return { kind: "refused", contractId, reason: state } as const;
  const targetRefusal = targetContractRefusal(observed.decision, state.coordinates.target);
  if (targetRefusal !== undefined) return { kind: "refused", contractId, reason: targetRefusal } as const;
  const derivation = input.deriveDocument(state);
  if (state.terms.gates.includes(VERIFIED) && derivation.verification.kind === "refused")
    return { kind: "refused", contractId, reason: derivation.verification.refusal } as const;
  const appointment = await readManagedWorktreeAppointment(scope, contractId);
  if (appointment.kind === "failed") throw new Error(appointment.diagnostic);
  if (appointment.kind === "unappointed") return blockedPreview(contractId, { kind: "worktree-missing" });
  const prepared = await prepareDelivery(
    scope,
    {
      contractId,
      coordinates: state.coordinates,
      recordedIntegrations: deliveryIntegrationSnapshots(contractJournal(observed.journals, contractId).entries),
      appointment,
    },
    {
      title: derivation.title,
      document: derivation.bytes,
      requireBranchesToBeUpToDate: input.requireBranchesToBeUpToDate ?? false,
      includeDirty: input.includeDirty ?? false,
    },
  );
  if (prepared.kind === "refused") return blockedPreview(contractId, prepared.refusal);
  return await observeReadyPreview(input, {
    state,
    candidate: prepared.data,
    workspacePath: appointment.path,
    decision: observed.decision,
  });
}
