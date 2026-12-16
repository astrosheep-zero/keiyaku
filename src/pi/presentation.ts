import type { Theme, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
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
        : asString(args.contract);
    }
    default:
      return asString(args.selector) ?? asString(args.debt) ?? asString(args.contract) ?? asString(args.akuma);
  }
}

function callQualifier(verb: string, args: Record<string, unknown> | undefined): string | undefined {
  if (args === undefined) return undefined;
  const quote = (v: unknown) => {
    const text = asString(v);
    return text === undefined ? undefined : `"${truncateToWidth(singleLine(text), 56)}"`;
  };
  switch (verb) {
    case "spawn":
      return joinParts([asString(args.contract), args.bare === true ? "bare" : undefined, quote(args.prompt)]);
    case "tell":
      return joinParts([
        args.interrupt === true ? "interrupt" : undefined,
        asString(args.wait) ? `wait ${asString(args.wait)}` : undefined,
        quote(args.prompt),
      ]);
    case "fork":
      return joinParts([
        asString(args.at) ? `@${asString(args.at)}` : undefined,
        args.bare === true ? "bare" : undefined,
      ]);
    case "review":
      return joinParts([
        asString(args.verdict),
        asString(args.summary) ? truncateToWidth(singleLine(asString(args.summary)!), 48) : undefined,
      ]);
    case "verify":
      return joinParts([
        typeof args.index === "number" ? `#${args.index}` : undefined,
        args.includeDirty === true ? "dirty" : undefined,
      ]);
    case "deliver":
      return joinParts([args.includeDirty === true ? "dirty" : undefined]);
    case "wait":
      return joinParts([asString(args.completion), asString(args.duration)]);
    case "debt.update":
      return joinParts([asString(args.state), typeof args.priority === "number" ? `p${args.priority}` : undefined]);
    case "ls":
      return joinParts([asString(args.lifecycle), args.mine === true ? "mine" : undefined]);
    case "region":
      return args.shared === true ? "--shared" : undefined;
    default:
      return undefined;
  }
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
