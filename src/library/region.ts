import { decodeContractDocument } from "../document/decode.js";
import { broadRegionPatterns } from "../document/region.js";
import { regionOverlap } from "../protocol/read/documents.js";
import type { ContractId } from "../core/facts/types.js";
import { documentsOperationAt } from "../protocol/operations.js";
import type { AddressedInvocation } from "./invocation.js";

export type RegionOverlap = Readonly<{
  contractId: ContractId;
  patterns: readonly Readonly<{
    mine: string;
    theirs: string;
    relation?: "mine-within-theirs" | "theirs-within-mine" | "intersect";
  }>[];
}>;

type RegionObservation = Readonly<{ overlaps?: readonly RegionOverlap[] }>;

export function warnBroadRegion({ contractId, progress }: AddressedInvocation, patterns?: readonly string[]) {
  const broad = patterns === undefined ? [] : broadRegionPatterns(patterns);
  if (broad.length !== 0)
    progress.recordWarning(
      contractId,
      `Broad Region patterns (${broad.join(", ")}) can trigger overlap warnings with sibling Contracts; prefer specific paths`,
    );
}

function diagnostic(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function observeRegion(
  { scope, channel, contractId, progress }: AddressedInvocation,
  mine?: readonly string[],
): Promise<RegionObservation> {
  if (mine === undefined) return {};
  try {
    const overlaps: RegionOverlap[] = [];
    for (const peer of await documentsOperationAt(scope, channel)) {
      if (peer.contract === contractId) continue;
      try {
        overlaps.push(
          ...regionOverlap(
            peer.contract,
            mine,
            decodeContractDocument(peer.documentBytes, { allowLegacySections: true }).region,
          ),
        );
      } catch (error) {
        progress.recordWarning(contractId, `Region overlap unavailable: ${peer.contract}: ${diagnostic(error)}`);
        return {};
      }
    }
    return overlaps.length === 0 ? {} : { overlaps };
  } catch (error) {
    progress.recordWarning(contractId, `Region overlap unavailable: ${diagnostic(error)}`);
    return {};
  }
}
