import { emptyCatalogue, opaqueCoordinate } from "./terminal.js";
import type { RegionOverlap, RegionRead } from "../../kanshi/report.js";
import type { RegionDeclaration, RegionSharedGroup, RegionSharedRelation } from "../../kanshi/report.js";

function sharedRelationText(relation: RegionSharedRelation): string {
  if (relation === "mine-within-theirs") return "left within right";
  if (relation === "theirs-within-mine") return "right within left";
  return relation;
}

function sharedDeclarationRows(pattern: string, contracts: readonly string[], width: number): readonly string[] {
  const indent = " ".repeat(width);
  return contracts.map((id, index) => `  ${(index === 0 ? pattern : indent).padEnd(width)}  ${id}`);
}

function sharedGroupBlock(group: RegionSharedGroup): string {
  const leftPattern = opaqueCoordinate(group.left.pattern);
  if (!("right" in group)) return [leftPattern, ...group.left.contracts.map((id) => `  ${id}`)].join("\n");
  const rightPattern = opaqueCoordinate(group.right.pattern);
  const width = Math.max(leftPattern.length, rightPattern.length);
  return [
    `${leftPattern} ~ ${rightPattern}  ${sharedRelationText(group.relation)}`,
    ...sharedDeclarationRows(leftPattern, group.left.contracts, width),
    ...sharedDeclarationRows(rightPattern, group.right.contracts, width),
  ].join("\n");
}

function declarationLines({ id, patterns }: RegionDeclaration): readonly string[] {
  return [
    id,
    ...(patterns.length === 0 ? ["  (no patterns)"] : patterns.map((pattern) => `  ${opaqueCoordinate(pattern)}`)),
  ];
}

function overlapBlocks(overlaps: readonly RegionOverlap[], indent = ""): readonly string[] {
  return overlaps.flatMap(({ contractId, patterns }) => [
    `${indent}overlap  ${contractId}`,
    ...patterns.map(
      ({ mine, theirs, relation }) =>
        `${indent}  ${mine} ~ ${theirs}${relation === undefined ? " (exact match)" : ` (${relation})`}`,
    ),
  ]);
}

/** The edge refusals are rendered by the CLI refusal grammar; this owns the owner observation. */
export type RegionObservation = Exclude<RegionRead, { kind: "contract-missing" } | { kind: "contract-terminal" }>;

export function renderRegionText(result: RegionObservation): string {
  if (result.kind === "absent") return emptyCatalogue("region");
  if (result.kind === "failed") return [`× region`, `  reason  ${result.diagnostic}`].join("\n");
  if (result.kind === "contract-region") {
    const overlaps = result.overlaps ?? [];
    return [
      ...declarationLines(result),
      ...(overlaps.length === 0 ? ["  overlap  none"] : overlapBlocks(overlaps, "  ")),
    ].join("\n");
  }
  if (result.kind === "region-overlaps") {
    const overlaps = result.overlaps;
    return (overlaps === undefined ? ["overlap  none"] : overlapBlocks(overlaps)).join("\n");
  }
  if (result.kind === "region-shared") {
    const groups = result.groups;
    return groups === undefined || groups.length === 0
      ? emptyCatalogue("region")
      : groups.map(sharedGroupBlock).join("\n\n");
  }
  const declarations = result.declarations ?? [];
  return declarations.length === 0
    ? emptyCatalogue("region")
    : declarations.map((declaration) => declarationLines(declaration).join("\n")).join("\n\n");
}
