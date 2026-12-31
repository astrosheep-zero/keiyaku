/** @architectureCompositionRoot */
import { z } from "zod";
import type { ContractId, SnapshotId } from "../core/facts/types.js";
import type {
  ActiveReason,
  DeclarationReason,
  PreparationReason,
  Retry,
  TargetLifecycleReason,
  TargetWorkspaceReason,
  WorktreeMissingReason,
} from "../protocol/result-reasons.js";
import type { DeliveryPreviewReport } from "../protocol/delivery-preview.js";
import type { PlacementReceipt } from "../protocol/completion.js";
import type { DeliveryIdentity } from "../protocol/result-leaves.js";
import { verifyNormalValueSchema, type VerifyValue } from "../protocol/verify.js";
import type { ReviewAdmissionValue } from "../protocol/review.js";
import type { ExecutionObserver } from "../protocol/execution-observation.js";
import { continuationNormalReportSchema, type ContinuationReport } from "./continuation.js";
import type { Kei } from "./kei.js";
import { acceptedOutcomeSchema, type Diagnostics, type RecoverySnapshot } from "./outcome.js";
import { regionOverlapResultSchema, type RegionOverlap } from "./region.js";

const regionFields = {
  overlaps: z.array(regionOverlapResultSchema).min(1).readonly().exactOptional(),
};
const bindFields = {
  worktreePath: z.string().min(1).exactOptional(),
  createHooks: z.array(z.string().min(1)).min(1).readonly().exactOptional(),
  target: z.string().min(1).exactOptional(),
  ...regionFields,
};
export const bindNormalOutcomeSchema = acceptedOutcomeSchema(bindFields);

type AcceptedOutcome<Fields = object> = Readonly<{
  kind: "accepted";
  contractId: ContractId;
  recoverySnapshots?: readonly RecoverySnapshot[];
}> &
  Diagnostics &
  Fields;
type RefusedOutcome<Reason> = Readonly<{ kind: "refused"; contractId: ContractId; reason: Reason }>;
type LocalRefusedOutcome<Reason> = Readonly<{ kind: "refused"; reason: Reason }>;
type RetryOutcome = Retry & Readonly<{ contractId: ContractId }>;
type RegionFields = Readonly<{ overlaps?: readonly RegionOverlap[] }>;
type BindFields = RegionFields & Readonly<{ worktreePath?: string; createHooks?: readonly string[]; target?: string }>;
type AmendFields = RegionFields &
  Readonly<{
    target?: string | null;
    changes?: readonly string[];
  }>;

type PreviewRefusal = ActiveReason | TargetLifecycleReason | DeclarationReason;
type BindRefusal =
  | Readonly<{
      kind:
        | "contract-exists"
        | "invalid-after"
        | "unknown-prerequisite"
        | "invalid-target"
        | "target-missing"
        | "unborn-head"
        | "target-contract-self"
        | "fork-source-missing"
        | "fork-source-unavailable"
        | "fork-source-moved";
    }>
  | TargetLifecycleReason
  | TargetWorkspaceReason
  | DeclarationReason;
type AmendRefusal =
  | ActiveReason
  | Readonly<{
      kind:
        | "terms-moved"
        | "unknown-prerequisite"
        | "cyclic-prerequisite"
        | "cyclic-target"
        | "invalid-target"
        | "target-missing";
    }>
  | TargetLifecycleReason
  | DeclarationReason
  | TargetWorkspaceReason;

export type BindOutcome =
  | AcceptedOutcome<BindFields & Readonly<{ kei: Kei }>>
  | LocalRefusedOutcome<BindRefusal>
  | Retry;
export type AmendOutcome = AcceptedOutcome<AmendFields> | RefusedOutcome<AmendRefusal> | RetryOutcome;

export type Delivery = DeliveryIdentity &
  Readonly<{
    placement?: PlacementReceipt;
    continuation?: ContinuationReport;
  }>;

export type DeliverOutcome =
  | AcceptedOutcome<Delivery>
  | RefusedOutcome<PreviewRefusal | PreparationReason | Readonly<{ kind: "merge-state-present"; worktreePath: string }>>
  | RetryOutcome
  | (Readonly<{
      kind: "handoff";
      contractId: ContractId;
      worktreePath: string;
      targetHead: SnapshotId;
      conflictPaths: readonly string[];
      handoffBase: SnapshotId;
      recoverySnapshots?: readonly RecoverySnapshot[];
    }> &
      Diagnostics);

export const verifyNormalOutcomeSchema = acceptedOutcomeSchema({
  ...verifyNormalValueSchema.unwrap().shape,
  continuation: continuationNormalReportSchema.exactOptional(),
});

export type VerifyOutcome =
  | AcceptedOutcome<VerifyValue & Readonly<{ continuation?: ContinuationReport }>>
  | RefusedOutcome<
      PreviewRefusal | PreparationReason | Readonly<{ kind: "verification-index-out-of-range"; total: number }>
    >;

type ReviewFields = ReviewAdmissionValue &
  Readonly<{ placement?: PlacementReceipt; continuation?: ContinuationReport }>;
export type ReviewOutcome =
  | AcceptedOutcome<ReviewFields>
  | RefusedOutcome<
      ActiveReason | WorktreeMissingReason | Readonly<{ kind: "dirty-submodules"; paths: readonly string[] }>
    >
  | RetryOutcome;

export type ArcOutcome = AcceptedOutcome<Readonly<{ chapter: number }>> | RefusedOutcome<ActiveReason> | RetryOutcome;

export type AbandonOutcome = AcceptedOutcome | RefusedOutcome<ActiveReason> | RetryOutcome;

export type DeliveryPreviewOutcome =
  | (DeliveryPreviewReport & Diagnostics)
  | Readonly<{ kind: "refused"; contractId: ContractId; reason: PreviewRefusal }>;

export type MutationObservation = Readonly<{ observe?: ExecutionObserver }>;
export type DeliveryPreviewInput = Readonly<{ includeDirty?: boolean; showDiff?: boolean; signal?: AbortSignal }>;
