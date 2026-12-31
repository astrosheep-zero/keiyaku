import { dropSmallFormattingCommands, summarizeMainTokens, type ParsedCommand } from "./recognizers.js";
import {
  extractBashCommand,
  extractPowershellCommand,
  extractShellCommand,
  joinPaths,
  tokenizePowershellCommand,
  unwrapCommandLine,
} from "./shells.js";
import { parseWordOnlyCommandsSequence, scanShellScript, shlexJoin, type Connector, type ShellPart } from "./shlex.js";

const ASSIGNMENT = /^[a-zA-Z_]\w*=/u;
const CONNECTORS: ReadonlySet<string> = new Set(["&&", "||", ";", "|", "\n"]);
const UNSUPPORTED_OPERATOR = /^(?:\d*[<>][&<>]*|&>|&|\|&|;&|;;&|[(){}])$/u;

function unknown(cmd: string): ParsedCommand[] {
  return [{ type: "unknown", cmd }];
}

function normalizeTokens(words: readonly string[]): string[] {
  let i = 0;
  while (ASSIGNMENT.test(words[i] ?? "")) i++;
  if (words[i] === "env" || words[i] === "/usr/bin/env") {
    i++;
    if (words[i] === "--") i++;
    while (ASSIGNMENT.test(words[i] ?? "")) i++;
  }
  return i < words.length ? words.slice(i) : [...words];
}

/** Legacy pre-tokenized invocations can also carry explicit connector tokens. */
function splitOnConnectors(tokens: readonly string[]): ShellPart[] | null {
  const parts: ShellPart[] = [];
  let start = 0;
  for (const [i, token] of tokens.entries()) {
    if (UNSUPPORTED_OPERATOR.test(token)) return null;
    if (!CONNECTORS.has(token)) continue;
    if (i === start) return null;
    parts.push({ words: tokens.slice(start, i), start, end: i, after: token as Connector });
    start = i + 1;
  }
  if (start < tokens.length) parts.push({ words: tokens.slice(start), start, end: tokens.length });
  else if (parts.at(-1)?.after !== ";" && parts.at(-1)?.after !== "\n") return null;
  return parts;
}

function setup(words: readonly string[]): boolean {
  const [head = "", ...tail] = words;
  if (["source", ".", "cd"].includes(head)) return tail.length > 0;
  if (head === "set") return /^[-+]/u.test(tail[0] ?? "");
  return (head === "export" ? tail : words).every((word) => ASSIGNMENT.test(word));
}

function followedByCommand(part: ShellPart): boolean {
  return part.after === "&&" || part.after === ";" || part.after === "\n";
}

function cdTarget(args: readonly string[]): string | undefined {
  const separator = args.indexOf("--");
  if (separator >= 0) return args[separator + 1];
  return args.findLast((arg) => !arg.startsWith("-"));
}

function simplifyOnce(parts: readonly ShellPart[]): ShellPart[] {
  if (parts.length <= 1) return [...parts];
  const substantive = parts.filter(({ words }) => !(words.length === 1 && words[0] === "true"));
  const remaining = substantive.length ? substantive : parts;
  const first = remaining.findIndex((part, i) => i === remaining.length - 1 || part.words[0] !== "echo");
  return remaining.slice(first);
}

function summarizeParts(parts: readonly ShellPart[]): ParsedCommand[] {
  const normalized = parts.map((part) => ({ ...part, words: normalizeTokens(part.words) }));
  let cwd = "";
  const parsed: ParsedCommand[] = [];
  for (const part of simplifyOnce(dropSmallFormattingCommands(normalized))) {
    const [head, ...args] = part.words;
    if (followedByCommand(part) && setup(part.words)) {
      if (head === "cd") cwd = joinPaths(cwd, cdTarget(args) ?? "");
      continue;
    }
    const entry = summarizeMainTokens(part.words);
    parsed.push(entry.type === "read" && cwd ? { ...entry, path: joinPaths(cwd, entry.path) } : entry);
  }
  return parsed;
}

export function parseShellScript(script: string): ParsedCommand[] {
  const parts = parseWordOnlyCommandsSequence(script);
  if (!parts?.length) return unknown(script);
  const commands = summarizeParts(parts);
  const [only] = commands;
  if (!only) return unknown(script);
  // Codex keeps the source pipeline when a sed range explains a read preview.
  const hasRangePipe = parts.some(
    ({ words }, i) => parts[i - 1]?.after === "|" && words[0] === "sed" && words[1] === "-n",
  );
  return commands.length === 1 && only.type === "read" && hasRangePipe ? [{ ...only, cmd: script }] : commands;
}

function parsePowershellScript(script: string): ParsedCommand[] {
  const parsed = summarizeMainTokens(tokenizePowershellCommand(script));
  return parsed.type === "read" ? [{ ...parsed, cmd: script }] : unknown(script);
}

/** Parse in source order without replacing a mixture of known and unknown steps. */
export function parseCommandSequence(command: readonly string[]): ParsedCommand[] {
  const bash = extractBashCommand(command);
  if (bash) return parseShellScript(bash.script);
  const powershell = extractPowershellCommand(command);
  if (powershell) return parsePowershellScript(powershell.script);
  const parts = splitOnConnectors(command);
  if (!parts) return unknown(shlexJoin(command));
  const parsed = summarizeParts(parts);
  return parsed.length ? parsed : unknown(shlexJoin(command));
}

function collapse(entries: ParsedCommand[], original: () => string): ParsedCommand[] {
  if (entries.some((entry) => entry.type === "unknown")) return unknown(original());
  let last: string | undefined;
  return entries.filter((entry) => {
    const key = JSON.stringify(entry);
    const duplicate = key === last;
    last = key;
    return !duplicate;
  });
}

export function parseCommand(command: readonly string[]): ParsedCommand[] {
  return collapse(parseCommandSequence(command), () => extractShellCommand(command)?.script ?? shlexJoin(command));
}

export function parseCommandString(commandLine: string): ParsedCommand[] {
  const { script, powershell, opaque } = unwrapCommandLine(commandLine);
  if (opaque) return unknown(script);
  const parsed = powershell ? parsePowershellScript(script) : parseShellScript(script);
  return collapse(parsed, () => script);
}

/** A display-only fallback: classify setup but leave the remaining script spelling intact. */
export function extractCommandHeadline(commandLine: string): string {
  const { script } = unwrapCommandLine(commandLine);
  const parts = scanShellScript(script, "preview");
  let headline = script;
  if (parts?.length) {
    const first = parts.find((part, i) => i === parts.length - 1 || !followedByCommand(part) || !setup(part.words))!;
    const last = parts.at(-1)!;
    const previous = parts.at(-2);
    const guarded = previous?.after === "||" && last.words.length === 1 && last.words[0] === "true";
    headline = script.slice(first.start, guarded ? previous.end : undefined);
  }
  return headline.replace(/\s+/gu, " ").trim();
}
