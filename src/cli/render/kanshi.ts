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
  requirementPosition,
  shortRequirementId,
  receiptAbbreviations,
  targetFacts,
  unmetRequirementPhrase,
} from "./contract-observation.js";
import {
  agoText,
  BOARD_ROW_INDENT,
  boardRowPrefix,
  boardSectionHeader,
  DEFAULT_CLI_COLUMNS,
  previewLines,
  safeText,
  type TextRenderContext,
} from "./terminal.js";
import { akumaLabel, renderAkumaBoard } from "./kanshi-akuma.js";
import { contractBoardMark, type BoardAkumaLiveness } from "./marks.js";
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
  return [`${label} // unavailable`, `! ${safeText(diagnostic)}`, ...warnings];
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
    : [
        boardSectionHeader(label, rows.length, section.more, section.skipped),
        ...rows.flatMap(rowLines),
        ...skipped,
        ...warnings,
        ...(section.more ? ["…"] : []),
      ];
}

type BoardGate = NonNullable<ContractKanshiRow["unmetGates"]>[number];
type BoardUnmet = BoardGate["unmet"][number];
function contractGateFacts({ gate, requirementCount, unmet }: BoardGate): readonly string[] {
  const name = gateDisplayName(gate);
  const groups = new Map<string, { problem: BoardUnmet; positions: string[] }>();
  for (const problem of unmet) {
    const key =
      problem.state === "stale"
        ? `stale:${problem.staleReason ?? ""}`
        : problem.state === "applicability-pending"
          ? `pending:${problem.priorVerdict}`
          : problem.state;
    const position = requirementPosition(gate, problem, requirementCount);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, { problem, positions: position === undefined ? [] : [position] });
    else if (position !== undefined) group.positions.push(position);
  }
  return [...groups.values()].map(({ problem, positions }) =>
    unmetRequirementPhrase(gate, problem, positions.length === 0 ? name : `${name} ${positions.join(", ")}`),
  );
}

function contractBoardRowLines(
  row: ContractKanshiRow,
  dispatchIncomplete: boolean,
  observedAt: string,
  akumas: BoardAkumaLiveness,
): readonly string[] {
  const facts = [row.id, ...(row.unmetGates ?? []).flatMap(contractGateFacts)];
  const links = (row.akumas ?? []).flatMap<string>(({ id, aliases }) => aliases ?? [id]);
  if (links.length > 0) facts.push(links.join(", "));
  const needs = row.prerequisites?.map(({ contractId, state }) => {
    const id = contractId.slice("kei/".length);
    return state === "active" ? id : `${id} (${state})`;
  });
  if (needs !== undefined) facts.push(`needs ${needs.join(", ")}`);
  const age = row.delivered ? agoText(row.deliveredAt, observedAt) : undefined;
  const ageSuffix = age === undefined ? "" : ` · ${age}`;
  return [
    `${boardRowPrefix(contractBoardMark(row, dispatchIncomplete, akumas))}${safeText(row.title ?? "title unavailable")}${ageSuffix}`,
    `${BOARD_ROW_INDENT}${facts.map(safeText).join(" · ")}`,
  ];
}

function boardAkumaLiveness(section: KanshiReport["akumas"]): BoardAkumaLiveness {
  if ("kind" in section) return { running: new Set(), observed: new Set(), incomplete: true };
  const rows = section.rows ?? [];
  return {
    running: new Set(rows.filter((row) => row.life === "running").map((row) => row.id)),
    observed: new Set(rows.map((row) => row.id)),
    incomplete: section.more === true || section.skipped !== undefined,
  };
}

function contractBoardBlock(
  section: ContractBoardSection,
  observedAt: string,
  akumas: BoardAkumaLiveness,
): readonly string[] {
  const warnings = boardWarnings(section);
  if ("kind" in section) return unavailableBoardBlock("CONTRACTS", section, warnings);
  const { delivered, undelivered } = section.counts;
  const total = delivered + undelivered;
  const skipped = section.skipped;
  const partial = section.dispatchPartial !== undefined;
  if (total === 0 && skipped === undefined && !partial && warnings.length === 0) return [];
  const rows = section.rows ?? [];
  const groups = [
    { label: "Delivered", count: delivered, rows: rows.filter((row) => row.delivered) },
    { label: "Undelivered", count: undelivered, rows: rows.filter((row) => !row.delivered) },
  ];
  return [
    `CONTRACTS  ${total}${skipped === undefined ? "" : " readable"}${partial ? " · Dispatch partial" : ""}`,
    ...groups.flatMap(({ label, count, rows }) =>
      count === 0
        ? []
        : [
            `${label}  ${count}`,
            ...rows.flatMap((row) =>
              contractBoardRowLines(row, partial || section.dispatchUnavailable === true, observedAt, akumas),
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
    contractBoardBlock(report.contracts, report.observedAt, boardAkumaLiveness(report.akumas)),
    renderAkumaBoard(report.akumas, report.observedAt, context, false),
    boardBlock("DEBTS", report.debts, debtRowLines),
  ].filter((block) => block.length > 0);
  return blocks.length === 0 ? "○ world empty" : blocks.map((block) => block.join("\n")).join("\n\n");
}
