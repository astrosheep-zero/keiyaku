import { regionsOverlapWithRelation } from "../document/region.js";
import { regionOverlap } from "../protocol/read/documents.js";
import type {
  KanshiRegionSelection,
  RegionDeclaration,
  RegionOverlap,
  RegionRead,
  RegionSharedDeclaration,
  RegionSharedGroup,
} from "./report.js";

type RegionContractId = RegionDeclaration["id"];
type SharedPattern = Readonly<{
  pattern: string;
  ids: ReadonlySet<RegionContractId>;
  side: RegionSharedDeclaration;
}>;
type RankedSharedGroup = Readonly<{ group: RegionSharedGroup; participants: number }>;

function regionOverlaps(mine: readonly string[], declarations: readonly RegionDeclaration[]): readonly RegionOverlap[] {
  return declarations.flatMap(({ id, patterns }) => regionOverlap(id, mine, patterns));
}

function comparePatterns(left: string, right: string): number {
  return left.localeCompare(right) || (left < right ? -1 : left > right ? 1 : 0);
}

function hasGlob(pattern: string): boolean {
  return pattern.includes("*") || pattern.includes("?");
}

function crossContract(left: ReadonlySet<RegionContractId>, right: ReadonlySet<RegionContractId>): boolean {
  if (left.size > 1 || right.size > 1) return true;
  return left.values().next().value !== right.values().next().value;
}

function participantCount(left: ReadonlySet<RegionContractId>, right?: ReadonlySet<RegionContractId>): number {
  if (right === undefined) return left.size;
  let count = left.size;
  for (const id of right) if (!left.has(id)) count++;
  return count;
}

function compareRankedGroups(left: RankedSharedGroup, right: RankedSharedGroup): number {
  const participantDifference = right.participants - left.participants;
  if (participantDifference !== 0) return participantDifference;
  const patterns = comparePatterns(left.group.left.pattern, right.group.left.pattern);
  if (patterns !== 0) return patterns;
  return comparePatterns(
    "right" in left.group ? left.group.right.pattern : "",
    "right" in right.group ? right.group.right.pattern : "",
  );
}

function sharedGroups(declarations: readonly RegionDeclaration[]): readonly RegionSharedGroup[] {
  const byPattern = new Map<string, Set<RegionContractId>>();
  for (const { id, patterns } of declarations) {
    for (const pattern of patterns) {
      const contracts = byPattern.get(pattern);
      if (contracts === undefined) byPattern.set(pattern, new Set([id]));
      else contracts.add(id);
    }
  }
  const entries: SharedPattern[] = [...byPattern.entries()].map(([pattern, ids]) => ({
    pattern,
    ids,
    side: { pattern, contracts: [...ids] },
  }));
  const ranked: RankedSharedGroup[] = [];
  for (const entry of entries)
    if (entry.ids.size > 1) ranked.push({ group: { left: entry.side }, participants: participantCount(entry.ids) });
  const testPair = (first: SharedPattern, second: SharedPattern): void => {
    const [left, right] = comparePatterns(first.pattern, second.pattern) <= 0 ? [first, second] : [second, first];
    if (!crossContract(left.ids, right.ids)) return;
    for (const [, , relation] of regionsOverlapWithRelation([left.pattern], [right.pattern])) {
      if (relation === "same") continue;
      ranked.push({
        group: { left: left.side, right: right.side, relation },
        participants: participantCount(left.ids, right.ids),
      });
    }
  };
  const globs = entries.filter(({ pattern }) => hasGlob(pattern));
  const literals = entries.filter(({ pattern }) => !hasGlob(pattern));
  for (let globIndex = 0; globIndex < globs.length; globIndex++) {
    const glob = globs[globIndex]!;
    for (const literal of literals) testPair(glob, literal);
    for (let otherIndex = globIndex + 1; otherIndex < globs.length; otherIndex++) testPair(glob, globs[otherIndex]!);
  }
  return ranked.sort(compareRankedGroups).map(({ group }) => group);
}

export function selectRegion(
  input: Readonly<{ declarations: readonly RegionDeclaration[]; selection: KanshiRegionSelection }>,
): RegionRead {
  const { declarations, selection } = input;
  if (selection.kind === "declarations")
    return { kind: "region-declarations", ...(declarations.length === 0 ? {} : { declarations }) };
  if (selection.kind === "shared") {
    const groups = sharedGroups(declarations);
    return { kind: "region-shared", ...(groups.length === 0 ? {} : { groups }) };
  }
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
