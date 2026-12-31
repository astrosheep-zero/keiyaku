import { extractCommandHeadline, parseCommandString } from "../shell-command/index.js";
import { opaqueCoordinate, previewLines, safeText } from "../text-preview.js";
import type { ActivityRow, ExactActivityRow, PermissionRow, TimelineItem, ToolRow } from "./projection.js";

type CompactRow = Exclude<ActivityRow, { kind: "turn" }>;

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

const REPORT_PREVIEW_GRAPHEMES = 200;

export function reportPreview(text: string): string {
  return previewLines(text, "", 1, false, REPORT_PREVIEW_GRAPHEMES)[0]!;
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

function formatThoughtPreview(text: string, truncated = false): string {
  const lines = text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  const headings = lines.map((line) => /^\*\*(.+?)\*\*$/u.exec(line)?.[1]);
  const summary =
    headings[0] === undefined
      ? text
      : headings.every(Boolean)
        ? headings.join(" / ")
        : `${headings[0]} — ${lines.slice(1).join(" ")}`;
  return previewLines(summary, "", 1, truncated)[0]!;
}

const TEXT_KEYS = new Set(["code", "prompt", "body", "text", "command", "query"]);

function compactValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(compactValue).join(",")}]`;
  return typeof value === "string" && value.trim() ? value : JSON.stringify(value);
}

function extractToolInputPreview(json: string, truncated: boolean | undefined, mode: ToolSummaryMode): string {
  // Finish only a cut string value, discarding an incomplete escape. Parse the
  // enclosing object too: another business argument must not silently disappear.
  const source = truncated
    ? json.replace(/(:\s*"(?:[^"\\]|\\(?:u[\da-fA-F]{4}|[^u]))*)(?:\\(?:u[\da-fA-F]{0,3})?|"?)$/u, '$1"}')
    : json;
  try {
    const input: unknown = JSON.parse(source);
    if (input === null || typeof input !== "object" || Array.isArray(input)) return json;
    const entries = Object.entries(input).filter(([key]) => key !== "__meantime__");
    if (!entries[0]) return mode === "compact" ? "{}" : json;
    const [key, value] = entries[0];
    const unwrap = mode === "exact" ? /^\{\s*"code"\s*:/u.test(json) : entries.length === 1 && TEXT_KEYS.has(key);
    if (unwrap && typeof value === "string" && value.trim()) return safeText(oneLine(value));
    if (mode !== "compact") return json;
    const primary = ([key, value]: [string, unknown]) => Number(TEXT_KEYS.has(key) && typeof value === "string");
    return entries
      .sort((a, b) => primary(b) - primary(a))
      .map(([k, v]) => `${k}=${compactValue(v)}`)
      .join(" ");
  } catch {
    return json;
  }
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
  const path = exact ? oneLine(first.path) : safeText(first.path);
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

function searchText(
  call: Extract<ToolRow["call"], { kind: "search" }>,
  exact: boolean,
  preview: (text: string) => string,
): string {
  const { scope, query, path, glob } = call;
  const label = scope === "files" ? "find" : scope === "web" ? "web" : "search";
  if (exact)
    return `${label} ${[query, path, glob].flatMap((value) => (value === undefined ? [] : [oneLine(value)])).join(" · ")}`;
  const terms = preview([query, glob].filter(Boolean).join(" · "));
  return `${label} ${path === undefined ? terms : `${terms} · ${safeText(path)}`}`;
}

const COMPACT_TOOL_PREVIEW_GRAPHEMES = 80;
type ToolSummaryMode = "compact" | "action" | "exact";

function runText(row: ToolRow, command: string, mode: ToolSummaryMode, preview: (text: string) => string): string {
  if (mode === "exact") return `run $ ${oneLine(command)}`;
  // A clipped capture can end inside an operand or omit a later, consequential step.
  const parsed = row.truncated ? [] : parseCommandString(command);
  if (parsed.length === 1) {
    const step = parsed[0]!;
    if (step.type === "read") return `read ${safeText(step.path)}`;
    if (step.type === "search" && step.query) {
      const path = step.path ? ` · ${safeText(step.path)}` : "";
      return `search ${preview(safeText(step.query))}${path}`;
    }
    if (step.type === "list_files") return `find ${safeText(step.path ?? preview(step.cmd))}`;
  }
  const headline = safeText(extractCommandHeadline(command));
  return mode === "compact" ? `$ ${preview(headline)}` : `run $ ${headline}`;
}

export function toolSummary(row: ToolRow, mode: ToolSummaryMode = "action"): string {
  const { call } = row;
  const exact = mode === "exact";
  const compact = mode === "compact";
  const preview = (text: string, partial = row.truncated) =>
    compact ? previewLines(text, "", 1, partial, COMPACT_TOOL_PREVIEW_GRAPHEMES)[0]! : text;
  switch (call.kind) {
    case "run":
      return runText(row, call.command, mode, preview);
    case "read":
      return `read ${exact ? oneLine(call.path) : safeText(call.path)}${readRange(call)}`;
    case "fileChange":
      return fileChange(call, exact, row.phase);
    case "search":
      return searchText(call, exact, preview);
    case "other": {
      const { input } = call;
      const name = exact ? row.name : safeText(row.name);
      const value = input === undefined ? "" : extractToolInputPreview(input.json, input.truncated, mode);
      const arg = preview(value, row.truncated || input?.truncated);
      return `${name}${arg || exact ? ` ${arg}` : ""}${exact && input?.truncated && !arg.endsWith("…") ? "…" : ""}`;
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
      const text = previewLines(answered ? outcome.answer : outcome.diagnostic, "").join("\n");
      return { ...item, address, kind: answered ? "done" : "failed", text };
    }
    case "surveillance":
      return { ...item, kind: row.kind, text: exactActivityText(row) };
    case "report":
      return {
        ...item,
        kind: row.kind,
        address: `report/${row.sequence}`,
        text: previewLines(row.text, "", 3, false, REPORT_PREVIEW_GRAPHEMES).join("\n"),
      };
    case "said":
      return { ...item, kind: row.kind, text: previewLines(row.text, "", 3, row.truncated).join("\n") };
    case "tell":
    case "call": {
      const kind = row.kind === "tell" && row.state === "pending" ? "pending" : "input";
      return { ...item, kind, text: previewLines(row.text, "", 1)[0]! };
    }
    case "thought":
      return { ...item, kind: row.kind, text: formatThoughtPreview(row.text, row.truncated) };
    case "note":
      return { ...item, kind: row.kind, text: previewLines(row.text, "", 1, row.truncated)[0]! };
  }
}

export function exactActivityText(row: ExactActivityRow): string {
  switch (row.kind) {
    case "tool": {
      const { status, exitCode, message } = row.result ?? {};
      const disposition = exitCode === undefined ? status : exitCode === 0 ? "ok" : `exit ${exitCode}`;
      const suffix = disposition === undefined || disposition === "ok" ? "" : ` — ${disposition}`;
      return `${status === "error" ? "error: " : ""}${toolSummary(row, "exact")}${suffix}${message ? ` · ${message}` : ""}`;
    }
    case "permission":
      return `permission: ${permissionText(row)}`;
    case "surveillance":
      return `${row.off ? "unsurveilled" : "surveilled"} ${opaqueCoordinate(row.owner)}`;
    default:
      return `${row.kind === "tell" && row.state === "pending" ? "pending-tell" : row.kind}: ${row.text}`;
  }
}
