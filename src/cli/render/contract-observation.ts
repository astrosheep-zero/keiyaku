import type { ContractDetail, ContractGateReport } from "../../protocol/read/status.js";
import type { RequirementProblem } from "../../protocol/result-leaves.js";

const GIT_OBJECT_ID = /^[0-9a-f]{40,64}$/iu;
const VERIFICATION_DIGEST = /^verification:sha256:([0-9a-f]{64})$/u;

export type GitAbbreviations = ReadonlyMap<string, string>;
export const shortGitId = (value: string): string => (GIT_OBJECT_ID.test(value) ? value.slice(0, 7) : value);
export const shortBranchRef = (ref: string): string => ref.replace(/^refs\/heads\//u, "");
export const requirementText = (requirement: string): string => {
  const digest = VERIFICATION_DIGEST.exec(requirement);
  return digest === null ? requirement : `sha256:${digest[1]!.slice(0, 7)}`;
};

export function contractOperationName(operation: string): string {
  return operation === "deliver-preview" ? "deliver (dry-run)" : operation;
}

export function gateDisplayName(gate: string, verified: "verification" | "verify" = "verification"): string {
  return gate === "reviewed" ? "review" : gate === "verified" ? verified : gate;
}

export function gateRejectionWord(gate: string): string {
  return gate === "reviewed" ? "rejected" : gate === "verified" ? "failed" : "unsatisfied";
}

export function staleReasonLabel(reason: string | undefined): string | undefined {
  if (reason === "snapshot-changed") return "snapshot changed";
  if (reason === "candidate-content-changed") return "candidate changed";
  return undefined;
}

/**
 * The one display vocabulary for a Contract's lifecycle phase. The journal fact kind stays `claimed`; every
 * readable surface names the completed Contract `accepted`.
 */
export function lifecycleWord(phase: ContractDetail["phase"]): string {
  return phase === "claimed" ? "accepted" : phase;
}

export function requirementPosition(
  gate: string,
  requirement: Readonly<{ requirement?: string | undefined; index?: number | undefined }>,
  requirementCount?: number,
): string | undefined {
  const id = requirement.requirement;
  if (gate === "verified") {
    if (requirement.index !== undefined) return requirementCount === 1 ? undefined : `#${requirement.index}`;
    return id === undefined ? undefined : requirementText(id);
  }
  if (id === undefined || id === `gate:${gate}`) return undefined;
  return id;
}

export function shortRequirementId(
  gate: string,
  requirement: Readonly<{ requirement?: string | undefined; index?: number | undefined }>,
): string {
  const name = gateDisplayName(gate);
  const position = requirementPosition(gate, requirement);
  return position === undefined ? name : `${name} ${position}`;
}

type UnmetRequirement = Pick<RequirementProblem, "requirement" | "index" | "state" | "staleReason" | "priorVerdict">;

/** One unmet-state vocabulary shared by placement lines and unblocked rows. */
export function unmetRequirementPhrase(gate: string, problem: UnmetRequirement): string {
  const name = shortRequirementId(gate, problem);
  if (problem.state === "missing") return `awaiting ${name}`;
  if (problem.state === "stale") {
    const cause = staleReasonLabel(problem.staleReason);
    return `${name} stale${cause === undefined ? "" : ` (${cause})`}`;
  }
  if (problem.state === "applicability-pending")
    return `${name} applicability pending${problem.priorVerdict === undefined ? "" : ` (recorded ${problem.priorVerdict})`}`;
  return `${name} ${gateRejectionWord(gate)}`;
}

export function staleReasonFact(reason: NonNullable<ContractGateReport["current"]["reason"]>): string {
  if (reason.kind === "snapshot-changed") {
    if (reason.previousSnapshot === undefined || reason.currentSnapshot === undefined) return "snapshot changed";
    const ids = abbreviateGitIds([reason.previousSnapshot, reason.currentSnapshot]);
    return `snapshot changed ${displayGitId(reason.previousSnapshot, ids)} -> ${displayGitId(reason.currentSnapshot, ids)}`;
  }
  if (reason.previousChange === undefined || reason.currentChange === undefined) return "candidate content changed";
  const ids = abbreviateGitIds([reason.previousChange, reason.currentChange]);
  return `candidate content changed ${displayGitId(reason.previousChange, ids)} -> ${displayGitId(reason.currentChange, ids)}${reason.target === undefined ? "" : ` · ${reason.target}`}`;
}

/** Currentness is supplied by the owner for every requirement; rendering never aggregates testimony. */
export function gateRequirementFacts(requirement: ContractGateReport): readonly string[] {
  const current = requirement.current;
  const state =
    current.kind === "attested"
      ? `current · ${current.verdict}`
      : current.kind === "applicability-pending"
        ? `recorded ${current.priorVerdict} · applicability pending (no delivery)`
        : current.kind;
  const reason =
    current.kind === "stale" && current.reason !== undefined ? ` · ${staleReasonFact(current.reason)}` : "";
  return [`${shortRequirementId(requirement.gate, requirement)} · ${state}${reason}`];
}

export function mergeSummary(conflicts: readonly string[] | undefined): string | undefined {
  if (conflicts === undefined) return undefined;
  return conflicts.length > 0
    ? `merge conflict in worktree (${conflicts.length} paths)`
    : "merge in progress (resolution staged)";
}

function abbreviateGitIds(ids: readonly string[]): ReadonlyMap<string, string> {
  const unique = [...new Set(ids.filter((id) => GIT_OBJECT_ID.test(id)))];
  let length = 7;
  while (length < 40) {
    const prefixes = unique.map((id) => id.slice(0, length).toLowerCase());
    if (new Set(prefixes).size === unique.length) break;
    length += 1;
  }
  return new Map(unique.map((id) => [id, id.slice(0, length)]));
}

export function displayGitId(value: string, abbreviations: ReadonlyMap<string, string>): string {
  const rendered = abbreviations.get(value) ?? value;
  return GIT_OBJECT_ID.test(rendered) ? rendered.slice(0, 7) : rendered;
}

/** Every captured identity in one native answer, so no two displayed prefixes can collide. */
export const receiptAbbreviations = (value: unknown): GitAbbreviations =>
  abbreviateGitIds((JSON.stringify(value) ?? "").match(/[0-9a-f]{40}/giu) ?? []);

/**
 * The Contract owner witnesses target drift; a selected row names both observed identities only when
 * that owner supplied the moved-from identity, never by comparing a head against a current candidate.
 */
export function targetFacts(
  row: Pick<ContractDetail, "target" | "targetHead" | "expectedTargetHead" | "targetBehind">,
  abbreviations: ReadonlyMap<string, string>,
): readonly string[] {
  const { target, targetHead, expectedTargetHead, targetBehind } = row;
  return [
    ...(target === undefined ? [] : [`target  ${shortBranchRef(target)}`]),
    ...(expectedTargetHead !== undefined && targetHead !== undefined && expectedTargetHead !== targetHead
      ? [
          `target moved  ${displayGitId(expectedTargetHead, abbreviations)} -> ${displayGitId(targetHead, abbreviations)}`,
        ]
      : target !== undefined && targetHead === undefined
        ? ["target observation unavailable"]
        : []),
    ...(targetBehind === undefined
      ? []
      : [targetBehind === "unknown" ? "target lag unknown" : `target behind ${targetBehind}`]),
  ];
}
