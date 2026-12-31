import { parseWordOnlyCommandsSequence, readShellWord } from "./shlex.js";

type ShellInvocation = Readonly<{ shell: string; script: string }>;
type ShellType = "zsh" | "bash" | "sh" | "powershell";

function detectShellType(path: string): ShellType | undefined {
  const name = path
    .split(/[/\\]/u)
    .at(-1)
    ?.toLowerCase()
    .replace(/\.exe$/u, "");
  if (name === "pwsh" || name === "powershell") return "powershell";
  if (name === "zsh" || name === "bash" || name === "sh") return name;
  return undefined;
}

function isBashFlag(flag: string | undefined): boolean {
  return flag === "-c" || flag === "-lc";
}

export function extractBashCommand(command: readonly string[]): ShellInvocation | null {
  const [shell, flag, script] = command;
  if (command.length !== 3 || shell === undefined || script === undefined || !isBashFlag(flag)) return null;
  const type = detectShellType(shell);
  return type && type !== "powershell" ? { shell, script } : null;
}

const PS_SWITCHES = new Set(["-nologo", "-noprofile", "-noninteractive"]);

function powershellScriptIndex(args: Iterable<string>): number | undefined {
  const flags = args[Symbol.iterator]();
  let index = 1;
  for (let item = flags.next(); !item.done; item = flags.next(), index++) {
    const flag = item.value.toLowerCase();
    if (flag === "-command" || flag === "-c") return index + 1;
    if (flag === "-executionpolicy") {
      const value = flags.next();
      if (value.done || value.value.startsWith("-")) return undefined;
      index++;
    } else if (!PS_SWITCHES.has(flag)) return undefined;
  }
  return undefined;
}

export function extractPowershellCommand(command: readonly string[]): ShellInvocation | null {
  const shell = command[0];
  if (shell === undefined || detectShellType(shell) !== "powershell") return null;
  const index = powershellScriptIndex(command.slice(1));
  const script = index === undefined ? undefined : command[index];
  return script === undefined ? null : { shell, script };
}

export function extractShellCommand(command: readonly string[]): ShellInvocation | null {
  return extractBashCommand(command) ?? extractPowershellCommand(command);
}

function* launcherArgs(line: string, start: number, ends: number[]): Iterable<string> {
  for (let offset = start; ; ) {
    const index = offset + (/^\s*/u.exec(line.slice(offset))?.[0].length ?? 0);
    if (index === line.length) return;
    const word = readShellWord(line, index);
    if (!word) return;
    ends.push(word.end);
    yield word.value;
    offset = word.end;
  }
}

/** Some providers flatten argv or cut the script before the closing launcher quote. */
export function unwrapCommandLine(line: string): Readonly<{ script: string; powershell: boolean; opaque?: true }> {
  const script = line.trim();
  const executable = readShellWord(script, 0);
  const raw = script.slice(0, executable?.end);
  const type = detectShellType(raw) ?? detectShellType(executable?.value ?? "");
  const plain = { script, powershell: false };
  if (!executable || !type) return plain;
  const ends: number[] = [];
  const args = launcherArgs(script, executable.end, ends)[Symbol.iterator]();
  const powershell = type === "powershell";
  const index = powershell
    ? powershellScriptIndex({ [Symbol.iterator]: () => args })
    : isBashFlag(args.next().value)
      ? 2
      : undefined;
  if (index === undefined) return plain;
  const body = script.slice(ends[index - 2]).trimStart();
  if (!body.startsWith("'") && !body.startsWith('"')) return { script: body, powershell };
  const word = readShellWord(body, 0, "preview")!;
  if (body.slice(word.end).trim()) return { ...plain, opaque: true };
  return { script: word.value, powershell, ...(word.dynamic ? { opaque: true } : {}) };
}

export function tokenizePowershellCommand(script: string): string[] {
  const normalized = script.replace(/\\/gu, "/");
  const parts = parseWordOnlyCommandsSequence(normalized);
  if (parts?.length !== 1 || parts[0]!.after !== undefined) return [];
  const [executable, ...args] = parts[0]!.words;
  if (!executable || !["get-content", "gc", "type"].includes(executable.toLowerCase())) return [];
  if (args.some((arg) => !normalized.includes(arg))) return [];
  return ["Get-Content", ...args];
}

export function shortDisplayPath(path: string): string {
  const trimmed = path.replace(/\\/gu, "/").replace(/\/+$/u, "");
  const generic = ["build", "dist", "node_modules", "src"];
  return trimmed.split("/").findLast((part) => part && !generic.includes(part)) ?? trimmed;
}

export function isAbsLike(path: string): boolean {
  return /^(?:\/|[a-z]:[/\\]|\\\\)/iu.test(path);
}

export function joinPaths(base: string, relative: string): string {
  if (!base || isAbsLike(relative)) return relative;
  const separator = base.includes("\\") && !base.includes("/") ? "\\" : "/";
  return /[/\\]$/u.test(base) ? base + relative : base + separator + relative;
}

export function isPathish(path: string): boolean {
  return path === "." || path === ".." || /[/\\]/u.test(path);
}
