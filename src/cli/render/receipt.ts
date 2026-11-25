import type { InvocationIssue, PartialOutcomeEnvelope } from "../../library/outcome.js";
import type { KeiyakuRefusal } from "../../library/refusal.js";
import type { Placement } from "../../protocol/completion.js";
import type { VerificationCheck } from "../../protocol/verify.js";
import type { FailureProjection } from "../../library/outcome.js";
import type { MeaningfulEffect } from "../../library/reconcile.js";
import {
  compactRequirement,
  displayGitId,
  shortBranchRef,
  requirementText,
  shortRequirementId,
  type GitAbbreviations,
} from "./contract-observation.js";
import { exactIndentedLines, kindWords, quotedText, safeText } from "./terminal.js";

/** Coordinates are copyable facts, independent of terminal width. */
export function fact(lines: string[], label: string, value: string | number | null | undefined): void {
  if (value !== undefined) lines.push(`  ${label}  ${value === null ? "absent" : safeText(String(value))}`);
}

export function payload(lines: string[], label: string, value: string | undefined): void {
  if (value !== undefined) lines.push(`  ${label}`, ...exactIndentedLines(value, "  "));
}

type PartialContract = Extract<PartialOutcomeEnvelope, { kind: "contract" }>;
type Evidence =
  | KeiyakuRefusal
  | Placement
  | Extract<VerificationCheck, { kind: "stopped" }>["stop"]
  | Exclude<Extract<VerificationCheck, { kind: "terminal" }>["admission"], string>
  | InvocationIssue
  | Readonly<{ kind: "invalid-document"; diagnostic: string }>;

const LABELS: Readonly<Record<string, string>> = {
  contractId: "contract",
  targetContractId: "target contract",
  target: "target",
  targetHead: "target head",
  handoffBase: "handoff base",
  worktreePath: "worktree",
  path: "path",
  snapshot: "snapshot",
  requirement: "requirement",
  index: "check",
  total: "declarations",
  expected: "expected",
  observed: "observed",
  integration: "integration",
  name: "name",
  phase: "phase",
  debtId: "debt",
};
const GIT_KEYS = new Set(["targetHead", "snapshot", "expected", "integration"]);
const REF_KEYS = new Set(["target"]);
const QUOTE_KEYS = new Set(["name"]);

function formatted(key: string, value: unknown, ids: GitAbbreviations): string | number | null {
  if (key === "requirement") return requirementText(String(value));
  if (QUOTE_KEYS.has(key)) return quotedText(value as string);
  if (REF_KEYS.has(key)) return shortBranchRef(value as string);
  if (GIT_KEYS.has(key) || (key === "observed" && value !== null)) return displayGitId(value as string, ids);
  return value as string | number | null;
}

export function detailLines(value: Evidence, ids: GitAbbreviations): string[] {
  const lines: string[] = [];
  const record = value as unknown as Readonly<Record<string, unknown>>;
  for (const [key, label] of Object.entries(LABELS)) {
    const item = record[key];
    if (item !== undefined)
      fact(lines, label, key === "observed" && item === null ? "absent" : formatted(key, item, ids));
  }
  for (const [key, label] of [
    ["paths", "path"],
    ["submodules", "submodule"],
    ["conflictPaths", "conflict"],
  ] as const)
    for (const path of Array.isArray(record[key]) ? (record[key] as readonly string[]) : []) fact(lines, label, path);
  const reason = record.reason;
  if (typeof reason === "string") fact(lines, "detail", kindWords(reason));
  else if (typeof reason === "object" && reason !== null)
    lines.push(`  cause  ${kindWords((reason as { kind: string }).kind)}`, ...detailLines(reason as Evidence, ids));
  if (typeof record.diagnostic === "string") payload(lines, "diagnostic", record.diagnostic);
  return lines;
}

/** One native stop or refusal as its reason phrase plus complete decision evidence. */
export function reasonLines(value: Evidence, label = "reason", ids: GitAbbreviations = new Map()): string[] {
  return [`  ${label}  ${kindWords(value.kind)}`, ...detailLines(value, ids)];
}

export function checkLines(checks: readonly VerificationCheck[], ids: GitAbbreviations = new Map()): string[] {
  return checks.flatMap((check) => {
    const name = shortRequirementId("verified", check);
    const lines =
      check.kind === "stopped"
        ? [`  ${name} stopped · ${kindWords(check.stop.kind)}`, ...detailLines(check.stop, ids)]
        : [
            `  ${name} ${check.verdict} · ${typeof check.admission === "string" ? check.admission : kindWords(check.admission.kind)}`,
            ...(check.verdict === "unsatisfied"
              ? [`  ${name} summary`, ...exactIndentedLines(check.summary ?? "", "  ")]
              : []),
            ...(typeof check.admission === "string" ? [] : detailLines(check.admission, ids)),
          ];
    fact(lines, "scratch retained", check.retainedPath);
    return lines;
  });
}

export function issueLines(
  issues: readonly InvocationIssue[] | undefined,
  ids: GitAbbreviations = new Map(),
): string[] {
  return (issues ?? [])
    .filter(
      (issue) =>
        issue.severity === "required" || "path" in issue || "diagnostic" in issue || "targetContractId" in issue,
    )
    .flatMap((issue) => reasonLines(issue, "issue", ids));
}

export function placementLines(
  placement: Placement | Omit<Extract<Placement, { kind: "placed" }>, "integration">,
  integration?: string,
  ids: GitAbbreviations = new Map(),
): string[] {
  if (placement.kind === "gates-unsatisfied")
    return [
      `  not placed · ${placement.unmet.map(compactRequirement).join(" · ")}`,
      ...placement.unmet.flatMap((problem) =>
        problem.state === "unsatisfied"
          ? [
              `  ${shortRequirementId(problem.gate, problem)} summary`,
              ...exactIndentedLines(problem.summary ?? "", "  "),
            ]
          : [],
      ),
    ];
  if (placement.kind === "prerequisites-unsatisfied")
    return [`  not placed · ${placement.unmet.map((p) => `blocked by ${p.contractId} (${p.state})`).join(" · ")}`];
  if (placement.kind !== "placed")
    return [`  not placed · ${kindWords(placement.kind)}`, ...detailLines(placement, ids)];
  const after = displayGitId("integration" in placement ? placement.integration : (integration ?? ""), ids);
  const range = placement.predecessor === undefined ? after : `${displayGitId(placement.predecessor, ids)}..${after}`;
  const destination = placement.target === undefined ? "" : ` -> ${shortBranchRef(placement.target)}`;
  return [`  placed${destination} (${range})`, ...(placement.diff ? exactIndentedLines(placement.diff, "    ") : [])];
}

type Effect = MeaningfulEffect | NonNullable<PartialContract["effects"]>[number];
export function effectLines(effect: Effect, ids: GitAbbreviations = new Map()): string[] {
  const scope = "contractId" in effect && effect.contractId !== undefined ? `${effect.contractId} · ` : "";
  const short = (value: string | null): string => (value === null ? "absent" : displayGitId(value, ids));
  if (effect.kind === "ref")
    return [`  ${scope}ref ${shortBranchRef(effect.name)}  ${short(effect.before)}..${short(effect.after)}`];
  if (effect.kind === "worktree-followed")
    return [`  ${scope}worktree followed  ${effect.path} (${short(effect.before)}..${short(effect.after)})`];
  if (effect.kind === "target-checkout")
    return [`  ${scope}checkout  ${effect.path} -> ${shortBranchRef(effect.target)}`];
  if (effect.kind === "recovery-snapshot") return [`  ${scope}recovery snapshot  ${short(effect.snapshot)}`];
  if (effect.kind === "debt-settled") return [`  ${scope}debt settled  ${effect.debtId}`];
  if (effect.kind === "placed") {
    const [first, ...details] = placementLines(effect, undefined, ids);
    return [`  ${scope}${first!.slice(2)}`, ...details];
  }
  return [`  ${scope}${kindWords(effect.kind)}  ${effect.path}`];
}

export function admissionLines(
  admission: NonNullable<PartialContract["admitted"]>[number],
  ids: GitAbbreviations = new Map(),
): string[] {
  const scope = admission.contractId === undefined ? "" : `  ${admission.contractId}`;
  let detail = "";
  if (admission.kind === "deliver")
    detail = `  ${displayGitId(admission.candidate, ids)} -> ${displayGitId(admission.integration, ids)}${admission.admission === "reused" ? " · reused" : ""}`;
  else if (admission.kind === "reintegrated")
    detail = `  ${displayGitId(admission.predecessor, ids)}..${displayGitId(admission.integration, ids)}`;
  else if (admission.kind === "attestation") {
    const requirement =
      admission.requirement === undefined
        ? ""
        : ` · ${shortRequirementId("verified", { requirement: admission.requirement })}`;
    detail = `  ${admission.verdict ?? "recorded"}${requirement}`;
  } else if (admission.kind === "arc") detail = `  chapter ${admission.chapter}`;
  return [`  admitted ${admission.kind}${scope}${detail}`];
}

export function resetFailureLines(
  operation: string,
  receipt: Extract<PartialOutcomeEnvelope, { kind: "world" }>,
  failure: FailureProjection,
): string[] {
  const lines = [`! ${operation} failed`, ...failureLines(failure)];
  fact(lines, "world", receipt.world);
  for (const [owner, count] of Object.entries(receipt.removed ?? {})) fact(lines, `${owner} removed`, count);
  for (const issue of receipt.issues ?? []) {
    fact(lines, "issue", kindWords(issue.kind));
    if (issue.kind === "reset-owner-stopped") fact(lines, "owner", issue.owner);
    payload(lines, "diagnostic", issue.diagnostic);
  }
  return lines;
}

export function failureLines(failure: FailureProjection): string[] {
  const lines: string[] = [];
  fact(lines, "category", failure.category);
  payload(lines, "diagnostic", failure.diagnostic);
  fact(lines, "cause", failure.causeClass);
  payload(lines, "cause diagnostic", failure.causeDiagnostic);
  return lines;
}
