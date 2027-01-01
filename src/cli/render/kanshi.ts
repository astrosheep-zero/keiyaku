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
  shortRequirementId,
  receiptAbbreviations,
  targetFacts,
} from "./contract-observation.js";
import {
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
import { akumaLifecycle } from "../../akuma/heart/lifecycle.js";
import { worldDebtRowLines } from "./debt.js";
import { contractBoardChecklist, contractBoardLinks } from "./kanshi-board-data.js";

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
  renderRow: (row: Row) => { lines: readonly KanshiBoardLine[]; compact?: boolean },
): readonly KanshiBoardLine[] {
  const akuma = label === "AKUMA";
  const warnings: readonly KanshiBoardLine[] = akuma
    ? warningLines(section.warnings).map((text) => ({ kind: "diagnostic", indent: 2, text }))
    : boardWarnings(section);
  if ("kind" in section) return unavailableBoardBlock(label, section, warnings);
  const { rows = [], skipped, more, total } = section;
  if (rows.length === 0 && more === undefined && skipped === undefined && warnings.length === 0) return [];
  const omissions = skipped === undefined ? [] : [skippedLine(skipped, akuma ? "unreadable heart" : "journal")];
  let previousCompact = false;
  const body = rows.flatMap((row) => {
    const { lines, compact = false } = renderRow(row);
    const adjacentCompact = previousCompact && compact;
    previousCompact = compact;
    return adjacentCompact ? lines : [blank, ...lines];
  });
  return [
    boardSection(label, rows.length, section),
    ...body,
    ...(akuma ? [...warnings, ...omissions] : [...omissions, ...warnings]),
    ...(more ? [{ kind: "muted", indent: 2, text: boardMoreLine(rows.length, total) } as const] : []),
  ];
}

function contractStatusSpans(row: ContractKanshiRow, observedAt: string): readonly KanshiSpan[] {
  const { activityAge, diffStat, gates } = contractBoardChecklist(row, observedAt);
  const gap = { text: "  " };
  const spans: KanshiSpan[] = gates.flatMap(({ box, label, detail, tone }, index) => {
    const item = { text: safeText(`[${box}] ${label}${detail === undefined ? "" : ` (${detail})`}`), tone };
    return index === 0 ? [item] : [gap, item];
  });
  if (diffStat !== undefined || activityAge !== undefined) spans.push({ text: "    " });
  if (diffStat !== undefined) {
    spans.push(
      { text: `+${diffStat.insertions}`, tone: "success" },
      { text: " " },
      { text: `-${diffStat.deletions}`, tone: "error" },
    );
    if (activityAge !== undefined) spans.push(gap);
  }
  if (activityAge !== undefined) spans.push({ text: activityAge, tone: "muted" });
  return spans;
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
  const links = contractBoardLinks(row.akumas).map(({ label, life }) =>
    life === undefined || life === "running" ? label : `${label} (${life})`,
  );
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
    catalogueBoardBlock("DEBTS", report.debts, (row) => ({ lines: worldDebtRowLines(row) })),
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
