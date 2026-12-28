import { isBlankInput } from "./usage.js";

/** One surface's option table, named the way its refusal text names the surface. */
export type ScanFlagKind = "boolean" | "value" | "raw-value" | "repeat" | "raw-repeat";

export type ScanSpec<Reader extends string = string> = Readonly<{
  /** Names this surface in refusal text: `bind`, `spawn`, `debt add`. */
  subject: string;
  flags: Readonly<Record<string, ScanFlagKind>>;
  /** The reader that consumes `-` input; absent makes `-` invalid here. */
  stdin?: Reader;
  /** Refusal text for `-` on a surface that reads no stdin. */
  stdinRefusal: string;
  /** Option whose `-` value is stdin input, named as the reader it selects. */
  stdinValue?: Reader;
  /** Tokens this surface refuses everywhere, each with its own option-position refusal text. */
  refused?: Readonly<Record<string, string>>;
}>;

export type ScannedArgs<Reader extends string = string> = Readonly<{
  flags: Record<string, string | true | readonly string[]>;
  positionals: readonly string[];
  stdin?: Reader;
}>;

/** The one `-` reader for this invocation; a second `-` is the duplicate refusal. */
function selectStdin<Reader extends string>(
  spec: ScanSpec<Reader>,
  stdin: Reader | undefined,
  fail: (message: string) => never,
): Reader {
  if (spec.stdin === undefined) fail(spec.stdinRefusal);
  if (stdin !== undefined) fail("stdin marker '-' may appear only once");
  return spec.stdin;
}

/** A value token this surface refuses: `-`, or one of its own refused tokens. */
function refusedValue(kind: ScanFlagKind, value: string, spec: ScanSpec): boolean {
  if (kind === "raw-value") return false;
  return value === "-" || spec.refused?.[value] !== undefined;
}

function looksLikeOptionToken(value: string, spec: ScanSpec): boolean {
  if (value === "--") return true;
  if (!value.startsWith("--")) return false;
  const equals = value.indexOf("=");
  const name = equals >= 0 ? value.slice(2, equals) : value.slice(2);
  return spec.flags[name] !== undefined;
}

type OptionInput = Readonly<{
  token: string;
  name: string;
  kind: ScanFlagKind;
  value: string | undefined;
  inline: boolean;
}>;

/** The admitted value after `--name` (or inline `--name=value`): absent, known-option, and blank values carry their own refusals. */
function optionValue(option: OptionInput, spec: ScanSpec, fail: (message: string) => never): string {
  const { token, kind, value, inline } = option;
  if (kind === "raw-repeat") {
    if (value === undefined) fail(`${token} requires a value`);
    return value;
  }
  if (value === undefined || (!inline && looksLikeOptionToken(value, spec)) || refusedValue(kind, value, spec))
    fail(`${token} requires a value`);
  if (kind !== "raw-value" && isBlankInput(value)) fail(`${token} requires a nonblank value`);
  return value;
}

/** One `--name` or `--name=value` option: a boolean, a repeated value, or a single value. Returns its consumed extra tokens. */
function assignOption(
  option: OptionInput,
  spec: ScanSpec,
  flags: Record<string, string | true | readonly string[]>,
  fail: (message: string) => never,
): number {
  const { token, name, kind, inline } = option;
  const repeatable = kind === "repeat" || kind === "raw-repeat";
  if (flags[name] !== undefined && !repeatable) fail(`duplicate option: ${token}`);
  if (kind === "boolean") {
    if (inline) fail(`option ${token} does not take a value`);
    flags[name] = true;
    return 0;
  }
  const admitted = optionValue(option, spec, fail);
  flags[name] = repeatable ? [...(Array.isArray(flags[name]) ? flags[name] : []), admitted] : admitted;
  return inline ? 0 : 1;
}

function splitLongOption(token: string): Readonly<{ name: string; optionToken: string; inlineValue?: string }> {
  const equals = token.indexOf("=");
  if (equals < 0) return { name: token.slice(2), optionToken: token };
  const name = token.slice(2, equals);
  return { name, optionToken: `--${name}`, inlineValue: token.slice(equals + 1) };
}

function scanLongOption<Reader extends string>(
  token: string,
  next: string | undefined,
  spec: ScanSpec<Reader>,
  state: { flags: Record<string, string | true | readonly string[]>; stdin: Reader | undefined },
  fail: (message: string) => never,
): number {
  const { name, optionToken, inlineValue } = splitLongOption(token);
  const kind = spec.flags[name];
  if (kind === undefined) fail(`option ${token} is not valid for ${spec.subject}`);
  const inline = inlineValue !== undefined;
  const value = inline ? inlineValue : kind === "boolean" ? undefined : next;
  if (spec.stdinValue !== undefined && spec.stdinValue === name && value === "-") {
    if (state.stdin !== undefined) fail("stdin marker '-' may appear only once");
    state.flags[name] = "";
    state.stdin = spec.stdinValue;
    return inline ? 0 : 1;
  }
  return assignOption({ token: optionToken, name, kind, value, inline }, spec, state.flags, fail);
}

/**
 * One argument scan for every CLI grammar: `--name value` / `--name=value` options, `--` positional-only mode,
 * `-` stdin, and the surface's own refusal text. A refused token is refused in option position with
 * its own text, and in value position as the missing-value refusal.
 */
export function scanArgs<Reader extends string = string>(
  argv: readonly string[],
  spec: ScanSpec<Reader>,
  fail: (message: string) => never,
): ScannedArgs<Reader> {
  const state: { flags: Record<string, string | true | readonly string[]>; stdin: Reader | undefined } = {
    flags: {},
    stdin: undefined,
  };
  const positionals: string[] = [];
  let positionalOnly = false;
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (!positionalOnly && token === "--") {
      positionalOnly = true;
      continue;
    }
    if (!positionalOnly && spec.refused?.[token] !== undefined) fail(spec.refused[token]!);
    if (!positionalOnly && token === "-") {
      state.stdin = selectStdin(spec, state.stdin, fail);
      continue;
    }
    if (positionalOnly || !token.startsWith("--")) {
      if (isBlankInput(token)) fail(`${spec.subject} requires a nonblank value`);
      positionals.push(token);
      continue;
    }
    index += scanLongOption(token, argv[index + 1], spec, state, fail);
  }
  return { flags: state.flags, positionals, ...(state.stdin === undefined ? {} : { stdin: state.stdin }) };
}
