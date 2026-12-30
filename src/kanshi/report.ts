import { z } from "zod";
import { currentWorkSchema } from "../akuma/status-projection.js";
import { akumaCatalogueSchema, akumaCatalogueRowSchema } from "../akuma/selection-observation.js";
import type { DebtSummary } from "../debt/index.js";
import { debtIdSchema } from "../debt/identity.js";
import { contractIdSchema } from "../git/identity.js";
import { akumaAliasSchema } from "../identity/selector.js";
import { contractDetailSchema } from "../protocol/read/status.js";
import type { ContractBoardRow } from "../protocol/read/status.js";
import type { RegionOverlap } from "../library/region.js";
import type { ContractId } from "../core/facts/types.js";
export type { CurrentPhysicalIssue } from "../protocol/read/observation.js";

// Native count and association producers retain their own observation boundary.
export type ObservationSection<Value> =
  | Value
  | Readonly<{ kind: "absent" }>
  | Readonly<{
      kind: "failed";
      failure: Readonly<{ message: string; coordinate?: string }>;
    }>;
export type Section<Value> = ObservationSection<Readonly<{ kind: "present"; value: Value }>>;
export type Unavailable =
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "failed"; diagnostic: string; coordinate?: string }>;
export type BoardSection<Row> = Readonly<{ warnings?: readonly string[] }> &
  (Readonly<{ rows?: readonly Row[]; total?: number; more?: true; skipped?: number }> | Unavailable);
export type Association = Readonly<{ kind: "associated"; contractId: ContractId }> | Readonly<{ kind: "unavailable" }>;
const contractLinksSchema = z.strictObject({
  debt: debtIdSchema.exactOptional(),
  akumas: z
    .array(
      z
        .strictObject({
          id: akumaCatalogueRowSchema.unwrap().shape.id,
          aliases: z.array(akumaAliasSchema).min(1).readonly().exactOptional(),
        })
        .readonly(),
    )
    .min(1)
    .readonly()
    .exactOptional(),
});
export const contractNormalStatusSchema = contractDetailSchema
  .unwrap()
  .extend({ ...contractLinksSchema.shape, requiredBy: z.array(contractIdSchema).readonly().exactOptional() })
  .readonly();
export type ContractKanshiDetail = z.output<typeof contractNormalStatusSchema>;
export type ContractStatus =
  | ContractKanshiDetail
  | Readonly<{ kind: "contract-failed"; id: ContractId; diagnostic: string }>
  | Readonly<{ kind: "contract-missing"; id: ContractId }>;
// Standalone Kanshi can be constructed without a Repo; the invocation Contract read requires one.
export type KanshiContractReport = ContractStatus | Readonly<{ kind: "contract-absent"; id: ContractId }>;
export type ContractBoardAkumaLink = NonNullable<ContractKanshiDetail["akumas"]>[number] &
  Readonly<{ life?: AkumaKanshiRow["life"] }>;
export type ContractKanshiRow = ContractBoardRow &
  Readonly<{ debt?: ContractKanshiDetail["debt"]; akumas?: readonly ContractBoardAkumaLink[] }>;

export function hasNegativeContractEvidence(row: ContractKanshiRow): boolean {
  return row.gates?.some(({ unmet }) => unmet?.some(({ state }) => state === "unsatisfied")) === true;
}

export function hasUnmetContractGate(row: ContractKanshiRow): boolean {
  return row.gates?.some(({ unmet }) => unmet !== undefined && unmet.length > 0) === true;
}

export function hasKnownContractBlocker(row: ContractKanshiRow): boolean {
  return row.prerequisites?.some(({ state }) => state !== "unknown") === true;
}

export type ContractBoardCounts = Readonly<{
  delivered: number;
  undelivered: number;
  awaitingReview: number;
  awaitingVerification: number;
  negativeEvidence: number;
  blockedOnPrerequisites: number;
}>;
export type ContractBoardSection = Readonly<{ warnings?: readonly string[] }> &
  (
    | Unavailable
    | Readonly<{
        rows?: readonly ContractKanshiRow[];
        counts: ContractBoardCounts;
        skipped?: number;
        dispatchUnavailable?: true;
        dispatchPartial?: number;
      }>
  );
export type DebtKanshiRow = DebtSummary & Readonly<{ disposition: "ready" | "blocked"; contract?: Association }>;
export type AkumaKanshiRow = z.output<typeof akumaCatalogueRowSchema> &
  Readonly<{
    parentAlias?: z.output<typeof akumaAliasSchema>;
    work?: z.output<typeof currentWorkSchema> | Readonly<{ kind: "unavailable"; diagnostic: string }>;
  }>;
export type AkumaKanshiWorld = Omit<z.output<typeof akumaCatalogueSchema>, "kind" | "observedAt" | "rows"> &
  Readonly<{ rows?: readonly AkumaKanshiRow[]; total?: number; skipped?: number }>;
export type KanshiReport = Readonly<{
  kind: "world";
  observedAt: string;
  contracts: ContractBoardSection;
  debts: BoardSection<DebtKanshiRow>;
  akumas: BoardSection<AkumaKanshiRow>;
}>;

export type KanshiRegionSelection =
  | Readonly<{ kind: "declarations" }>
  | Readonly<{ kind: "contract"; contract: ContractId }>
  | Readonly<{ kind: "path"; patterns: readonly [string, ...string[]] }>
  | Readonly<{ kind: "shared" }>;
export type RegionDeclaration = Readonly<{ id: ContractId; patterns: readonly string[] }>;
export type RegionSharedRelation = NonNullable<RegionOverlap["patterns"][number]["relation"]>;
export type RegionSharedDeclaration = Readonly<{ pattern: string; contracts: readonly ContractId[] }>;
export type RegionSharedGroup =
  | Readonly<{ left: RegionSharedDeclaration }>
  | Readonly<{
      left: RegionSharedDeclaration;
      right: RegionSharedDeclaration;
      relation: RegionSharedRelation;
    }>;
export type { RegionOverlap };
export type RegionResult =
  | Readonly<{ kind: "region-declarations"; declarations?: readonly RegionDeclaration[] }>
  | Readonly<{
      kind: "contract-region";
      id: ContractId;
      patterns: readonly string[];
      overlaps?: readonly RegionOverlap[];
    }>
  | Readonly<{ kind: "region-overlaps"; overlaps?: readonly RegionOverlap[] }>
  | Readonly<{ kind: "region-shared"; groups?: readonly RegionSharedGroup[] }>
  | Readonly<{ kind: "failed"; diagnostic: string }>
  | Readonly<{ kind: "contract-missing"; id: ContractId }>
  | Readonly<{ kind: "contract-terminal"; id: ContractId }>;
export type RegionRead = RegionResult | Readonly<{ kind: "absent" }>;
export type KanshiResult = KanshiReport | KanshiContractReport | RegionRead;
