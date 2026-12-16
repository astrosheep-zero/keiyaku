import type { AkumaKanshiRow, KanshiReport } from "../../kanshi/report.js";
import type { AkumaList } from "../../index.js";
import { surveillanceSummary } from "../../library/model-tools.js";
import { akumaFactLines, currentWorkLines, turnScanLines, warningLines } from "./akuma-activity.js";
import { akumaMark } from "./marks.js";
import { ageText, emptyCatalogue, identityLine, safeText, type TextRenderContext } from "./terminal.js";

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

function runningRowLines(
  row: AkumaKanshiRow,
  work: NonNullable<ReturnType<typeof openWork>>,
  observedAt: string,
  { columns, owner }: TextRenderContext,
  aliasWidth: number,
): readonly string[] {
  const [alias, ...others] = row.aliases ?? [];
  const surveillance = surveillanceSummary(row.surveillants, owner);
  const [first, ...rest] = [
    ...(alias === undefined ? [] : [row.id]),
    ...others.filter((name) => name !== alias),
    ...(row.contract === undefined ? [] : [row.contract]),
    ...(surveillance === undefined ? [] : [surveillance]),
    ...(row.parentAkumaId === undefined ? [] : [`by ${row.parentAkumaId}`]),
  ];
  return [
    ...turnScanLines({
      mark: akumaMark("running"),
      name: alias ?? row.id,
      turn: `turn/${work.turn.sequence}`,
      timing: work.turnTiming,
      aliasWidth: alias === undefined ? 0 : aliasWidth,
      observedAt,
      columns,
    }),
    ...[...currentWorkLines(work), ...warningLines(row.warnings)].map((line) => `  ${line}`),
    ...(first === undefined ? [] : akumaFactLines(`  ${first}`, rest, columns)),
  ];
}

function rosterAges({ lifeAt, lastActivityAt }: AkumaKanshiRow, observedAt: string): string[] {
  const life = lifeAt === undefined ? undefined : ageText(lifeAt, observedAt);
  const activity = lastActivityAt === undefined ? undefined : ageText(lastActivityAt, observedAt);
  return [
    ...(life === undefined ? [] : [life]),
    ...(activity === undefined || activity === life ? [] : [`activity ${activity}`]),
  ];
}

function akumaRowLines(
  row: AkumaKanshiRow,
  observedAt: string,
  { caller, owner }: Pick<TextRenderContext, "owner"> & { caller?: string },
  standalone: boolean,
): readonly string[] {
  const work = row.work;
  const pending = work?.kind === "unavailable" ? undefined : work?.pending;
  const surveillance = surveillanceSummary(row.surveillants, owner);
  const facts = [
    row.life,
    ...(standalone || row.life !== "running" ? rosterAges(row, observedAt) : []),
    ...(row.pending === undefined || pending !== undefined ? [] : [`pending input ${row.pending}`]),
    ...(surveillance === undefined ? [] : [surveillance]),
    ...(row.contract === undefined ? [] : [row.contract]),
    ...(caller !== undefined && row.parentAkumaId !== undefined && row.parentAkumaId !== caller
      ? [`by ${row.parentAkumaId}`]
      : []),
  ];
  const preview =
    work === undefined
      ? []
      : work.kind === "unavailable"
        ? [`! work unavailable · ${safeText(work.diagnostic)}`]
        : currentWorkLines(work);
  return [
    identityLine(akumaMark(row.life), row.id, `${akumaLabel(row)} · ${facts.join(" · ")}`.trim()),
    ...[...preview, ...warningLines(row.warnings)].map((line) => `  ${line}`),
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
    return ["AKUMA // unavailable", "", `! ${safeText(diagnostic)}`, ...diagnostics];
  }
  const rows = section.rows ?? [];
  const skipped = "skipped" in section ? section.skipped : undefined;
  if (rows.length === 0 && diagnostics.length === 0 && section.more !== true && skipped === undefined)
    return standalone ? [emptyCatalogue("akuma")] : [];
  const aliasWidth = standalone
    ? 0
    : Math.max(0, ...rows.map((row) => (openWork(row) === undefined ? 0 : (row.aliases?.[0]?.length ?? 0))));
  return [
    "AKUMA",
    "",
    ...rows.flatMap((row) => {
      const work = standalone ? undefined : openWork(row);
      return work === undefined
        ? akumaRowLines(row, observedAt, context, standalone)
        : runningRowLines(row, work, observedAt, context, aliasWidth);
    }),
    ...diagnostics,
    ...(skipped === undefined ? [] : [`! ${skipped} skipped`]),
    ...(section.more === true ? ["…"] : []),
  ];
}
