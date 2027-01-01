import { akumaLifecycle } from "../../akuma/heart/lifecycle.js";
import type { AkumaKillResult } from "../../akuma/selection-observation.js";
import type { ForkResult, SpawnResult } from "../../library/akuma-creation.js";
import type { AkumaKanshiRow } from "../../kanshi/report.js";
import type { AkumaList } from "../../index.js";
import { approvalLines } from "../../akuma/timeline-text.js";
import { surveillanceSummary } from "../../library/model-tools.js";
import { actionReceipt, killResultText, turnClocks, warningLines } from "./akuma-activity.js";
import { akumaMark } from "./marks.js";
import {
  agoText,
  BOARD_ROW_INDENT,
  boardRowPrefix,
  plainCatalogue,
  exactIndentedLines,
  safeText,
  type KanshiBoardLine,
  type KanshiSpan,
  type TextRenderContext,
} from "./terminal.js";

type SpawnPresentation = Readonly<{ showCwd?: boolean }>;
export function renderCallText(result: SpawnResult, input: SpawnPresentation = {}, diagnostic?: string): string {
  const evidence = [
    ...(result.contract === undefined ? [] : [safeText(result.contract)]),
    ...(input.showCwd === true || result.kind === "failed" ? [safeText(result.cwd)] : []),
    ...(result.previousAkumaId === undefined ? [] : [`alias moved · previous ${result.previousAkumaId}`]),
    ...(result.undelivered === true ? ["input undelivered"] : []),
    ...(result.turn === undefined ? [] : [result.turn]),
    ...warningLines(result.warnings),
    ...(result.kind === "failed" ? warningLines(result.errors) : []),
    ...(diagnostic === undefined ? [] : exactIndentedLines(`reason ${diagnostic}`, "")),
  ];
  return actionReceipt({
    mark: result.kind === "spawned" ? "✓" : "!",
    verb: result.kind === "spawned" ? "spawned" : "born (spawn failed)",
    id: result.akumaId,
    ...(result.alias === undefined ? {} : { alias: result.alias }),
    evidence,
  }).join("\n");
}

export function renderForkText(receipt: ForkResult, input: Readonly<{ selector: string; at?: string }>): string {
  const parent = receipt.parentAkumaId ?? input.selector;
  if (receipt.kind === "unknown-history" || receipt.kind === "provider-cannot-fork") {
    const reason =
      receipt.kind === "unknown-history"
        ? input.at === undefined
          ? "no retained answered turn available to fork"
          : `${input.at} has no matching retained answered turn`
        : "provider cannot fork";
    return actionReceipt({ mark: "!", verb: "fork", id: parent, evidence: [reason] }).join("\n");
  }
  return actionReceipt({
    mark: receipt.kind === "forked" ? "✓" : "!",
    verb: receipt.kind === "forked" ? "forked" : "fork failed",
    id: receipt.childAkumaId ?? parent,
    ...(receipt.alias === undefined ? {} : { alias: receipt.alias }),
    evidence: [
      ...(receipt.childAkumaId === undefined ? [] : [`from ${parent}`]),
      ...(receipt.previousAkumaId === undefined ? [] : [`alias moved · previous ${receipt.previousAkumaId}`]),
      ...(receipt.kind === "failed" && receipt.undelivered === true ? ["input undelivered"] : []),
      ...(receipt.turn === undefined ? [] : [receipt.turn]),
      ...warningLines(receipt.warnings),
      ...(receipt.kind === "failed"
        ? [
            ...warningLines(receipt.errors),
            ...(receipt.session === undefined
              ? []
              : [
                  receipt.session.kind === "file"
                    ? `session file ${safeText(receipt.session.sessionFile)}`
                    : `session ${safeText(receipt.session.sessionId)}`,
                ]),
          ]
        : []),
    ],
  }).join("\n");
}

export function renderKillText(result: AkumaKillResult, alias: string | undefined): string {
  return result.results.map((member) => killResultText(member.id, member.outcome, alias)).join("\n");
}

export function akumaLabel({ aliases }: Pick<AkumaKanshiRow, "aliases">): string {
  return aliases === undefined ? "" : `(${aliases.join(" ")})`;
}

function openWork(row: AkumaKanshiRow) {
  const { work } = row;
  return work?.kind === "open" && work.turn !== undefined ? { ...work, turn: work.turn } : undefined;
}

function lifeAges({ lifeAt, lastActivityAt }: AkumaKanshiRow, observedAt: string): string[] {
  const life = agoText(lifeAt, observedAt);
  const activity = agoText(lastActivityAt, observedAt);
  return [
    ...(life === undefined ? [] : [life]),
    ...(activity === undefined || activity === life ? [] : [`active ${activity}`]),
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

function worldWorkLines(row: AkumaKanshiRow, open: ReturnType<typeof openWork>): readonly KanshiBoardLine[] {
  if (open?.awaiting !== undefined) {
    const { requests, clipped } = open.awaiting;
    return [
      { kind: "diagnostic", indent: BOARD_ROW_INDENT.length, text: "! approval" },
      ...approvalLines(requests, clipped).map((text) => ({
        kind: "continuation" as const,
        extraIndent: 2,
        spans: [{ text }],
      })),
    ];
  }
  if (open?.summary?.text !== undefined)
    return [{ kind: "continuation", extraIndent: 0, spans: [{ text: boardActivityText(open.summary.text) }] }];
  if (row.work?.kind === "unavailable") {
    const text = `! work unavailable \u00b7 ${safeText(row.work.diagnostic)}`;
    return [{ kind: "diagnostic", indent: BOARD_ROW_INDENT.length, text }];
  }
  return [];
}

function lifeFactTone(life: AkumaKanshiRow["life"]): "warning" | "error" | "muted" {
  if (life === "hung") return "warning";
  return life === "stranded" || life === "untidy" ? "error" : "muted";
}

function worldAkumaFacts(
  row: AkumaKanshiRow,
  open: ReturnType<typeof openWork>,
  observedAt: string,
  pending: number,
): KanshiSpan[] {
  const facts: KanshiSpan[] = [];
  if (open !== undefined) {
    facts.push({ text: `turn/${open.turn.sequence}`, tone: "muted" });
    facts.push(...turnClocks(open.turnTiming, observedAt, "board").map((text) => ({ text, tone: "muted" }) as const));
  } else {
    facts.push({ text: row.life, tone: lifeFactTone(row.life) });
    if (row.life !== "running")
      facts.push(...lifeAges(row, observedAt).map((text) => ({ text, tone: "muted" }) as const));
    const outcome = row.work?.kind === "idle" ? row.work.outcome : undefined;
    if (outcome !== undefined)
      facts.push({
        text: `${outcome.verdict} ${safeText(outcome.historyId)}`,
        tone: outcome.verdict === "failed" ? "error" : "muted",
      });
  }
  if (pending > 0) facts.push({ text: `${pending} pending`, tone: "warning" });
  return facts;
}

export function worldAkumaRowLines(
  row: AkumaKanshiRow,
  observedAt: string,
  { owner }: Pick<TextRenderContext, "owner">,
): { lines: readonly KanshiBoardLine[]; compact: boolean } {
  const settled = akumaLifecycle(row.life) === "settled";
  const alias = row.aliases?.[0];
  const open = openWork(row);
  const pending = worldPendingCount(row, open);
  const facts = worldAkumaFacts(row, open, observedAt, pending);
  const markTone = row.life === "running" ? "success" : row.life === "stillborn" ? "error" : lifeFactTone(row.life);
  const parent = row.parentAkumaId === undefined ? undefined : (row.parentAlias ?? row.parentAkumaId);
  const meta = settled ? undefined : akumaMeta(row, owner, parent);
  const indent = BOARD_ROW_INDENT.length;
  const lines: KanshiBoardLine[] = [
    {
      kind: "row",
      mark: akumaMark(row.life),
      markTone,
      spans: [
        { text: safeText(alias ?? row.id), tone: "normal" },
        { text: "  " },
        ...facts.flatMap((fact, index): KanshiSpan[] =>
          index === 0 ? [fact] : [{ text: " \u00b7 ", tone: "muted" }, fact],
        ),
      ],
    },
    ...worldWorkLines(row, open),
    ...warningLines(row.warnings).map((text) => ({ kind: "diagnostic" as const, indent, text })),
    ...(meta === undefined ? [] : [{ kind: "muted", indent, text: meta } as const]),
  ];
  return { lines, compact: settled && pending === 0 && row.work?.kind !== "open" && lines.length === 1 };
}

function akumaMeta(row: AkumaKanshiRow, owner: string | undefined, parent: string | undefined): string | undefined {
  const [alias, ...others] = row.aliases ?? [];
  const surveillance = surveillanceSummary(row.surveillants, owner, "watching");
  const meta = [
    ...(alias === undefined ? [] : [row.id]),
    ...others.filter((name) => name !== alias),
    ...(row.contract === undefined ? [] : [row.contract]),
    ...(surveillance === undefined ? [] : [surveillance]),
    ...(parent === undefined ? [] : [`by ${parent}`]),
  ];
  return meta.length === 0 ? undefined : meta.map(safeText).join(" \u00b7 ");
}

function standaloneAkumaRowLines(
  row: AkumaKanshiRow,
  observedAt: string,
  { caller, owner }: Pick<TextRenderContext, "owner"> & { caller?: string },
): readonly string[] {
  const facts = [
    row.life,
    ...lifeAges(row, observedAt),
    ...(row.pending === undefined ? [] : [`${row.pending} pending`]),
  ];
  const meta = akumaMeta(row, owner, row.parentAkumaId === caller ? undefined : row.parentAkumaId);
  return [
    `${boardRowPrefix(akumaMark(row.life))}${safeText(row.aliases?.[0] ?? row.id)}  ${facts.map(safeText).join(" \u00b7 ")}`,
    ...(meta === undefined ? [] : [`${BOARD_ROW_INDENT}${meta}`]),
    ...warningLines(row.warnings).map((line) => `${BOARD_ROW_INDENT}${line}`),
  ];
}

export function renderAkumaBoard(
  section: AkumaList,
  observedAt: string,
  context: TextRenderContext & Readonly<{ caller?: string }>,
): readonly string[] {
  return plainCatalogue(
    "AKUMA",
    "akuma",
    section.rows ?? [],
    (row) => standaloneAkumaRowLines(row, observedAt, context),
    { diagnostics: warningLines(section.warnings), more: section.more },
  );
}
