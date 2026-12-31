import type { Diagnostics, MovementEffect, PartialOutcomeEnvelope, RecoverySnapshot } from "../../library/outcome.js";
import type { KeiyakuRefusal } from "../../library/refusal.js";
import type { PlacementReceipt } from "../../protocol/completion.js";
import type { RequirementProblem } from "../../protocol/result-leaves.js";
import type { VerificationCheck } from "../../protocol/verify.js";
import type { FailureReceipt } from "../../library/outcome.js";
import {
  displayGitId,
  shortBranchRef,
  requirementText,
  shortRequirementId,
  unmetRequirementPhrase,
  type GitAbbreviations,
} from "./contract-observation.js";
import { exactIndentedLines, kindWords, quotedText, safeText } from "./terminal.js";

/** Coordinates are copyable facts, independent of terminal width. */
export function fact(lines: string[], label: string, value: string | number | null | undefined): void {
  if (value !== undefined) lines.push(`  ${label}  ${value === null ? "absent" : safeText(String(value))}`);
}

export function heartReconcileLines(report: Readonly<{ kind: string; upgradedHearts?: number }>): string[] {
  if (report.upgradedHearts === undefined) return report.kind === "akuma" ? ["  unchanged"] : [];
  const lines: string[] = [];
  fact(lines, "hearts upgraded", report.upgradedHearts);
  return lines;
}

export function payload(lines: string[], label: string, value: string | undefined): void {
  if (value !== undefined) lines.push(`  ${label}`, ...exactIndentedLines(value, "  "));
}

type PartialContract = Extract<PartialOutcomeEnvelope, { kind: "contract" }>;
type Evidence =
  | KeiyakuRefusal
  | Extract<VerificationCheck, { status: "stopped" }>["stop"]
  | Exclude<Extract<VerificationCheck, { status: "satisfied" }>["admission"], string>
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

export function reasonWords(kind: string): string {
  return kind === "not-based-on-target" ? "not based on target (git.requireBranchesToBeUpToDate)" : kindWords(kind);
}

export function detailLines(value: Evidence | Readonly<Record<string, unknown>>, ids: GitAbbreviations): string[] {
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
  if (typeof reason === "string") fact(lines, "detail", reasonWords(reason));
  else if (typeof reason === "object" && reason !== null)
    lines.push(`  cause  ${reasonWords((reason as { kind: string }).kind)}`, ...detailLines(reason as Evidence, ids));
  if (typeof record.diagnostic === "string") payload(lines, "diagnostic", record.diagnostic);
  return lines;
}

/** One native stop or refusal as its reason phrase plus complete decision evidence. */
export function reasonLines(value: Evidence, label = "reason", ids: GitAbbreviations = new Map()): string[] {
  return [`  ${label}  ${reasonWords(value.kind)}`, ...detailLines(value, ids)];
}

export function checkLines(checks: readonly VerificationCheck[], ids: GitAbbreviations = new Map()): string[] {
  return checks.flatMap((check) => {
    const name = shortRequirementId("verified", check);
    const lines =
      check.status === "stopped"
        ? [`  ${name} stopped · ${kindWords(check.stop.kind)}`, ...detailLines(check.stop, ids)]
        : [
            `  ${name} ${check.status} · ${typeof check.admission === "string" ? check.admission : kindWords(check.admission.kind)}`,
            ...(check.status === "unsatisfied"
              ? [`  ${name} summary`, ...exactIndentedLines(check.summary ?? "", "  ")]
              : []),
            ...(typeof check.admission === "string" ? [] : detailLines(check.admission, ids)),
          ];
    fact(lines, "scratch retained", check.retainedPath);
    return lines;
  });
}

export function diagnosticReceipts(value: Diagnostics, rendered: readonly string[] = []): string[] {
  const lines: string[] = [];
  for (const warning of value.warnings ?? []) payload(lines, "warning", warning);
  const echoes = new Set(rendered);
  for (const error of value.errors ?? []) {
    if (!echoes.delete(error)) payload(lines, "error", error);
  }
  return lines;
}

export function recoveryLines(recoveries: readonly RecoverySnapshot[] | undefined): string[] {
  return (recoveries ?? []).map(
    ({ snapshot, contractId }) =>
      `  ${contractId === undefined ? "" : `${contractId} · `}recovery snapshot  ${snapshot}`,
  );
}

function requirementSummaries(unmet: readonly RequirementProblem[], indent: string): string[] {
  return unmet.flatMap((problem) =>
    problem.summary === undefined
      ? []
      : [
          `${indent}${shortRequirementId(problem.gate, problem)} summary`,
          ...exactIndentedLines(problem.summary, indent),
        ],
  );
}

export function unblockedGateLines(
  contractId: string,
  unmet: readonly RequirementProblem[],
  diagnostic: string | undefined,
): string[] {
  const mark = unmet.some(({ state }) => state === "unsatisfied") ? "✗" : "⧗";
  const facts = unmet.map((problem) => unmetRequirementPhrase(problem.gate, problem));
  return [
    `    ${mark} ${contractId} · ${facts.join(" · ")}`,
    ...requirementSummaries(unmet, "      "),
    ...(diagnostic === undefined ? [] : ["      diagnostic", ...exactIndentedLines(diagnostic, "      ")]),
  ];
}

export function placementLines(placement: PlacementReceipt, ids: GitAbbreviations = new Map()): string[] {
  if (!placement.placed && placement.reason === "gates-unsatisfied") {
    const unmet = placement.unmet;
    return [
      `  not placed · ${unmet.map((problem) => unmetRequirementPhrase(problem.gate, problem)).join(" · ")}`,
      ...requirementSummaries(unmet, "  "),
      ...detailLines({ diagnostic: placement.diagnostic }, ids),
    ];
  }
  if (!placement.placed && placement.reason === "prerequisites-unsatisfied")
    return [
      `  not placed · ${placement.blockedBy.map((p) => `blocked by ${p.contractId} (${p.state})`).join(" · ")}`,
      ...detailLines({ diagnostic: placement.diagnostic }, ids),
    ];
  if (!placement.placed) {
    const { reason, ...evidence } = placement;
    return [`  not placed · ${reasonWords(reason)}`, ...detailLines(evidence, ids)];
  }
  const after = displayGitId(placement.after, ids);
  const range = placement.before === undefined ? after : `${displayGitId(placement.before, ids)}..${after}`;
  const destination = placement.target === undefined ? "" : ` -> ${shortBranchRef(placement.target)}`;
  return [`  placed${destination} (${range})`, ...(placement.diff ? exactIndentedLines(placement.diff, "    ") : [])];
}

type Effect = MovementEffect | NonNullable<PartialContract["effects"]>[number];
export function effectLines(effect: Effect, ids: GitAbbreviations = new Map()): string[] {
  const scope = "contractId" in effect && effect.contractId !== undefined ? `${effect.contractId} · ` : "";
  const short = (value: string | null): string => (value === null ? "absent" : displayGitId(value, ids));
  if ("placed" in effect) {
    const [first, ...details] = placementLines(effect, ids);
    return [`  ${scope}${first!.slice(2)}`, ...details];
  }
  if (effect.kind === "ref")
    return [`  ${scope}ref ${shortBranchRef(effect.name)}  ${short(effect.before)}..${short(effect.after)}`];
  if (effect.kind === "worktree-followed")
    return [`  ${scope}worktree followed  ${effect.path} (${short(effect.before)}..${short(effect.after)})`];
  if (effect.kind === "worktree-hooks")
    return [`  ${scope}${effect.phase} hooks  ${safeText(effect.hooks.join(", "))}`];
  if (effect.kind === "target-checkout")
    return [`  ${scope}checkout  ${effect.path} -> ${shortBranchRef(effect.target)}`];
  if (effect.kind === "debt-settled") return [`  ${scope}debt settled  ${effect.debtId}`];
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

export function failureLines(failure: FailureReceipt): string[] {
  const lines: string[] = [];
  if (failure.category !== "invalid-input") fact(lines, "category", failure.category);
  if (failure.diagnostic.includes("\n")) payload(lines, "diagnostic", failure.diagnostic);
  else fact(lines, "reason", failure.diagnostic);
  if (
    failure.disposition === "usage" &&
    failure.causeClass === "KeiyakuError" &&
    failure.causeDiagnostic === failure.diagnostic
  )
    return lines;
  fact(lines, "cause", failure.causeClass);
  payload(lines, "cause diagnostic", failure.causeDiagnostic);
  return lines;
}
