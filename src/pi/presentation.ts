import type { Theme, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import { projectKanshiBoard, type KanshiBoardLine, type KanshiSpan } from "../cli/render/kanshi.js";
import type { KanshiReport } from "../kanshi/report.js";
import type { describeModelTools } from "../library/model-tools.js";

type ModelToolVerb = ReturnType<typeof describeModelTools>[number]["verb"];
type ToolResultLike = Readonly<{
  content?: readonly { type: string; text?: string }[];
  isError?: boolean;
  details?: unknown;
}>;

const clean = (s: string) => s.replaceAll(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/gu, " ");
const singleLine = (s: string) => clean(s).replaceAll(/\s+/gu, " ").trim();
const firstLine = (s: string) =>
  s
    .split("\n")
    .map(singleLine)
    .find(Boolean)
    ?.replace(/^#+\s*/u, "");
const asString = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const asStrings = (v: unknown) =>
  Array.isArray(v) ? v.filter((item): item is string => typeof item === "string") : [];
const joinParts = (parts: readonly (string | undefined)[]) => parts.filter(Boolean).join(" · ") || undefined;

function targetFromArgs(verb: string, args: Record<string, unknown> | undefined): string | undefined {
  if (args === undefined) return undefined;
  switch (verb) {
    case "spawn": {
      const alias = asString(args.alias);
      const name = asString(args.akumaName);
      return alias && name ? `${alias} (${name})` : (alias ?? name);
    }
    case "wait": {
      const list = asStrings(args.selectors);
      return list.length === 0 ? undefined : list.length <= 2 ? list.join(", ") : `${list[0]}, +${list.length - 1}`;
    }
    case "debt.add":
      return asString(args.title);
    case "bind":
      return asString(args.forkOf)
        ? `fork ${asString(args.forkOf)}`
        : asString(args.terms)
          ? firstLine(asString(args.terms)!)
          : undefined;
    case "arc":
      return asString(args.selector) ?? (asString(args.body) ? firstLine(asString(args.body)!) : undefined);
    case "report":
      return asString(args.text) ? firstLine(asString(args.text)!) : undefined;
    case "region": {
      if (args.shared === true) return undefined;
      const paths = asStrings(args.paths);
      return paths.length > 0
        ? paths.length <= 2
          ? paths.join(", ")
          : `${paths[0]}, +${paths.length - 1}`
        : (asString(args.selector) ?? asString(args.contract));
    }
    default:
      return asString(args.selector) ?? asString(args.debt) ?? asString(args.contract) ?? asString(args.akuma);
  }
}

function editsQualifier(value: unknown): string | undefined {
  return Array.isArray(value) && value.length > 0 ? `${value.length} edit${value.length === 1 ? "" : "s"}` : undefined;
}

function targetQualifier(value: unknown): string | undefined {
  if (value === null) return "-> targetless";
  const target = asString(value);
  return target === undefined ? undefined : `-> ${target}`;
}

function gatesQualifier(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined;
  const names = asStrings(value);
  return names.length === 0 ? "gates: none" : `gates: ${names.join(", ")}`;
}

function afterQualifier(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined;
  const ids = asStrings(value);
  return ids.length === 0
    ? "after: none"
    : ids.length <= 2
      ? `after ${ids.join(", ")}`
      : `after ${ids[0]}, +${ids.length - 1}`;
}

function quotedQualifier(value: unknown): string | undefined {
  const text = asString(value);
  return text === undefined ? undefined : `"${truncateToWidth(singleLine(text), 56)}"`;
}

const CALL_QUALIFIERS: Readonly<Record<string, (args: Record<string, unknown>) => string | undefined>> = {
  spawn: (args) =>
    joinParts([asString(args.contract), args.bare === true ? "bare" : undefined, quotedQualifier(args.prompt)]),
  tell: (args) =>
    joinParts([
      args.interrupt === true ? "interrupt" : undefined,
      asString(args.wait) ? `wait ${asString(args.wait)}` : undefined,
      quotedQualifier(args.prompt),
    ]),
  fork: (args) =>
    joinParts([
      asString(args.at) ? `@${asString(args.at)}` : undefined,
      asString(args.alias),
      args.bare === true ? "bare" : undefined,
      quotedQualifier(args.prompt),
    ]),
  bind: (args) => joinParts([targetQualifier(args.target), gatesQualifier(args.gates), afterQualifier(args.after)]),
  amend: (args) =>
    joinParts([
      editsQualifier(args.edits),
      targetQualifier(args.target),
      gatesQualifier(args.gates),
      afterQualifier(args.after),
    ]),
  history: (args) => asString(args.item),
  review: (args) =>
    joinParts([
      asString(args.verdict),
      asString(args.summary) ? truncateToWidth(singleLine(asString(args.summary)!), 48) : undefined,
    ]),
  verify: (args) =>
    joinParts([
      typeof args.index === "number" ? `#${args.index}` : undefined,
      args.includeDirty === true ? "dirty" : undefined,
    ]),
  deliver: (args) => joinParts([args.includeDirty === true ? "dirty" : undefined]),
  wait: (args) => joinParts([asString(args.completion), asString(args.duration)]),
  "debt.update": (args) =>
    joinParts([
      asString(args.state),
      typeof args.priority === "number" ? `p${args.priority}` : undefined,
      editsQualifier(args.edits),
    ]),
  ls: (args) => joinParts([asString(args.lifecycle), args.mine === true ? "mine" : undefined]),
  region: (args) => (args.shared === true ? "shared" : undefined),
};

function callQualifier(verb: string, args: Record<string, unknown> | undefined): string | undefined {
  return args === undefined ? undefined : CALL_QUALIFIERS[verb]?.(args);
}

export function renderKeiyakuCall(
  verb: ModelToolVerb,
  args: Record<string, unknown> | undefined,
  theme: Theme,
): Component {
  const action = verb === "surveil" && args?.off === true ? "unsurveil" : verb;
  const title = `keiyaku ${action}${verb === "deliver" && args?.dryRun === true ? " (dry-run)" : ""}`;
  const rest = joinParts([targetFromArgs(verb, args), callQualifier(verb, args)]);
  return {
    invalidate() {},
    render(width) {
      const label = theme.fg("toolTitle", theme.bold(title));
      return [truncateToWidth(rest ? `${label} ${theme.fg("accent", singleLine(rest))}` : label, width)];
    },
  };
}

const BOARD_INDENT = "     ";

function paintBoardLine(line: KanshiBoardLine, width: number, theme: Theme, collapsed: boolean): string[] {
  const wrap = (body: string, indent = "", first = indent): string[] => {
    if (collapsed) return [truncateToWidth(first + body, width)];
    if (width <= indent.length + 6) return wrapTextWithAnsi(first + body, width);
    return wrapTextWithAnsi(body, width - indent.length).map((part, index) => (index === 0 ? first : indent) + part);
  };
  const paintSpans = (spans: readonly KanshiSpan[]) => spans
    .map(({ text, tone }) => tone === undefined ? text : theme.fg(tone === "normal" ? "text" : tone, text))
    .join("");
  switch (line.kind) {
    case "blank": return [""];
    case "section": {
      const { label, tail, state } = line;
      if (state !== "ok") return wrap(theme.fg(state === "absent" ? "muted" : "error", label + tail));
      const head = theme.fg("accent", label) + (tail === "" ? "" : theme.fg("muted", tail));
      const ruleRoom = Math.min(width, 72) - label.length - tail.length - 2;
      return ruleRoom < 4 ? wrap(head) : [`${head}  ${theme.fg("muted", "\u2500".repeat(ruleRoom))}`];
    }
    case "row": return wrap(paintSpans(line.spans), BOARD_INDENT, `  ${theme.fg(line.markTone, line.mark)}  `);
    case "continuation": return wrap(paintSpans(line.spans), BOARD_INDENT + " ".repeat(line.extraIndent));
    case "diagnostic":
    case "muted": return wrap(theme.fg(line.kind === "diagnostic" ? "error" : "muted", line.text), " ".repeat(line.indent));
  }
}

function withExpansionHint(rows: string[], hidden: boolean, width: number, theme: Theme): string[] {
  if (hidden) rows.push(theme.fg("muted", truncateToWidth("... expand for full receipt", width)));
  return rows;
}

export function renderKanshiBoard(
  board: KanshiReport | Readonly<{ error: string }>,
  width: number,
  theme: Theme,
  { owner, collapsed = false }: Readonly<{ owner?: string; collapsed?: boolean }> = {},
): string[] {
  width = Math.max(1, width);
  const lines: readonly KanshiBoardLine[] = "error" in board
    ? [{ kind: "diagnostic", indent: 0, text: clean(board.error) }]
    : projectKanshiBoard(board, { columns: width, color: false, ...(owner === undefined ? {} : { owner }) });
  const paint = (line: KanshiBoardLine) => paintBoardLine(line, width, theme, collapsed);
  if (!collapsed) return lines.flatMap(paint);
  const content = lines.filter((line) => line.kind !== "blank");
  const sections = content.filter((line) => line.kind === "section");
  const diagnostics = content.filter((line) => line.kind === "diagnostic");
  const preview = new Set<KanshiBoardLine>([...sections, ...diagnostics].slice(0, 4));
  for (const line of content) {
    if (preview.size === 4) break;
    preview.add(line);
  }
  const rows = content.filter((line) => preview.has(line)).flatMap(paint);
  return withExpansionHint(rows, content.length > preview.size, width, theme);
}

function isKanshiReport(value: unknown): value is KanshiReport {
  return typeof value === "object" && value !== null && "kind" in value && value.kind === "world";
}

function kanshiDetails(details: unknown) {
  if (typeof details !== "object" || details === null || !("board" in details) || !isKanshiReport(details.board))
    return undefined;
  const owner = "owner" in details && typeof details.owner === "string" ? details.owner : undefined;
  return { board: details.board, ...(owner === undefined ? {} : { owner }) };
}

// Direct tool hosts get the same receipt as MCP. Codemode owns its own nested rows.
export function renderKeiyakuResult(
  verb: ModelToolVerb,
  result: ToolResultLike,
  options: ToolRenderResultOptions,
  theme: Theme,
): Component {
  const native = verb === "kanshi" && !result.isError ? kanshiDetails(result.details) : undefined;
  const text = native === undefined ? (result.content ?? [])
    .flatMap((block) => (block.type === "text" && block.text !== undefined ? [block.text] : []))
    .join("\n") : "";
  const lines = clean(text.replaceAll("\r\n", "\n")).split("\n");
  const tone = result.isError ? "error" : "toolOutput";
  return {
    invalidate() {},
    render(width) {
      if (options.isPartial) return [theme.fg("muted", truncateToWidth(`${verb} running...`, width))];
      if (native !== undefined) {
        const { board, ...context } = native;
        return renderKanshiBoard(board, width, theme, { ...context, collapsed: !options.expanded });
      }
      if (options.expanded || verb === "kanshi") {
        const wrapped = lines.flatMap((line) => wrapTextWithAnsi(line, width).map((row) => theme.fg(tone, row)));
        return options.expanded ? wrapped : withExpansionHint(wrapped.slice(0, 4), wrapped.length > 4, width, theme);
      }
      const content = lines.filter((line) => line.trim());
      const preview = content.slice(0, 4);
      const issue = content.findIndex((line) => /^\s*(?:! |warning$|error$|diagnostic$)/u.test(line));
      if (issue >= 3) preview.splice(2, 2, ...content.slice(issue, issue + 2));
      const rows = preview.map((line) => theme.fg(tone, truncateToWidth(line, width)));
      return withExpansionHint(rows, content.length > preview.length, width, theme);
    },
  };
}
