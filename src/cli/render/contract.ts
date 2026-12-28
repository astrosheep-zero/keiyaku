import { isKeiyakuError } from "../../errors.js";
import type { ContinuationReport } from "../../library/continuation.js";
import type { PartialOutcomeEnvelope } from "../../library/outcome.js";
import type { VerbCompletion, VerbDisposition, VerbInput, VerbOutput } from "../../library/keiyaku-verbs.js";
import { continuationErrors, failureReceipt, type FailureReceipt } from "../../library/outcome.js";
import type { RepoReconcileReport } from "../../library/reconcile.js";
import {
  admissionLines,
  checkLines,
  detailLines,
  effectLines,
  fact,
  failureLines,
  diagnosticReceipts,
  recoveryLines,
  payload,
  placementLines,
  reasonLines,
  unblockedGateLines,
} from "./receipt.js";
import { callLines, refusalRecoveryLines } from "./refusal.js";
import { displayGitId, receiptAbbreviations, shortBranchRef, type GitAbbreviations } from "./contract-observation.js";
import { exactIndentedLines, gitShortStat, kindWords, safeText, type TextRenderContext } from "./terminal.js";

export type ContractResultName = "bind" | "amend" | "arc" | "abandon" | "deliver" | "review" | "verify" | "reconcile";
type ContractRenderContext = TextRenderContext & Readonly<{ failure?: FailureReceipt }>;
type Answer = VerbOutput<ContractResultName>;
type PartialContract = Extract<PartialOutcomeEnvelope, { kind: "contract" }>;
type Accepted = Extract<Answer | PartialContract, { kind: "accepted" }>;
type PreviewTarget = NonNullable<Extract<VerbOutput<"deliver">, { kind: "ready" }>["target"]>;
type ContractEvidence = Answer | PartialContract;
type HeadInput = Readonly<{
  operation: ContractResultName;
  input: VerbInput<ContractResultName>;
  value: ContractEvidence | undefined;
  disposition: VerbDisposition;
  identity: string | undefined;
  ids: GitAbbreviations;
  checks: string | undefined;
}>;
const PAST: Readonly<Record<ContractResultName, string>> = {
  bind: "bound",
  amend: "amended",
  arc: "arc",
  abandon: "abandoned",
  deliver: "delivered",
  review: "reviewed",
  verify: "verified",
  reconcile: "reconciled",
};
const diagnosticLines = (text: string): string[] => ["  diagnostic", ...exactIndentedLines(text, "  ")];

/** One normal admitted satisfied run summarizes itself; anything else keeps per-check evidence. */
function inlineChecks(value: ContractEvidence): string | undefined {
  const checks = "checks" in value ? (value.checks ?? []) : [];
  if (checks.length === 0) return undefined;
  if (
    !checks.every(
      (check) => check.status === "satisfied" && check.admission === "admitted" && check.retainedPath === undefined,
    )
  )
    return undefined;
  return checks.length === 1
    ? `check #${checks[0]!.index} satisfied`
    : `${checks.length}/${checks.length} checks satisfied`;
}

/** Per-operation settled suffix: what an accepted action changed or produced. */
type Suffix = (value: Accepted, head: HeadInput) => string;
const SUFFIXES: Partial<Record<ContractResultName, Suffix>> = {
  bind: (value) =>
    "target" in value && typeof value.target === "string" ? ` -> ${shortBranchRef(value.target)}` : " · targetless",
  amend: (value) => {
    const changed: string[] = [];
    if ("changes" in value) changed.push(...(value.changes ?? []));
    if ("target" in value) {
      if (value.target === null) changed.push("target -> targetless");
      else if (typeof value.target === "string") changed.push(`target -> ${shortBranchRef(value.target)}`);
    }
    return ` · ${changed.length === 0 ? "unchanged" : `changed ${changed.join(", ")}`}`;
  },
  arc: (value) => ("chapter" in value ? ` · chapter ${value.chapter}` : ""),
  deliver: (value, { ids }) => {
    if (!("candidate" in value) || !("integration" in value)) return "";
    const route = `${displayGitId(value.candidate, ids)} -> ${displayGitId(value.integration, ids)}`;
    return "admission" in value && value.admission === "reused" ? ` (${route}) · reused` : ` (${route})`;
  },
  review: (value) => ("subject" in value ? ` · ${value.verdict}` : ""),
  verify: (value, { ids, checks }) => {
    const placed = "placement" in value && value.placement?.placed === true;
    const snapshot = "snapshot" in value && !placed ? ` (${displayGitId(value.snapshot, ids)})` : "";
    return `${snapshot}${checks === undefined ? "" : ` · ${checks}`}`;
  },
};

function header(head: HeadInput): string {
  const { operation, value, disposition, identity } = head;
  const id = identity === undefined ? "" : `  ${safeText(identity)}`;
  if (value?.kind === "handoff") return `${operation} conflict handoff${id}`;
  if (value?.kind === "accepted" && disposition === "accepted")
    return `✓ ${PAST[operation]}${id}${SUFFIXES[operation]?.(value, head) ?? ""}`;
  const verdict = operation === "review" && value !== undefined && "subject" in value ? ` · ${value.verdict}` : "";
  if (disposition === "accepted") return `✓ ${PAST[operation]}${id}${verdict}`;
  const mark = disposition === "retryable" || disposition === "incomplete" ? "?" : "×";
  const word = disposition === "retryable" ? "retry" : disposition;
  const snapshot =
    operation === "verify" && value !== undefined && "snapshot" in value
      ? ` (${displayGitId(value.snapshot, head.ids)})`
      : "";
  return `${mark} ${operation} ${word}${id}${verdict}${snapshot}`;
}

function previewTargetLines(target: PreviewTarget, ids: GitAbbreviations): string[] {
  if (target.kind === "placeable") {
    const behind = target.behind === undefined ? "" : ` · behind ${target.behind}`;
    return [
      `  target  placeable · ${shortBranchRef(target.ref)} · ${displayGitId(target.head, ids)}${behind}`,
      ...(target.checkouts ?? []).flatMap((checkout) => [
        `  checkout cannot follow  ${safeText(checkout.path)}`,
        ...diagnosticLines(checkout.diagnostic),
      ]),
    ];
  }
  if (target.kind === "moved") {
    const observed = target.observed === null ? "absent" : displayGitId(target.observed, ids);
    return [`  target  moved · ${shortBranchRef(target.ref)} · ${displayGitId(target.expected, ids)} -> ${observed}`];
  }
  if (target.kind === "failed") return ["  target  failed", ...diagnosticLines(target.diagnostic)];
  return ["  target  refused", ...detailLines(target.reason, ids)];
}

/** What the invocation reached before its outcome, including any admission a failure left standing. */
function reachedLines(head: HeadInput & { value: ContractEvidence }, showAdmission: boolean): string[] {
  const { value, operation, input, ids } = head;
  const lines: string[] = [];
  if (operation === "bind" && "worktreePath" in value) fact(lines, "worktree", value.worktreePath);
  if ("admitted" in value) {
    const dependentClaims = new Set(
      value.effects?.flatMap((effect) =>
        "placed" in effect && effect.contractId !== undefined ? [effect.contractId] : [],
      ),
    );
    for (const admission of value.admitted ?? []) {
      if (
        admission.kind === "claimed" &&
        admission.contractId !== undefined &&
        dependentClaims.has(admission.contractId)
      )
        continue;
      lines.push(...admissionLines(admission, ids));
    }
  } else if (showAdmission && value.kind === "accepted") lines.push(`  admitted  ${operation}`);
  if (operation === "deliver" && value.kind === "accepted" && !("admission" in value) && "message" in input)
    payload(lines, "note", input.message);
  if (operation === "abandon" && value.kind === "accepted" && "note" in input) payload(lines, "note", input.note);
  if ("worktreeChanges" in value) lines.push(...dirtyLines(value.worktreeChanges));
  return lines;
}

function dirtyLines(changes: Extract<VerbOutput<"review">, { kind: "accepted" }>["worktreeChanges"]): string[] {
  const lines: string[] = [];
  for (const [field, paths] of Object.entries(changes ?? {}))
    for (const path of paths) fact(lines, field === "unmergedPaths" ? "unmerged" : field, path);
  return lines;
}

function continuationLines(
  continuation: ContinuationReport | undefined,
  claimed: readonly string[],
  ids: GitAbbreviations,
) {
  const stopped: string[] = [];
  const unblocked: string[] = [];
  for (const { contractId, ...stop } of continuation?.stopped ?? []) {
    if (stop.reason === "gates-unsatisfied")
      unblocked.push(...unblockedGateLines(contractId, stop.unmet, stop.diagnostic));
    else stopped.push(`  dependent  ${contractId}`, ...placementLines({ placed: false, ...stop }, ids));
  }
  for (const contractId of continuation?.undelivered ?? []) unblocked.push(`    ○ ${contractId} · undelivered`);
  return {
    stopped,
    groups: [
      ...(claimed.length === 0 ? [] : ["", "  Automatically placed", ...claimed]),
      ...(unblocked.length === 0 ? [] : ["", "  Unblocked", ...unblocked]),
    ],
  };
}

function resultEvidence(value: ContractEvidence, checks: string | undefined, ids: GitAbbreviations) {
  const lines: string[] = [];
  const continuation: ContinuationReport | undefined = "continuation" in value ? value.continuation : undefined;
  const claimed = continuation?.claimed?.map((contractId) => `    ✓ ${contractId}`) ?? [];
  if ("checks" in value && checks === undefined) lines.push(...checkLines(value.checks ?? [], ids));
  if ("placement" in value && value.placement !== undefined) lines.push(...placementLines(value.placement, ids));
  if ("effects" in value)
    for (const effect of value.effects ?? []) {
      if ("placed" in effect && effect.contractId !== undefined)
        claimed.push(`    ✓ ${effect.contractId}`, ...placementLines(effect, ids).map((line) => `    ${line}`));
      else lines.push(...effectLines(effect, ids));
    }
  const { stopped, groups } = continuationLines(continuation, claimed, ids);
  return { lines: [...lines, ...stopped], groups, continuation };
}

function overlapLines(value: ContractEvidence): string[] {
  const lines: string[] = [];
  if ("overlaps" in value)
    for (const overlap of value.overlaps ?? [])
      for (const pattern of overlap.patterns) {
        const relation = pattern.relation ?? (pattern.mine === pattern.theirs ? undefined : "intersect");
        const text =
          relation === undefined
            ? `  overlap  ${overlap.contractId} · ${pattern.mine}`
            : `  overlap  ${overlap.contractId} · ${pattern.mine} · ${kindWords(relation)} · ${pattern.theirs}`;
        if (!lines.includes(text)) lines.push(text);
      }
  return lines;
}

function diffLines(value: ContractEvidence): string[] {
  const lines: string[] = [];
  if ("scope" in value && value.scope !== undefined) {
    const { filesChanged = 0, insertions = 0, deletions = 0 } = value.scope;
    fact(lines, "scope", gitShortStat({ filesChanged, insertions, deletions }));
    for (const path of value.scope.paths ?? []) fact(lines, "path", path);
  }
  if (!("diff" in value) || value.diff === undefined) return lines;
  if (value.diff.kind === "unavailable") fact(lines, "diff", "unavailable");
  else if (value.diff.text.length === 0) fact(lines, "diff", "empty");
  else lines.push("  diff", ...exactIndentedLines(value.diff.text, "  "));
  return lines;
}

/** The native conclusion and every coordinate it names. */
function conclusionLines(value: ContractEvidence, ids: GitAbbreviations): string[] {
  if (value.kind === "refused") return reasonLines(value.reason, "reason", ids);
  if (value.kind === "retry") return reasonLines(value as never, "reason", ids);
  if (value.kind === "missing") return ["  reason  contract missing"];
  if (value.kind === "world-observation-failed") return diagnosticLines(value.diagnostic);
  if (value.kind !== "handoff") return [];
  const lines = [
    `  workspace  ${safeText(value.worktreePath)}`,
    `  target head  ${displayGitId(value.targetHead, ids)}`,
  ];
  lines.push("  delivery  none");
  for (const path of value.conflictPaths) fact(lines, "conflict", path);
  fact(lines, "handoff base", displayGitId(value.handoffBase, ids));
  return lines;
}

function contractRecoveryLines(head: HeadInput & { value: ContractEvidence }, context: TextRenderContext): string[] {
  const { value, operation, input } = head;
  const contract = "contractId" in value ? value.contractId : undefined;
  if (contract === undefined) return [];
  // Only the addressed operation carries replay intent. A dependent stop has its own subject and tender.
  const reason =
    "reason" in value && typeof value.reason === "object"
      ? value.reason
      : "placement" in value && value.placement?.placed === false
        ? { kind: value.placement.reason }
        : undefined;
  const addressed = { ...input, selector: contract };
  if (operation === "deliver") {
    const delivery = addressed as VerbInput<"deliver">;
    if (value.kind === "handoff") {
      const { materializeConflict: _, ...resolved } = delivery;
      return callLines({ verb: operation, input: { ...resolved, includeDirty: true } }, context);
    }
    if (reason !== undefined) return refusalRecoveryLines(reason, { verb: operation, input: delivery }, context);
  }
  if (operation === "verify" || operation === "review") {
    if (reason?.kind === "integration-conflict")
      return callLines(
        { verb: "deliver", input: { selector: contract, materializeConflict: true, includeDirty: true } },
        context,
      );
    if (operation === "verify" && reason !== undefined)
      return refusalRecoveryLines(reason, { verb: operation, input: addressed as VerbInput<"verify"> }, context);
  }
  return [];
}

function addressedIdentity(
  value: ContractEvidence | undefined,
  input: VerbInput<ContractResultName>,
  error: unknown,
): string | undefined {
  if (value !== undefined && "contractId" in value && value.contractId !== undefined) return value.contractId;
  return isKeiyakuError(error, "arc-document") ? error.contract : "selector" in input ? input.selector : undefined;
}

function worldLines(
  value: Extract<RepoReconcileReport | PartialOutcomeEnvelope, { kind: "world" }>,
  ids: GitAbbreviations,
): string[] {
  const lines: string[] = [];
  for (const contract of value.contracts ?? []) {
    fact(lines, "contract", contract.contractId);
    for (const effect of contract.effects ?? []) lines.push(...effectLines(effect, ids));
    lines.push(...diagnosticReceipts(contract), ...recoveryLines(contract.recoverySnapshots));
  }
  return lines;
}

function contractLines(receipt: HeadInput & { value: ContractEvidence }, context: ContractRenderContext): string[] {
  const { value, disposition, checks, ids } = receipt;
  const evidence = resultEvidence(value, checks, ids);
  return [
    ...reachedLines(receipt, disposition !== "accepted"),
    ...evidence.lines,
    ...overlapLines(value),
    ...diffLines(value),
    ...("target" in value && typeof value.target === "object" && value.target !== null
      ? previewTargetLines(value.target, ids)
      : []),
    ...conclusionLines(value, ids),
    ...("warnings" in value || "errors" in value
      ? diagnosticReceipts(
          value,
          continuationErrors(evidence.continuation).map(({ diagnostic }) => diagnostic),
        )
      : []),
    ...recoveryLines("recoverySnapshots" in value ? value.recoverySnapshots : undefined),
    ...contractRecoveryLines(receipt, context),
    ...evidence.groups,
  ];
}

/** renderVerb supplies the sole invocation verdict, including reconciliation. */
export function renderContractResult(
  operation: ContractResultName,
  input: VerbInput<ContractResultName>,
  completion: VerbCompletion<Answer>,
  disposition: VerbDisposition,
  context: ContractRenderContext,
): string {
  const error = completion.kind === "threw" ? completion.error : undefined;
  const failure = context.failure ?? (completion.kind === "threw" ? failureReceipt(error, operation) : undefined);
  const value = completion.kind === "returned" ? completion.value : failure?.outcome;
  const ids = receiptAbbreviations(value);
  const checks = value === undefined ? undefined : inlineChecks(value);
  const identity = addressedIdentity(value, input, error);
  const id = identity === undefined ? "" : `  ${safeText(identity)}`;
  const receipt: HeadInput = { operation, input, value, disposition, identity, ids, checks };
  const lines = [
    operation === "deliver" && "dryRun" in input && input.dryRun === true
      ? `deliver --dry-run ${disposition}${id}`
      : header(receipt),
  ];
  if (isKeiyakuError(error, "arc-document"))
    lines.push(...reasonLines({ kind: "invalid-document", diagnostic: error.message }, "reason", ids));
  else if (failure !== undefined) lines.push(...failureLines(failure));
  if (value !== undefined && value.kind === "world") lines.push(...worldLines(value, ids));
  else if (value !== undefined) lines.push(...contractLines({ ...receipt, value }, context));
  if (failure !== undefined) lines.push(...callLines(failure.next, context));
  return lines.join("\n");
}
