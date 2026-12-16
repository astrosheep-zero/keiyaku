import type {
  BoardSection,
  ContractBoardSection,
  ContractKanshiDetail,
  ContractKanshiRow,
  KanshiContractReport,
  KanshiReport,
  Unavailable,
} from "../../kanshi/report.js";
import {
  displayGitId,
  gateDisplayName,
  gateRequirementFacts,
  lifecycleWord,
  mergeSummary,
  requirementText,
  shortRequirementId,
  receiptAbbreviations,
  targetFacts,
} from "./contract-observation.js";
import { ageText, DEFAULT_CLI_COLUMNS, previewLines, safeText, type TextRenderContext } from "./terminal.js";
import { akumaLabel, renderAkumaBoard } from "./kanshi-akuma.js";
import { contractBoardMark } from "./marks.js";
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

function boardWarnings(section: Readonly<{ warnings?: readonly string[] }>): readonly string[] {
  return (section.warnings ?? []).map((warning) => `! ${safeText(warning)}`);
}

function unavailableBoardBlock(label: string, section: Unavailable, warnings: readonly string[]): readonly string[] {
  if (section.kind === "absent") return [`${label} // absent`, ...warnings];
  const diagnostic =
    section.coordinate === undefined ? section.diagnostic : `${section.coordinate} · ${section.diagnostic}`;
  return [`${label} // unavailable`, "", `! ${safeText(diagnostic)}`, ...warnings];
}

function boardBlock<Row>(
  label: string,
  section: BoardSection<Row>,
  rowLines: (row: Row) => readonly string[],
): readonly string[] {
  const warnings = boardWarnings(section);
  if ("kind" in section) return unavailableBoardBlock(label, section, warnings);
  const rows = section.rows ?? [];
  const skipped =
    section.skipped === undefined ? [] : [`! ${section.skipped} journal${section.skipped === 1 ? "" : "s"} skipped`];
  return rows.length === 0 && section.more === undefined && skipped.length === 0 && warnings.length === 0
    ? []
    : [label, "", ...rows.flatMap(rowLines), ...skipped, ...warnings, ...(section.more ? ["…"] : [])];
}

const CONTRACT_AGE_MIN_WIDTH = 4;
const CONTRACT_AGE_GAP = "   ";

type BoardGate = NonNullable<ContractKanshiRow["unmetGates"]>[number];
function contractGateFacts({ gate, requirementCount, unmet }: BoardGate): readonly string[] {
  const name = gateDisplayName(gate);
  const labels = {
    missing: `awaiting ${name}`,
    stale: `${name} stale`,
    "applicability-pending": `${name} applicability pending`,
    unsatisfied:
      gate === "reviewed" ? "review rejected" : gate === "verified" ? "verification failed" : `${name} unsatisfied`,
  };
  const facts = new Map<keyof typeof labels, string[]>();
  for (const { state, index, requirement } of unmet) {
    const position =
      gate === "verified"
        ? index === undefined
          ? requirementText(requirement)
          : requirementCount > 1
            ? `#${index}`
            : undefined
        : requirementCount === 1 && requirement === `gate:${gate}`
          ? undefined
          : requirement;
    let positions = facts.get(state);
    if (positions === undefined) facts.set(state, (positions = []));
    if (position !== undefined) positions.push(position);
  }
  return [...facts].map(([state, positions]) =>
    positions.length === 0 ? labels[state] : `${labels[state]} ${positions.join(", ")}`,
  );
}

function contractBoardRowLines(
  row: ContractKanshiRow,
  dispatchUnavailable: boolean,
  age: string,
  ageWidth: number,
): readonly string[] {
  const facts = [row.id, ...(row.unmetGates ?? []).flatMap(contractGateFacts)];
  if (!row.delivered) {
    const links = (row.akumas ?? []).flatMap<string>(({ id, aliases }) => aliases ?? [id]);
    if (links.length > 0) facts.push(links.join(", "));
  }
  const needs = row.prerequisites?.map(({ contractId, state }) => {
    const id = contractId.slice("kei/".length);
    return state === "active" ? id : `${id} (${state})`;
  });
  if (needs !== undefined) facts.push(`needs ${needs.join(", ")}`);
  const prefix = `  ${contractBoardMark(row, dispatchUnavailable)} ${age.padStart(ageWidth)}${CONTRACT_AGE_GAP}`;
  return [
    `${prefix}${safeText(row.title ?? "title unavailable")}`,
    `${" ".repeat(prefix.length)}${facts.map(safeText).join(" · ")}`,
  ];
}

function contractBoardBlock(section: ContractBoardSection, observedAt: string): readonly string[] {
  const warnings = boardWarnings(section);
  if ("kind" in section) return unavailableBoardBlock("CONTRACTS", section, warnings);
  const { delivered, undelivered } = section.counts;
  const total = delivered + undelivered;
  const skipped = section.skipped;
  if (total === 0 && skipped === undefined && warnings.length === 0) return [];
  let ageWidth = CONTRACT_AGE_MIN_WIDTH;
  const rows = (section.rows ?? []).map((row) => {
    const age = row.delivered && row.deliveredAt !== undefined ? ageText(row.deliveredAt, observedAt) : "";
    if (age !== "") ageWidth = Math.max(ageWidth, age.length);
    return { row, age };
  });
  const groups = [
    { label: "Delivered", count: delivered, rows: rows.filter(({ row }) => row.delivered) },
    { label: "Undelivered", count: undelivered, rows: rows.filter(({ row }) => !row.delivered) },
  ];
  return [
    `CONTRACTS  ${total}${skipped === undefined ? "" : " readable"}`,
    ...groups.flatMap(({ label, count, rows }) =>
      count === 0
        ? []
        : [
            "",
            `${label}  ${count}`,
            ...rows.flatMap(({ row, age }) =>
              contractBoardRowLines(row, section.dispatchUnavailable === true, age, ageWidth),
            ),
          ],
    ),
    ...(skipped === undefined ? [] : [`! ${skipped} journal${skipped === 1 ? "" : "s"} skipped`]),
    ...warnings,
  ];
}

export function renderKanshiText(
  report: KanshiReport | KanshiContractReport,
  context: TextRenderContext = { columns: DEFAULT_CLI_COLUMNS, color: false },
): string {
  if (!("contracts" in report)) return renderSelectedContract(report).join("\n");
  const blocks = [
    contractBoardBlock(report.contracts, report.observedAt),
    renderAkumaBoard(report.akumas, report.observedAt, context, false),
    boardBlock("DEBTS", report.debts, debtRowLines),
  ].filter((block) => block.length > 0);
  return blocks.length === 0 ? "○ world empty" : blocks.map((block) => block.join("\n")).join("\n\n");
}
