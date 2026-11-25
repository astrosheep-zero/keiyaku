import { emptyCatalogue } from "./terminal.js";
import type { RegionOverlap, RegionRead } from "../../kanshi/index.js";

function overlapBlocks(overlaps: readonly RegionOverlap[]): readonly string[] {
  return overlaps.flatMap(({ contractId, patterns }) => [
    `overlap  ${contractId}`,
    ...patterns.map(
      ({ mine, theirs, relation }) =>
        `  ${mine} ~ ${theirs}${relation === undefined ? " (exact match)" : ` (${relation})`}`,
    ),
  ]);
}

/** The edge refusals are rendered by the CLI refusal grammar; this owns the owner observation. */
export type RegionObservation = Exclude<RegionRead, { kind: "contract-missing" } | { kind: "contract-terminal" }>;

export function renderRegionText(result: RegionObservation): string {
  if (result.kind === "absent") return emptyCatalogue("region");
  if (result.kind === "failed") return [`× region`, `  reason  ${result.diagnostic}`].join("\n");
  if (result.kind === "contract-region") {
    const header = `region  ${result.id}  ${result.patterns.join(" ")}`;
    return [header, ...(result.overlaps === undefined ? ["  overlap  none"] : overlapBlocks(result.overlaps))].join(
      "\n",
    );
  }
  if (result.kind === "region-overlaps") {
    const overlaps = result.overlaps;
    return (overlaps === undefined ? ["region  none"] : overlapBlocks(overlaps)).join("\n");
  }
  const declarations = result.declarations ?? [];
  return declarations.length === 0
    ? emptyCatalogue("region")
    : declarations.map((declaration) => `region  ${declaration.id}  ${declaration.patterns.join(" ")}`).join("\n");
}
