import type { AkumaStatus } from "../../akuma/akuma.js";
import type { KillAdmission } from "../../akuma/akuma-errors.js";
import type { SettledTurn, TimelineItem } from "../../akuma/projection.js";
import { approvalLines, exactActivityText } from "../../akuma/timeline-text.js";
import type { AkumaTellResult, AkumaWaitItem } from "../../akuma/selection-observation.js";
import type { AkumaObservation } from "../../index.js";
import { surveillanceSummary } from "../../library/model-tools.js";
import type { AkumaHistoryResult } from "../../library/selection.js";
import { fitsColumns, wrapProse } from "../../text-preview.js";
import {
  ageText,
  exactIndentedLines,
  localClock,
  localDay,
  omissionText,
  safeText,
  type TextRenderContext,
} from "./terminal.js";

function identity(id: string, alias?: string): string {
  return `${safeText(id)}${alias === undefined ? "" : ` (${safeText(alias)})`}`;
}

type DisplayAssociation =
  | Readonly<{ kind: "none" }>
  | Readonly<{ kind: "associated"; contractId: string }>
  | Readonly<{ kind: "failed"; diagnostic: string }>;

/** The one human-fact separator of this family. */
const FACT_SEPARATOR = " · ";

/** A supporting fact of an action receipt or an observation panel is one indent deep. */
const SUBORDINATE_INDENT = "  ";

/** Indent already-decided supporting lines one level, for every caller of this family. */
function subordinateLines(lines: readonly string[]): readonly string[] {
  return lines.map((line) => line.replace(/^/gmu, SUBORDINATE_INDENT));
}

export function panelHead(
  id: string,
  alias: string | undefined,
  contract: DisplayAssociation | string | undefined,
  context: readonly string[] = [],
): readonly string[] {
  const contractId =
    typeof contract === "string" ? contract : contract?.kind === "associated" ? contract.contractId : undefined;
  const line = `${identity(id, alias)}${contractId === undefined ? "" : `${FACT_SEPARATOR}${contractId}`}`;
  return [line, ...subordinateLines(context)];
}

/**
 * One action receipt: the verdict and the complete subject on the first line, every supporting fact
 * indented beneath it. Identity and evidence are never merged into one punctuation run.
 */
export function actionReceipt(
  input: Readonly<{
    mark: "✓" | "⧗" | "!" | "○";
    verb: string;
    id: string;
    alias?: string;
    evidence?: readonly string[];
  }>,
): readonly string[] {
  return [`${input.mark} ${input.verb} ${identity(input.id, input.alias)}`, ...subordinateLines(input.evidence ?? [])];
}

function lifeConclusion(life: AkumaStatus["life"], pending: boolean): Readonly<{ mark: string; verb: string }> {
  if (life === "running") return { mark: "●", verb: "running" };
  if (life === "asleep") return pending ? { mark: "⧗", verb: "pending tell" } : { mark: "✓", verb: "completed" };
  if (life === "killed") return { mark: "×", verb: "killed" };
  if (life === "hung") return { mark: "?", verb: "hung" };
  return { mark: "!", verb: life };
}

/** Keep fact boundaries and copyable coordinates intact in narrow observations. */
function akumaFactLines(head: string, facts: readonly string[], columns: number): string[] {
  const lines: string[] = [];
  let line = head;
  for (const fact of facts) {
    const joined = `${line}${FACT_SEPARATOR}${fact}`;
    if (joined.length <= columns) line = joined;
    else {
      lines.push(line);
      line = `${SUBORDINATE_INDENT}${fact}`;
    }
  }
  return [...lines, line];
}

function workerAge(at: string | undefined, now: string): string | undefined {
  if (at === undefined || !Number.isFinite(Date.parse(at))) return undefined;
  const age = ageText(at, now);
  return age === "0s" ? "now" : age;
}

function ago(age: string): string {
  return age === "now" ? age : `${age} ago`;
}

export function turnClocks(
  timing: AkumaObservation["turnTiming"],
  now: string,
  activityLabel: "last activity" | "active" = "last activity",
): string[] {
  const elapsed = workerAge(timing?.startedAt, now);
  const activity = workerAge(timing?.lastActivityAt ?? undefined, now);
  return [
    ...(elapsed === undefined ? [] : [elapsed === "now" ? "just started" : `${elapsed} elapsed`]),
    ...(timing?.lastActivityAt === null
      ? ["no activity yet"]
      : activity === undefined
        ? []
        : [`${activityLabel} ${ago(activity)}`]),
  ];
}

function turnScanLines(
  input: Readonly<{
    mark: string;
    name: string;
    turn: string;
    timing: AkumaObservation["turnTiming"];
    aliasWidth: number;
    observedAt: string;
    columns: number;
    suffix?: string;
  }>,
): string[] {
  const { mark, name, turn, timing, aliasWidth, observedAt, columns, suffix } = input;
  const width = Math.max(name.length, Math.min(aliasWidth, columns - mark.length - turn.length - 3));
  const head = `${mark} ${safeText(name).padEnd(width)}  ${turn}`;
  return akumaFactLines(head, [...turnClocks(timing, observedAt), ...(suffix === undefined ? [] : [suffix])], columns);
}

type RenderEntry = TimelineItem | { kind: "gap"; count?: number };
const PROSE_WRAP_COLUMNS = 76;
const RAIL = "       ";
const glyphs: Record<TimelineItem["kind"], string> = {
  report: "◆",
  said: "●",
  thought: "○",
  canceled: "○",
  tool: "·",
  note: "·",
  surveillance: "·",
  running: "?",
  failed: "!",
  done: "✓",
  input: "▸",
  pending: "⧗",
};

function timelineLines(item: TimelineItem, clock: string, indent: string): string[] {
  const { kind, text } = item;
  const head = `${indent}${clock}  ${glyphs[kind]} ${item.address ?? `#${item.id}`}`;
  const rail = `${indent}${RAIL}│`;
  if (kind === "report" || (kind === "said" && (text.includes("\n") || !fitsColumns(text, PROSE_WRAP_COLUMNS)))) {
    return [head, ...wrapProse(text, PROSE_WRAP_COLUMNS).map((line) => (line ? `${rail} ${line}` : rail))];
  }
  const [first, ...rest] = text.split("\n");
  const label = kind === "thought" ? "  think" : kind === "note" ? "  note" : "";
  return [`${head}${label}${first ? `  ${first}` : ""}`, ...rest.map((line) => (line ? `${rail}      ${line}` : rail))];
}

function renderTimeline(entries: readonly RenderEntry[], indent = "", groupDays = false): readonly string[] {
  const lines: string[] = [];
  let lastDay: string | undefined;
  let lastMinute: string | undefined;
  for (const entry of entries) {
    if (entry.kind === "gap") {
      lines.push(`${indent}${RAIL}${omissionText(entry.count, undefined, "⋮")}`);
      lastMinute = undefined;
      continue;
    }
    const day = entry.at && localDay(entry.at);
    const minute = entry.at && localClock(entry.at);
    if (day !== lastDay) {
      lastMinute = undefined;
      if (groupDays && day) {
        if (lastDay) lines.push("");
        lines.push(day);
      }
      lastDay = day;
    }
    const clock = minute && minute !== lastMinute ? minute : "     ";
    lines.push(...timelineLines(entry, clock, indent));
    lastMinute = minute;
  }
  return lines;
}

function statusTimeline(view: AkumaObservation, recent: readonly TimelineItem[]): readonly string[] {
  const { awaiting, activity, activityId, latestReport, latestSaid, omittedBeforeReport, omittedBeforeSaid, omitted } =
    view;
  const entries: RenderEntry[] = [];
  if (latestReport && !recent.some(({ address }) => address === latestReport.id)) {
    if (omittedBeforeReport) entries.push({ kind: "gap", count: omittedBeforeReport });
    const { id: address, at, text } = latestReport;
    entries.push({ kind: "report", id: Number(address.slice("report/".length)), address, at, text });
  }
  if (latestSaid && !recent.some(({ id }) => id === latestSaid.id)) {
    if (omittedBeforeSaid) entries.push({ kind: "gap", count: omittedBeforeSaid });
    entries.push(latestSaid);
  }
  if (recent.length && omitted) entries.push({ kind: "gap", count: omitted });
  if (!recent.length && !awaiting && activity !== undefined && activityId !== undefined) {
    if (entries.length) entries.push({ kind: "gap" });
    entries.push({ kind: "tool", id: activityId, text: safeText(activity) });
  }
  return renderTimeline([...entries, ...recent]);
}

function statusFooter(view: AkumaObservation, recent: readonly TimelineItem[]): readonly string[] {
  const { pending, outcome, warnings } = view;
  const footer: string[] = [];
  if (pending !== undefined) footer.push(`pending input ${pending.map(({ id }) => id).join(" ")}`);
  if (
    outcome !== undefined &&
    (view.life !== "running" || outcome.state === "failed") &&
    !recent.some(({ address }) => address === outcome.turn)
  ) {
    footer.push(...turnOutcomeLines(outcome, ""));
  }
  return [...footer, ...warningLines(warnings)];
}

export function snapshotText(
  view: AkumaObservation,
  context: TextRenderContext,
  options: Readonly<{ alias?: string }> = {},
): string {
  const { awaiting, pending, outcome, turn, life } = view;
  const now = new Date(context.now ?? Date.now()).toISOString();
  const running = life === "running";
  const conclusion = lifeConclusion(life, pending !== undefined);
  const coordinate = running ? turn : life === "asleep" && pending !== undefined ? undefined : outcome?.turn;
  const age = workerAge(view.lastActivityAt, now);
  const facts = [
    `${conclusion.verb}${coordinate === undefined ? "" : ` ${coordinate}`}`,
    ...(running ? turnClocks(view.turnTiming, now, "active") : age === undefined ? [] : [`active ${ago(age)}`]),
  ];
  const surveillance = surveillanceSummary(view.surveillants, context.owner, "watching");
  if (surveillance !== undefined) facts.push(surveillance);
  const meta = [
    ...(options.alias === undefined ? [] : [view.id]),
    ...(view.contract === undefined ? [] : [view.contract]),
  ];
  const lines = [
    `${conclusion.mark} ${safeText(options.alias ?? view.id)}  ${facts.join(FACT_SEPARATOR)}`,
    ...subordinateLines([...(meta.length === 0 ? [] : [meta.map(safeText).join(FACT_SEPARATOR)]), safeText(view.cwd)]),
  ];
  if (awaiting !== undefined)
    lines.push(`! approval #${awaiting.id}`, ...subordinateLines(approvalLines(awaiting.requests, awaiting.clipped)));

  const recent = (view.recent ?? []).filter(({ id }) => id !== awaiting?.id);
  const timeline = statusTimeline(view, recent);
  const footer = statusFooter(view, recent);
  if (timeline.length) lines.push("", ...timeline);
  if (timeline.length && footer.length) lines.push("");
  return [...lines, ...footer].join("\n");
}

function killResultLabel(
  evidence: KillAdmission["outcome"],
): Readonly<{ mark: "✓" | "!"; verb: string; evidence: readonly string[] }> {
  if (evidence === "killed") return { mark: "✓", verb: "killed", evidence: [] };
  if (evidence === "already-killed") return { mark: "✓", verb: "already killed", evidence: [] };
  if (evidence === "already-stopped") return { mark: "✓", verb: "already stopped", evidence: [] };
  if (evidence === "closed-hung" || evidence === "closed-untidy")
    return { mark: "✓", verb: "closed locally", evidence: [evidence, "provider stop unconfirmed"] };
  if (evidence === "stop-admitted") return { mark: "!", verb: "stop admitted", evidence: [] };
  return { mark: "!", verb: "not killed", evidence: [evidence] };
}

export function killResultText(id: string, evidence: KillAdmission["outcome"], alias?: string): string {
  const label = killResultLabel(evidence);
  return actionReceipt({
    mark: label.mark,
    verb: label.verb,
    id,
    ...(alias === undefined ? {} : { alias }),
    evidence: label.evidence,
  }).join("\n");
}

/** Presentation-only state for one akuma invocation; it never reaches JSON. */
type AkumaPresentation = Readonly<{
  alias?: string;
}>;

export function waitStateMark(state: string): string {
  if (state === "running" || state === "waiting") return "⧗";
  if (state === "failed") return "✗";
  if (state === "canceled" || state === "abandoned") return "⊘";
  if (state === "idle" || state === "changed") return "·";
  if (state === "missing" || state === "unavailable") return "?";
  return "✓";
}

function turnOutcomeLines(outcome: SettledTurn, indent: string, label = ""): string[] {
  return [
    `${indent}${label}${outcome.state} ${outcome.turn}`,
    ...("reason" in outcome ? exactIndentedLines(outcome.reason, `${indent}  `) : []),
  ];
}

function waitEventLines(events: Extract<AkumaWaitItem, { state: "running" }>["events"]) {
  if (events === undefined) return [];
  return "reason" in events
    ? subordinateLines(diagnosticLines("recent activity", events.reason))
    : renderTimeline(events, SUBORDINATE_INDENT);
}

export function akumaWaitMemberText(
  member: AkumaWaitItem,
  alias: string | undefined,
  observedAt: string,
  columns: number,
  aliasWidth = 0,
): string {
  const { state } = member;
  const recent = state === "running" ? member.events : undefined;
  const head =
    state === "running" && member.turn !== undefined && member.turnTiming !== undefined
      ? turnScanLines({
          mark: waitStateMark(state),
          name: alias ?? member.akuma,
          turn: member.turn,
          timing: member.turnTiming,
          observedAt,
          columns,
          aliasWidth: alias === undefined ? 0 : aliasWidth,
          ...(alias === undefined ? {} : { suffix: member.akuma }),
        })
      : [
          `${waitStateMark(state)} ${identity(member.akuma, alias)}  ${state}${"turn" in member && member.turn !== undefined ? ` ${member.turn}` : ""}${"life" in member ? ` · ${member.life}` : ""}`,
        ];
  return [
    ...head,
    ...("pending" in member && member.pending === true ? ["  pending input"] : []),
    ...("answer" in member
      ? exactIndentedLines(member.answer, "  ")
      : "reason" in member && member.reason !== undefined
        ? exactIndentedLines(member.reason, "  ")
        : []),
    ...("last" in member && member.last !== undefined ? turnOutcomeLines(member.last, "  ", "last ") : []),
    ...waitEventLines(recent),
  ].join("\n");
}

export function historyText(
  result: AkumaHistoryResult,
  presentation: AkumaPresentation & Readonly<{ id?: string; since?: number }>,
): string {
  if (result.kind === "akuma-activity") return exactActivityText(result.row);
  if (result.kind === "akuma-exact") {
    const { outcome } = result;
    return outcome.state === "done" ? outcome.answer : outcome.state === "failed" ? outcome.reason : "canceled";
  }
  if (result.kind === "akuma-answer") return result.answer;
  if (result.kind === "akuma-report") return result.text;
  if (result.kind === "akuma-no-answer") return "no answer retained";
  if (result.kind === "akuma-unknown-history") return `${presentation.id} has no matching retained history`;
  const omitted = [
    ...(result.omitted ? renderTimeline([{ kind: "gap", count: result.omitted }]) : []),
    ...(result.retentionLost === true ? [`${RAIL}earlier history lost to retention`] : []),
  ];
  const lines = [identity(result.akumaId, presentation.alias)];
  if (presentation.since === undefined && omitted.length) lines.push("", ...omitted);
  if (result.events.length) lines.push("", ...renderTimeline(result.events, "", true));
  if (presentation.since !== undefined && omitted.length) lines.push("", ...omitted);
  return lines.join("\n");
}

function diagnosticLines(subject: string, cause: string, status = "unavailable", suffix = ""): readonly string[] {
  return [`! ${subject} ${status}${safeText(suffix)}`, ...exactIndentedLines(cause, "  ")];
}

export function warningLines(warnings: readonly string[] | undefined): readonly string[] {
  return (warnings ?? []).flatMap((warning) => exactIndentedLines(`! ${warning}`, ""));
}

export function tellText(result: AkumaTellResult, alias: string | undefined): string {
  const { outcome, turn } = result;
  const observation = result.kind === "told" ? result.observation : undefined;
  const mark =
    result.kind === "failed"
      ? "!"
      : observation === "deadline"
        ? "⧗"
        : outcome === undefined
          ? "✓"
          : waitStateMark(outcome.state);
  const verb = result.kind === "failed" ? "tell failed" : "told";
  return [
    `${mark} ${verb} ${identity(result.akumaId, alias)}${turn === undefined ? "" : `${FACT_SEPARATOR}${turn}`}`,
    ...(result.kind === "failed" && result.undelivered === true ? ["  input undelivered"] : []),
    ...(observation === undefined ? [] : [`  ${observation}`]),
    ...subordinateLines(warningLines(result.warnings)),
    ...(result.kind === "failed" ? subordinateLines(warningLines(result.errors)) : []),
    ...(outcome === undefined
      ? []
      : [`  ${outcome.state}`, ...("answer" in outcome ? exactIndentedLines(outcome.answer, "  ") : [])]),
  ].join("\n");
}
