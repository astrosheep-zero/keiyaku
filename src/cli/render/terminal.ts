import type { NextCall } from "../../errors.js";
import type { VerbInput } from "../../library/keiyaku-verbs.js";
export { exactIndentedLines, opaqueCoordinate, previewLines, quotedText, safeText } from "../../text-preview.js";

export function localDay(at: string): string {
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return at.slice(0, 10);
  const year = String(date.getFullYear()).padStart(4, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function localClock(at: string): string {
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return "??:??";
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

export const DEFAULT_CLI_COLUMNS = 100;

export const BOARD_ROW_INDENT = "     ";

export function boardRowPrefix(mark: string): string {
  return `  ${mark}  `;
}

export type KanshiSpan = Readonly<{
  text: string;
  tone?: "normal" | "muted" | "accent" | "success" | "warning" | "error";
}>;
export type MarkTone = "success" | "warning" | "error" | "muted";
export type KanshiBoardLine =
  | Readonly<{ kind: "blank" }>
  | Readonly<{ kind: "section"; label: string; tail: string; state: "ok" | "absent" | "unavailable" }>
  | Readonly<{ kind: "row"; mark: string; markTone: MarkTone; spans: readonly KanshiSpan[] }>
  | Readonly<{ kind: "continuation"; extraIndent: number; spans: readonly KanshiSpan[] }>
  | Readonly<{ kind: "diagnostic" | "muted"; indent: number; text: string }>;

export function plainBoardLine(line: KanshiBoardLine): string {
  switch (line.kind) {
    case "blank":
      return "";
    case "section":
      return line.label + line.tail;
    case "row":
    case "continuation": {
      const prefix = line.kind === "row" ? boardRowPrefix(line.mark) : BOARD_ROW_INDENT + " ".repeat(line.extraIndent);
      return prefix + line.spans.map(({ text }) => text).join("");
    }
    default:
      return " ".repeat(line.indent) + line.text;
  }
}

export function boardSection(
  label: string,
  count: number,
  options: Readonly<{ more?: boolean; skipped?: number; total?: number }> = {},
  note = "",
): KanshiBoardLine {
  const { more, skipped, total } = options;
  const shown = total ?? count;
  const suffix = total === undefined && more === true ? "+" : "";
  const tail = shown === 0 ? "" : `  ${shown}${suffix}${skipped === undefined ? "" : " readable"}`;
  return { kind: "section", label, state: "ok", tail: tail + note };
}

export function skippedText(count: number, subject: string): string {
  return `! ${count} ${subject}${count === 1 ? "" : "s"} skipped`;
}

export function plainCatalogue<Row>(
  label: string,
  empty: string,
  rows: readonly Row[],
  paint: (row: Row) => readonly string[],
  { diagnostics = [], more = false }: Readonly<{ diagnostics?: readonly string[]; more?: boolean | undefined }> = {},
): readonly string[] {
  if (rows.length === 0 && diagnostics.length === 0 && !more) return [emptyCatalogue(empty)];
  return [
    label,
    ...rows.flatMap((row) => ["", ...paint(row)]),
    ...diagnostics,
    ...(more ? [`  ${omissionText()}`] : []),
  ];
}

export function boardMoreLine(shown: number, total?: number): string {
  return total !== undefined && total > shown ? `… ${total - shown} more` : "…";
}

export function emptyCatalogue(surface: string): string {
  return `${surface}  none`;
}

/** One omission vocabulary shared by every renderer; callers own indentation. */
export function omissionText(amount?: number, unit?: string, mark: "…" | "⋮" = "…"): string {
  if (amount === undefined) return mark;
  return `${mark} ${amount}${unit === undefined ? "" : ` ${unit}`} omitted`;
}

export type RecoveryCoordinates = Readonly<{ cwd: string; repo?: string }>;

export type TextRenderContext = Readonly<{
  columns: number;
  color: boolean;
  actor?: string | undefined;
  owner?: string | undefined;
  now?: number;
  recoveryCoordinates?: RecoveryCoordinates;
}>;

export type RecoveryCall =
  | Extract<NextCall, { verb: "ls" }>
  | Readonly<{ verb: "deliver"; input: VerbInput<"deliver"> }>
  | Readonly<{ verb: "verify"; input: VerbInput<"verify"> }>;

export function formatNextCall(call: RecoveryCall): string {
  if (call.verb === "ls") return `ls ${call.input.selector}`;
  const options: string[] = [];
  if (call.verb === "deliver") {
    if (call.input.dryRun) options.push("dryRun");
    if (call.input.materializeConflict) options.push("materializeConflict");
    if (call.input.overwrite) options.push("overwrite");
  }
  if (call.input.includeDirty) options.push("includeDirty");
  if (options.length === 0) return call.verb;
  return `${call.verb} with ${options.join(options.length > 2 ? ", " : " and ")}`;
}

type GitShortStat = Readonly<{
  filesChanged: number;
  insertions: number;
  deletions: number;
}>;

export function gitShortStat(stat: GitShortStat): string {
  const files = stat.filesChanged === 1 ? "1 file changed" : `${stat.filesChanged} files changed`;
  const parts = [files];
  if (stat.insertions === 1) parts.push("1 insertion(+)");
  else if (stat.insertions !== 0) parts.push(`${stat.insertions} insertions(+)`);
  if (stat.deletions === 1) parts.push("1 deletion(-)");
  else if (stat.deletions !== 0) parts.push(`${stat.deletions} deletions(-)`);
  return parts.join(", ");
}

/**
 * Compact age wording shared by catalog and kanshi renderers. A source later than the
 * observation is reported as `future`, so each surface chooses whether clock skew is
 * ordinary ("now") or worth flagging ("future").
 */
export function ageText(source: string, observedAt: string, future: "now" | "future" = "now"): string {
  const seconds = Math.floor((Date.parse(observedAt) - Date.parse(source)) / 1_000);
  if (seconds < 0) return future;
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

export function agoText(source: string | undefined, observedAt: string): string | undefined {
  if (source === undefined || !Number.isFinite(Date.parse(source))) return undefined;
  const age = ageText(source, observedAt);
  return age === "0s" || age === "now" ? "now" : `${age} ago`;
}

/** One machine kind as words; every receipt vocabulary spells kinds through this one rule. */
export function kindWords(kind: string): string {
  return kind.replaceAll("-", " ");
}
