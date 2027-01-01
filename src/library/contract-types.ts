/** @architectureCompositionRoot */
import { z } from "zod";
import type { LifecycleSelection } from "../bounded-list.js";
import { canonicalDecimalSchema, historyPageSchemas } from "../history.js";
import type { AttestationData, ContractId, Gate, RequirementId, SnapshotId } from "../core/facts/types.js";
import type { ContractCatalogue } from "../protocol/read/status.js";
import type { Settings } from "../settings.js";
import type { DebtId } from "../debt/identity.js";
import type { AkumaId } from "../akuma/identity.js";
import type { DispatchPartial } from "../dispatch/index.js";
import type { AkumaCaller } from "../akuma/caller.js";
import type { ExecutionAttribution } from "../attribution/index.js";
import type { WorldRoot } from "../world.js";

/** Public gate words remain ordinary strings; private policy interprets them. */
export type { Gate } from "../core/facts/types.js";

type HistoryTarget = string | Readonly<{ kind: "contract"; contractId: ContractId }>;
type HistoryIncarnation = Readonly<{ id: string; identity: string }>;
type HistoryTerms = Readonly<{
  gates: readonly Gate[];
  requirements: Readonly<Record<string, readonly RequirementId[]>>;
  after: readonly ContractId[];
  document: string;
}>;
export type ContractHistoryAttribution = ExecutionAttribution & Readonly<{ caller?: AkumaCaller }>;
type HistoryUnavailable = Readonly<{
  kind: "unavailable";
  category: "authority-corruption" | "internal";
  diagnostic: string;
}>;
type HistoryCommon = Readonly<{ id: string; at: string; attribution?: ContractHistoryAttribution }>;

export type AmendHistoryChanges = Readonly<{
  sections?: readonly string[];
  insertions?: number;
  deletions?: number;
  targetChanged?: true;
  gatesAdded?: readonly Gate[];
  gatesRemoved?: readonly Gate[];
  afterAdded?: readonly ContractId[];
  afterRemoved?: readonly ContractId[];
}>;

/** Each journal address has one complete semantic record, shared by pages and exact reads. */
export type ContractJournalRow =
  | (HistoryCommon &
      Readonly<{
        kind: "bind";
        start: SnapshotId;
        target?: HistoryTarget;
        targetIncarnation?: HistoryIncarnation;
      }> &
      HistoryTerms)
  | (HistoryCommon &
      Readonly<{
        kind: "amend";
        target?: HistoryTarget | null;
        targetIncarnation?: HistoryIncarnation;
        changes?: AmendHistoryChanges;
        note?: string;
      }> &
      HistoryTerms)
  | (HistoryCommon &
      Readonly<{
        kind: "deliver";
        candidate: SnapshotId;
        integration: SnapshotId;
        contentId: string;
        predecessor: SnapshotId;
        note?: string;
        requireBranchesToBeUpToDate: boolean;
      }>)
  | (HistoryCommon & Readonly<{ kind: "reintegrated"; predecessor: SnapshotId; integration: SnapshotId }>)
  | (HistoryCommon &
      Readonly<{
        kind: "attestation";
        gate: Gate;
        requirement: RequirementId;
        position?: number;
        requirementCount?: number;
        verdict: "satisfied" | "unsatisfied";
        subject: string;
        summary?: string;
      }>)
  | (HistoryCommon & Readonly<{ kind: "claimed"; deliveryId: string }>)
  | (HistoryCommon & Readonly<{ kind: "abandoned"; note?: string }>);
/** One available Dispatch association, presented after the journal row it enriches. */
export type ContractDispatchRow = Readonly<{
  kind: "dispatch";
  at: string;
  akumaId: AkumaId;
  aliases?: readonly string[];
}>;
export type ContractHistoryEvent = ContractJournalRow | ContractDispatchRow;
export type ContractHistory =
  | Readonly<{
      kind: "contract";
      contractId: ContractId;
      events: readonly ContractHistoryEvent[];
      attribution?: HistoryUnavailable;
      omitted?: number;
      lowestRetainedSequence?: number;
      highestSequence?: number;
      dispatches?: DispatchPartial | HistoryUnavailable;
    }>
  | Readonly<{
      kind: "contract-exact";
      world?: WorldRoot;
      contractId: ContractId;
      event: ContractJournalRow;
      attribution?: HistoryUnavailable;
      previousDocument?: string;
    }>
  | Readonly<{ kind: "contract-unknown-history"; contractId: ContractId }>
  | Readonly<{ kind: "contract-missing"; contractId: ContractId }>;

/** One exact address or one page window; the family's schema rejects contradictory intent. */
export const contractHistoryInputSchema = z.union([
  z.strictObject({ item: canonicalDecimalSchema }),
  ...historyPageSchemas,
]);
export type ContractHistoryInput = Readonly<{ item?: string; before?: number; since?: number; limit?: number }>;

type MarkdownBindInput = Readonly<{
  terms: string;
  debt?: DebtId;
  /** A literal target branch; `null` is deliberately targetless; omitted is the Repo worktree's current branch. */
  target?: string | null;
  after?: readonly ContractId[];
  gates?: readonly string[];
}>;
type ForkBindInput = Readonly<{
  forkOf: ContractId;
  debt?: DebtId;
  /** A literal target branch; `null` clears the source target; omitted inherits it. */
  target?: string | null;
  after?: readonly ContractId[];
  gates?: readonly string[];
}>;
export type BindInput = MarkdownBindInput | ForkBindInput;
/** Contract-local composition: one captured Settings selection. */
export type KeisOptions = Readonly<{
  settings?: Settings;
}>;

export type AmendEdit = Readonly<{
  oldText: string;
  newText: string;
}>;

export type AmendInput = Readonly<{
  reason: string;
  /** Explicit existing branch, active Contract, or `null` to clear; omission retains the target. */
  target?: string | null;
  edits?: readonly AmendEdit[];
  after?: readonly ContractId[];
  gates?: readonly string[];
}>;
export type ContractListInput = Readonly<{
  selection?: LifecycleSelection;
  limit?: number;
}>;
export type ContractList = ContractCatalogue;
export type ContractResolveInput = Readonly<{ selector?: string; cwd?: string }>;
export type ContractSelectorRefusal =
  | Readonly<{ kind: "invalid-selector"; selector: string; diagnostic: string }>
  | Readonly<{ kind: "ambiguous-selector"; cwd: string }>
  | Readonly<{ kind: "no-contextual-match"; cwd: string }>;
export type ContractResolution =
  | Readonly<{ kind: "resolved"; id: ContractId }>
  | Readonly<{ kind: "refused"; refusal: ContractSelectorRefusal }>;
export type ReviewInput = Readonly<{ verdict: AttestationData["verdict"]; summary: string; signal?: AbortSignal }>;
export type AbandonInput = Readonly<{ reason?: string }>;
export type VerifyInput = Readonly<{ index?: number; includeDirty?: boolean; signal?: AbortSignal }>;
export type DeliverInput = Readonly<{
  message?: string;
  includeDirty?: boolean;
  materializeConflict?: boolean;
  overwrite?: boolean;
  signal?: AbortSignal;
}>;
