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
  gateRequirementFacts,
  lifecycleWord,
  mergeSummary,
  requirementPosition,
  shortRequirementId,
  receiptAbbreviations,
  targetFacts,
} from "./contract-observation.js";
import {
  agoText,
  BOARD_ROW_INDENT,
  boardMoreLine,
  boardRowPrefix,
  boardSectionHeader,
  DEFAULT_CLI_COLUMNS,
  previewLines,
  safeText,
  type TextRenderContext,
} from "./terminal.js";
import { akumaLabel, renderAkumaBoard } from "./kanshi-akuma.js";
import { akumaMark, contractBoardMark, type BoardAkumaLiveness } from "./marks.js";
import { akumaLifecycle } from "../../akuma/heart/facts.js";
import { worldDebtRowLines } from "./debt.js";

function payload(label: string, text: string): readonly string[] {
  return [`  ${label}`, ...previewLines(text, "    ")];
}

function dependencyLines(label: string, entries: readonly string[]): readonly string[] {
  return entries.map((entry, index) => `${(index === 0 ? label : "").padEnd(14)}${entry}`);
}

function selectedAkumaLines(links: NonNullable<ContractKanshiDetail["akumas"]>): readonly string[] {
  const prominent: string[] = [];
  const settled = [];
  for (const link of links) {
    const { id, life } = link;
    if (life !== undefined && akumaLifecycle(life) === "settled") {
      settled.push(link);
      continue;
    }
    const identity = [id, akumaLabel(link)].filter(Boolean).join(" ");
    prominent.push(life === undefined ? `akuma  ${identity}` : `akuma  ${akumaMark(life)} ${identity} · ${life}`);
  }
  if (settled.length > 0) {
    const aliases = settled.length <= 3 ? settled.flatMap((link) => link.aliases ?? []) : [];
    prominent.push(`akuma  ${settled.length} settled${aliases.length === 0 ? "" : ` (${aliases.join(", ")})`}`);
  }
  return prominent;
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
    ...selectedAkumaLines(row.akumas ?? []),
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
  return (section.warnings ?? []).map((warning) => `  ! ${safeText(warning)}`);
}

function unavailableBoardBlock(label: string, section: Unavailable, warnings: readonly string[]): readonly string[] {
  if (section.kind === "absent") return [`${label} // absent`, ...warnings];
  const diagnostic =
    section.coordinate === undefined ? section.diagnostic : `${section.coordinate} · ${section.diagnostic}`;
  return [`${label} // unavailable`, `  ! ${safeText(diagnostic)}`, ...warnings];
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
    section.skipped === undefined ? [] : [`  ! ${section.skipped} journal${section.skipped === 1 ? "" : "s"} skipped`];
  return rows.length === 0 && section.more === undefined && skipped.length === 0 && warnings.length === 0
    ? []
    : [
        boardSectionHeader(label, rows.length, section.more, section.skipped, section.total),
        ...rows.flatMap((row) => ["", ...rowLines(row)]),
        ...skipped,
        ...warnings,
        ...(section.more ? [`  ${boardMoreLine(rows.length, section.total)}`] : []),
      ];
}

type BoardGate = NonNullable<ContractKanshiRow["gates"]>[number];
type BoardUnmet = NonNullable<BoardGate["unmet"]>[number];

const BOARD_STALE_REASON: Readonly<Record<string, string>> = {
  "snapshot-changed": "snapshot changed",
  "candidate-content-changed": "candidate changed",
};

const UNMET_PRIORITY: Readonly<Record<BoardUnmet["state"], number>> = {
  unsatisfied: 0,
  stale: 1,
  "applicability-pending": 2,
  missing: 3,
};

function boardGateName(gate: string): string {
  if (gate === "reviewed") return "review";
  if (gate === "verified") return "verify";
  return gate;
}

function gateStateDetail(gate: string, problem: BoardUnmet, positions: readonly string[]): string {
  const prefix = positions.length === 0 ? "" : `${positions.join(", ")} `;
  switch (problem.state) {
    case "missing":
      return `${prefix}missing`;
    case "unsatisfied":
      return `${prefix}${gate === "reviewed" ? "rejected" : gate === "verified" ? "failed" : "unsatisfied"}`;
    case "applicability-pending":
      return `${prefix}pending: ${problem.priorVerdict}`;
    case "stale": {
      const reason = problem.staleReason === undefined ? undefined : BOARD_STALE_REASON[problem.staleReason];
      return `${prefix}stale${reason === undefined ? "" : `: ${reason}`}`;
    }
  }
}

function boardGateBox(unmet: readonly BoardUnmet[]): string {
  if (unmet.some(({ state }) => state === "unsatisfied")) return "!";
  if (unmet.some(({ state }) => state === "stale")) return "~";
  if (unmet.some(({ state }) => state === "applicability-pending")) return "?";
  return " ";
}

function boardGateDetail(gate: string, requirementCount: number, unmet: readonly BoardUnmet[]): string | undefined {
  if (requirementCount <= 1 && unmet.length === 1) {
    const only = unmet[0]!;
    const position = requirementPosition(gate, only, requirementCount);
    if (only.state === "missing") return position;
    return gateStateDetail(gate, only, position === undefined ? [] : [position]);
  }
  const passed = requirementCount - unmet.length;
  if (passed === 0 && unmet.every(({ state }) => state === "missing")) return `0/${requirementCount}`;
  const groups = new Map<string, { problem: BoardUnmet; positions: string[] }>();
  const ordered = [...unmet].sort((left, right) => UNMET_PRIORITY[left.state] - UNMET_PRIORITY[right.state]);
  for (const problem of ordered) {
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
  const parts = [
    ...(passed > 0 ? [`${passed}/${requirementCount}`] : []),
    ...[...groups.values()].map(({ problem, positions }) => gateStateDetail(gate, problem, positions)),
  ];
  return parts.join("; ");
}

function contractChecklistItem({ gate, requirementCount, unmet }: BoardGate): string {
  const name = boardGateName(gate);
  if (unmet === undefined || unmet.length === 0) return `[x] ${name}`;
  const detail = boardGateDetail(gate, requirementCount, unmet);
  return `[${boardGateBox(unmet)}] ${name}${detail === undefined ? "" : ` (${detail})`}`;
}

function contractChecklist(row: ContractKanshiRow, observedAt: string, activityAge: string | undefined): string {
  const age = row.delivered ? agoText(row.deliveredAt, observedAt) : undefined;
  const showAge = age !== undefined && age !== activityAge;
  const deliver = row.delivered ? `[x] deliver${showAge ? ` (${age})` : ""}` : "[ ] deliver";
  return [deliver, ...(row.gates ?? []).map(contractChecklistItem)].join("  ");
}

function contractDiffText(diffStat: ContractKanshiRow["diffStat"]): string | undefined {
  if (diffStat === undefined || (diffStat.insertions === 0 && diffStat.deletions === 0)) return undefined;
  return `+${diffStat.insertions} -${diffStat.deletions}`;
}

function visibleContractAkumas(row: ContractKanshiRow, akumas: BoardAkumaLiveness): readonly string[] {
  const attached = row.akumas ?? [];
  if (attached.length === 0) return [];
  const items: string[] = [];
  for (const link of attached) {
    const life = link.life ?? akumas.lifeById.get(link.id);
    const keep =
      akumas.unavailable ||
      akumas.pagedComplete ||
      (life !== undefined && life !== "asleep" && life !== "killed" && life !== "stillborn");
    if (!keep) continue;
    const names = link.aliases ?? [link.id];
    const suffix = life !== undefined && life !== "running" ? ` (${life})` : "";
    for (const name of names) items.push(`${name}${suffix}`);
  }
  return items;
}

function contractBoardRowLines(
  row: ContractKanshiRow,
  dispatchIncomplete: boolean,
  observedAt: string,
  akumas: BoardAkumaLiveness,
): readonly string[] {
  const facts: string[] = [row.id];
  const links = visibleContractAkumas(row, akumas);
  if (links.length > 0) facts.push(links.join(", "));
  const needs = row.prerequisites?.map(({ contractId, state }) => {
    const id = contractId.slice("kei/".length);
    return state === "active" ? id : `${id} (${state})`;
  });
  if (needs !== undefined) facts.push(`needs ${needs.join(", ")}`);
  const activityAge = agoText(row.lastActivityAt, observedAt);
  const checklist = contractChecklist(row, observedAt, activityAge);
  const metrics = [contractDiffText(row.diffStat), activityAge]
    .filter((part): part is string => part !== undefined)
    .join("  ");
  const statusLine = metrics.length === 0 ? checklist : `${checklist}    ${metrics}`;
  return [
    `${boardRowPrefix(contractBoardMark(row, dispatchIncomplete, akumas))}${safeText(row.title ?? "title unavailable")}`,
    `${BOARD_ROW_INDENT}${safeText(statusLine)}`,
    `${BOARD_ROW_INDENT}${facts.map(safeText).join(" · ")}`,
  ];
}

function boardAkumaLiveness(section: KanshiReport["akumas"]): BoardAkumaLiveness {
  if ("kind" in section) {
    return { lifeById: new Map(), unavailable: true, incomplete: true, pagedComplete: false };
  }
  const rows = section.rows ?? [];
  const pagedComplete = section.more === true && section.total !== undefined && section.skipped === undefined;
  return {
    lifeById: new Map(rows.map((row) => [row.id, row.life])),
    unavailable: false,
    incomplete: section.skipped !== undefined || (section.more === true && section.total === undefined),
    pagedComplete,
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
  const dispatchIncomplete = partial || section.dispatchUnavailable === true;
  const rowBlocks = rows.flatMap((row) => ["", ...contractBoardRowLines(row, dispatchIncomplete, observedAt, akumas)]);
  return [
    `${boardSectionHeader("CONTRACTS", total, undefined, skipped)}${partial ? " · Dispatch partial" : ""}`,
    ...rowBlocks,
    ...(skipped === undefined ? [] : [`  ! ${skipped} journal${skipped === 1 ? "" : "s"} skipped`]),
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
    boardBlock("DEBTS", report.debts, worldDebtRowLines),
  ].filter((block) => block.length > 0);
  return blocks.length === 0 ? "○ world empty" : blocks.map((block) => block.join("\n")).join("\n\n");
}
