import { CliUsageError, commandGuide } from "../usage.js";
import { scanArgs, type LeafSpec, type LeafToken } from "../scan.js";

import type { CliRequest, PendingRequest, VerbRequest } from "../parse.js";

export type AkumaPromptSource = Readonly<{ kind: "argument"; value: string }> | Readonly<{ kind: "stdin" }>;

export type AkumaAction = keyof typeof AKUMA_COMMAND_SPECS;
type FlagValue = string | true | readonly string[];
const SET_SELECTORS = '(<aku/...> | @name | <kei/...> | "aku/<name-pattern>/<hex-pattern>")...';

function akumaSpec(usage: string, flags: LeafSpec["flags"] = {}, stdin = false): LeafSpec & { stdin: boolean } {
  return { usage, flags: { ...flags, json: "boolean" }, stdin };
}

export const AKUMA_COMMAND_SPECS = {
  report: akumaSpec("report (<text> | -) [--json]", {}, true),
  spawn: akumaSpec(
    "spawn <akuma-name> [--contract <kei/...>] [--repo <path>] [--workdir <path>] [--alias <name>] [--bare] [<prompt> | -]",
    {
      contract: "value",
      alias: "value",
      workdir: "value",
      bare: "boolean",
    },
    true,
  ),
  wait: akumaSpec(`wait ${SET_SELECTORS} [--any | --all] [--duration <duration>] [--repo <path>]`, {
    any: "boolean",
    all: "boolean",
    duration: "value",
  }),
  tell: akumaSpec(
    "tell <aku/...|@name> [--interrupt] [--wait <duration>] (<prompt> | -)",
    { interrupt: "boolean", wait: "value" },
    true,
  ),
  history: akumaSpec(
    [
      "history [<kei/...>] [--before <index> | --since <index>] [--limit <count>]",
      "history <aku/...|@name> [--before <index> | --since <index>] [--limit <count>] [--full]",
      "history [<kei/...>] (<historyId> | --id <historyId>) [--full]",
      "history <aku/...|@name> (<historyId> | --id <historyId> | --answer)",
    ].join("\n"),
    {
      id: "value",
      full: "boolean",
      before: "value",
      since: "value",
      limit: "value",
      answer: "boolean",
    },
  ),
  fork: akumaSpec(
    "fork <aku/...|@name> [--at <historyId>] [--alias <name>] [--bare] [--repo <path>] [<prompt> | -]",
    { at: "value", alias: "value", bare: "boolean" },
    true,
  ),
  surveil: akumaSpec("surveil <aku/...|@name> [--json]"),
  unsurveil: akumaSpec("unsurveil <aku/...|@name> [--json]"),
  kill: akumaSpec('kill (<aku/...> | @name | "aku/<name-pattern>/<hex-pattern>")'),
};

export function isAkumaAction(value: string | undefined): value is AkumaAction {
  return value !== undefined && Object.hasOwn(AKUMA_COMMAND_SPECS, value);
}

function stringFlag(value: FlagValue | undefined, diagnostic: string, fail: (message: string) => never): string {
  if (typeof value !== "string") fail(diagnostic);
  return value as string;
}

function positiveIndex(raw: FlagValue, option: string, fail: (message: string) => never): number {
  if (typeof raw !== "string" || !/^[1-9][0-9]*$/u.test(raw)) fail(`${option} requires a positive integer`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) fail(`${option} exceeds the safe integer range`);
  return value;
}

function parseWait(
  rawSelectors: readonly string[],
  flags: Readonly<Record<string, FlagValue>>,
  output: "text" | "json",
  fail: (message: string) => never,
): VerbRequest<"wait"> {
  if (flags.any === true && flags.all === true) fail("wait --any and --all are mutually exclusive");
  const completion = flags.any === true ? ("any" as const) : flags.all === true ? ("all" as const) : undefined;
  const duration =
    flags.duration === undefined ? undefined : stringFlag(flags.duration, "--duration requires a duration", fail);
  return {
    name: "wait",
    input: {
      selectors: rawSelectors,
      ...(completion === undefined ? {} : { completion }),
      ...(duration === undefined ? {} : { duration }),
    },
    output,
  };
}

function parseHistoryPage(
  flags: Readonly<Record<string, FlagValue>>,
  fail: (message: string) => never,
): Readonly<{ before?: number; since?: number; limit?: number }> {
  if (flags.before !== undefined && flags.since !== undefined)
    fail("history --before and --since are mutually exclusive");
  const page: { before?: number; since?: number; limit?: number } = {};
  for (const key of ["before", "since", "limit"] as const) {
    if (flags[key] !== undefined) page[key] = positiveIndex(flags[key], `--${key}`, fail);
  }
  if (page.limit !== undefined && page.limit > 5_000) fail("--limit must be no greater than 5000");
  return page;
}

function parseHistoryTarget(
  positionals: readonly string[],
  flags: Readonly<Record<string, FlagValue>>,
  fail: (message: string) => never,
): Readonly<{ selector?: string; id?: string }> {
  if (positionals.length > 2) fail("history accepts at most one Contract or Akuma selector and one historyId");
  const singleDecimal = positionals.length === 1 && /^[1-9][0-9]*$/u.test(positionals[0]!);
  const selector = singleDecimal ? undefined : positionals[0];
  const positionalId = singleDecimal ? positionals[0] : positionals[1];
  if (positionalId !== undefined && /^(?:kei\/|aku\/|@)/u.test(positionalId))
    fail("history accepts at most one Contract or Akuma selector and one historyId");
  const flagId =
    flags.id === undefined ? undefined : stringFlag(flags.id, "history --id requires a nonblank historyId", fail);
  if (positionalId !== undefined && flagId !== undefined)
    fail("history accepts a historyId positionally or via --id, not both");
  const id = positionalId ?? flagId;
  return { ...(selector === undefined ? {} : { selector }), ...(id === undefined ? {} : { id }) };
}

function validateFullHistory(contract: boolean, item: string | undefined, fail: (message: string) => never): void {
  if (item === "answer") fail("history --full cannot be combined with --answer");
  if (contract && item === undefined) fail("history --full requires an exact historyId for Contract history");
  if (!contract && item !== undefined) fail("history --full cannot be combined with an exact Akuma historyId");
}

function parseHistory(
  positionals: readonly string[],
  flags: Readonly<Record<string, FlagValue>>,
  output: "text" | "json",
  fail: (message: string) => never,
): VerbRequest<"history"> {
  const { selector, id } = parseHistoryTarget(positionals, flags, fail);
  const bounded = ["before", "since", "limit"].some((key) => flags[key] !== undefined);
  const answer = flags.answer === true;
  if (id !== undefined && (answer || bounded))
    fail("history --id cannot be combined with --answer, --before, --since, or --limit");
  if (answer && bounded) fail("history --answer cannot be combined with --before, --since, or --limit");
  const contract = selector === undefined || selector.startsWith("kei/");
  if (contract && answer) fail("history --answer requires an Akuma");
  const item = id ?? (answer ? "answer" : undefined);
  if (flags.full === true) validateFullHistory(contract, item, fail);
  const page = parseHistoryPage(flags, fail);
  return {
    name: "history",
    input: {
      ...(selector === undefined ? {} : { selector }),
      ...(item === undefined ? {} : { item }),
      ...(flags.full === true ? { full: true } : {}),
      ...page,
    },
    output,
  };
}

function parsePrompted(
  action: "spawn" | "tell" | "fork",
  positionals: readonly string[],
  stdin: boolean,
  fail: (message: string) => never,
): Readonly<{ subject: string; prompt?: AkumaPromptSource }> {
  if (positionals.length === 0)
    fail(action === "spawn" ? "spawn requires an Akuma name" : `${action} requires an Akuma selector`);
  if (positionals.length > 2)
    fail(`${action} accepts at most ${action === "spawn" ? "a name" : "a selector"} and one prompt`);
  const argument = positionals[1];
  if (stdin && argument !== undefined) fail(`${action} accepts either a prompt argument or stdin, not both`);
  if (action === "tell" && !stdin && argument === undefined) fail(`${action} requires a prompt argument or stdin`);
  return {
    subject: positionals[0]!,
    ...(stdin
      ? { prompt: { kind: "stdin" as const } }
      : argument === undefined
        ? {}
        : { prompt: { kind: "argument" as const, value: argument } }),
  };
}

function aliasFlag(value: FlagValue | undefined, fail: (message: string) => never): string | undefined {
  if (value === undefined) return undefined;
  const alias = stringFlag(value, "--alias requires a name", fail);
  return alias.startsWith("@") ? alias : `@${alias}`;
}

function parseFork(
  flags: Readonly<Record<string, FlagValue>>,
  selector: string,
  prompt: AkumaPromptSource | undefined,
  output: "text" | "json",
  fail: (message: string) => never,
): VerbRequest<"fork"> | Extract<PendingRequest, { name: "fork" }> {
  const at = flags.at === undefined ? undefined : stringFlag(flags.at, "--at requires a historyId", fail);
  const alias = aliasFlag(flags.alias, fail);
  const input = {
    selector,
    ...(at === undefined ? {} : { at }),
    ...(alias === undefined ? {} : { alias }),
    ...(flags.bare === true ? { bare: true } : {}),
  };
  return prompt === undefined ? { name: "fork", input, output } : { name: "fork", input, acquire: { prompt }, output };
}

function parseTell(
  flags: Readonly<Record<string, FlagValue>>,
  subject: string,
  prompt: AkumaPromptSource,
  output: "text" | "json",
): Extract<PendingRequest, { name: "tell" }> {
  const input = {
    selector: subject,
    ...(flags.interrupt === true ? { interrupt: true } : {}),
  };
  const wait = typeof flags.wait === "string" ? flags.wait : undefined;
  return { name: "tell", input: { ...input, ...(wait === undefined ? {} : { wait }) }, acquire: { prompt }, output };
}

function parseSpawn(
  flags: Readonly<Record<string, FlagValue>>,
  akumaName: string,
  prompt: AkumaPromptSource | undefined,
  output: "text" | "json",
  fail: (message: string) => never,
): Extract<PendingRequest, { name: "spawn" }> {
  const alias = aliasFlag(flags.alias, fail);
  return {
    name: "spawn",
    input: {
      akumaName,
      ...(typeof flags.contract === "string" ? { contract: flags.contract } : {}),
      ...(alias === undefined ? {} : { alias }),
      ...(typeof flags.workdir === "string" ? { workdir: flags.workdir } : {}),
      ...(flags.bare === true ? { bare: true } : {}),
    },
    acquire: { ...(prompt === undefined ? {} : { prompt }) },
    output,
  };
}

function parseReport(
  positionals: readonly string[],
  stdin: boolean,
  output: "text" | "json",
  fail: (message: string) => never,
): Extract<PendingRequest, { name: "report" }> {
  if (stdin ? positionals.length !== 0 : positionals.length !== 1)
    fail("report requires one text argument or stdin, not both");
  const value = positionals[0];
  if (value !== undefined && value.trim() === "") fail("report requires nonblank text");
  return {
    name: "report",
    input: {},
    output,
    acquire: { prompt: stdin ? { kind: "stdin" } : { kind: "argument", value: value! } },
  };
}

export function parseAkumaCommand(action: AkumaAction, args: readonly LeafToken[]): CliRequest {
  const spec = AKUMA_COMMAND_SPECS[action];
  const fail = (message: string): never => {
    throw new CliUsageError(message, commandGuide(action, spec.usage));
  };
  const { flags, positionals, stdin } = scanArgs(
    args,
    {
      subject: action,
      flags: spec.flags,
      ...(spec.stdin ? { stdin: "prompt" } : {}),
      stdinRefusal: `stdin marker '-' is not valid for ${action}`,
      refused: { "-d": `option -d is not valid for ${action}` },
    },
    fail,
  );
  const output = flags.json === true ? ("json" as const) : ("text" as const);
  if (action === "report") return parseReport(positionals, stdin !== undefined, output, fail);
  if (action === "spawn" || action === "tell" || action === "fork") {
    const parsed = parsePrompted(action, positionals, stdin !== undefined, fail);
    if (action === "spawn") return parseSpawn(flags, parsed.subject, parsed.prompt, output, fail);
    if (action === "fork") return parseFork(flags, parsed.subject, parsed.prompt, output, fail);
    return parseTell(flags, parsed.subject, parsed.prompt!, output);
  }
  if (action === "history") return parseHistory(positionals, flags, output, fail);
  if (positionals.length === 0)
    fail(
      action === "wait"
        ? "wait requires at least one Contract or Akuma selector"
        : `${action} requires an Akuma selector`,
    );
  if (action === "wait") return parseWait(positionals, flags, output, fail);
  if (positionals.length > 1) fail(`${action} accepts one Akuma selector`);
  const selector = positionals[0]!;
  if (action === "kill") return { name: action, input: { selector }, output };
  return { name: "surveil", input: { selector, ...(action === "unsurveil" ? { off: true } : {}) }, output };
}
