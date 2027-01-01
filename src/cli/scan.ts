import { isBlankInput } from "./usage.js";

export type ScanFlagKind = "boolean" | "value" | "raw-value" | "repeat" | "raw-repeat";
type Flags = Record<string, string | true | readonly string[]>;
type Refuse = (message: string) => never;
export type LeafSpec = Readonly<{ usage: string; flags: Readonly<Record<string, ScanFlagKind>> }>;
export type ScanSpec<Reader extends string = string> = Readonly<{
  subject: string;
  flags: LeafSpec["flags"];
  stdin?: Reader;
  stdinRefusal: string;
  stdinValue?: Reader;
  refused?: Readonly<Record<string, string>>;
}>;

export type ScannedArgs<Reader extends string = string> = Readonly<{
  flags: Flags;
  positionals: readonly string[];
  stdin?: Reader;
}>;

type LongOption = Readonly<{ name: string; inline?: string }>;
type OwnedOption = LongOption & Readonly<{ value: string | undefined }>;
export type LeafToken = Readonly<{ token: string; literal?: true; option?: OwnedOption | undefined }>;

export function longOption(token: string): LongOption | undefined {
  if (!token.startsWith("--") || token === "--") return undefined;
  const equals = token.indexOf("=");
  return equals < 0 ? { name: token.slice(2) } : { name: token.slice(2, equals), inline: token.slice(equals + 1) };
}

export function ownOption(
  option: LongOption | undefined,
  leaf: LeafSpec | undefined,
  next: () => string | undefined,
): OwnedOption | undefined {
  if (option === undefined) return undefined;
  const kind = flagKind(leaf?.flags, option.name);
  return { ...option, value: option.inline ?? (kind !== undefined && kind !== "boolean" ? next() : undefined) };
}

function flagKind(flags: LeafSpec["flags"] | undefined, name: string): ScanFlagKind | undefined {
  return flags !== undefined && Object.hasOwn(flags, name) ? flags[name] : undefined;
}

function storeOption(option: OwnedOption, kind: ScanFlagKind, flags: Flags, spec: ScanSpec, fail: Refuse): void {
  const { name, inline, value } = option;
  const flag = `--${name}`;
  const repeatable = kind === "repeat" || kind === "raw-repeat";
  if (!repeatable && flags[name] !== undefined) fail(`duplicate option: ${flag}`);
  if (kind === "boolean") {
    if (inline !== undefined) fail(`option ${flag} does not take a value`);
    flags[name] = true;
    return;
  }
  if (value === undefined || (kind !== "raw-repeat" && invalidValue(value, option, kind, spec)))
    fail(`${flag} requires a value`);
  if (kind !== "raw-repeat" && kind !== "raw-value" && isBlankInput(value)) fail(`${flag} requires a nonblank value`);
  flags[name] = repeatable ? [...repeatedFlag(flags, name), value] : value;
}

function invalidValue(value: string, option: LongOption, kind: ScanFlagKind, spec: ScanSpec): boolean {
  if (kind !== "raw-value" && (value === "-" || spec.refused?.[value] !== undefined)) return true;
  if (option.inline !== undefined) return false;
  const next = longOption(value);
  return value === "--" || (next !== undefined && flagKind(spec.flags, next.name) !== undefined);
}

/** Interpret already-owned tokens; globals and help never see a leaf's value as a flag. */
export function scanArgs<Reader extends string>(
  tokens: readonly LeafToken[],
  spec: ScanSpec<Reader>,
  fail: Refuse,
): ScannedArgs<Reader> {
  const flags: Flags = {};
  const positionals: string[] = [];
  let stdin: Reader | undefined;
  const readStdin = (reader: Reader | undefined): void => {
    if (reader === undefined) fail(spec.stdinRefusal);
    if (stdin !== undefined) fail("stdin marker '-' may appear only once");
    stdin = reader;
  };
  for (const { token, literal, option } of tokens) {
    if (!literal && token === "--") continue;
    if (!literal && spec.refused?.[token] !== undefined) fail(spec.refused[token]!);
    if (!literal && token === "-") {
      readStdin(spec.stdin);
    } else if (option === undefined) {
      if (isBlankInput(token)) fail(`${spec.subject} requires a nonblank value`);
      positionals.push(token);
    } else {
      const { name } = option;
      const kind = flagKind(spec.flags, name);
      if (kind === undefined) fail(`option ${token} is not valid for ${spec.subject}`);
      if (spec.stdinValue === name && option.value === "-") {
        readStdin(spec.stdinValue);
        flags[name] = "";
      } else storeOption(option, kind, flags, spec, fail);
    }
  }
  return { flags, positionals, ...(stdin === undefined ? {} : { stdin }) };
}

export function repeatedFlag(flags: Readonly<Flags>, name: string): readonly string[] {
  const value = flags[name];
  return typeof value === "string" ? [value] : value === undefined || value === true ? [] : value;
}

export function editPairs(flags: Readonly<Flags>, stdin: boolean, fail: Refuse) {
  const olds = repeatedFlag(flags, "old");
  const news = repeatedFlag(flags, "new");
  if (stdin && (olds.length > 0 || news.length > 0)) fail("stdin '-' cannot be combined with --old or --new");
  if (olds.length !== news.length) fail("--old and --new must be paired");
  if (olds.some((old) => old.length === 0)) fail("--old requires a nonempty value");
  return olds.length === 0 ? undefined : olds.map((old, index) => ({ oldText: old, newText: news[index]! }));
}
