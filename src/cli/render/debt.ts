import type {
  DebtAbsent,
  DebtCatalogue,
  DebtSummary,
  DebtReadResult,
  DebtDoctorIssue,
  DebtDoctorReport,
  DebtMutationResult,
  DebtRef,
  DebtRefusal,
  DebtShowResult,
  DebtUpdateResult,
  DebtWarning,
} from "../../debt/index.js";
import type { DebtKanshiRow } from "../../kanshi/report.js";
import type { KanshiBoardLine } from "./kanshi.js";
import { debtMark } from "./marks.js";
import { renderStructuredRefusal } from "./refusal.js";
import { BOARD_ROW_INDENT, boardRowPrefix, emptyCatalogue, exactIndentedLines, safeText } from "./terminal.js";

export { debtMark } from "./marks.js";

type DebtFailure = Extract<DebtMutationResult | DebtUpdateResult, { kind: "refused" | "retry" }>;
type RefusalProjection = Readonly<{ diagnostic: string; facts?: readonly string[] }>;

export function dispositionText(word: string): string {
  return word === "drop" ? "dropped" : word.replaceAll("_", " ");
}

function projectRefusal(refusal: DebtRefusal): RefusalProjection {
  const diagnostic = refusal.reason.replaceAll("-", " ");
  if (refusal.reason === "debt-missing") return { diagnostic };
  return { diagnostic, facts: [`detail  ${refusal.diagnostic}`] };
}

function renderFailure(verb: string, result: DebtFailure, id?: string): string {
  if (result.kind === "retry")
    return [`? ${verb} retry${id === undefined ? "" : `  ${safeText(id)}`}`, result.reason].join("\n");
  const facts = projectRefusal(result);
  return renderStructuredRefusal(verb, facts.diagnostic, [
    ...(id === undefined ? [] : [`debt  ${id}`]),
    ...(facts.facts ?? []),
  ]);
}

/** A cleanup problem cannot reverse the confirmed write. */
function warningLines(warning: DebtWarning): readonly string[] {
  return ["  ! warning", ...exactIndentedLines(warning, "    ")];
}

function edge(label: string, ref: DebtRef): string {
  return `  ${label} ${ref.id} · ${dispositionText(ref.state)}`;
}

export function worldDebtRowLines(row: DebtSummary & Pick<DebtKanshiRow, "contract">): readonly [
  Extract<KanshiBoardLine, { kind: "row" }>,
  Extract<KanshiBoardLine, { kind: "muted" }>,
] {
  const meta = [
    row.id,
    ...(row.disposition === "ready" ? [] : [dispositionText(row.disposition)]),
    ...(row.contract === undefined
      ? []
      : [row.contract.kind === "unavailable" ? "contract association unavailable" : row.contract.contractId]),
  ];
  return [
    {
      kind: "row",
      mark: debtMark(row.disposition),
      markTone: row.disposition === "blocked" ? "warning" : row.disposition === "done" ? "success" : "muted",
      spans: [
        { text: `P${row.priority}`, tone: row.priority === 0 ? "error" : row.priority === 1 ? "warning" : "muted" },
        { text: "  ", tone: "muted" },
        { text: safeText(row.title), tone: "normal" },
      ],
    },
    { kind: "muted", indent: BOARD_ROW_INDENT.length, text: meta.map(safeText).join(" · ") },
  ];
}

export function renderDebtList(result: DebtCatalogue): string {
  if ("absent" in result) return "debt world absent";
  if (result.rows.length === 0) return emptyCatalogue("debts");
  return [
    "DEBTS",
    ...result.rows.flatMap((row) => {
      const [head, meta] = worldDebtRowLines(row);
      return [
        "",
        boardRowPrefix(head.mark) + head.spans.map(({ text }) => text).join(""),
        " ".repeat(meta.indent) + meta.text,
      ];
    }),
    ...(result.more === true ? ["  …"] : []),
  ].join("\n");
}

function textTimestamp(timestamp: string): string {
  return timestamp.replace(/\.\d+(?=Z$)/u, "");
}

function renderShowDetail(id: string, debt: Extract<DebtReadResult, { kind: "present" }>): string {
  const lines = [
    `${debtMark(debt.state)} ${id} · ${dispositionText(debt.state)} · P${debt.priority} — ${safeText(debt.title)}`,
    `  created  ${textTimestamp(debt.createdAt)}`,
    `  updated  ${textTimestamp(debt.updatedAt)}`,
  ];
  for (const need of debt.needs ?? []) lines.push(edge("needs", need));
  if (debt.note !== undefined) {
    if (debt.note.includes("\n")) lines.push("  note", ...exactIndentedLines(debt.note, "  "));
    else lines.push(`  note  ${safeText(debt.note)}`);
  }
  const body = debt.body?.trimEnd();
  if (body) lines.push("", body);
  return lines.join("\n");
}

/** Each item corresponds to the same invocation position, including missing targets. */
export function renderDebtShow(result: DebtShowResult | DebtAbsent): string {
  if (result.kind === "absent") return "debt world absent";
  return result.kind === "present"
    ? renderShowDetail(result.id, result)
    : renderStructuredRefusal("show", "debt missing", [`debt  ${result.id}`]);
}

function doctorIssue(issue: DebtDoctorIssue): string {
  if (issue.kind === "missing-target") return `! missing-target ${issue.debtId} needs ${issue.target}`;
  if (issue.kind === "self-relation") return `! self-relation ${issue.debtId} needs`;
  return `! cycle needs ${issue.debts.join(" ")}`;
}

export function renderDoctor(report: DebtDoctorReport | DebtAbsent): string {
  if (report.kind === "absent") return "debt world absent";
  if (report.issues === undefined) return "✓ doctor  healthy";
  return ["! doctor", ...report.issues.map(doctorIssue)].join("\n");
}

const PAST_VERBS: Readonly<Record<string, string>> = { add: "added", update: "updated" };

export function renderDebtUpdate(id: string | undefined, result: DebtUpdateResult): string {
  if (result.kind !== "accepted") return renderFailure("update", result, id);
  const changes = result.changes ?? [];
  const suffix = changes.length === 0 ? "" : ` · ${changes.join(", ")}`;
  const lines = [
    `✓ ${changes.length === 0 ? "unchanged" : PAST_VERBS.update!}${id === undefined ? "" : `  ${safeText(id)}`}${suffix}`,
  ];
  for (const warning of result.warnings ?? []) lines.push(...warningLines(warning));
  return lines.join("\n");
}

/** Creation retains its minted identity in the native answer. */
export function renderDebtMutation(verb: string, result: DebtMutationResult): string {
  if (result.kind !== "accepted") return renderFailure(verb, result);
  const lines = [`✓ ${PAST_VERBS[verb] ?? verb}  ${safeText(result.id)}`];
  for (const warning of result.warnings ?? []) lines.push(...warningLines(warning));
  return lines.join("\n");
}
