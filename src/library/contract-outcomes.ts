/** @architectureCompositionRoot */
import { z } from "zod";
import { snapshotIdSchema } from "../git/identity.js";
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
import type { CompactPlacementStop, Placed, Placement } from "../protocol/completion.js";
import type { DeliveryIdentity } from "../protocol/result-leaves.js";
import { verifyNormalValueSchema, type VerificationCheck } from "../protocol/verify.js";
import type { ReviewAdmissionValue } from "../protocol/review.js";
import type { ExecutionObserver } from "../protocol/execution-observation.js";
import { continuationNormalReportSchema, type ContinuationReport } from "./continuation.js";
import type { Kei } from "./kei.js";
import {
  acceptedOutcomeSchema,
  optionalInvocationIssueSchema,
  optionalLocalIssueSchema,
  type InvocationIssue,
} from "./outcome.js";
import { regionOverlapResultSchema, type RegionOverlap } from "./region.js";

const regionFields = {
  overlaps: z.array(regionOverlapResultSchema).min(1).readonly().exactOptional(),
  overlapError: z.string().exactOptional(),
};
const bindFields = {
  worktreePath: z.string().min(1).exactOptional(),
  target: z.string().min(1).exactOptional(),
  ...regionFields,
};
const localRecoveries = { recoverySnapshots: z.array(snapshotIdSchema).min(1).readonly().exactOptional() };
export const bindNormalOutcomeSchema = acceptedOutcomeSchema(
  { ...bindFields, ...localRecoveries },
  optionalLocalIssueSchema,
);

type RecoverySnapshot = Readonly<{ contractId?: ContractId; snapshot: SnapshotId }>;
type AcceptedOutcome<Fields, Issues = InvocationIssue> = Readonly<{
  kind: "accepted";
  contractId: ContractId;
  issues?: readonly Issues[];
}> &
  Fields;
type RefusedOutcome<Reason> = Readonly<{ kind: "refused"; contractId: ContractId; reason: Reason }>;
type LocalRefusedOutcome<Reason> = Readonly<{ kind: "refused"; reason: Reason }>;
type RetryOutcome = Retry & Readonly<{ contractId: ContractId }>;
type LocalIssue = Exclude<InvocationIssue, { kind: "worktree-follow-retained" }>;

type RegionFields = Readonly<{ overlaps?: readonly RegionOverlap[]; overlapError?: string }>;
type BindFields = RegionFields & Readonly<{ worktreePath?: string; target?: string }>;
type AmendFields = RegionFields &
  Readonly<{
    target?: string;
    changedSections?: readonly string[];
    gatesChanged?: true;
    afterChanged?: true;
  }>;
export type BindValue = BindFields & Readonly<{ kei: Kei }>;
export type AmendValue = AmendFields;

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
  | (AcceptedOutcome<BindFields & Readonly<{ recoverySnapshots?: readonly SnapshotId[] }>, LocalIssue> &
      Readonly<{ kei: Kei }>)
  | LocalRefusedOutcome<BindRefusal>
  | Retry;
export type AmendOutcome =
  | AcceptedOutcome<AmendFields & Readonly<{ recoverySnapshots?: readonly SnapshotId[] }>, LocalIssue>
  | RefusedOutcome<AmendRefusal>
  | RetryOutcome;

export type Delivery = DeliveryIdentity &
  Readonly<{
    placement?: Omit<Placed, "integration"> | CompactPlacementStop;
    continuation?: ContinuationReport;
  }>;

export type DeliverOutcome =
  | AcceptedOutcome<Delivery & Readonly<{ recoverySnapshots?: readonly RecoverySnapshot[] }>>
  | RefusedOutcome<PreviewRefusal | PreparationReason | Readonly<{ kind: "merge-state-present"; worktreePath: string }>>
  | RetryOutcome
  | Readonly<{
      kind: "handoff";
      contractId: ContractId;
      worktreePath: string;
      targetHead: SnapshotId;
      conflictPaths: readonly string[];
      handoffBase: SnapshotId;
    }>;

export const verifyNormalOutcomeSchema = acceptedOutcomeSchema(
  { ...verifyNormalValueSchema.unwrap().shape, continuation: continuationNormalReportSchema.exactOptional() },
  optionalInvocationIssueSchema,
);

type VerifyValueFields = Readonly<{
  snapshot: SnapshotId;
  checks: readonly VerificationCheck[];
  placement?: Placement;
  continuation?: ContinuationReport;
}>;
export type VerifyOutcome =
  | AcceptedOutcome<VerifyValueFields & Readonly<{ recoverySnapshots?: readonly RecoverySnapshot[] }>>
  | RefusedOutcome<
      PreviewRefusal | PreparationReason | Readonly<{ kind: "verification-index-out-of-range"; total: number }>
    >;

type ReviewFields = ReviewAdmissionValue & Readonly<{ placement?: Placement; continuation?: ContinuationReport }>;
export type ReviewOutcome =
  | AcceptedOutcome<ReviewFields & Readonly<{ recoverySnapshots?: readonly RecoverySnapshot[] }>>
  | RefusedOutcome<
      ActiveReason | WorktreeMissingReason | Readonly<{ kind: "dirty-submodules"; paths: readonly string[] }>
    >
  | RetryOutcome;

export type ArcOutcome =
  | AcceptedOutcome<Readonly<{ chapter: number; recoverySnapshots?: readonly SnapshotId[] }>, LocalIssue>
  | RefusedOutcome<ActiveReason>
  | RetryOutcome;

export type AbandonOutcome =
  | AcceptedOutcome<Readonly<{ recoverySnapshots?: readonly SnapshotId[] }>, LocalIssue>
  | RefusedOutcome<ActiveReason>
  | RetryOutcome;

type PreviewIssue = Readonly<{
  kind: "diagnostic";
  severity: "required" | "optional";
  diagnostic: string;
  snapshot?: SnapshotId;
  requirement?: string;
  index?: number;
  name?: string;
  path?: string;
}>;
export type DeliveryPreviewOutcome =
  | (Extract<DeliveryPreviewReport, { kind: "ready" }> & Readonly<{ issues?: readonly PreviewIssue[] }>)
  | (Extract<DeliveryPreviewReport, { kind: "blocked" }> & Readonly<{ issues?: readonly PreviewIssue[] }>)
  | Readonly<{ kind: "refused"; contractId: ContractId; reason: PreviewRefusal }>;

export type MutationObservation = Readonly<{ observe?: ExecutionObserver }>;
export type DeliveryPreviewInput = Readonly<{ includeDirty?: boolean; showDiff?: boolean; signal?: AbortSignal }>;
