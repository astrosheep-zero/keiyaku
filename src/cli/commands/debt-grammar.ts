import { CliUsageError, commandGuide, renderLeafHelp } from "../usage.js";
import { editPairs, scanArgs, type LeafSpec, type LeafToken, type ScannedArgs } from "../scan.js";
import type { DebtId, DebtPriority, DebtState } from "../../debt/index.js";
import type { CliRequest } from "../parse.js";

export type DebtAction = "add" | "doctor" | "update";
type DebtStdin = "document" | "body" | "edits";

export const DEBT_COMMAND_SPECS = {
  add: {
    stdin: "document",
    flags: {
      json: "boolean",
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
    stdin: undefined,
    flags: { json: "boolean" },
    usage: "debt doctor",
    purpose: "Check Debts for inconsistencies without changing them.",
  },
  update: {
    stdin: "edits",
    flags: {
      json: "boolean",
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
} as const satisfies Readonly<Record<DebtAction, LeafSpec & { stdin: DebtStdin | undefined }>>;

export function isDebtAction(value: string | undefined): value is DebtAction {
  return value !== undefined && Object.hasOwn(DEBT_COMMAND_SPECS, value);
}

export function renderDebtHelp(action?: DebtAction): string {
  if (action !== undefined) return renderLeafHelp(`debt ${action}`, DEBT_COMMAND_SPECS[action]);
  const nameWidth = Math.max(...Object.keys(DEBT_COMMAND_SPECS).map((name) => name.length));
  return [
    "usage  keiyaku debt <command> ...",
    "      keiyaku debt <command> --help   shows that command's complete usage",
    "",
    ...Object.entries(DEBT_COMMAND_SPECS).map(([name, spec]) => `  ${name.padEnd(nameWidth)}  ${spec.purpose}`),
  ].join("\n");
}

type ScannedDebt = ScannedArgs<DebtStdin>;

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
  const edits = editPairs(flags, stdin === "edits", fail);
  if (flags.body !== undefined && (edits !== undefined || stdin === "edits"))
    fail("--body cannot be combined with --old/--new or stdin '-' edits");
  if (stdin === undefined && Object.keys(flags).every((name) => name === "json"))
    fail("debt update requires at least one update option");
  const { value, fields } = debtCommonFields(flags, fail);
  const title = value("title");
  const body = value("body");
  const note = value("note");
  const state = value("state") as DebtState | undefined;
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

export function parseDebtCommand(action: DebtAction, args: readonly LeafToken[]): CliRequest {
  const path = `debt ${action}`;
  const spec = DEBT_COMMAND_SPECS[action];
  const fail = (message: string): never => {
    throw new CliUsageError(message, commandGuide(path, spec.usage));
  };
  const scanned = scanArgs<DebtStdin>(
    args,
    {
      subject: path,
      flags: spec.flags,
      ...(spec.stdin === undefined ? {} : { stdin: spec.stdin, stdinValue: "body" }),
      stdinRefusal: "stdin marker '-' is not valid here",
    },
    fail,
  );
  const { flags, positionals, stdin } = scanned;
  const output = flags.json === true ? "json" : "text";
  if (action === "doctor") {
    if (positionals.length > 0) fail("debt doctor accepts no positional arguments");
    return { name: "debt.doctor", input: {}, output };
  }
  if (positionals.length > 1) fail(`${path} accepts at most 1 positional argument`);
  if (action === "update") {
    if (positionals.length === 0) fail("debt update requires a DebtId");
    return parseDebtUpdate(scanned, output, fail);
  }
  if ((stdin === "document") === (positionals.length === 1)) fail("debt add requires either TITLE or '-' input");
  if (stdin === "document") {
    if (Object.keys(flags).some((name) => name !== "json")) fail("debt add document input owns its creation fields");
    return { name: "debt.addDocument", input: {}, acquire: { markdown: true }, output };
  }
  const { value, fields } = debtCommonFields(flags, fail);
  const body = value("body");
  const base = { title: positionals[0]!, ...fields };
  return stdin === "body"
    ? { name: "debt.add", input: base, acquire: { body: true }, output }
    : { name: "debt.add", input: { ...base, ...(body === undefined ? {} : { body }) }, output };
}
