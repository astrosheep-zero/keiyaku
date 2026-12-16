import { contractId, type ContractId } from "../core/facts/types.js";
import { kanshiCounts, type KanshiCountsOptions, type KanshiCountsReport } from "./counts.js";
import {
  captureKanshiScope,
  observeKanshi,
  readKanshiRegion,
  type KanshiBoardOptions,
  type KanshiScopeInput,
} from "./read.js";
import type { KanshiContractReport, KanshiRegionSelection, KanshiReport, RegionRead } from "./report.js";

export type Kanshi = KanshiHandle;

class KanshiHandle {
  readonly #scope: ReturnType<typeof captureKanshiScope>;

  constructor(scope: KanshiScopeInput) {
    this.#scope = captureKanshiScope(scope);
    Object.freeze(this);
  }

  async board(options: KanshiBoardOptions = {}): Promise<KanshiReport> {
    return observeKanshi(this.#scope, options);
  }

  counts(options: KanshiCountsOptions = {}): Promise<KanshiCountsReport> {
    return kanshiCounts(this.#scope, options);
  }

  region(selection: KanshiRegionSelection | Readonly<Record<string, never>> = {}): Promise<RegionRead> {
    return readKanshiRegion(this.#scope.repo, selection);
  }

  async contract(id: ContractId, { signal }: Readonly<{ signal?: AbortSignal }> = {}): Promise<KanshiContractReport> {
    return observeKanshi({ ...this.#scope, contract: contractId(id), ...(signal === undefined ? {} : { signal }) });
  }
}

export const Kanshi = Object.freeze({
  of(scope: KanshiScopeInput): Kanshi {
    return new KanshiHandle(scope);
  },
});

export type { KanshiCountsOptions, KanshiCountsReport } from "./counts.js";
export type { KanshiBoardOptions, KanshiScopeInput } from "./read.js";
export type {
  AkumaKanshiRow,
  ContractStatus,
  RegionResult,
  AkumaKanshiWorld,
  BoardSection,
  Unavailable,
  ContractKanshiRow,
  ContractKanshiDetail,
  KanshiContractReport,
  KanshiResult,
  KanshiReport,
  ObservationSection,
  Section,
  DebtKanshiRow,
  KanshiRegionSelection,
  RegionDeclaration,
  RegionOverlap,
  RegionRead,
} from "./report.js";
