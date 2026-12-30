import type { Theme, ThemeColor, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import type { describeModelTools } from "../library/model-tools.js";

type ModelToolVerb = ReturnType<typeof describeModelTools>[number]["verb"];
type ToolResultLike = Readonly<{
  content?: readonly { type: string; text?: string }[];
  isError?: boolean;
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
  region: (args) => (args.shared === true ? "--shared" : undefined),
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
  const title = `keiyaku ${action}${verb === "deliver" && args?.dryRun === true ? " --dry-run" : ""}`;
  const rest = joinParts([targetFromArgs(verb, args), callQualifier(verb, args)]);
  return {
    invalidate() {},
    render(width) {
      const label = theme.fg("toolTitle", theme.bold(title));
      return [truncateToWidth(rest ? `${label} ${theme.fg("accent", singleLine(rest))}` : label, width)];
    },
  };
}

function boardMarkColor(mark: string): ThemeColor {
  if (mark === "●" || mark === "✓") return "success";
  if (mark === "⧗" || mark === "‖" || mark === "?") return "warning";
  if (mark === "✗" || mark === "!") return "error";
  return "muted";
}

function wrapBoardSegment(
  body: string,
  width: number,
  prefix: Readonly<{ first: string; rest: string; columns: number }>,
  paint?: (text: string) => string,
): string[] {
  const styled = paint ? paint(body) : body;
  if (width <= prefix.columns + 6) return wrapTextWithAnsi(`${prefix.first}${styled}`, Math.max(1, width));
  return wrapTextWithAnsi(body, width - prefix.columns).map(
    (segment, index) => `${index === 0 ? prefix.first : prefix.rest}${paint ? paint(segment) : segment}`,
  );
}

const CHECKLIST_LINE = /^\[[ x!~?]\] /u;
const DIFFSTAT_PART = /^(\+\d+) (-\d+)$/u;
const OMISSION_LINE = /^…(?: \d+ more)?$/u;
const DEBT_PRIORITY_HEAD = /^(P[0-3])( {2}| · )(.*)$/u;
const AKUMA_ROW_HEAD = /^(@\S+|aku\/\S+) {2}(.+)$/u;
const BOARD_META_LINE = /^(?:(?:kei|aku|debt)\/|(?:not )?watching(?:\s*\(\d+\))?|\d+ watchers?\b|by (?:@|aku\/))/u;

function checklistColor(item: string): ThemeColor {
  if (item.startsWith("[x] ")) return "success";
  if (item.startsWith("[!] ")) return "error";
  if (item.startsWith("[~] ") || item.startsWith("[?] ")) return "warning";
  return "muted";
}

function styleMetricPart(part: string, theme: Theme): string {
  const diff = DIFFSTAT_PART.exec(part);
  if (diff !== null) return `${theme.fg("success", diff[1]!)} ${theme.fg("error", diff[2]!)}`;
  return theme.fg("muted", part);
}

function styleChecklist(content: string, theme: Theme): string {
  const gapIndex = content.indexOf("    ");
  if (gapIndex >= 0) {
    const checklist = content
      .slice(0, gapIndex)
      .split("  ")
      .map((item) => theme.fg(checklistColor(item), item))
      .join("  ");
    const metrics = content
      .slice(gapIndex + 4)
      .split("  ")
      .map((part) => styleMetricPart(part, theme))
      .join("  ");
    return `${checklist}    ${metrics}`;
  }
  const separator = theme.fg("muted", " · ");
  return content
    .split(" · ")
    .map((part, index) => {
      if (index === 0 && CHECKLIST_LINE.test(part)) {
        return part
          .split("  ")
          .map((item) => theme.fg(checklistColor(item), item))
          .join("  ");
      }
      return styleMetricPart(part, theme);
    })
    .join(separator);
}

function styleAkumaFact(fact: string, theme: Theme): string {
  if (/^\d+ pending$/u.test(fact) || fact === "hung") return theme.fg("warning", fact);
  if (fact === "stranded" || fact === "untidy" || fact.startsWith("failed ")) return theme.fg("error", fact);
  return theme.fg("muted", fact);
}

function styleBoardRowHead(body: string, theme: Theme): string {
  const debt = DEBT_PRIORITY_HEAD.exec(body);
  if (debt !== null) {
    const priority = debt[1]!;
    const color: ThemeColor = priority === "P0" ? "error" : priority === "P1" ? "warning" : "muted";
    return `${theme.fg(color, priority)}${theme.fg("muted", debt[2]!)}${debt[3]!}`;
  }
  const akuma = AKUMA_ROW_HEAD.exec(body);
  if (akuma !== null) {
    const sep = theme.fg("muted", " · ");
    const styledFacts = akuma[2]!
      .split(" · ")
      .map((fact) => styleAkumaFact(fact, theme))
      .join(sep);
    return `${akuma[1]!}  ${styledFacts}`;
  }
  return body;
}

function formatBoardSectionHeader(label: string, tail: string, width: number, theme: Theme): string[] {
  const raw = `${label}${tail}`;
  if (tail.includes("// unavailable"))
    return wrapTextWithAnsi(raw, Math.max(1, width)).map((row) => theme.fg("error", row));
  if (tail.includes("// absent")) return wrapTextWithAnsi(raw, Math.max(1, width)).map((row) => theme.fg("muted", row));
  const head = tail ? `${theme.fg("accent", label)}${theme.fg("muted", tail)}` : theme.fg("accent", label);
  const ruleRoom = Math.min(width, 72) - raw.length - 2;
  if (ruleRoom >= 4) return [`${head}  ${theme.fg("muted", "─".repeat(ruleRoom))}`];
  return wrapTextWithAnsi(head, Math.max(1, width));
}

function formatBoardLine(raw: string, width: number, theme: Theme): string[] {
  const line = clean(raw);
  if (line === "") return [""];
  const section = /^(CONTRACTS|AKUMA|DEBTS)(.*)$/u.exec(line);
  if (section !== null) return formatBoardSectionHeader(section[1]!, section[2]!, width, theme);
  const row = /^ {2}([●○⧗‖✗×✓!?]) {2}(.*)$/u.exec(line);
  if (row !== null) {
    return wrapBoardSegment(styleBoardRowHead(row[2]!, theme), width, {
      first: `  ${theme.fg(boardMarkColor(row[1]!), row[1]!)}  `,
      rest: "     ",
      columns: 5,
    });
  }
  const cont = /^ {5}(.*)$/u.exec(line);
  if (cont !== null) {
    const content = cont[1]!;
    const extra = /^( +)/u.exec(content)?.[1]?.length ?? 0;
    const indent = " ".repeat(5 + extra);
    const trimmed = content.slice(extra);
    if (extra === 0 && CHECKLIST_LINE.test(trimmed)) {
      return wrapBoardSegment(styleChecklist(trimmed, theme), width, {
        first: indent,
        rest: indent,
        columns: 5,
      });
    }
    const paint = trimmed.startsWith("! ")
      ? (segment: string) => theme.fg("error", segment)
      : BOARD_META_LINE.test(trimmed)
        ? (segment: string) => theme.fg("muted", segment)
        : undefined;
    return wrapBoardSegment(trimmed, width, { first: indent, rest: indent, columns: 5 + extra }, paint);
  }
  if (line.startsWith("! "))
    return wrapBoardSegment(
      line.slice(2),
      width,
      { first: theme.fg("error", "! "), rest: "  ", columns: 2 },
      (segment) => theme.fg("error", segment),
    );
  if (OMISSION_LINE.test(line) || line === "○ world empty") return [theme.fg("muted", truncateToWidth(line, width))];
  return wrapTextWithAnsi(line, Math.max(1, width));
}

export function formatKanshiLines(lines: readonly string[], width: number, theme: Theme): string[] {
  return lines.flatMap((line) => formatBoardLine(line, width, theme));
}

function kanshiCollapsedRows(lines: readonly string[], width: number, theme: Theme): string[] {
  const content = lines.filter((line) => line.trim());
  const issue = content.findIndex((line) => /^\s*!\s+/u.test(line) || /\/\/ unavailable$/u.test(line));
  let preview = content.slice(0, 4);
  if (issue >= 4) {
    const owner = content
      .slice(0, issue + 1)
      .reverse()
      .find((line) => /^(?:CONTRACTS|AKUMA|DEBTS)\b/u.test(line));
    const head = content[0]!;
    const detail = content[issue + 1]?.startsWith("     ") ? [content[issue + 1]!] : [];
    preview = [head, ...(owner !== undefined && owner !== head ? [owner] : []), content[issue]!, ...detail].slice(0, 4);
  }
  const rows = preview.map((line) =>
    truncateToWidth(formatBoardLine(line, width + line.length + 16, theme)[0] ?? "", width),
  );
  if (content.length > preview.length)
    rows.push(theme.fg("muted", truncateToWidth("... expand for full receipt", width)));
  return rows;
}

// Direct tool hosts get the same receipt as MCP. Codemode owns its own nested rows.
export function renderKeiyakuResult(
  verb: ModelToolVerb,
  result: ToolResultLike,
  options: ToolRenderResultOptions,
  theme: Theme,
): Component {
  const text = (result.content ?? [])
    .flatMap((block) => (block.type === "text" && block.text !== undefined ? [block.text] : []))
    .join("\n");
  const lines = clean(text.replaceAll("\r\n", "\n")).split("\n");
  const tone = result.isError ? "error" : "toolOutput";
  return {
    invalidate() {},
    render(width) {
      if (options.isPartial) return [theme.fg("muted", truncateToWidth(`${verb} running...`, width))];
      if (verb === "kanshi" && !result.isError)
        return options.expanded ? formatKanshiLines(lines, width, theme) : kanshiCollapsedRows(lines, width, theme);
      if (options.expanded)
        return lines.flatMap((line) => wrapTextWithAnsi(line, width).map((row) => theme.fg(tone, row)));
      const content = lines.filter((line) => line.trim());
      const preview = content.slice(0, 4);
      const issue = content.findIndex((line) => /^\s*(?:! |warning$|error$|diagnostic$)/u.test(line));
      if (issue >= 3) preview.splice(2, 2, ...content.slice(issue, issue + 2));
      const rows = preview.map((line) => theme.fg(tone, truncateToWidth(line, width)));
      if (content.length > preview.length)
        rows.push(theme.fg("muted", truncateToWidth("... expand for full receipt", width)));
      return rows;
    },
  };
}
