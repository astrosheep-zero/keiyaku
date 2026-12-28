import {
  CliUsageError,
  commonInvocationOptions,
  DEBT_FAMILY_USAGE_GUIDE,
  unknownCommandGuide,
  type CliUsageGuide,
} from "../usage.js";
import { scanArgs, type ScanFlagKind, type ScanSpec, type ScannedArgs } from "../scan.js";
import type { DebtId, DebtPriority, DebtState } from "../../debt/index.js";
import type { CliRequest } from "../parse.js";

export type DebtAction = "add" | "doctor" | "update";
type DebtStdin = "document" | "body" | "edits";

type DebtCommandSpec = Readonly<{
  arity: readonly [minimum: number, maximum: number];
  flags: Readonly<Record<string, ScanFlagKind>>;
  stdin?: "document" | "edits";
  usage: string;
  purpose: string;
  details?: string;
}>;

const COMMON = { json: "boolean" } as const;
const DEBT_COMMAND_SPECS: Readonly<Record<DebtAction, DebtCommandSpec>> = {
  add: {
    arity: [0, 1],
    stdin: "document",
    flags: {
      ...COMMON,
      priority: "value",
      needs: "raw-value",
      body: "raw-value",
    },
    usage: `debt add <TITLE> [--priority 0..3] [--needs <debt/...,debt/...>] [--body <text>|-]
debt add -`,
    purpose: "Create open work from flags or a Debt document on stdin.",
    details:
      "The stdin document is Markdown starting with '# <title>' or YAML front matter (title, priority, needs) followed by a body. --body - reads the body from stdin. --needs takes one comma-separated value.",
  },
  doctor: {
    arity: [0, 0],
    flags: COMMON,
    usage: "debt doctor",
    purpose: "Check Debts for inconsistencies without changing them.",
  },
  update: {
    arity: [1, 1],
    stdin: "edits",
    flags: {
      ...COMMON,
      title: "value",
      body: "raw-value",
      old: "raw-repeat",
      new: "raw-repeat",
      note: "raw-value",
      state: "value",
      priority: "value",
      needs: "raw-value",
    },
    usage: `debt update <debt/...> [--title <text>] [--body <text>|- | (--old <text> --new <text>)... | -]
  [--note <text>] [--state open|done|drop]
  [--priority 0..3] [--needs <debt/...,debt/...>]`,
    purpose: "Replace a Debt's fields, apply exact body edits, or change its disposition.",
    details: [
      "Omitted fields are preserved. --needs replaces prerequisites with one comma-separated value.",
      '--body "", --note "", and --needs "" clear their fields; --body - reads replacement text from stdin.',
      "For targeted body edits (mutually exclusive with --body), pass repeatable --old <text> --new <text> pairs,",
      'or pass - to read a JSON array of {"old":"...","new":"..."} objects from stdin.',
    ].join("\n"),
  },
};

export function isDebtAction(value: string | undefined): value is DebtAction {
  return value !== undefined && Object.hasOwn(DEBT_COMMAND_SPECS, value);
}

export function debtFlags(action: DebtAction): Readonly<Record<string, ScanFlagKind>> {
  return DEBT_COMMAND_SPECS[action].flags;
}

export function renderDebtHelp(action?: DebtAction): string {
  if (action !== undefined) {
    const spec = DEBT_COMMAND_SPECS[action];
    return `${spec.purpose}\n\n${renderDebtUsage(action)}${spec.details === undefined ? "" : `\n\n${spec.details}`}`;
  }
  const nameWidth = Math.max(...Object.keys(DEBT_COMMAND_SPECS).map((name) => name.length));
  return [
    "usage  keiyaku debt <command> ...",
    "      keiyaku debt <command> --help   shows that command's complete usage",
    "",
    ...Object.entries(DEBT_COMMAND_SPECS).map(([name, spec]) => `  ${name.padEnd(nameWidth)}  ${spec.purpose}`),
  ].join("\n");
}

function renderDebtUsage(action: DebtAction): string {
  return debtUsage(action)
    .split("\n")
    .map((line, index) => `${index === 0 ? "usage  " : "      "}${line.trimStart()}`)
    .join("\n");
}

function debtUsage(action: DebtAction): string {
  const usage = DEBT_COMMAND_SPECS[action].usage;
  const lines = usage.split("\n").map((line, index) => {
    if (index === 0 || line.trimStart().startsWith("debt ")) return `keiyaku ${line.trim()}`;
    return line.trim();
  });
  return [...lines, commonInvocationOptions(usage)].join("\n");
}

export function debtUsageGuide(action: DebtAction): CliUsageGuide {
  return {
    scope: `keiyaku debt ${action}`,
    accepts: debtUsage(action),
    help: `keiyaku debt ${action} --help`,
  };
}

type ScannedDebt = ScannedArgs<DebtStdin>;

/** One scan spec per Debt action: `-` reads document or JSON edits, and `--body -` reads body text. */
function scanSpec(action: DebtAction, spec: DebtCommandSpec): ScanSpec<DebtStdin> {
  return {
    subject: `debt ${action}`,
    flags: spec.flags,
    ...(spec.stdin === undefined ? {} : { stdin: spec.stdin }),
    stdinRefusal: "stdin marker '-' is not valid here",
    ...(action === "update" || action === "add" ? { stdinValue: "body" } : {}),
  };
}

function repeatedFlag(flags: ScannedDebt["flags"], name: string): readonly string[] {
  const value = flags[name];
  if (value === undefined || value === true) return [];
  return typeof value === "string" ? [value] : value;
}

function validateUpdate(scanned: ScannedDebt, fail: (message: string) => never): void {
  const { flags, stdin } = scanned;
  const olds = repeatedFlag(flags, "old");
  const news = repeatedFlag(flags, "new");
  if (stdin === "edits" && (olds.length > 0 || news.length > 0))
    fail("stdin '-' cannot be combined with --old or --new");
  if (olds.length !== news.length) fail("--old and --new must be paired");
  if (olds.some((item) => item.length === 0)) fail("--old requires a nonempty value");
  if ((flags.body !== undefined || stdin === "body") && (olds.length > 0 || stdin === "edits"))
    fail("--body cannot be combined with --old/--new or stdin '-' edits");
  if (stdin === undefined && Object.keys(flags).every((name) => name === "json"))
    fail("debt update requires at least one update option");
}

function validateDebtScan(action: DebtAction, scanned: ScannedDebt, fail: (message: string) => never): void {
  const spec = DEBT_COMMAND_SPECS[action],
    { positionals, flags, stdin } = scanned;
  if (positionals.length < spec.arity[0])
    fail(spec.arity[1] === 1 ? `debt ${action} requires a DebtId` : `debt ${action} requires at least one DebtId`);
  if (positionals.length > spec.arity[1])
    fail(
      spec.arity[1] === 0
        ? `debt ${action} accepts no positional arguments`
        : `debt ${action} accepts at most ${spec.arity[1]} positional argument${spec.arity[1] === 1 ? "" : "s"}`,
    );
  if (action === "add" && (stdin === "document") === (positionals.length === 1))
    fail("debt add requires either TITLE or '-' input");
  if (action === "add" && stdin === "document" && Object.keys(flags).some((name) => name !== "json"))
    fail("debt add document input owns its creation fields");
  if (action === "update") {
    validateUpdate(scanned, fail);
  }
}

function debtCommonFields(flags: ScannedDebt["flags"], fail: (message: string) => never) {
  const value = (name: string): string | undefined =>
    typeof flags[name] === "string" ? (flags[name] as string) : undefined;
  const priority = value("priority");
  if (priority !== undefined && !/^[0-3]$/u.test(priority)) fail("--priority requires 0, 1, 2, or 3");
  const needs = value("needs");
  return {
    value,
    fields: {
      ...(priority === undefined ? {} : { priority: Number(priority) as DebtPriority }),
      ...(needs === undefined
        ? {}
        : { needs: needs === "" ? [] : (needs.split(",").map((item) => item.trim()) as DebtId[]) }),
    },
  };
}

function parseDebtUpdate(scanned: ScannedDebt, output: "json" | "text", fail: (message: string) => never): CliRequest {
  const { flags, positionals, stdin } = scanned;
  const { value, fields } = debtCommonFields(flags, fail);
  const title = value("title"),
    body = value("body"),
    note = value("note"),
    state = value("state") as DebtState | undefined;
  const olds = repeatedFlag(flags, "old");
  const news = repeatedFlag(flags, "new");
  const edits = olds.length === 0 ? undefined : olds.map((old, index) => ({ old, new: news[index]! }));
  const input = {
    debt: positionals[0]!,
    ...fields,
    ...(title === undefined ? {} : { title }),
    ...(body === undefined || stdin === "body" ? {} : { body }),
    ...(edits === undefined ? {} : { edits }),
    ...(note === undefined ? {} : { note }),
    ...(state === undefined ? {} : { state }),
  };
  if (stdin === "body") return { name: "debt.update", input, acquire: { body: true }, output };
  if (stdin === "edits") return { name: "debt.update", input, acquire: { edits: true }, output };
  return { name: "debt.update", input, output };
}

export function parseDebtCommand(argv: readonly string[]): CliRequest {
  const candidate = argv[0];
  if (!isDebtAction(candidate)) {
    throw new CliUsageError(
      `unknown debt command: ${candidate ?? ""}`,
      unknownCommandGuide(DEBT_FAMILY_USAGE_GUIDE, candidate ?? ""),
    );
  }
  const action = candidate;
  const fail = (message: string): never => {
    throw new CliUsageError(message, debtUsageGuide(action));
  };
  const scanned = scanArgs(argv, scanSpec(action, DEBT_COMMAND_SPECS[action]), fail);
  validateDebtScan(action, scanned, fail);
  const { flags, positionals, stdin } = scanned;
  const output = flags.json === true ? "json" : "text";
  if (action === "doctor") return { name: "debt.doctor", input: {}, output };
  if (action === "update") return parseDebtUpdate(scanned, output, fail);
  if (stdin === "document") return { name: "debt.addDocument", input: {}, acquire: { markdown: true }, output };
  const { value, fields } = debtCommonFields(flags, fail);
  const body = value("body");
  const base = { title: positionals[0]!, ...fields };
  return stdin === "body"
    ? { name: "debt.add", input: base, acquire: { body: true }, output }
    : { name: "debt.add", input: { ...base, ...(body === undefined ? {} : { body }) }, output };
}
