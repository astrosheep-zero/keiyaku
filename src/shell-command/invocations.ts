import {
  literalWord,
  scanInvocationSyntax,
  type Input,
  type InvocationWord,
  type Statement,
  type Syntax,
} from "./invocation-syntax.js";
import { extractBashCommand, extractPowershellCommand, joinPaths, unwrapCommandLine } from "./shells.js";

export type ShellArg = Readonly<{ value: string; literal: boolean }>;
export type ExtractedCommandInvocation = Readonly<{
  program: string;
  executable: string;
  argv: readonly string[];
  args: readonly ShellArg[];
  cwd?: string;
  env?: Readonly<Record<string, string>>;
  stdinText?: string;
  stdinPath?: string;
}>;

type Invocation = Pick<Statement, "words" | "input">;
type ResolvedWord = ShellArg & Pick<InvocationWord, "assignment">;
type Binding = { value: string | undefined; exported: boolean };
type Scope = {
  variables: Map<string, Binding>;
  cwd: string | undefined;
  parent?: { scope: Scope; exportedOnly: boolean };
};
type Prefix = { words: ResolvedWord[]; env: Map<string, string | undefined> };
type Walk = {
  result: ExtractedCommandInvocation[];
  depth: number;
  env: ReadonlyMap<string, string | undefined>;
  powershell: boolean;
  input?: CapturedInput;
};
type CapturedInput = Pick<ExtractedCommandInvocation, "stdinText" | "stdinPath">;
const VARIABLE = /^[a-zA-Z_]\w*$/u;
const MAX_VALUE = 4096;
const MAX_DEPTH = 8;

function binding(scope: Scope, name: string): Binding | undefined {
  const local = scope.variables.get(name);
  if (local || !scope.parent) return local;
  const inherited = binding(scope.parent.scope, name);
  return !scope.parent.exportedOnly || inherited?.exported ? inherited : undefined;
}

function resolve(word: InvocationWord, scope: Scope): ResolvedWord {
  let value = "";
  let literal = true;
  let expanded = false;
  const metadata = word.assignment ? { assignment: word.assignment } : {};
  const limit = MAX_VALUE + (word.assignment ? word.assignment.length + 1 : 0);
  for (const piece of word.pieces) {
    const known = piece.name === undefined ? undefined : binding(scope, piece.name)?.value;
    const chunk = known ?? piece.value;
    expanded ||= known !== undefined;
    if (expanded && value.length + chunk.length > limit) {
      return { value: word.pieces.map((part) => part.value).join(""), literal: false, ...metadata };
    }
    value += chunk;
    if (piece.kind !== "text" && known === undefined) literal = false;
  }
  return { value, literal, ...metadata };
}

function assignedValue(word: ResolvedWord, name: string): string | undefined {
  return word.literal && word.value.length <= name.length + 1 + MAX_VALUE
    ? word.value.slice(name.length + 1)
    : undefined;
}

function setup(statement: Invocation, scope: Scope): boolean {
  const first = statement.words[0];
  const action = first ? flag(resolve(first, scope)) : "";
  const exported = action === "export";
  const unset = action === "unset";
  const settings = exported || unset ? statement.words.slice(1) : statement.words;
  const values = settings.map((entry) => resolve(entry, scope));
  if (
    values.some(
      (word) => !(word.assignment && !unset) && (!(exported || unset) || !word.literal || !VARIABLE.test(word.value)),
    )
  )
    return false;
  for (const word of values) {
    const name = word.assignment ?? word.value;
    const previous = binding(scope, name);
    const value = unset ? undefined : word.assignment ? assignedValue(word, name) : previous?.value;
    scope.variables.set(name, { value, exported: !unset && (exported || previous?.exported === true) });
  }
  return true;
}

function programName(executable: string): string {
  return executable
    .replace(/\\/gu, "/")
    .split("/")
    .at(-1)!
    .replace(/\.exe$/iu, "");
}

function flag(word: ShellArg | undefined): string {
  return word?.literal ? word.value : "";
}

function wrappedProgramIndex(program: string, args: readonly ShellArg[], start: number): number | undefined {
  if (!["env", "command", "nohup", "time", "nice"].includes(program)) return undefined;
  let i = start;
  while (flag(args[i]).startsWith("-")) {
    const option = flag(args[i++]);
    if (option === "--") break;
    if (program === "command" && option === "-p") continue;
    if (program === "time" && option === "-p") continue;
    if (program === "nice" && (option === "-n" || option === "--adjustment") && args[i]) i++;
    else if (program === "nice" && /^-(?:\d+|-adjustment=-?\d+)$/u.test(option)) continue;
    else return undefined;
  }
  return i;
}

function peel(words: ResolvedWord[]): Prefix {
  const env = new Map<string, string | undefined>();
  let i = 0;
  while (i < words.length) {
    const word = words[i]!;
    if (word.assignment) {
      env.set(word.assignment, assignedValue(word, word.assignment));
      i++;
      continue;
    }
    if (!word.literal) break;
    const next = wrappedProgramIndex(programName(word.value), words, i + 1);
    if (next === undefined || next >= words.length) break;
    i = next;
  }
  return { words: words.slice(i), env };
}

function captureInput(input: Input | undefined, scope: Scope): CapturedInput {
  if (!input || input.kind === "opaque") return {};
  if (input.kind === "document") {
    return input.document.text === undefined ? {} : { stdinText: input.document.text };
  }
  const word = resolve(input.word, scope);
  if (input.kind === "string") return { stdinText: `${word.value}\n` };
  return word.literal ? { stdinPath: word.value } : {};
}

function childScope(scope: Scope, env?: Prefix["env"]): Scope {
  const variables = new Map<string, Binding>();
  for (const [name, value] of env ?? []) variables.set(name, { value, exported: true });
  return { cwd: scope.cwd, variables, parent: { scope, exportedOnly: env !== undefined } };
}

function trackDirectory(scope: Scope, words: readonly ResolvedWord[]): void {
  const fence = words.findIndex((word) => flag(word) === "--");
  const target = fence >= 0 ? words[fence + 1] : words.find((word) => !["-L", "-P", "-e"].includes(flag(word)));
  scope.cwd =
    target?.literal && target.value && target.value !== "-" ? joinPaths(scope.cwd ?? "", target.value) : undefined;
}

function invocationScript(words: readonly ResolvedWord[]): { script: string; powershell: boolean } | undefined {
  const argv = words.map((word) => word.value);
  const bash = extractBashCommand(argv.slice(0, 3));
  if (bash && words[1]?.literal && words[2]?.literal) return { script: bash.script, powershell: false };
  const powershell = extractPowershellCommand(argv);
  if (!powershell || words.some((word) => !word.literal)) return undefined;
  return { script: powershell.script, powershell: true };
}

function overrides(env: ReadonlyMap<string, string | undefined>): Pick<ExtractedCommandInvocation, "env"> {
  const record: Record<string, string> = Object.create(null);
  for (const [name, value] of env) if (value !== undefined) record[name] = value;
  return Object.keys(record).length ? { env: record } : {};
}

function collect(statement: Invocation, scope: Scope, walk: Walk): void {
  if (setup(statement, scope)) return;
  const local = peel(statement.words.map((word) => resolve(word, scope)));
  const [head, ...tail] = local.words;
  if (!head?.literal || !head.value) return;
  if (head.value === "cd") {
    trackDirectory(scope, tail);
    return;
  }
  const program = programName(head.value);
  if (!program) return;
  const env = new Map([...walk.env, ...local.env]);
  const input = statement.input === undefined ? (walk.input ?? {}) : captureInput(statement.input, scope);
  const script = invocationScript(local.words);
  if (script && walk.depth < MAX_DEPTH) {
    collectScript(script.script, childScope(scope, local.env), {
      ...walk,
      powershell: script.powershell,
      depth: walk.depth + 1,
      env,
      input,
    });
    return;
  }
  walk.result.push({
    program,
    executable: head.value,
    argv: local.words.map((word) => word.value),
    args: tail.map(({ value, literal }) => ({ value, literal })),
    ...(scope.cwd === undefined ? {} : { cwd: scope.cwd }),
    ...overrides(env),
    ...input,
  });
}

function collectScript(source: string, base: Scope, walk: Walk): void {
  const scopes = [base];
  let suppressed = 0;
  for (const entry of scanInvocationSyntax(source, walk.powershell)) {
    const scope = scopes.at(-1)!;
    const depth = walk.depth + scopes.length - 1;
    if (entry.kind === "(") {
      if (depth >= MAX_DEPTH) suppressed++;
      else scopes.push(childScope(scope));
    } else if (entry.kind === ")") {
      if (suppressed) suppressed--;
      else if (scopes.length > 1) scopes.pop();
    } else if (entry.kind === "command" && !suppressed) collect(entry, scope, { ...walk, depth });
  }
}

/**
 * Read-only UI/telemetry projection in lexical order, not a trace of what the
 * shell will execute. Never use this for sandbox or permission auto-approval,
 * or as shell input for re-execution. Unresolved words retain their spelling;
 * unresolved executables and the internals of substitutions stay opaque.
 * Array input is already argv, so only embedded launcher scripts are lexed.
 */
export function extractCommandInvocations(command: string | readonly string[]): ExtractedCommandInvocation[] {
  const result: ExtractedCommandInvocation[] = [];
  const scope: Scope = { variables: new Map(), cwd: undefined };
  const walk: Walk = { result, depth: 0, env: new Map(), powershell: false };
  if (typeof command === "string") collectScript(command, scope, walk);
  else collect({ words: command.map(literalWord) }, scope, walk);
  return result;
}

function literalValue(word: InvocationWord | undefined): string | undefined {
  return word?.pieces.every(({ kind }) => kind === "text") ? word.pieces.map(({ value }) => value).join("") : undefined;
}

function isLeadingSetup(entry: Syntax): boolean {
  if (entry.kind !== "command" || entry.redirected) return false;
  const { after, words } = entry;
  if ((after !== "&&" && after !== ";" && after !== "\n") || words.some(({ unclosed }) => unclosed)) return false;
  const head = literalValue(words[0]);
  if (head === "set") return /^[-+]/u.test(literalValue(words[1]) ?? "");
  if (head && ["cd", "source", ".", "export", "unset"].includes(head)) return words.length > 1;
  return words.every(({ assignment }) => assignment !== undefined);
}

/** Display-only preview: peel setup without rewriting the remaining command. */
export function extractCommandHeadline(commandLine: string): string {
  const { script, powershell, opaque } = unwrapCommandLine(commandLine);
  const entries = opaque ? [] : scanInvocationSyntax(script, powershell);
  const first = entries.find((entry, i) => i === entries.length - 1 || !isLeadingSetup(entry));
  const tail = entries.at(-1);
  const lastIndex = tail?.kind === "heredoc" ? -2 : -1;
  const last = entries.at(lastIndex);
  const previous = entries.at(lastIndex - 1);
  const guarded =
    previous?.kind === "command" &&
    previous.after === "||" &&
    last?.kind === "command" &&
    !last.redirected &&
    (last.after === undefined || last.after === "\n" || last.after === ";") &&
    last.words.length === 1 &&
    literalValue(last.words[0]) === "true";
  const headline = script.slice(first?.start ?? 0, guarded ? previous.end : undefined);
  const deferred = guarded && tail?.kind === "heredoc" ? script.slice(tail.start, tail.end) : "";
  return `${headline} ${deferred}`.replace(/\s+/gu, " ").trim();
}
