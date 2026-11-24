import type { Retry } from "../protocol/result-reasons.js";
import type { PlacementReason } from "../protocol/completion.js";
import type {
  AbandonOutcome,
  AmendOutcome,
  ArcOutcome,
  BindOutcome,
  DeliverOutcome,
  DeliveryPreviewOutcome,
  ReviewOutcome,
  VerifyOutcome,
} from "./contract-outcomes.js";

export type NukeConfirmationRefusal = Readonly<{
  kind: "nuke-confirmation-mismatch";
  world: string;
  confirmation: string;
}>;
export type NukeConfirmationRequiredRefusal = Readonly<{ kind: "nuke-confirmation-required"; world: string }>;
export type KeiyakuRetryReason = Retry;
export type OperationRetries = {
  readonly bind: KeiyakuRetryReason;
  readonly amend: KeiyakuRetryReason;
  readonly deliver: KeiyakuRetryReason;
  readonly verify: never;
  readonly review: KeiyakuRetryReason;
  readonly "deliver-preview": never;
  readonly arc: KeiyakuRetryReason;
  readonly abandon: KeiyakuRetryReason;
};
type ContractRefusal = Extract<
  | BindOutcome
  | AmendOutcome
  | DeliverOutcome
  | VerifyOutcome
  | ReviewOutcome
  | DeliveryPreviewOutcome
  | ArcOutcome
  | AbandonOutcome,
  { kind: "refused" }
>["reason"];
export type KeiyakuRefusal =
  | ContractRefusal
  | NukeConfirmationRefusal
  | NukeConfirmationRequiredRefusal
  | PlacementReason;
