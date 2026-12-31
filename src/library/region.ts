import { z } from "zod";
import { contractIdSchema } from "../git/identity.js";
import { decodeContractDocument } from "../document/decode.js";
import { broadRegionPatterns } from "../document/region.js";
import { regionOverlap } from "../protocol/read/documents.js";
import type { ContractId } from "../core/facts/types.js";
import type { GitDecodeChannel } from "../git/read-observation.js";
import { documentsOperationAt, type RepositoryScope } from "../protocol/operations.js";

export const regionOverlapResultSchema = z
  .strictObject({
    contractId: contractIdSchema,
    patterns: z
      .array(
        z
          .strictObject({
            mine: z.string(),
            theirs: z.string(),
            relation: z.enum(["mine-within-theirs", "theirs-within-mine", "intersect"]).exactOptional(),
          })
          .readonly(),
      )
      .min(1)
      .readonly(),
  })
  .readonly();
export type RegionOverlap = z.output<typeof regionOverlapResultSchema>;

export type RegionObservation = Readonly<{ overlaps?: readonly RegionOverlap[]; overlapError?: string }>;

export function broadRegionWarning(patterns: readonly string[]): string | undefined {
  const broad = broadRegionPatterns(patterns);
  return broad.length === 0
    ? undefined
    : `Broad Region patterns (${broad.join(", ")}) can trigger overlap warnings with sibling Contracts; prefer specific paths`;
}

function diagnostic(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function observeRegion(
  scope: RepositoryScope,
  channel: GitDecodeChannel,
  self: ContractId,
  mine: readonly string[],
): Promise<RegionObservation> {
  try {
    const overlaps: RegionOverlap[] = [];
    for (const peer of await documentsOperationAt(scope, channel)) {
      if (peer.contract === self) continue;
      try {
        overlaps.push(
          ...regionOverlap(
            peer.contract,
            mine,
            decodeContractDocument(peer.documentBytes, { allowLegacySections: true }).region,
          ),
        );
      } catch (error) {
        return { overlapError: `${peer.contract}: ${diagnostic(error)}` };
      }
    }
    return overlaps.length === 0 ? {} : { overlaps };
  } catch (error) {
    return { overlapError: diagnostic(error) };
  }
}
