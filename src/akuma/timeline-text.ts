import { extractCommandHeadline } from "@astrosheep/paseo-ui/shell-command";
import { unifiedLineDiff } from "../history.js";
import { opaqueCoordinate, previewLines, safeText } from "../text-preview.js";
import type { ActivityRow, ExactActivityRow, PermissionRow, TimelineItem, ToolRow } from "./projection.js";

type CompactRow = Exclude<ActivityRow, { kind: "turn" }>;
type ToolInput = Exclude<Extract<ToolRow["call"], { kind: "other" }>["input"], undefined>;

/** Filter in durable order, before applying any page cursor or tail limit. */
export function collapseCompactTimeline(rows: readonly ActivityRow[]): readonly CompactRow[] {
  const completed = new Set<string>();
  const key = (row: ToolRow) => `${row.turnSequence}:${row.toolId}`;
  for (const row of rows) {
    if (row.kind === "tool" && row.phase === "completed") completed.add(key(row));
  }
  return rows.filter(
    (row): row is CompactRow =>
      row.kind !== "turn" && !(row.kind === "tool" && row.phase === "started" && completed.has(key(row))),
  );
}

export function oneLine(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

const PROSE_PREVIEW_LINES = 4;
const PROSE_PREVIEW_GRAPHEMES = 360;

export function prosePreview(text: string, truncated = false): string {
  return previewLines(text, "", PROSE_PREVIEW_LINES, truncated, PROSE_PREVIEW_GRAPHEMES).join("\n");
}

const ACTION_PREVIEW_LIMIT = 300;
export const COMPACT_ACTION_PREVIEW_LIMIT = 120;

export function clipActionText(
  text: string,
  partial = false,
  limit = ACTION_PREVIEW_LIMIT,
): Readonly<{ text: string; clipped?: true }> {
  const points: string[] = [];
  for (const point of text) {
    if (points.length === limit) {
      partial = true;
      break;
    }
    points.push(point);
  }
  if (!partial) return { text };
  const prefix = points
    .slice(0, limit - 1)
    .join("")
    .replace(/…$/u, "");
  return { text: `${prefix}…`, clipped: true };
}

const TEXT_KEYS = new Set(["code", "prompt", "body", "text", "command", "query"]);

function compactValue(value: ToolInput): string {
  if (Array.isArray(value)) return `[${value.map(compactValue).join(",")}]`;
  return typeof value === "string" && value.trim() ? value : JSON.stringify(value);
}

function extractToolInputPreview(input: ToolInput, mode: ToolSummaryMode): string {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return JSON.stringify(input);
  const entries = Object.entries(input).filter(([key]) => key !== "__meantime__");
  const first = entries[0];
  if (first === undefined) return "{}";
  const [key, value] = first;
  if (entries.length === 1 && TEXT_KEYS.has(key) && typeof value === "string" && value.trim())
    return safeText(oneLine(value));
  if (mode !== "compact") return JSON.stringify(Object.fromEntries(entries));
  const primary = ([key, value]: [string, ToolInput]) => Number(TEXT_KEYS.has(key) && typeof value === "string");
  return entries
    .sort((a, b) => primary(b) - primary(a))
    .map(([k, v]) => `${k}=${compactValue(v)}`)
    .join(" ");
}

function readRange({ offset, limit }: Extract<ToolRow["call"], { kind: "read" }>): string {
  if (offset !== undefined) return limit === undefined ? ` · from L${offset}` : ` · L${offset}-${offset + limit - 1}`;
  return limit === undefined ? "" : ` · ${limit} ${limit === 1 ? "line" : "lines"}`;
}

function fileChange(
  call: Extract<ToolRow["call"], { kind: "fileChange" }>,
  exact: boolean,
  phase: ToolRow["phase"],
): string {
  const { changes } = call;
  const first = changes[0];
  if (first === undefined) return "edit files";
  const multiple = changes.length > 1;
  const verb = first.op === "add" ? "write" : first.op === "delete" ? "delete" : "edit";
  const path = exact ? first.path : safeText(first.path);
  const summary = multiple ? `edit ${changes.length} files · ${path} ...` : `${verb} ${path}`;
  let added = 0;
  let removed = 0;
  for (const { diffstat } of changes) {
    if (diffstat === undefined) return exact && phase === "completed" ? `${summary} — ~` : summary;
    added += diffstat.added;
    removed += diffstat.removed;
  }
  return `${summary}${exact ? " — " : " · "}+${added} -${removed}`;
}

function searchText(call: Extract<ToolRow["call"], { kind: "search" }>, preview?: (text: string) => string): string {
  const { scope, query, path, glob } = call;
  const label = scope === "files" ? "find" : scope === "web" ? "web" : "search";
  if (preview === undefined) return `${label} ${[query, path, glob].filter((term) => term !== undefined).join(" · ")}`;
  const terms = preview([query, glob].filter(Boolean).join(" · "));
  return `${label} ${path === undefined ? terms : `${terms} · ${safeText(path)}`}`;
}

const COMPACT_TOOL_PREVIEW_GRAPHEMES = 80;
type ToolSummaryMode = "compact" | "action";

export function toolSummary(row: ToolRow, mode: ToolSummaryMode = "action"): string {
  const { call } = row;
  const compact = mode === "compact";
  const preview = (text: string, partial = row.truncated) =>
    compact ? previewLines(text, "", 1, partial, COMPACT_TOOL_PREVIEW_GRAPHEMES)[0]! : text;
  switch (call.kind) {
    case "run": {
      const headline = safeText(extractCommandHeadline(call.command));
      return compact ? `$ ${preview(headline)}` : `run $ ${headline}`;
    }
    case "read":
      return `read ${safeText(call.path)}${readRange(call)}`;
    case "fileChange":
      return fileChange(call, false, row.phase);
    case "search":
      return searchText(call, preview);
    case "fetch":
      return `fetch ${preview(safeText(call.url))}`;
    case "other": {
      const { input } = call;
      const name = safeText(row.name);
      const arg = preview(input === undefined ? "" : extractToolInputPreview(input, mode));
      return arg ? `${name} ${arg}` : name;
    }
  }
}

function compactTool(row: ToolRow): Pick<TimelineItem, "kind" | "text"> {
  const body = toolSummary(row, "compact");
  if (row.phase === "started") return { kind: "running", text: body };
  if (row.result?.status !== "error") return { kind: "tool", text: body };
  const { exitCode, message } = row.result;
  const failure = exitCode ? `exit ${exitCode}` : "error";
  const text = [`${body} — ${failure}`, ...(message ? previewLines(message, "", 3) : [])].join("\n");
  return { kind: "failed", text };
}

function approvalRequests(requests: PermissionRow["requests"], escape = (value: string) => value): string[] {
  const lines = requests.map(({ action, tool, resources }) =>
    [action, ...(tool === undefined ? [] : [tool]), ...resources].map(escape).join(" · "),
  );
  if (lines.length === 0) lines.push("Approval wait cleared");
  else lines[0] = `Awaiting approval: ${lines[0]}`;
  return lines;
}

export function permissionText(row: PermissionRow): string {
  return approvalRequests(row.requests).join("; ");
}

export function approvalLines(requests: PermissionRow["requests"], clipped?: true): readonly string[] {
  const lines = approvalRequests(requests, safeText);
  return clipped ? [...lines, "…"] : lines;
}

export function compactTimelineItem(row: CompactRow): TimelineItem {
  const item = { id: row.sequence, at: row.at };
  switch (row.kind) {
    case "tool":
      return { ...item, ...compactTool(row) };
    case "permission": {
      const text = previewLines(approvalRequests(row.requests, safeText).join("\n"), "", 3, row.truncated).join("\n");
      return { ...item, kind: "pending", text };
    }
    case "outcome": {
      const address = `turn/${row.turnSequence}`;
      const { outcome } = row;
      if (outcome.kind === "canceled") return { ...item, address, kind: "canceled", text: "canceled" };
      const answered = outcome.kind === "answered";
      const text = answered ? prosePreview(outcome.answer) : previewLines(outcome.diagnostic, "").join("\n");
      return { ...item, address, kind: answered ? "done" : "failed", text };
    }
    case "surveillance":
      return { ...item, kind: row.kind, text: exactActivityText(row) };
    case "report":
      return {
        ...item,
        kind: row.kind,
        address: `report/${row.sequence}`,
        text: prosePreview(row.text),
      };
    case "said":
    case "thought":
      return { ...item, kind: row.kind, text: prosePreview(row.text, row.truncated) };
    case "tell": {
      const kind = row.state === "pending" ? "pending" : "input";
      return { ...item, kind, text: previewLines(row.text, "", 1)[0]! };
    }
    case "note":
      return { ...item, kind: row.kind, text: previewLines(row.text, "", 1, row.truncated)[0]! };
  }
}

function exactChanges({ changes }: Extract<ToolRow["call"], { kind: "fileChange" }>): string[] {
  const payloads = changes.flatMap(({ path, patch, oldText, newText, content }) => {
    const payload =
      patch ??
      (oldText !== undefined || newText !== undefined
        ? unifiedLineDiff(oldText ?? "", newText ?? "").join("\n")
        : content);
    return payload === undefined ? [] : [{ path, payload }];
  });
  return payloads.map(({ path, payload }) => (changes.length > 1 ? `${path}\n${payload}` : payload));
}

function exactOther(name: string, input: ToolInput | undefined): [string, ...string[]] {
  if (input === undefined) return [name];
  if (input !== null && typeof input === "object" && !Array.isArray(input)) {
    const [entry, second] = Object.entries(input);
    if (entry !== undefined && second === undefined) {
      const [key, value] = entry;
      if (TEXT_KEYS.has(key) && typeof value === "string" && value.includes("\n")) return [name, value];
    }
  }
  return [`${name} ${JSON.stringify(input)}`];
}

function exactToolCall(row: ToolRow): [string, ...string[]] {
  const { call } = row;
  switch (call.kind) {
    case "run":
      return call.command.includes("\n") ? ["run $", call.command] : [`run $ ${call.command}`];
    case "read":
      return [`read ${call.path}${readRange(call)}`];
    case "fileChange":
      return [fileChange(call, true, row.phase), ...exactChanges(call)];
    case "search":
      return [searchText(call)];
    case "fetch":
      return [`fetch ${call.url}`, ...(call.prompt === undefined ? [] : [call.prompt])];
    case "other":
      return exactOther(row.name, call.input);
  }
}

function exactToolText(row: ToolRow): string {
  const [call, ...details] = exactToolCall(row);
  const { status, exitCode, message, output } = row.result ?? {};
  const disposition = exitCode === undefined ? status : exitCode === 0 ? "ok" : `exit ${exitCode}`;
  const suffix = disposition === undefined || disposition === "ok" ? "" : ` — ${disposition}`;
  const head = `${status === "error" ? "error: " : ""}${call}${suffix}`;
  if (message && message !== output) details.push(message);
  const text = [head, ...details].join("\n");
  return output ? `${text}\n\n${output}` : text;
}

export function exactActivityText(row: ExactActivityRow): string {
  switch (row.kind) {
    case "tool":
      return exactToolText(row);
    case "permission":
      return `permission: ${permissionText(row)}`;
    case "surveillance":
      return `${row.off ? "unsurveilled" : "surveilled"} ${opaqueCoordinate(row.owner)}`;
    default:
      return `${row.kind === "tell" && row.state === "pending" ? "pending-tell" : row.kind}: ${row.text}`;
  }
}
