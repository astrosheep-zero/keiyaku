import type {
  ContractAfterEdge,
  ContractDetail,
  ContractGateReport,
  ContractSummary,
} from "../../protocol/read/status.js";
import type { RequirementProblem } from "../../protocol/completion.js";
import type { ContractDetailWorkspace } from "../../protocol/read/status.js";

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
  return operation === "deliver-preview" ? "deliver --dry-run" : operation;
}

export function gateDisplayName(gate: string): string {
  if (gate === "reviewed") return "review";
  if (gate === "verified") return "verification";
  return gate;
}

/**
 * The one display vocabulary for a Contract's lifecycle phase. The journal fact kind stays `claimed`; every
 * readable surface names the completed Contract `accepted`.
 */
export function lifecycleWord(phase: ContractDetail["phase"]): string {
  return phase === "claimed" ? "accepted" : phase;
}

/** Delivery presence and supplied gate verdicts, without another judgment. */
export function progressStrip(row: Pick<ContractSummary, "delivered" | "gates">): string {
  return [
    `delivery ${row.delivered === true ? "present" : "absent"}`,
    ...(row.gates ?? []).map(
      ({ gate, current }) =>
        `${gateDisplayName(gate)} ${current === "applicability-pending" ? "applicability pending" : current}`,
    ),
  ].join(" · ");
}

export function contractAttentionFacts(row: Pick<ContractSummary, "attention">): readonly string[] {
  return (row.attention ?? []).map((issue) => {
    switch (issue.kind) {
      case "workspace-unavailable":
        return "workspace unavailable";
      case "workspace-unappointed":
        return "workspace unappointed";
      case "workspace-failed":
        return `workspace unavailable · ${issue.diagnostic}`;
      case "merge-in-progress":
        return issue.conflicts === undefined ? "merge in progress" : `merge conflict (${issue.conflicts} paths)`;
      case "target-behind":
        return `target behind ${issue.behind}`;
      case "target-unknown":
        return "target lag unknown";
    }
  });
}

export function shortRequirementId(
  gate: string,
  requirement: Readonly<{ requirement?: string | undefined; index?: number | undefined }>,
): string {
  const name = gateDisplayName(gate);
  const id = requirement.requirement;
  if (gate !== "verified" && (id === undefined || id === `gate:${gate}`)) return name;
  if (gate !== "verified") return `${name} ${id}`;
  if (requirement.index !== undefined) return `${name} #${requirement.index}`;
  return id === undefined ? name : `${name} ${requirementText(id)}`;
}

/** Unmet requirement evidence as one decision phrase, naming only the stale reason class. */
export function compactRequirement(problem: RequirementProblem): string {
  const name = shortRequirementId(problem.gate, problem);
  if (problem.state !== "stale") return `${name} ${problem.state}`;
  const changed =
    problem.staleReason === "snapshot-changed"
      ? "snapshot"
      : problem.staleReason === "candidate-content-changed"
        ? "candidate"
        : "";
  return `${name} stale${changed === "" ? "" : ` (${changed} changed)`}`;
}

export function staleReasonFact(
  reason: NonNullable<ContractGateReport["requirements"][number]["current"]["reason"]>,
): string {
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
export function gateRequirementFacts(report: ContractGateReport): readonly string[] {
  return report.requirements.map((requirement) => {
    const current = requirement.current;
    const state =
      current.kind === "attested"
        ? `current · ${current.verdict}`
        : current.kind === "applicability-pending"
          ? `recorded ${current.priorVerdict} · applicability pending (no delivery)`
          : current.kind;
    const reason =
      current.kind === "stale" && current.reason !== undefined ? ` · ${staleReasonFact(current.reason)}` : "";
    return `${shortRequirementId(report.gate, requirement)} · ${state}${reason}`;
  });
}

/** Every unresolved prerequisite edge names the condition that still blocks the candidate. */
export function afterWording(edge: ContractAfterEdge): string {
  return `blocked by  ${edge.contractId} · ${edge.state}`;
}

export function mergeSummary(workspace: ContractDetailWorkspace): string | undefined {
  if (workspace.kind !== "present" || workspace.merge === undefined) return undefined;
  const count = workspace.merge.length;
  return count > 0 ? `merge conflict in worktree (${count} paths)` : "merge in progress (resolution staged)";
}

export function workspaceState(workspace: ContractDetailWorkspace): string {
  if (workspace.kind === "unappointed") return "workspace  unappointed";
  if (workspace.kind === "unavailable") return "workspace  unavailable";
  const counts = Object.entries(workspace.counts ?? {}).map(([name, count]) => `${name} ${count}`);
  return counts.length === 0 ? "workspace  clean" : `workspace  dirty · ${counts.join(" · ")}`;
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
  row: Pick<ContractDetail, "target" | "targetObservation" | "targetLag" | "targetLagUnavailable">,
  abbreviations: ReadonlyMap<string, string>,
): readonly string[] {
  const observation = row.targetObservation;
  const lag = row.targetLag;
  return [
    ...(row.target === undefined ? [] : [`target  ${shortBranchRef(row.target)}`]),
    ...(observation?.kind === "moved" && observation.before !== undefined && observation.after !== undefined
      ? [
          `target moved  ${displayGitId(observation.before, abbreviations)} -> ${displayGitId(observation.after, abbreviations)}`,
        ]
      : observation?.kind === "unknown"
        ? ["target observation unavailable"]
        : []),
    ...(lag === undefined ? [] : [`target behind ${lag}`]),
    ...(row.targetLagUnavailable ? ["target lag unknown"] : []),
  ];
}
