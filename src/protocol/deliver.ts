import { attestedVerificationSnapshots, VERIFIED } from "../verification/declaration.js";
import { compactDelivery, type DeliveryIdentity } from "./result-leaves.js";
import type { ConflictRecovery, WorktreeWorkspace } from "../git/workspace.js";
import {
  materializeIntegrationSnapshot,
  projectTenderConflict,
  planIntegration,
  reusableIntegrationSnapshot,
  worktreeChangeId,
  type IntegrationPreparationRefusal,
} from "../git/integration.js";
import {
  captureDeliveryTender,
  materializeTenderSnapshot,
  prepareDeliveryCommitMetadata,
  type DeliveryCaptureRefusal,
  type DeliveryTender,
} from "../git/tender.js";
import { consumeConflictHandoff, worktreePath, conflictRecovery } from "../git/workspace.js";
import { contractJournal, observeContractsAt } from "../git/observe.js";
import { retryAttempts, spentPreparation, type ProtocolResult, type SpentPreparation } from "./run.js";
import { withIntentSeat } from "./intent.js";
import { contractState } from "../core/facts/observation.js";
import { observeTarget, type TargetObservation, type TargetWorkspaceRefusal } from "../git/target.js";
import { acquireTargetPlacementFence } from "../git/target-placement.js";
import type { GitRepository } from "../git/process.js";
import type {
  ChangeId,
  ContractId,
  ContractState,
  DeliverData,
  JournalEntry,
  SnapshotId,
} from "../core/facts/types.js";
import { decideDeliver, matchingDelivery, type DeliverInput, type DeliverRefusal } from "../core/verbs/deliver.js";
import { mintAttempts, type AcceptedAdmission } from "./attempt.js";
import type { AttemptContext } from "../core/decide.js";
import { readPlaceRegister, type ManagedWorktreeAppointment } from "../workspace-place.js";
import { timestamp, type MutationOperationInput } from "./operations.js";

/** Known prospective and delivered integrations, newest first, without giving Git producer vocabulary. */
export function deliveryIntegrationSnapshots(journal: readonly JournalEntry[]): readonly SnapshotId[] {
  return journal
    .flatMap((entry) => {
      if (entry.kind === "deliver") return [entry.data.integration.snapshot];
      if (entry.kind === "reintegrated") return [entry.data.snapshot];
      if (entry.kind === "attestation") return attestedVerificationSnapshots(entry.data);
      return [];
    })
    .reverse();
}
export type IntegrationConflictMaterialized = Readonly<{
  kind: "integration-conflict-materialized";
  targetHead: SnapshotId;
  conflictPaths: readonly string[];
  workspace: WorktreeWorkspace;
  handoffBase: SnapshotId;
  recovery: ConflictRecovery;
}>;

type DeliverOperationInput = MutationOperationInput &
  Readonly<{
    deriveDocument: (state: ContractState) => import("./operations.js").DocumentDerivation;
    message?: string;
    requireBranchesToBeUpToDate: boolean;
    includeDirty: boolean;
    materializeConflict: boolean;
    overwrite?: boolean;
    signal?: AbortSignal;
  }>;

export type MechanicalPreparationRefusal =
  | TargetWorkspaceRefusal
  | Exclude<DeliveryCaptureRefusal, { kind: "merge-state-present" }>
  | IntegrationPreparationRefusal
  | Readonly<{ kind: "target-missing" }>;
type DeliveryFailure =
  | MechanicalPreparationRefusal
  | DeliveryCaptureRefusal
  | import("../verification/declaration.js").VerificationDeclarationRefusal;
type DeliverOperationRefusal = Exclude<DeliverRefusal, { kind: "document-moved" }> | DeliveryFailure;
type DeliveryDecision = DeliverInput<DeliveryFailure>;
type DeliveryResult =
  | Exclude<ProtocolResult<DeliverOperationRefusal>, AcceptedAdmission>
  | (Omit<AcceptedAdmission, "facts"> & Readonly<{ value: DeliveryIdentity }>);

type DeliveryStage = Readonly<{
  contractId: ContractId;
  coordinates: ContractState["coordinates"];
  recordedIntegrations?: readonly SnapshotId[];
  appointment?: Extract<ManagedWorktreeAppointment, { kind: "appointed" }>;
}>;
type DeliveryOptions = Readonly<{
  title: string;
  document: string;
  message?: string;
  requireBranchesToBeUpToDate?: boolean;
  includeDirty?: boolean;
  holdIntegration?: (snapshot: SnapshotId) => Promise<void>;
}>;
async function prepareCapturedDelivery(
  repository: GitRepository,
  stage: DeliveryStage,
  input: DeliveryOptions &
    Readonly<{ changeId?: ChangeId | undefined; targetObservation?: TargetObservation | undefined }>,
  tender: DeliveryTender,
): Promise<
  | { kind: "prepared"; data: DeliverData }
  | { kind: "refused"; refusal: MechanicalPreparationRefusal; tenderSnapshot: SnapshotId }
> {
  const { contractId, coordinates } = stage;
  const requireBranchesToBeUpToDate = input.requireBranchesToBeUpToDate ?? false;
  const targetless = coordinates.target === undefined;
  const { holdIntegration } = input;
  const holdTenderEarly = holdIntegration !== undefined && targetless;
  // Decide reuse before minting or pinning when the tender could itself be the integration.
  const reuse = (tree: typeof tender.tree, predecessor: SnapshotId) =>
    reusableIntegrationSnapshot(
      repository,
      tree,
      targetless && tender.dirty ? tender.head : predecessor,
      stage.recordedIntegrations ?? [],
    );
  const existingTargetlessIntegration = async () =>
    (await reuse(tender.tree, coordinates.start)) ??
    (tender.dirty || tender.mergeHead !== undefined ? undefined : tender.head);
  const earlyIntegration = holdTenderEarly ? await existingTargetlessIntegration() : undefined;
  if (earlyIntegration !== undefined) await holdIntegration?.(earlyIntegration);
  const commit = await prepareDeliveryCommitMetadata(repository, {
    contractId,
    title: input.title,
    document: input.document,
    at: tender.at,
    ...(input.message === undefined ? {} : { message: input.message }),
  });
  const tenderSnapshot = await materializeTenderSnapshot(repository, tender, commit);
  if (holdTenderEarly && earlyIntegration === undefined) await holdIntegration(tenderSnapshot);
  const integration = await planIntegration(
    repository,
    coordinates,
    { tree: tender.tree, head: tender.ownedHandoff ? tenderSnapshot : tender.head },
    requireBranchesToBeUpToDate,
    input.targetObservation,
  );
  if (integration.kind === "refused") return { ...integration, tenderSnapshot };
  const changeId = input.changeId ?? (await worktreeChangeId(repository, stage, tender));
  // A targetless dirty integration is the captured tender, whose sole parent is the worktree head.
  const reusedIntegration = holdTenderEarly
    ? earlyIntegration
    : await reuse(integration.data.tree, integration.data.predecessor);
  const integrationSnapshot =
    reusedIntegration ??
    (targetless
      ? tenderSnapshot
      : await materializeIntegrationSnapshot(repository, integration.data.tree, integration.data.predecessor, commit));
  if (!holdTenderEarly) await holdIntegration?.(integrationSnapshot);
  return {
    kind: "prepared",
    data: {
      ...(input.message === undefined ? {} : { note: input.message }),
      tenderSnapshot,
      integration: { predecessor: integration.data.predecessor, snapshot: integrationSnapshot, changeId },
      method: "squash",
      policy: { requireBranchesToBeUpToDate },
    },
  };
}

async function captureAppointedTender(
  repository: GitRepository,
  { contractId, coordinates, appointment }: DeliveryStage,
  includeDirty: boolean,
  mode: "observe" | "deliver" | "materialize",
) {
  const place = appointment?.place ?? (await readPlaceRegister(repository)).get(contractId);
  return captureDeliveryTender(
    repository,
    place === undefined ? undefined : { contractId, place, workspace: worktreePath(repository, place) },
    { targeted: coordinates.target !== undefined, includeDirty, mode },
  );
}

export async function prepareDelivery(
  repository: GitRepository,
  stage: DeliveryStage,
  input: DeliveryOptions,
): Promise<{ kind: "prepared"; data: DeliverData } | { kind: "refused"; refusal: MechanicalPreparationRefusal }> {
  const capture = await captureAppointedTender(repository, stage, input.includeDirty ?? false, "observe");
  if (capture.kind === "refused") {
    if (capture.refusal.kind === "merge-state-present") throw new Error("read-only capture cannot retire a merge");
    return { kind: "refused", refusal: capture.refusal };
  }
  const prepared = await prepareCapturedDelivery(repository, stage, input, capture.data);
  return prepared.kind === "refused" ? { kind: "refused", refusal: prepared.refusal } : prepared;
}

/** Prepare one attempt from the immutable invocation capture and fresh authority. */
async function prepareDeliveryAttempt(
  input: DeliverOperationInput,
  state: ContractState,
  tender: DeliveryTender,
  journal: readonly JournalEntry[],
  targetObservation: TargetObservation | undefined,
): Promise<DeliveryDecision["preparation"] & Readonly<{ handoffBase?: SnapshotId }>> {
  const { scope, contractId } = input;
  const { title, bytes: document, document: key, verification } = input.deriveDocument(state);
  if (state.terms.gates.includes(VERIFIED) && verification.kind === "refused")
    return { ...verification, document: key };
  let changeId: ChangeId | undefined;
  let delivery: ReturnType<typeof matchingDelivery>;
  if (!input.overwrite && state.delivery !== null) {
    changeId = await worktreeChangeId(scope, state, tender);
    delivery = matchingDelivery(state, changeId, input.overwrite);
    if (delivery !== undefined && !input.materializeConflict) return { kind: "reuse", document: key, delivery };
  }
  const prepared = await prepareCapturedDelivery(
    scope,
    { contractId, coordinates: state.coordinates, recordedIntegrations: deliveryIntegrationSnapshots(journal) },
    { ...input, title, document, changeId, targetObservation },
    tender,
  );
  if (prepared.kind === "prepared")
    return delivery === undefined ? { ...prepared, document: key } : { kind: "reuse", document: key, delivery };
  return { kind: "refused", refusal: prepared.refusal, document: key, handoffBase: prepared.tenderSnapshot };
}

async function attemptDelivery(
  input: DeliverOperationInput,
  capture: DeliveryTender | undefined,
  attempt: AttemptContext,
): Promise<DeliveryResult | IntegrationConflictMaterialized | SpentPreparation> {
  const { scope, channel, contractId } = input;
  const before = await observeContractsAt(scope, channel, [contractId]);
  const state = contractState(before.decision, contractId);
  const active = state?.terminal === null;
  if (active && capture === undefined) return spentPreparation;
  const target = active ? state.coordinates.target : undefined;
  const expectedRef = target === undefined ? undefined : await observeTarget(scope, target);
  const preparation =
    active && capture !== undefined
      ? await prepareDeliveryAttempt(
          input,
          state,
          capture,
          contractJournal(before.journals, contractId).entries,
          expectedRef,
        )
      : { kind: "unavailable" as const };
  const seated = await withIntentSeat<never, DeliveryResult | SpentPreparation>(
    input,
    {
      ...input,
      attempt,
      expectedHead: state?.head ?? null,
      expectedRef,
      prepareRefCompanion: async () => {
        if (capture?.handoff === undefined) return { kind: "none" };
        const update = await consumeConflictHandoff(scope, capture, capture.handoff);
        return update === undefined ? { kind: "none" } : { kind: "companion", update };
      },
    },
    async (observation, publish) => {
      const decision = decideDeliver({
        input: {
          contractId,
          at: timestamp(),
          preparation,
          ...(expectedRef?.kind === "refused" ? { destinationRefusal: expectedRef.refusal } : {}),
        },
        attempt,
        observation: observation.decision,
      });
      if (decision.kind === "refused")
        return decision.refusal.kind === "document-moved"
          ? spentPreparation
          : { kind: "refused", refusal: decision.refusal };
      if (decision.kind === "reuse") {
        const { state, entries: journal } = contractJournal(observation.journals, contractId);
        if (state === null) throw new Error("reused delivery has no observed Contract");
        const { delivery } = decision;
        input.progress?.recordDeliveryReuse({ state, journal }, delivery);
        const value = compactDelivery(
          { ...delivery.data, integration: state.currentIntegration ?? delivery.data.integration },
          true,
        );
        return { kind: "accepted", state, journal, value };
      }
      const admitted = await publish(decision.offer);
      if (admitted.kind !== "accepted") return admitted;
      const delivery = admitted.facts.find((entry) => entry.contract === contractId && entry.kind === "deliver");
      if (delivery?.kind !== "deliver") throw new Error("confirmed delivery requires its own receipt");
      const previous = state?.delivery?.data.integration.changeId;
      const value = compactDelivery(
        delivery.data,
        false,
        previous === delivery.data.integration.changeId ? undefined : previous,
      );
      return { kind: "accepted", state: admitted.state, journal: admitted.journal, value };
    },
  );
  return input.materializeConflict ? projectDeliveryConflict(scope, capture, preparation, seated) : seated;
}

async function projectDeliveryConflict(
  scope: GitRepository,
  capture: DeliveryTender | undefined,
  preparation: Awaited<ReturnType<typeof prepareDeliveryAttempt>>,
  seated: DeliveryResult | SpentPreparation,
): Promise<DeliveryResult | IntegrationConflictMaterialized | SpentPreparation> {
  if (
    capture === undefined ||
    preparation.kind !== "refused" ||
    preparation.handoffBase === undefined ||
    seated.kind !== "refused"
  )
    return seated;
  const { refusal } = seated;
  if (refusal.kind !== "integration-failed" || refusal.reason !== "conflict") return seated;
  const { handoffBase } = preparation;
  const projected = await projectTenderConflict(scope, capture, handoffBase, refusal.targetHead);
  switch (projected) {
    case "workspace-moved":
      return spentPreparation;
    case "merge-state-present":
      return { kind: "refused", refusal: { kind: projected, worktreePath: capture.workspace } };
    case "refused":
      return seated;
    case "projected":
      return {
        kind: "integration-conflict-materialized",
        targetHead: refusal.targetHead,
        conflictPaths: refusal.conflictPaths,
        workspace: { kind: "worktree", path: capture.workspace },
        handoffBase,
        recovery: conflictRecovery,
      };
  }
}

export async function admitDeliveryOperation(input: DeliverOperationInput) {
  const { scope, channel, contractId } = input;
  const incoming = input.materializeConflict ? await acquireTargetPlacementFence(scope, contractId) : undefined;
  try {
    const initial = await observeContractsAt(scope, channel, [contractId]);
    const initialState = contractState(initial.decision, contractId);
    const captured =
      initialState?.terminal === null
        ? await captureAppointedTender(
            scope,
            { contractId, coordinates: initialState.coordinates },
            input.includeDirty,
            input.materializeConflict ? "materialize" : "deliver",
          )
        : undefined;
    if (captured?.kind === "refused") return captured;
    const result = await retryAttempts<DeliveryResult | IntegrationConflictMaterialized, DeliverOperationRefusal>(
      mintAttempts({ entryCount: 1 }),
      (attempt) => attemptDelivery(input, captured?.data, attempt),
    );
    if (result.kind === "accepted") {
      input.progress?.recordResidue(contractId, result);
      return result;
    }
    if (result.kind === "refused" || result.kind === "integration-conflict-materialized") return result;
    return { kind: "retry" as const, reason: result };
  } finally {
    incoming?.close();
  }
}
