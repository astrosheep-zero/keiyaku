import { isPathish, shortDisplayPath } from "./shells.js";
import { shlexJoin, type ShellPart } from "./shlex.js";

export type ParsedCommand =
  | Readonly<{ type: "read"; cmd: string; name: string; path: string }>
  | Readonly<{ type: "list_files"; cmd: string; path?: string }>
  | Readonly<{ type: "search"; cmd: string; query?: string; path?: string }>
  | Readonly<{ type: "unknown"; cmd: string }>;

type Args = readonly string[];
type TakesValue = (flag: string) => boolean;

function skipFlagValues(args: Args, takesValue: TakesValue): string[] {
  const result: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") return result.concat(args.slice(i));
    if (takesValue(arg)) i++;
    else if (!/^--[^=]+=/u.test(arg)) result.push(arg);
  }
  return result;
}

function positionalOperands(args: Args, takesValue: TakesValue): string[] {
  let literal = false;
  return skipFlagValues(args, takesValue).filter((arg) => {
    if (literal) return true;
    if (arg === "--") literal = true;
    return !arg.startsWith("-");
  });
}

function operands(args: Args, flags: Args = []): string[] {
  return positionalOperands(args, (arg) => flags.includes(arg));
}

function singlePath(args: Args, flags?: Args): string | undefined {
  const paths = operands(args, flags);
  return paths.length === 1 && paths[0] !== "-" ? paths[0] : undefined;
}

function listFiles(cmd: string, path?: string): ParsedCommand {
  return { type: "list_files", cmd, ...(path === undefined ? {} : { path: shortDisplayPath(path) }) };
}

function search(cmd: string, query?: string, path?: string): ParsedCommand {
  return {
    type: "search",
    cmd,
    ...(query === undefined ? {} : { query }),
    ...(path === undefined ? {} : { path: shortDisplayPath(path) }),
  };
}

function read(cmd: string, path: string | undefined): ParsedCommand {
  return path ? { type: "read", cmd, name: shortDisplayPath(path), path } : { type: "unknown", cmd };
}

const SED_RANGE = /^\d+(?:,\d+)?p$/u;
const SED_SOURCE_FLAGS = ["-e", "-f", "--expression", "--file"];

function sedHasInPlaceFlag(args: Args): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") break;
    if (/^--in-place(?:=|$)/u.test(arg)) return true;
    const switches = /^-(?!-)([^ef]*)([ef])?/u.exec(arg);
    if (SED_SOURCE_FLAGS.includes(arg) || (switches?.[2] && switches[0] === arg)) i++;
    if (switches?.[1]?.includes("i")) return true;
  }
  return false;
}

function sedReadPath(args: Args): string | undefined {
  if (sedHasInPlaceFlag(args)) return undefined;
  let quiet = false;
  let explicit = false;
  const paths: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") {
      paths.push(...args.slice(i + 1));
      break;
    }
    if (arg === "-n") quiet = true;
    else if (arg === "-e" || arg === "--expression") {
      if (!SED_RANGE.test(args[++i] ?? "")) return undefined;
      explicit = true;
    } else if (["-E", "-r", "-u", "-s"].includes(arg)) continue;
    else if (arg.startsWith("-")) return undefined;
    else paths.push(arg);
  }
  if (!explicit && !SED_RANGE.test(paths.shift() ?? "")) return undefined;
  return quiet && paths.length === 1 && paths[0] !== "-" ? paths[0] : undefined;
}

function headTailPath(head: string, args: Args): string | undefined {
  const [flag, count] = args;
  if (!flag) return undefined;
  if (!flag.startsWith("-")) return args.length === 1 ? flag : undefined;
  const number = head === "tail" ? /^\+?\d+$/u : /^\d+$/u;
  const separate = flag === "-n";
  if (!flag.startsWith("-n") || !number.test((separate ? count : flag.slice(2)) ?? "")) return undefined;
  return singlePath(args.slice(separate ? 2 : 1));
}

function awkDataFile(args: Args): string | undefined {
  const hasScriptFile = args.some((arg) => arg === "-f" || arg === "--file" || arg.startsWith("--file="));
  return operands(args, ["-F", "-v", "-f", "--field-separator", "--assign", "--file"])[hasScriptFile ? 0 : 1];
}

function powershellReadPath(args: Args): string | undefined {
  const flags = ["-raw", "-path", "-literalpath"];
  if (args.some((arg) => arg.startsWith("-") && !flags.includes(arg.toLowerCase()))) return undefined;
  const path = singlePath(args);
  return path && /^[\p{L}\p{N} ._:/\\-]+$/u.test(path) ? path : undefined;
}

const GREP_VALUES = ["-m", "--max-count", "-C", "--context", "-A", "--after-context", "-B", "--before-context"];
const RG_VALUES = [
  "-g",
  "--glob",
  "--iglob",
  "-t",
  "--type",
  "--type-add",
  "--type-not",
  "--max-depth",
  ...GREP_VALUES,
];
const PATTERN_FLAGS = ["-e", "--regexp", "-f", "--file"];

function grepLike(cmd: string, args: Args, flags: Args): ParsedCommand {
  let query: string | undefined;
  let literal = false;
  const positions: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (literal || !arg.startsWith("-")) positions.push(arg);
    else if (arg === "--") literal = true;
    else if (PATTERN_FLAGS.includes(arg)) {
      const pattern = args[++i];
      query ??= pattern;
    } else if (/^--(?:regexp|file)=/u.test(arg)) query ??= arg.slice(arg.indexOf("=") + 1);
    else if (flags.includes(arg)) i++;
  }
  return query === undefined ? search(cmd, positions[0], positions[1]) : search(cmd, query, positions[0]);
}

const LIST_FLAGS = new Map<string, Args>([
  ["ls", ["-I", "-w", "--block-size", "--format", "--time-style", "--color", "--quoting-style"]],
  ["eza", ["-I", "--ignore-glob", "--color", "--sort", "--time-style", "--time"]],
  ["tree", ["-L", "-P", "-I", "--charset", "--filelimit", "--sort"]],
  ["du", ["-d", "--max-depth", "-B", "--block-size", "--exclude", "--time-style"]],
]);
const FIND_QUERY = ["-name", "-iname", "-path", "-regex"];
const FD_VALUES = [
  "--type",
  "--extension",
  "--exclude",
  "--max-depth",
  "--maxdepth",
  "--min-depth",
  "--mindepth",
  "--exact-depth",
  "--search-path",
];

function optionsOnly(args: Args): Args {
  const end = args.indexOf("--");
  return end < 0 ? args : args.slice(0, end);
}

function summarizeFind(cmd: string, args: Args): ParsedCommand {
  if (
    args.some((arg) =>
      ["-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprint0", "-fprintf", "-fls"].includes(arg),
    )
  )
    return { type: "unknown", cmd };
  const path = args[0] && !/^(?:-|!$|[()]$)/u.test(args[0]) ? args[0] : undefined;
  const index = args.findIndex((arg) => FIND_QUERY.includes(arg));
  const query = index < 0 ? undefined : args[index + 1];
  return query === undefined ? listFiles(cmd, path) : search(cmd, query, path);
}

function summarizeFd(cmd: string, args: Args): ParsedCommand {
  if (optionsOnly(args).some((arg) => /^-(?:[HIusigFalLp01q]*[xX]|-exec(?:-batch)?(?:=|$))/u.test(arg)))
    return { type: "unknown", cmd };
  const positions = positionalOperands(
    args,
    (arg) => FD_VALUES.includes(arg) || /^-[HIusigFalLp01q]*[dteE]$/u.test(arg),
  );
  const [query, path] = positions;
  return path === undefined && (query === undefined || isPathish(query))
    ? listFiles(cmd, query)
    : search(cmd, query, path);
}

function summarizeListing(executable: string, cmd: string, args: Args): ParsedCommand | undefined {
  const flags = LIST_FLAGS.get(executable === "exa" ? "eza" : executable);
  if (flags) return listFiles(cmd, operands(args, flags)[0]);
  if (executable === "find") return summarizeFind(cmd, args);
  if (executable === "fd" || executable === "fdfind") return summarizeFd(cmd, args);
  if (/^python(?:[23](?:\..*)?)?$/u.test(executable)) {
    const i = args.indexOf("-c");
    if (i >= 0 && /os\.(?:walk|listdir|scandir)|glob\.(?:i?glob)|pathlib\.Path|\.rglob\(/u.test(args[i + 1] ?? ""))
      return listFiles(cmd);
  }
  return undefined;
}

function summarizeSearch(executable: string, cmd: string, args: Args): ParsedCommand | undefined {
  if (["rg", "ripgrep", "rga", "ripgrep-all"].includes(executable)) {
    if (optionsOnly(args).includes("--files")) return listFiles(cmd, operands(args, RG_VALUES)[0]);
    return grepLike(cmd, args, RG_VALUES);
  }
  if (["grep", "egrep", "fgrep"].includes(executable)) return grepLike(cmd, args, GREP_VALUES);
  if (["ag", "ack", "pt"].includes(executable))
    return grepLike(cmd, args, [
      "-G",
      "-g",
      "--file-search-regex",
      "--ignore-dir",
      "--ignore-file",
      "--path-to-ignore",
    ]);
  if (executable === "git" && args[0] === "grep") return grepLike(cmd, args.slice(1), GREP_VALUES);
  if (executable === "git" && args[0] === "ls-files")
    return listFiles(cmd, operands(args.slice(1), ["--exclude", "--exclude-from", "--pathspec-from-file"])[0]);
  return undefined;
}

const NL_VALUES = ["-s", "-w", "-v", "-i", "-b", "-h", "-f", "-l", "-n", "-d"];
const READ_FLAGS = new Map<string, Args>([
  ["cat", []],
  ["more", []],
  ["less", ["-p", "-P", "-x", "-y", "-z", "-j", "--pattern", "--prompt", "--tabs", "--shift", "--jump-target"]],
  ["bat", ["--theme", "--language", "--style", "--terminal-width", "--tabs", "--line-range", "--map-syntax"]],
]);

function readPath(executable: string, args: Args): string | undefined {
  const flags = READ_FLAGS.get(executable === "batcat" ? "bat" : executable);
  if (flags) return singlePath(args, flags);
  if (executable === "head" || executable === "tail") return headTailPath(executable, args);
  if (executable === "sed") return sedReadPath(args);
  if (executable === "awk") return awkDataFile(args);
  if (executable === "nl") return operands(args, NL_VALUES)[0];
  if (executable.toLowerCase() === "get-content") return powershellReadPath(args);
  return undefined;
}

export function summarizeMainTokens(tokens: Args): ParsedCommand {
  const [executable = "", ...args] = tokens;
  const cmd = shlexJoin(tokens);
  return (
    summarizeListing(executable, cmd, args) ??
    summarizeSearch(executable, cmd, args) ??
    read(cmd, readPath(executable, args))
  );
}

const XARGS_VALUES = [
  "-E",
  "-e",
  "-I",
  "-L",
  "-n",
  "-P",
  "-s",
  "-a",
  "--max-args",
  "--max-procs",
  "--replace",
  "--arg-file",
  "--delimiter",
];
const WRITERS = ["rm", "mv", "cp", "chmod", "chown", "touch", "mkdir", "rmdir", "sh", "bash", "zsh"];

function mutatingXargs(args: Args): boolean {
  const [head, ...tail] = operands(args, XARGS_VALUES);
  if (!head) return false;
  const executable = head.split(/[/\\]/u).at(-1)!;
  const options = args.slice(args.indexOf(head) + 1);
  if (executable === "perl" || executable === "ruby") return options.some((arg) => /^(?:-p?i|--in-place)/u.test(arg));
  if (executable === "sed") return sedHasInPlaceFlag(options);
  if (executable === "rg") return optionsOnly(options).some((arg) => /^(?:-r|--replace)/u.test(arg));
  return WRITERS.includes(executable) || (executable === "tee" && tail.length > 0);
}

const FORMATTERS = ["wc", "tr", "cut", "sort", "uniq", "column", "yes", "y", "no", "n", "printf"];

function isSmallFormattingCommand(tokens: Args): boolean {
  const [head = "", ...args] = tokens;
  if (FORMATTERS.includes(head)) return true;
  if (head === "tee") return operands(args).length === 0;
  if (head === "xargs") return !mutatingXargs(args);
  if (head === "awk") return awkDataFile(args) === undefined;
  if (head === "nl") return operands(args, NL_VALUES).length === 0;
  if (head === "sed") return !sedHasInPlaceFlag(args) && sedReadPath(args) === undefined;
  if (head === "head" || head === "tail") return operands(args, ["-n", "-c"]).length === 0;
  return false;
}

export function dropSmallFormattingCommands(parts: readonly ShellPart[]): ShellPart[] {
  return parts.filter((part, i) => {
    const pipe = part.after === "|" || parts[i - 1]?.after === "|";
    const banner = i === 0 && parts.length > 1 && part.words[0] === "printf";
    return !(pipe || banner) || !isSmallFormattingCommand(part.words);
  });
}
