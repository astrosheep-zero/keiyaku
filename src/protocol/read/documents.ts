import { regionsOverlapWithRelation } from "../../document/region.js";
import { observeActiveContractWorld } from "../../git/observe.js";
import type { GitReadObservation } from "../../git/read-observation.js";
import type { ContractId } from "../../core/facts/types.js";

export type ContractDocumentProjection = Readonly<{
  contract: ContractId;
  documentBytes: string;
}>;

/** Read every live contract document from one immutable Git snapshot. */
export async function readDocuments(observation: GitReadObservation): Promise<readonly ContractDocumentProjection[]> {
  const observed = await observeActiveContractWorld(observation);
  const documents: ContractDocumentProjection[] = [];
  for (const [contract, { state }] of observed.journals) {
    if (state === null || state.terminal !== null) continue;
    documents.push({
      contract,
      documentBytes: state.terms.document.bytes,
    });
  }
  return documents;
}

/** Project one peer's matching pattern pairs, keeping the native relationship. */
export function regionOverlap(contractId: ContractId, mine: readonly string[], theirs: readonly string[]) {
  const pairs = regionsOverlapWithRelation(mine, theirs);
  return pairs.length === 0
    ? []
    : [
        {
          contractId,
          patterns: pairs.map(([mine, theirs, relation]) => ({
            mine,
            theirs,
            ...(relation === "same" ? {} : { relation }),
          })),
        },
      ];
}
