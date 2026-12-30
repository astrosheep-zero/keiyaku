import type { ContractHistory } from "../../index.js";
import { unifiedLineDiff } from "../../history.js";
import type { AmendHistoryChanges, ContractDispatchRow, ContractHistoryEvent } from "../../library/contract-types.js";
import { clipPreviewToColumns } from "../../text-preview.js";
import { gateDisplayName, lifecycleWord, requirementText, shortGitId } from "./contract-observation.js";
import { exactIndentedLines, omissionText, safeText } from "./terminal.js";

const DOCUMENT_DIGEST = /^document:sha256:([0-9a-f]{64})$/u;
const INLINE_PREVIEW_COLUMNS = 110;
const MAX_GROUPED_DISPATCH_LABELS = 5;

function shortHistoryDigest(value: string): string {
  const doc = DOCUMENT_DIGEST.exec(value);
  if (doc !== null) return `document:sha256:${doc[1]!.slice(0, 7)}`;
  return shortGitId(value);
}

function compactGateName(gate: string): string {
  if (gate === "reviewed") return "review";
  if (gate === "verified") return "verify";
  return gate;
}

function listFact(label: string, values: readonly string[] | undefined): readonly string[] {
  return values === undefined ? [] : [`  ${label}  ${values.length === 0 ? "none" : values.map(safeText).join(" · ")}`];
}

function historicalPayload(label: string, payload: string): readonly string[] {
  return [`  ${label}`, ...exactIndentedLines(payload, "  ")];
}

function inlineSummary(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  const first = text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (first === undefined) return undefined;
  return safeText(clipPreviewToColumns(first, INLINE_PREVIEW_COLUMNS));
}

type ParsedSubject = Readonly<{
  entries?: readonly (readonly [string, string])[];
  compactRef?: string;
  formatted: string;
}>;

/** Lay out a recorded dependency-key set as its labeled facts; unknown representations stay literal. */
function parseSubject(subject: string): ParsedSubject {
  let parsed: unknown;
  try {
    parsed = JSON.parse(subject) as unknown;
  } catch {
    return { formatted: safeText(subject) };
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return { formatted: safeText(subject) };
  const parts: string[] = [];
  const entries: (readonly [string, string])[] = [];
  for (const key of parsed) {
    if (!Array.isArray(key) || key.length !== 2) return { formatted: safeText(subject) };
    const [kind, identity] = key;
    if (typeof kind !== "string" || typeof identity !== "string") return { formatted: safeText(subject) };
    const value = safeText(identity);
    entries.push([kind, value]);
    if (kind === "snapshot") parts.push(`snapshot ${shortHistoryDigest(value)}`);
    else if (kind === "target") parts.push(`target revision ${value}`);
    else if (kind === "change" || kind === "document" || kind === "segment")
      parts.push(`${kind} ${shortHistoryDigest(value)}`);
    else return { formatted: safeText(subject) };
  }
  const preferred = entries.find(([kind]) => kind === "snapshot") ?? entries.find(([kind]) => kind === "change");
  return {
    entries,
    ...(preferred === undefined ? {} : { compactRef: shortHistoryDigest(preferred[1]) }),
    formatted: parts.join(" · "),
  };
}

function targetName(target: Extract<ContractHistoryEvent, { kind: "amend" }>["target"]): string {
  if (target === undefined || target === null) return "targetless";
  return typeof target === "string" ? target.replace(/^refs\/heads\//u, "") : target.contractId;
}

function localDay(at: string): string {
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return at.slice(0, 10);
  const year = String(date.getFullYear()).padStart(4, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function localClock(at: string): string {
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return "??:??";
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function localTimestamp(at: string): string {
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return at;
  const seconds = String(date.getSeconds()).padStart(2, "0");
  return `${localDay(at)} ${localClock(at)}:${seconds}`;
}

function signedDeltaPart(
  label: string,
  added: readonly string[] | undefined,
  removed: readonly string[] | undefined,
  format: (value: string) => string,
): string | undefined {
  const items = [
    ...(added ?? []).map((value) => `+${format(value)}`),
    ...(removed ?? []).map((value) => `-${format(value)}`),
  ];
  return items.length === 0 ? undefined : `${label} ${items.join(", ")}`;
}

function amendSummaryParts(
  changes: AmendHistoryChanges | undefined,
  target: Extract<ContractHistoryEvent, { kind: "amend" }>["target"],
): readonly string[] {
  const parts: string[] = [];
  if (changes?.sections !== undefined && changes.sections.length > 0) {
    const stat =
      changes.insertions !== undefined && changes.deletions !== undefined
        ? ` (+${changes.insertions} -${changes.deletions})`
        : "";
    parts.push(`${changes.sections.map(safeText).join(", ")}${stat}`);
  }
  if (changes?.targetChanged === true || (changes === undefined && target !== undefined)) {
    parts.push(target === null ? "targetless" : `target ${targetName(target)}`);
  }
  const gates = signedDeltaPart("gates", changes?.gatesAdded, changes?.gatesRemoved, compactGateName);
  if (gates !== undefined) parts.push(gates);
  const after = signedDeltaPart("after", changes?.afterAdded, changes?.afterRemoved, (id) => id.replace(/^kei\//u, ""));
  if (after !== undefined) parts.push(after);
  return parts;
}

function attestationLine(event: Extract<ContractHistoryEvent, { kind: "attestation" }>): string {
  const mark = event.verdict === "satisfied" ? "✓" : "×";
  const gate = compactGateName(event.gate);
  const qualifier =
    event.gate === "verified"
      ? event.position !== undefined
        ? event.requirementCount !== undefined && event.requirementCount <= 1
          ? ""
          : ` #${event.position}`
        : ` ${requirementText(event.requirement)}`
      : event.requirement !== `gate:${event.gate}`
        ? ` ${requirementText(event.requirement)}`
        : "";
  const preview = inlineSummary(event.summary);
  if (preview !== undefined) return `${mark} ${gate}${qualifier} — ${preview}`;
  const subject = parseSubject(event.subject);
  if (subject.compactRef !== undefined) return `${mark} ${gate}${qualifier} (${subject.compactRef})`;
  return `${mark} ${gate}${qualifier} · subject ${subject.formatted}`;
}

function eventLine(event: Exclude<ContractHistoryEvent, { kind: "dispatch" }>): string {
  switch (event.kind) {
    case "bind": {
      const gates = event.gates?.map(compactGateName) ?? [];
      const gateFact = gates.length === 0 ? "" : ` · gates ${gates.join(", ")}`;
      return `bound to ${targetName(event.target)} @ ${shortGitId(event.start)}${gateFact}`;
    }
    case "amend": {
      const parts = amendSummaryParts(event.changes, event.target);
      return parts.length === 0 ? "amended" : `amended ${parts.join(" · ")}`;
    }
    case "deliver": {
      const preview = inlineSummary(event.note);
      return `delivered ${shortGitId(event.candidate)}${preview === undefined ? "" : ` — ${preview}`}`;
    }
    case "reintegrated":
      return `integrated ${shortGitId(event.predecessor)}..${shortGitId(event.integration)}`;
    case "attestation":
      return attestationLine(event);
    case "claimed":
      return lifecycleWord("claimed");
    case "arc":
      return `arc #${event.chapter}  ${safeText(event.title)}`;
    case "abandoned": {
      const preview = inlineSummary(event.note);
      return `abandoned${preview === undefined ? "" : ` — ${preview}`}`;
    }
  }
}

function dispatchGroupLine(batch: readonly ContractDispatchRow[]): string {
  if (batch.length === 1) {
    const only = batch[0]!;
    const primary = only.aliases?.[0];
    return primary === undefined
      ? `dispatched ${safeText(only.akumaId)}`
      : `dispatched ${safeText(primary)} (${safeText(only.akumaId)})`;
  }
  const labels = batch.map((item) => safeText(item.aliases?.[0] ?? item.akumaId));
  if (labels.length <= MAX_GROUPED_DISPATCH_LABELS) return `dispatched ${labels.join(", ")}`;
  const shown = labels.slice(0, MAX_GROUPED_DISPATCH_LABELS).join(", ");
  return `dispatched ${shown} (+${labels.length - MAX_GROUPED_DISPATCH_LABELS} more)`;
}

function semanticBody(
  event: Exclude<ContractHistoryEvent, { kind: "dispatch" }>,
  showAmendDiff: boolean,
): readonly string[] {
  switch (event.kind) {
    case "bind":
      return [
        `  start commit  ${shortGitId(event.start)}`,
        `  target  ${targetName(event.target)}`,
        ...listFact("gates", event.gates),
        ...Object.entries(event.requirements).flatMap(([gate, ids]) =>
          listFact(`${gateDisplayName(gate)} requirements`, ids),
        ),
        ...listFact("after", event.after),
      ];
    case "amend": {
      if (showAmendDiff) {
        const parts = amendSummaryParts(event.changes, event.target);
        return parts.length === 0 ? [] : [`  changed  ${parts.join(" · ")}`];
      }
      return [
        ...(event.target === undefined ? [] : [`  target  ${targetName(event.target)}`]),
        ...listFact("gates", event.gates),
        ...Object.entries(event.requirements).flatMap(([gate, ids]) =>
          listFact(`${gateDisplayName(gate)} requirements`, ids),
        ),
        ...listFact("after", event.after),
      ];
    }
    case "deliver": {
      const lines = [
        `  candidate  ${shortGitId(event.candidate)}`,
        `  predecessor commit  ${shortGitId(event.predecessor)}`,
        `  integration result  ${shortGitId(event.integration)}`,
        `  content identity  ${shortHistoryDigest(event.contentId)}`,
      ];
      if (event.note !== undefined) lines.push(...historicalPayload("note", event.note));
      return lines;
    }
    case "reintegrated":
      return [
        `  predecessor commit  ${shortGitId(event.predecessor)}`,
        `  integration result  ${shortGitId(event.integration)}`,
      ];
    case "attestation": {
      const lines = [
        `  gate  ${event.gate}`,
        `  requirement  ${requirementText(event.requirement)}`,
        `  verdict  ${event.verdict}`,
        `  subject  ${parseSubject(event.subject).formatted}`,
      ];
      if (event.summary !== undefined) lines.push(...historicalPayload("summary", event.summary));
      return lines;
    }
    case "claimed":
      return [`  delivery  #${event.deliveryId}`];
    case "arc":
      return [
        `  sequence  ${event.chapter}`,
        `  title  ${safeText(event.title)}`,
        ...(event.body === undefined ? [] : historicalPayload("body", event.body)),
      ];
    case "abandoned": {
      const lines: string[] = [];
      if (event.note !== undefined) lines.push(...historicalPayload("note", event.note));
      return lines;
    }
  }
}

export type ContractHistoryRenderOptions = Readonly<{ full?: boolean }>;

/** One complete retained record (showing a unified diff for amends unless `--full` is requested). */
function exactEventLines(
  history: Extract<ContractHistory, { kind: "contract-exact" }>,
  options: ContractHistoryRenderOptions,
): readonly string[] {
  const { event, previousDocument } = history;
  const showAmendDiff = event.kind === "amend" && previousDocument !== undefined && options.full !== true;
  const diff = showAmendDiff ? unifiedLineDiff(previousDocument, event.document) : [];
  return [
    `${localTimestamp(event.at)}  #${event.id}  ${event.kind}`,
    ...semanticBody(event, showAmendDiff),
    ...(showAmendDiff
      ? diff.length === 0
        ? []
        : ["  diff", ...exactIndentedLines(diff.join("\n"), "  ")]
      : event.kind === "bind" || event.kind === "amend"
        ? [
            ...(event.document === undefined ? [] : historicalPayload("document", event.document)),
            ...(event.targetIncarnation === undefined
              ? []
              : [
                  `  target incarnation  ${safeText(event.targetIncarnation.id)} · ${safeText(event.targetIncarnation.identity)}`,
                ]),
          ]
        : []),
    ...(event.kind !== "deliver" || event.requireBranchesToBeUpToDate === undefined
      ? []
      : [`  require branches up to date  ${event.requireBranchesToBeUpToDate}`]),
  ];
}

export function renderContractHistory(
  history: Extract<ContractHistory, { kind: "contract" | "contract-exact" }>,
  options: ContractHistoryRenderOptions = {},
): string {
  const header = `history  ${history.contractId}`;
  if (history.kind === "contract-exact") return [header, "", ...exactEventLines(history, options)].join("\n");
  const lines = [header, ""];
  if (history.omitted !== undefined) lines.push(omissionText(history.omitted), "");

  const idWidth = history.events.reduce(
    (max, event) => (event.kind === "dispatch" ? max : Math.max(max, event.id.length + 1)),
    2,
  );
  const blankId = " ".repeat(idWidth);

  let day: string | undefined;
  let index = 0;
  while (index < history.events.length) {
    const event = history.events[index]!;
    const nextDay = localDay(event.at);
    if (nextDay !== day) {
      if (day !== undefined) lines.push("");
      lines.push(nextDay);
      day = nextDay;
    }
    if (event.kind === "dispatch") {
      const minute = localClock(event.at);
      const batch: ContractDispatchRow[] = [event];
      while (index + 1 < history.events.length) {
        const next = history.events[index + 1]!;
        if (next.kind !== "dispatch" || localDay(next.at) !== nextDay || localClock(next.at) !== minute) break;
        batch.push(next);
        index += 1;
      }
      lines.push(`  ${minute}  ${blankId}  ${dispatchGroupLine(batch)}`);
    } else {
      const label = `#${event.id}`.padEnd(idWidth);
      lines.push(`  ${localClock(event.at)}  ${label}  ${eventLine(event)}`);
    }
    index += 1;
  }

  if (history.dispatches !== undefined) {
    const { kind, category, diagnostic } = history.dispatches;
    const omitted = kind === "partial" ? ` · ${history.dispatches.count} skipped` : "";
    lines.push("", `! Dispatch history ${kind}${omitted} · ${category} · ${safeText(diagnostic)}`);
  }
  return lines.join("\n");
}
