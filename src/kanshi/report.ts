import { z } from "zod";
import { currentWorkSchema } from "../akuma/status-projection.js";
import { akumaCatalogueSchema, akumaCatalogueRowSchema } from "../akuma/selection-observation.js";
import type { DebtSummary } from "../debt/index.js";
import { debtIdSchema } from "../debt/identity.js";
import { akumaAliasSchema } from "../identity/selector.js";
import { contractDetailSchema } from "../protocol/read/status.js";
import type { ContractSummary } from "../protocol/read/status.js";
import type { RegionOverlap } from "../library/region.js";
import type { ContractId } from "../core/facts/types.js";
export type { CurrentPhysicalIssue } from "../protocol/read/observation.js";

const absent = z
  .strictObject({ kind: z.literal("absent") })
  .readonly()
  .meta({ id: "sectionAbsent" });
const sectionFailure = z
  .strictObject({
    kind: z.literal("failed"),
    failure: z.strictObject({ message: z.string(), coordinate: z.string().exactOptional() }).readonly(),
  })
  .readonly()
  .meta({ id: "sectionFailure" });
export function observationSectionSchema<S extends z.ZodType>(value: S) {
  return z.union([value, absent, sectionFailure]);
}
type SectionFailure = Readonly<{
  kind: "failed";
  failure: Readonly<{ message: string; coordinate?: string }>;
}>;
export type ObservationSection<Value> = Value | Readonly<{ kind: "absent" }> | SectionFailure;
/** Internal independent authority observations, before board composition. */
export type Section<Value> = ObservationSection<Readonly<{ kind: "present"; value: Value }>>;
export type ContractEndpointObservation = "active" | "terminal" | "missing" | "unavailable";
export type BoardSection<Value> =
  | Value
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "failed"; diagnostic: string }>;
export type DebtSection<Value> =
  | Value
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "failed"; diagnostic: string; coordinate?: string }>;
export type Association = Readonly<{ kind: "associated"; contractId: ContractId }> | Readonly<{ kind: "unavailable" }>;
const contractAssociationSchema = z.union([
  z.strictObject({ kind: z.literal("debt"), debtId: debtIdSchema }).readonly(),
  z
    .strictObject({
      akumaId: akumaCatalogueRowSchema.unwrap().shape.id,
      aliases: z.array(akumaAliasSchema).min(1).readonly().exactOptional(),
    })
    .readonly(),
  z
    .strictObject({
      kind: z.literal("unavailable"),
      source: z.enum(["holder", "roster", "aliases"]),
      diagnostic: z.string(),
    })
    .readonly(),
]);
const contractAssociations = z.array(contractAssociationSchema).min(1).readonly().exactOptional();
export type ContractAssociation = z.output<typeof contractAssociationSchema>;
export const contractNormalStatusSchema = contractDetailSchema
  .unwrap()
  .extend({ associations: contractAssociations })
  .readonly();
export type ContractKanshiDetail = z.output<typeof contractNormalStatusSchema>;
export type ContractStatus =
  | ContractKanshiDetail
  | Readonly<{ kind: "contract-failed"; id: ContractId; diagnostic: string }>
  | Readonly<{ kind: "contract-missing"; id: ContractId }>;
// Standalone Kanshi can be constructed without a Repo; the invocation Contract read requires one.
export type KanshiContractReport = ContractStatus | Readonly<{ kind: "contract-absent"; id: ContractId }>;
type ContractAssociations = NonNullable<ContractKanshiDetail["associations"]>;
export type ContractKanshiRow = ContractSummary & Readonly<{ associations?: ContractAssociations }>;
export type ContractKanshiBoard = Readonly<{ rows?: readonly ContractKanshiRow[]; more?: true }>;
export type DebtKanshiRow = DebtSummary & Readonly<{ disposition: "ready" | "blocked"; contract?: Association }>;
export type DebtKanshiWorld = Readonly<{ rows?: readonly DebtKanshiRow[]; more?: true }>;
export type AkumaKanshiRow = z.output<typeof akumaCatalogueRowSchema> &
  Readonly<{
    work?: z.output<typeof currentWorkSchema> | Readonly<{ kind: "unavailable"; diagnostic: string }>;
  }>;
export type AkumaKanshiWorld = Omit<z.output<typeof akumaCatalogueSchema>, "kind" | "observedAt" | "rows"> &
  Readonly<{ rows?: readonly AkumaKanshiRow[] }>;
export type KanshiReport = Readonly<{
  kind: "world";
  observedAt: string;
  contracts: BoardSection<ContractKanshiBoard>;
  debts: DebtSection<DebtKanshiWorld>;
  akumas:
    | AkumaKanshiWorld
    | Readonly<{ kind: "absent" }>
    | Readonly<{ kind: "failed"; diagnostic: string; aliasesError?: string }>;
}>;

export type KanshiRegionSelection =
  | Readonly<{ kind: "declarations" }>
  | Readonly<{ kind: "contract"; contract: ContractId }>
  | Readonly<{ kind: "path"; patterns: readonly [string, ...string[]] }>;
export type RegionDeclaration = Readonly<{ id: ContractId; patterns: readonly string[] }>;
export type { RegionOverlap };
export type RegionResult =
  | Readonly<{ kind: "present"; declarations?: readonly RegionDeclaration[] }>
  | Readonly<{ kind: "present"; id: ContractId; patterns: readonly string[]; overlaps?: readonly RegionOverlap[] }>
  | Readonly<{ kind: "present"; overlaps?: readonly RegionOverlap[] }>
  | Readonly<{ kind: "failed"; diagnostic: string }>
  | Readonly<{ kind: "contract-missing"; id: ContractId }>
  | Readonly<{ kind: "contract-terminal"; id: ContractId }>;
export type RegionRead = RegionResult | Readonly<{ kind: "absent" }>;
export type KanshiResult = KanshiReport | KanshiContractReport | RegionRead;
