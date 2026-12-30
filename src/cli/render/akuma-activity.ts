import type { AkumaStatus } from "../../akuma/akuma.js";
import type { KillAdmission } from "../../akuma/akuma-errors.js";
import type { SettledTurn, TimelineItem } from "../../akuma/projection.js";
import { approvalLines, exactActivityText } from "../../akuma/timeline-text.js";
import type { AkumaTellResult, AkumaWaitItem } from "../../akuma/selection-observation.js";
import type { AkumaObservation } from "../../index.js";
import { surveillanceSummary } from "../../library/model-tools.js";
import type { AkumaHistoryResult } from "../../library/selection.js";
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

export function turnClocks(timing: AkumaObservation["turnTiming"], now: string): string[] {
  const elapsed = workerAge(timing?.startedAt, now);
  const activity = workerAge(timing?.lastActivityAt ?? undefined, now);
  return [
    ...(elapsed === undefined ? [] : [elapsed === "now" ? "just started" : `${elapsed} elapsed`]),
    ...(timing?.lastActivityAt === null
      ? ["no activity yet"]
      : activity === undefined
        ? []
        : [`last activity ${ago(activity)}`]),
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

function timelineRowLines(item: TimelineItem): readonly string[] {
  const address = item.address ?? `#${item.id}`;
  const clock = item.at === undefined ? "" : `${localClock(item.at)}  `;
  const [first, ...rest] = item.text.split("\n");
  return [
    `  ${clock}${address}${first ? `  ${first}` : ""}`,
    ...rest.map((line) => (line === "" ? "" : `    ${line}`)),
  ];
}

function statusTimeline(view: AkumaObservation, recent: readonly TimelineItem[]): readonly string[] {
  const { awaiting, activity, activityId, latestReport } = view;
  const showAction = awaiting === undefined && activity !== undefined && recent.length === 0;
  const timeline: string[] = [];
  if (latestReport !== undefined && !recent.some(({ id }) => `report/${id}` === latestReport.id)) {
    timeline.push(`  ${localClock(latestReport.at)}  ${latestReport.id}  ${safeText(latestReport.text)}`);
    if (showAction || recent.length) timeline.push("  …");
  }
  if (showAction) timeline.push(`  ${activityId === undefined ? "" : `#${activityId}  `}${safeText(activity)}`);
  timeline.push(...recent.flatMap(timelineRowLines));
  return timeline;
}

function statusFooter(view: AkumaObservation, recent: readonly TimelineItem[]): readonly string[] {
  const { pending, outcome, warnings } = view;
  const footer: string[] = [];
  if (pending !== undefined) footer.push(`pending input ${pending.map(({ id }) => id).join(" ")}`);
  if (
    outcome !== undefined &&
    (view.life === "running" || outcome.state === "failed") &&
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
  const facts = running ? turnClocks(view.turnTiming, now) : age === undefined ? [] : [`last activity ${ago(age)}`];
  const surveillance = surveillanceSummary(view.surveillants, context.owner);
  if (surveillance !== undefined) facts.push(surveillance);
  const lines = [
    ...akumaFactLines(
      identity(view.id, options.alias),
      view.contract === undefined ? [] : [view.contract],
      context.columns,
    ),
    ...akumaFactLines(
      `${conclusion.mark} ${conclusion.verb}${coordinate === undefined ? "" : ` ${coordinate}`}`,
      facts,
      context.columns,
    ),
    safeText(view.cwd),
  ];
  if (awaiting !== undefined)
    lines.push(`! approval #${awaiting.id}`, ...subordinateLines(approvalLines(awaiting.requests, awaiting.clipped)));

  const recent = (view.recent ?? []).filter(({ id, text }) => text !== "" && id !== awaiting?.id);
  const timeline = statusTimeline(view, recent);
  const footer = statusFooter(view, recent);
  if (timeline.length) lines.push("", ...timeline);
  if (timeline.length && footer.length) {
    while (lines.at(-1) === "") lines.pop();
    lines.push("");
  }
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
    : events.flatMap(timelineRowLines);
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

function historyDayLines(events: readonly TimelineItem[]): readonly string[] {
  const lines: string[] = [];
  let day: string | undefined;
  for (const item of events) {
    const nextDay = item.at === undefined ? undefined : localDay(item.at);
    if (nextDay !== undefined && nextDay !== day) {
      if (day !== undefined) lines.push("");
      lines.push(nextDay);
      day = nextDay;
    }
    lines.push(...timelineRowLines(item));
  }
  return lines;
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
    ...(result.omitted === undefined ? [] : [`  ${omissionText(result.omitted)}`]),
    ...(result.retentionLost === true ? ["  earlier history lost to retention"] : []),
  ];
  const lines = [identity(result.akumaId, presentation.alias)];
  if (presentation.since === undefined && omitted.length) lines.push("", ...omitted);
  if (result.events.length) lines.push("", ...historyDayLines(result.events));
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
