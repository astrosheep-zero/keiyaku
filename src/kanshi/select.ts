import { regionOverlap } from "../protocol/read/documents.js";
import type { KanshiRegionSelection, RegionDeclaration, RegionOverlap, RegionRead } from "./report.js";

function regionOverlaps(mine: readonly string[], declarations: readonly RegionDeclaration[]): readonly RegionOverlap[] {
  return declarations.flatMap(({ id, patterns }) => regionOverlap(id, mine, patterns));
}

export function selectRegion(
  input: Readonly<{ declarations: readonly RegionDeclaration[]; selection: KanshiRegionSelection }>,
): RegionRead {
  const { declarations, selection } = input;
  if (selection.kind === "declarations")
    return { kind: "region-declarations", ...(declarations.length === 0 ? {} : { declarations }) };
  if (selection.kind === "contract") {
    const declaration = declarations.find((value) => value.id === selection.contract);
    if (declaration === undefined) return { kind: "contract-missing", id: selection.contract };
    const overlaps = regionOverlaps(
      declaration.patterns,
      declarations.filter((value) => value.id !== selection.contract),
    );
    return { kind: "contract-region", ...declaration, ...(overlaps.length === 0 ? {} : { overlaps }) };
  }
  const overlaps = regionOverlaps(selection.patterns, declarations);
  return { kind: "region-overlaps", ...(overlaps.length === 0 ? {} : { overlaps }) };
}
