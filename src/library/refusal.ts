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
