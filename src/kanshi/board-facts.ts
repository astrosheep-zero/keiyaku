import type { ContractKanshiRow } from "./report.js";

type Gate = NonNullable<ContractKanshiRow["gates"]>[number];
type Unmet = NonNullable<Gate["unmet"]>[number];
type Prerequisite = NonNullable<ContractKanshiRow["prerequisites"]>[number];

export type ContractBoardEvidence = Readonly<{
  gates?: readonly Readonly<{ unmet?: readonly Pick<Unmet, "state">[] }>[];
  prerequisites?: readonly Pick<Prerequisite, "state">[];
}>;

export function hasNegativeContractEvidence(row: ContractBoardEvidence): boolean {
  return row.gates?.some(({ unmet }) => unmet?.some(({ state }) => state === "unsatisfied")) === true;
}

export function hasUnmetContractGate(row: ContractBoardEvidence): boolean {
  return row.gates?.some(({ unmet }) => unmet !== undefined && unmet.length > 0) === true;
}

export function hasKnownContractBlocker(row: ContractBoardEvidence): boolean {
  return row.prerequisites?.some(({ state }) => state !== "unknown") === true;
}
