import type { AkumaKanshiRow, KanshiReport } from "../../kanshi/report.js";
import type { AkumaList } from "../../index.js";
import { approvalLines } from "../../akuma/timeline-text.js";
import { surveillanceSummary } from "../../library/model-tools.js";
import { warningLines } from "./akuma-activity.js";
import { akumaMark } from "./marks.js";
import {
  ageText,
  agoText,
  BOARD_ROW_INDENT,
  boardMoreLine,
  boardRowPrefix,
  boardSectionHeader,
  emptyCatalogue,
  identityLine,
  safeText,
  type TextRenderContext,
} from "./terminal.js";

export function akumaLabel({ aliases }: Pick<AkumaKanshiRow, "aliases">): string {
  return aliases === undefined ? "" : `(${aliases.join(" ")})`;
}

export function associationFact(
  contract: Readonly<{ kind: "unavailable" }> | Readonly<{ kind: "associated"; contractId: string }>,
): string {
  if (contract.kind === "unavailable") return "contract association unavailable";
  return contract.contractId;
}

function openWork(row: AkumaKanshiRow) {
  const { work } = row;
  return work?.kind === "open" && work.turn !== undefined ? { ...work, turn: work.turn } : undefined;
}

function worldSurveillance(owners: readonly string[] | undefined, owner?: string): string | undefined {
  if (owners === undefined || owners.length === 0 || owner === undefined || !owners.includes(owner)) return undefined;
  return owners.length === 1 ? "watching" : `watching (${owners.length})`;
}

function worldAges({ lifeAt, lastActivityAt }: AkumaKanshiRow, observedAt: string): string[] {
  const life = agoText(lifeAt, observedAt);
  const activity = agoText(lastActivityAt, observedAt);
  return [
    ...(life === undefined ? [] : [life]),
    ...(activity === undefined || activity === life ? [] : [`active ${activity}`]),
  ];
}

function worldTurnClocks(timing: NonNullable<ReturnType<typeof openWork>>["turnTiming"], observedAt: string): string[] {
  const elapsed =
    timing?.startedAt !== undefined && Number.isFinite(Date.parse(timing.startedAt))
      ? ageText(timing.startedAt, observedAt)
      : undefined;
  const activity =
    timing?.lastActivityAt !== undefined &&
    timing.lastActivityAt !== null &&
    Number.isFinite(Date.parse(timing.lastActivityAt))
      ? ageText(timing.lastActivityAt, observedAt)
      : undefined;
  return [
    ...(elapsed === undefined ? [] : [elapsed === "0s" ? "just started" : elapsed]),
    ...(timing?.lastActivityAt === null
      ? ["no activity yet"]
      : activity === undefined
        ? []
        : [`active ${activity === "0s" ? "now" : `${activity} ago`}`]),
  ];
}

function worldPendingCount(row: AkumaKanshiRow, open: ReturnType<typeof openWork>): number {
  if (open?.pending !== undefined) return open.pending.length;
  if (row.work?.kind === "idle" && row.work.pending !== undefined) return row.work.pending.length;
  return row.pending ?? 0;
}

function boardActivityText(text: string): string {
  const compact = text.startsWith("run $ ") ? text.slice("run ".length) : text;
  return safeText(compact);
}

function worldWorkLines(row: AkumaKanshiRow, open: ReturnType<typeof openWork>): readonly string[] {
  if (open !== undefined) {
    if (open.awaiting !== undefined)
      return ["! approval", ...approvalLines(open.awaiting.requests, open.awaiting.clipped).map((line) => `  ${line}`)];
    return open.summary?.text === undefined ? [] : [boardActivityText(open.summary.text)];
  }
  if (row.work?.kind === "unavailable") return [`! work unavailable · ${safeText(row.work.diagnostic)}`];
  return [];
}

function worldAkumaRowLines(
  row: AkumaKanshiRow,
  observedAt: string,
  { owner }: Pick<TextRenderContext, "owner">,
): readonly string[] {
  const [alias, ...others] = row.aliases ?? [];
  const open = openWork(row);
  const pending = worldPendingCount(row, open);
  const idleOutcome = open === undefined && row.work?.kind === "idle" ? row.work.outcome : undefined;
  const facts =
    open !== undefined
      ? [
          `turn/${open.turn.sequence}`,
          ...worldTurnClocks(open.turnTiming, observedAt),
          ...(pending > 0 ? [`${pending} pending`] : []),
        ]
      : [
          row.life,
          ...(row.life === "running" ? [] : worldAges(row, observedAt)),
          ...(idleOutcome === undefined ? [] : [`${idleOutcome.verdict} ${idleOutcome.historyId}`]),
          ...(pending > 0 ? [`${pending} pending`] : []),
        ];
  const surveillance = worldSurveillance(row.surveillants, owner);
  const meta = [
    ...(alias === undefined ? [] : [row.id]),
    ...others.filter((name) => name !== alias),
    ...(row.contract === undefined ? [] : [row.contract]),
    ...(surveillance === undefined ? [] : [surveillance]),
    ...(row.parentAkumaId === undefined ? [] : [`by ${row.parentAlias ?? row.parentAkumaId}`]),
  ];
  const body = [...worldWorkLines(row, open), ...warningLines(row.warnings)];
  return [
    `${boardRowPrefix(akumaMark(row.life))}${safeText(alias ?? row.id)}  ${facts.map(safeText).join(" · ")}`,
    ...body.map((line) => `${BOARD_ROW_INDENT}${line}`),
    ...(meta.length === 0 ? [] : [`${BOARD_ROW_INDENT}${meta.map(safeText).join(" · ")}`]),
  ];
}

function worldAkumaRowBlocks(
  rows: readonly AkumaKanshiRow[],
  observedAt: string,
  context: Pick<TextRenderContext, "owner">,
): readonly string[] {
  const lines: string[] = [];
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!;
    const prev = index > 0 ? rows[index - 1] : undefined;
    const prevRunning = prev?.life === "running";
    const rowLines = worldAkumaRowLines(row, observedAt, context);
    if (index === 0 || prevRunning || row.life === "running") lines.push("");
    lines.push(...rowLines);
  }
  return lines;
}

function rosterAges({ lifeAt, lastActivityAt }: AkumaKanshiRow, observedAt: string): string[] {
  const life = lifeAt === undefined ? undefined : ageText(lifeAt, observedAt);
  const activity = lastActivityAt === undefined ? undefined : ageText(lastActivityAt, observedAt);
  return [
    ...(life === undefined ? [] : [life]),
    ...(activity === undefined || activity === life ? [] : [`activity ${activity}`]),
  ];
}

function standaloneAkumaRowLines(
  row: AkumaKanshiRow,
  observedAt: string,
  { caller, owner }: Pick<TextRenderContext, "owner"> & { caller?: string },
): readonly string[] {
  const surveillance = surveillanceSummary(row.surveillants, owner);
  const facts = [
    row.life,
    ...rosterAges(row, observedAt),
    ...(row.pending === undefined ? [] : [`pending input ${row.pending}`]),
    ...(surveillance === undefined ? [] : [surveillance]),
    ...(row.contract === undefined ? [] : [row.contract]),
    ...(caller !== undefined && row.parentAkumaId !== undefined && row.parentAkumaId !== caller
      ? [`by ${row.parentAkumaId}`]
      : []),
  ];
  return [
    identityLine(akumaMark(row.life), row.id, `${akumaLabel(row)} · ${facts.join(" · ")}`.trim()),
    ...warningLines(row.warnings).map((line) => `  ${line}`),
  ];
}

function akumaBoardTail(
  rowsCount: number,
  more: true | undefined,
  skipped: number | undefined,
  total: number | undefined,
  standalone: boolean,
): readonly string[] {
  return [
    ...(skipped === undefined ? [] : [`! ${skipped} skipped`]),
    ...(more === true ? [standalone ? "…" : boardMoreLine(rowsCount, total)] : []),
  ];
}

/** World omits empty sections; standalone catalogues name their surface. */
export function renderAkumaBoard(
  section: KanshiReport["akumas"] | AkumaList,
  observedAt: string,
  context: TextRenderContext & Readonly<{ caller?: string }>,
  standalone = true,
): readonly string[] {
  const diagnostics = warningLines(section.warnings);
  if ("kind" in section && section.kind === "absent") return ["AKUMA // absent", ...diagnostics];
  if ("kind" in section && section.kind === "failed") {
    const diagnostic =
      section.coordinate === undefined ? section.diagnostic : `${section.coordinate} · ${section.diagnostic}`;
    return standalone
      ? ["AKUMA // unavailable", "", `! ${safeText(diagnostic)}`, ...diagnostics]
      : ["AKUMA // unavailable", `! ${safeText(diagnostic)}`, ...diagnostics];
  }
  const rows = section.rows ?? [];
  const skipped = "skipped" in section ? section.skipped : undefined;
  const total = "total" in section ? section.total : undefined;
  if (rows.length === 0 && diagnostics.length === 0 && section.more !== true && skipped === undefined)
    return standalone ? [emptyCatalogue("akuma")] : [];
  const body = standalone
    ? ["", ...rows.flatMap((row) => standaloneAkumaRowLines(row, observedAt, context))]
    : worldAkumaRowBlocks(rows, observedAt, context);
  return [
    standalone ? "AKUMA" : boardSectionHeader("AKUMA", rows.length, section.more, skipped, total),
    ...body,
    ...diagnostics,
    ...akumaBoardTail(rows.length, section.more, skipped, total, standalone),
  ];
}
