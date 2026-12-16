import type { KanshiContractReport, KanshiReport, ContractKanshiDetail, BoardSection } from "../../kanshi/report.js";
import {
  displayGitId,
  gateRequirementFacts,
  lifecycleWord,
  mergeSummary,
  shortRequirementId,
  receiptAbbreviations,
  targetFacts,
} from "./contract-observation.js";
import { DEFAULT_CLI_COLUMNS, previewLines, safeText, type TextRenderContext } from "./terminal.js";
import { akumaLabel, renderAkumaBoard } from "./kanshi-akuma.js";
import { contractRowLines } from "./catalog.js";
import { debtRowLines } from "./debt.js";

function payload(label: string, text: string): readonly string[] {
  return [`  ${label}`, ...previewLines(text, "    ")];
}

function dependencyLines(label: string, entries: readonly string[]): readonly string[] {
  return entries.map((entry, index) => `${(index === 0 ? label : "").padEnd(14)}${entry}`);
}

function renderSelectedContractRow(row: ContractKanshiDetail): readonly string[] {
  const abbreviations = receiptAbbreviations(row);
  const facts = [
    ...(row.debt === undefined ? [] : [`holder  ${row.debt}`]),
    ...(row.delivered === undefined ? [] : [`candidate  ${displayGitId(row.delivered, abbreviations)}`]),
    ...(row.integration === undefined ? [] : [`integration result  ${displayGitId(row.integration, abbreviations)}`]),
    ...(row.gateDetails ?? []).flatMap(gateRequirementFacts),
    ...dependencyLines(
      "Requires",
      (row.blockedBy ?? []).map(({ contractId, state }) =>
        state === "active" ? contractId : `${contractId} · ${state}`,
      ),
    ),
    ...dependencyLines("Required by", row.requiredBy ?? []),
    ...(row.worktree === undefined ? [] : [`worktree  ${row.worktree}`]),
    `workspace  ${row.worktreeState}`,
    ...targetFacts(row, abbreviations),
    ...[mergeSummary(row.conflicts)].filter((fact) => fact !== undefined),
    ...(row.conflicts ?? []).map((path) => `conflict  ${path}`),
    ...(row.akumas ?? []).map(({ id, aliases }) =>
      `akuma  ${id} ${akumaLabel(aliases === undefined ? {} : { aliases })}`.trimEnd(),
    ),
    ...(row.warnings ?? []).map((warning) => `! ${warning}`),
  ];
  return [
    `${safeText(row.id)} · ${lifecycleWord(row.phase)} · ${safeText(row.title ?? "title unavailable")}`,
    ...facts.map((fact) => `  ${safeText(fact)}`),
    ...(row.gateDetails ?? []).flatMap((requirement) =>
      requirement.current.kind === "attested" && requirement.current.summary !== undefined
        ? payload(`${shortRequirementId(requirement.gate, requirement)} summary`, requirement.current.summary)
        : [],
    ),
    ...(row.abandonNote === undefined ? [] : payload("note", row.abandonNote)),
  ];
}

function renderSelectedContract(report: KanshiContractReport): readonly string[] {
  if (report.kind === "contract-absent") return ["  keiyaku absent"];
  if (report.kind === "contract-failed")
    return [`! ${safeText(report.id)} · unavailable · ${safeText(report.diagnostic)}`];
  if (report.kind === "contract-missing") return [`○ ${safeText(report.id)} · missing`];
  return renderSelectedContractRow(report);
}

function boardBlock<Row>(
  label: string,
  section: BoardSection<Row>,
  rowLines: (row: Row) => readonly string[],
): readonly string[] {
  const warnings = (section.warnings ?? []).map((warning) => `! ${safeText(warning)}`);
  if ("kind" in section) {
    if (section.kind === "absent") return [`${label} // absent`, ...warnings];
    const diagnostic =
      section.coordinate === undefined ? section.diagnostic : `${section.coordinate} · ${section.diagnostic}`;
    return [`${label} // unavailable`, "", `! ${safeText(diagnostic)}`, ...warnings];
  }
  const rows = section.rows ?? [];
  const skipped =
    section.skipped === undefined ? [] : [`! ${section.skipped} journal${section.skipped === 1 ? "" : "s"} skipped`];
  return rows.length === 0 && section.more === undefined && skipped.length === 0 && warnings.length === 0
    ? []
    : [label, "", ...rows.flatMap(rowLines), ...skipped, ...warnings, ...(section.more ? ["…"] : [])];
}

export function renderKanshiText(
  report: KanshiReport | KanshiContractReport,
  context: TextRenderContext = { columns: DEFAULT_CLI_COLUMNS, color: false },
): string {
  if (!("contracts" in report)) return renderSelectedContract(report).join("\n");
  const blocks = [
    boardBlock("CONTRACTS", report.contracts, contractRowLines),
    renderAkumaBoard(report.akumas, report.observedAt, context, false),
    boardBlock("DEBTS", report.debts, debtRowLines),
  ].filter((block) => block.length > 0);
  return blocks.length === 0 ? "○ world empty" : blocks.map((block) => block.join("\n")).join("\n\n");
}
