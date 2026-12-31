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
  gateRejectionWord,
  gateRequirementFacts,
  lifecycleWord,
  mergeSummary,
  requirementPosition,
  shortRequirementId,
  receiptAbbreviations,
  staleReasonLabel,
  targetFacts,
} from "./contract-observation.js";
import {
  agoText,
  BOARD_ROW_INDENT,
  boardMoreLine,
  boardSection,
  DEFAULT_CLI_COLUMNS,
  plainBoardLine,
  previewLines,
  safeText,
  skippedText,
  type KanshiBoardLine,
  type KanshiSpan,
  type MarkTone,
  type TextRenderContext,
} from "./terminal.js";
import { akumaLabel, worldAkumaRowLines } from "./akuma.js";
import { warningLines } from "./akuma-activity.js";
import { akumaMark, contractBoardMark } from "./marks.js";
import { akumaLifecycle } from "../../akuma/heart/facts.js";
import { worldDebtRowLines } from "./debt.js";

const blank = { kind: "blank" } as const;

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

function boardWarnings(section: Readonly<{ warnings?: readonly string[] }>): readonly KanshiBoardLine[] {
  return (section.warnings ?? []).map((warning) => ({ kind: "diagnostic", indent: 2, text: `! ${safeText(warning)}` }));
}

function unavailableBoardBlock(
  label: string,
  section: Unavailable,
  warnings: readonly KanshiBoardLine[],
): readonly KanshiBoardLine[] {
  if (section.kind === "absent") return [{ kind: "section", label, tail: " // absent", state: "absent" }, ...warnings];
  const diagnostic =
    section.coordinate === undefined ? section.diagnostic : `${section.coordinate} · ${section.diagnostic}`;
  return [
    { kind: "section", label, tail: " // unavailable", state: "unavailable" },
    { kind: "diagnostic", indent: 2, text: `! ${safeText(diagnostic)}` },
    ...warnings,
  ];
}

function skippedLine(count: number, subject: string): KanshiBoardLine {
  return { kind: "diagnostic", indent: 2, text: skippedText(count, subject) };
}

function catalogueBoardBlock<Row>(
  label: "AKUMA" | "DEBTS",
  section: BoardSection<Row>,
  rowLines: (row: Row) => readonly KanshiBoardLine[],
): readonly KanshiBoardLine[] {
  const akuma = label === "AKUMA";
  const warnings: readonly KanshiBoardLine[] = akuma
    ? warningLines(section.warnings).map((text) => ({ kind: "diagnostic", indent: 2, text }))
    : boardWarnings(section);
  if ("kind" in section) return unavailableBoardBlock(label, section, warnings);
  const { rows = [], skipped, more, total } = section;
  if (rows.length === 0 && more === undefined && skipped === undefined && warnings.length === 0) return [];
  const omissions = skipped === undefined ? [] : [skippedLine(skipped, akuma ? "unreadable heart" : "journal")];
  return [
    boardSection(label, rows.length, section),
    ...rows.flatMap((row) => [blank, ...rowLines(row)]),
    ...(akuma ? [...warnings, ...omissions] : [...omissions, ...warnings]),
    ...(more ? [{ kind: "muted", indent: 2, text: boardMoreLine(rows.length, total) } as const] : []),
  ];
}

type BoardGate = NonNullable<ContractKanshiRow["gates"]>[number];
type BoardUnmet = NonNullable<BoardGate["unmet"]>[number];

const UNMET_PRIORITY: Readonly<Record<BoardUnmet["state"], number>> = {
  unsatisfied: 0,
  stale: 1,
  "applicability-pending": 2,
  missing: 3,
};

function gateStateDetail(gate: string, problem: BoardUnmet, positions: readonly string[]): string {
  const prefix = positions.length === 0 ? "" : `${positions.join(", ")} `;
  switch (problem.state) {
    case "missing":
      return `${prefix}missing`;
    case "unsatisfied":
      return `${prefix}${gateRejectionWord(gate)}`;
    case "applicability-pending":
      return `${prefix}pending: ${problem.priorVerdict}`;
    case "stale": {
      const reason = staleReasonLabel(problem.staleReason);
      return `${prefix}stale${reason === undefined ? "" : `: ${reason}`}`;
    }
  }
}

function boardGateBox(unmet: readonly BoardUnmet[]): readonly [string, MarkTone] {
  if (unmet.some(({ state }) => state === "unsatisfied")) return ["!", "error"];
  if (unmet.some(({ state }) => state === "stale")) return ["~", "warning"];
  if (unmet.some(({ state }) => state === "applicability-pending")) return ["?", "warning"];
  return [" ", "muted"];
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

function contractChecklistItem({ gate, requirementCount, unmet }: BoardGate): KanshiSpan {
  const name = gateDisplayName(gate, "verify");
  if (unmet === undefined || unmet.length === 0) return { text: `[x] ${safeText(name)}`, tone: "success" };
  const [box, tone] = boardGateBox(unmet);
  const detail = boardGateDetail(gate, requirementCount, unmet);
  return { text: safeText(`[${box}] ${name}${detail === undefined ? "" : ` (${detail})`}`), tone };
}

function contractStatusSpans(row: ContractKanshiRow, observedAt: string): readonly KanshiSpan[] {
  const activity = agoText(row.lastActivityAt, observedAt);
  const age = row.delivered ? agoText(row.deliveredAt, observedAt) : undefined;
  const showAge = age !== undefined && age !== activity;
  const diff = row.diffStat;
  const hasDiff = diff !== undefined && (diff.insertions !== 0 || diff.deletions !== 0);
  const gap = { text: "  " };
  const spans: KanshiSpan[] = [
    row.delivered
      ? { text: `[x] deliver${showAge ? ` (${age})` : ""}`, tone: "success" }
      : { text: "[ ] deliver", tone: "muted" },
  ];
  for (const gate of row.gates ?? []) spans.push(gap, contractChecklistItem(gate));
  if (hasDiff || activity !== undefined) spans.push({ text: "    " });
  if (hasDiff) {
    spans.push(
      { text: `+${diff.insertions}`, tone: "success" },
      { text: " " },
      { text: `-${diff.deletions}`, tone: "error" },
    );
    if (activity !== undefined) spans.push(gap);
  }
  if (activity !== undefined) spans.push({ text: activity, tone: "muted" });
  return spans;
}

function visibleContractAkumas(row: ContractKanshiRow): string[] {
  return (row.akumas ?? []).flatMap(({ id, aliases, life }) => {
    if (life !== undefined && akumaLifecycle(life) === "settled") return [];
    const suffix = life === undefined || life === "running" ? "" : ` (${life})`;
    return (aliases ?? [id]).map((name) => name + suffix);
  });
}

const CONTRACT_MARK_TONES: Readonly<Partial<Record<string, MarkTone>>> = {
  "●": "success",
  "✗": "error",
  "!": "error",
  "?": "warning",
  "‖": "warning",
  "⧗": "warning",
};

function contractBoardRowLines(
  row: ContractKanshiRow,
  dispatchIncomplete: boolean,
  observedAt: string,
): readonly KanshiBoardLine[] {
  const facts: string[] = [row.id];
  const links = visibleContractAkumas(row);
  if (links.length > 0) facts.push(links.join(", "));
  const needs = row.prerequisites?.map(({ contractId, state }) => {
    const id = contractId.slice("kei/".length);
    return state === "active" ? id : `${id} (${state})`;
  });
  if (needs !== undefined) facts.push(`needs ${needs.join(", ")}`);
  const mark = contractBoardMark(row, dispatchIncomplete);
  const title = safeText(row.title ?? "title unavailable");
  return [
    { kind: "row", mark, markTone: CONTRACT_MARK_TONES[mark] ?? "muted", spans: [{ text: title, tone: "normal" }] },
    { kind: "continuation", extraIndent: 0, spans: contractStatusSpans(row, observedAt) },
    { kind: "muted", indent: BOARD_ROW_INDENT.length, text: facts.map(safeText).join(" · ") },
  ];
}

function contractBoardBlock(section: ContractBoardSection, observedAt: string): readonly KanshiBoardLine[] {
  const warnings = boardWarnings(section);
  const label = "CONTRACTS";
  if ("kind" in section) return unavailableBoardBlock(label, section, warnings);
  const { delivered, undelivered } = section.counts;
  const total = delivered + undelivered;
  const skipped = section.skipped;
  const partial = section.dispatchPartial !== undefined;
  if (total === 0 && skipped === undefined && !partial && warnings.length === 0) return [];
  const rows = section.rows ?? [];
  const dispatchIncomplete = partial || section.dispatchUnavailable === true;
  return [
    boardSection(label, total, section, partial ? " \u00b7 Dispatch partial" : ""),
    ...rows.flatMap((row) => [blank, ...contractBoardRowLines(row, dispatchIncomplete, observedAt)]),
    ...(skipped === undefined ? [] : [skippedLine(skipped, "journal")]),
    ...warnings,
  ];
}

export function projectKanshiBoard(report: KanshiReport, context: TextRenderContext): readonly KanshiBoardLine[] {
  const blocks = [
    contractBoardBlock(report.contracts, report.observedAt),
    catalogueBoardBlock("AKUMA", report.akumas, (row) => worldAkumaRowLines(row, report.observedAt, context)),
    catalogueBoardBlock("DEBTS", report.debts, worldDebtRowLines),
  ].filter((block) => block.length > 0);
  return blocks.length === 0
    ? [{ kind: "muted", indent: 0, text: "○ world empty" }]
    : blocks.flatMap((block, index) => (index === 0 ? block : [blank, ...block]));
}

export function renderKanshiText(
  report: KanshiReport | KanshiContractReport,
  context: TextRenderContext = { columns: DEFAULT_CLI_COLUMNS, color: false },
): string {
  if (!("contracts" in report)) return renderSelectedContract(report).join("\n");
  return projectKanshiBoard(report, context).map(plainBoardLine).join("\n");
}
