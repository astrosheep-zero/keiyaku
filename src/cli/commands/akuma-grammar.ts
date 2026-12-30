import { CliUsageError, commandGuide, usageLine, type CliUsageGuide } from "../usage.js";
import { scanArgs, type ScanFlagKind, type ScanSpec } from "../scan.js";

import type { CliRequest, PendingRequest, VerbRequest } from "../parse.js";

export type AkumaPromptSource = Readonly<{ kind: "argument"; value: string }> | Readonly<{ kind: "stdin" }>;

export type AkumaAction = keyof typeof AKUMA_COMMAND_SPECS;
type FlagValue = string | true | readonly string[];
type AkumaCommandSpec = Readonly<{
  arity: number | "optional" | "one-or-more";
  stdin: boolean;
  flags: Readonly<Record<string, ScanFlagKind>>;
  usage: string;
  purpose: string;
  details?: string;
}>;

const SET_SELECTORS = '(<aku/...> | @name | <kei/...> | "aku/<name-pattern>/<hex-pattern>")...';
const SET_DETAILS =
  "Globs contain * and use lowercase hex digits or * in the suffix. --repo requires at least one Contract (kei/...) selector.";

const AKUMA_COMMAND_SPECS = {
  report: {
    arity: 1,
    stdin: true,
    flags: { json: "boolean" },
    usage: "report (<text> | -) [--json]",
    purpose: "Report progress to the current surveillance audience and keep working.",
    details:
      "Give <text> as one argument, or - to read stdin. Works only from inside a running Akuma. It does not end your turn or replace your final answer.",
  },
  spawn: {
    arity: 1,
    stdin: true,
    flags: {
      contract: "value",
      alias: "value",
      workdir: "value",
      bare: "boolean",
      json: "boolean",
    },
    usage:
      "spawn <akuma-name> [--contract <kei/...>] [--repo <path>] [--workdir <path>] [--alias <name>] [--bare] [<prompt> | -]",
    purpose: "Spawn a new Akuma and subscribe to its notifications.",
    details: [
      "Use keiyaku ls aku/ to list available Akuma names.",
      "Omit the prompt to birth without a Tell; otherwise give <prompt> as one argument, or use - to read stdin.",
      "--bare omits Keiyaku's runtime instruction section for this birth and its later execution; personality, tools, permissions, and report remain unchanged.",
      "Generic ACP needs --bare: it has no verified native runtime-instruction channel. Existing sessions without the section are not retrofitted; ordinary resume retains existing native instructions.",
      "Returns clean birth and, with a prompt, confirmed submission to its exact Turn. Does not wait for an answer.",
      "--contract records an association and defaults --workdir to that Contract's appointed worktree (pass --workdir explicitly to override). --repo requires --contract.",
      "--workdir selects where the Akuma works; relative paths resolve from the invocation directory selected by -C/--cwd, or the process cwd when omitted. Without --workdir, a --contract spawn uses the Contract's worktree and a contract-free spawn uses the invocation directory.",
      "--alias <name> gives the new Akuma the selector @name instead of aku/<id>; an existing @name is reassigned to this Akuma.",
    ].join("\n"),
  },
  wait: {
    arity: "one-or-more",
    stdin: false,
    flags: { any: "boolean", all: "boolean", duration: "value", json: "boolean" },
    usage: `wait ${SET_SELECTORS} [--any | --all] [--duration <duration>] [--repo <path>]`,
    purpose: "Wait for Contract changes, Akuma completion, or new Akuma progress reports.",
    details: [
      "Select Contracts and Akumas together or separately. Contract IDs wait for their next journal change or terminal state, not associated Akumas. One optional bound and any/all mode cover the whole selection.",
      "The default mode is any; --all waits for every selected member. Each Contract starts from its current journal head; already accepted or abandoned Contracts complete immediately.",
      SET_DETAILS,
      "Already completed Akumas count immediately. Omit --duration to wait without a time limit; --duration 0ms takes one initial snapshot. The bound never stops work.",
      "A new progress report can interrupt either mode without satisfying any member. The reporting member carries its report/<n> address; history reads the full report.",
      "With --json stdout carries the native result document.",
    ].join("\n"),
  },
  tell: {
    arity: 1,
    stdin: true,
    flags: { interrupt: "boolean", wait: "value", json: "boolean" },
    usage: "tell <aku/...|@name> [--interrupt] [--wait <duration>] (<prompt> | -)",
    purpose: "Submit new orders and subscribe to future notifications, even after unsurveil.",
    details: [
      "Give <prompt> as one argument, or use - to read stdin.",
      "--interrupt admits the Tell and asks current work to yield; the Tell remains admitted even if yielding cannot be confirmed.",
      "Returns durable admission without waiting for provider submission. --wait observes this Tell's exact outcome up to the supplied bound; use wait for unbounded observation.",
    ].join("\n"),
  },
  history: {
    arity: "optional",
    stdin: false,
    flags: {
      id: "value",
      full: "boolean",
      before: "value",
      since: "value",
      limit: "value",
      answer: "boolean",
      json: "boolean",
    },
    usage:
      "history [<kei/...|aku/...|@name>] [--before <index> | --since <index>] [--limit <count>]\nhistory [<kei/...|aku/...|@name>] (<historyId> | --id <historyId>) [--full]\nhistory <aku/...|@name> --answer",
    purpose: "Read an Akuma's answers and activity, or a Contract's history of changes and assigned work.",
    details: [
      "Omitting the selector resolves the current appointed Contract worktree.",
      "Passing a history ID (positionally or via --id) opens one Contract record by its decimal address (showing a diff for amends unless --full is set), or retained Akuma activity by a decimal address, turn/<number>, or report/<number>.",
      "--before <index> pages older entries before that sequence; --since <index> pages newer entries after it.",
      "--limit bounds page size (1..5000, default 12); without --since, the latest entries are shown.",
      "With --since, paging starts at the earliest newer entries.",
      "--answer returns the latest retained answered Turn, even after later failed or cancelled work; it is not a history page.",
      "Exact reads cannot be combined with paging. --repo selects the repository for Contract history.",
    ].join("\n"),
  },
  fork: {
    arity: 1,
    stdin: true,
    flags: { at: "value", alias: "value", bare: "boolean", json: "boolean" },
    usage: "fork <aku/...|@name> [--at <historyId>] [--alias <name>] [--bare] [--repo <path>] [<prompt> | -]",
    purpose: "Create a new Akuma from an answered turn and subscribe to it.",
    details: [
      "--at takes a retained answered turn id (turn/<n>); omit to fork from the latest retained answered turn. Fork also requires a retained provider fork point.",
      "--alias <name> gives the forked Akuma the selector @name (an existing @name is reassigned). Omit the prompt to fork idle, or give <prompt> / - to submit an initial Tell.",
      "A fork inherits bare; --bare additionally omits only the child's Keiyaku runtime instructions.",
    ].join("\n"),
  },
  surveil: {
    arity: 1,
    stdin: false,
    flags: { json: "boolean" },
    usage: "surveil <aku/...|@name> [--json]",
    purpose: "Watch any born Akuma as the invoking delivery owner.",
    details:
      "Spawn, fork and tell subscribe you automatically across turns. Check status or kanshi; use unsurveil to unsubscribe.",
  },
  unsurveil: {
    arity: 1,
    stdin: false,
    flags: { json: "boolean" },
    usage: "unsurveil <aku/...|@name> [--json]",
    purpose: "Unsubscribe from notifications until your next tell or surveil. Work continues.",
  },
  kill: {
    arity: 1,
    stdin: false,
    flags: { json: "boolean" },
    usage: 'kill (<aku/...> | @name | "aku/<name-pattern>/<hex-pattern>")',
    purpose: "Stop current work or close a lost local execution.",
    details:
      "Local closure after untidy or hung execution does not confirm provider shutdown. Hung custody still blocks wake. A glob returns each member's own evidence; use lowercase hex digits or * in the suffix.",
  },
} as const satisfies Readonly<Record<string, AkumaCommandSpec>>;

export function isAkumaAction(value: string | undefined): value is AkumaAction {
  return value !== undefined && Object.hasOwn(AKUMA_COMMAND_SPECS, value);
}

export function akumaFlags(action: AkumaAction): Readonly<Record<string, ScanFlagKind>> {
  return AKUMA_COMMAND_SPECS[action].flags;
}

export function renderAkumaRootRows(): readonly string[] {
  return Object.entries(AKUMA_COMMAND_SPECS).map(([action, spec]) => `  ${action.padEnd(10)} ${spec.purpose}`);
}

export function renderAkumaHelp(action: AkumaAction): string {
  const spec: AkumaCommandSpec = AKUMA_COMMAND_SPECS[action];
  return `${spec.purpose}\n\n${usageLine(spec.usage)}${spec.details === undefined ? "" : `\n\n${spec.details}`}`;
}

export function akumaUsageGuide(action: AkumaAction): CliUsageGuide {
  return commandGuide(action, AKUMA_COMMAND_SPECS[action].usage);
}

/** The prompt is the only stdin reader. */
function scanSpec(action: AkumaAction, spec: AkumaCommandSpec): ScanSpec {
  return {
    subject: action,
    flags: spec.flags,
    ...(spec.stdin ? { stdin: "prompt" } : {}),
    stdinRefusal: `stdin marker '-' is not valid for ${action}`,
    refused: { "-d": `option -d is not valid for ${action}` },
  };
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
  if (flags.full === true && (id === undefined || answer || bounded))
    fail("history --full requires an exact historyId");
  if ((selector === undefined || selector.startsWith("kei/")) && answer) fail("history --answer requires an Akuma");
  const page = parseHistoryPage(flags, fail);
  const item = id ?? (answer ? "answer" : undefined);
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

function parseAddressed(
  action: Exclude<AkumaAction, "spawn" | "tell" | "report" | "fork">,
  rawSelectors: readonly string[],
  flags: Readonly<Record<string, FlagValue>>,
  output: "text" | "json",
  fail: (message: string) => never,
): CliRequest {
  if (action === "kill") return { name: action, input: { selector: rawSelectors[0]! }, output };
  if (action === "wait") return parseWait(rawSelectors, flags, output, fail);
  if (action === "history") return parseHistory(rawSelectors, flags, output, fail);
  const selector = rawSelectors[0]!;
  return { name: "surveil", input: { selector, ...(action === "unsurveil" ? { off: true } : {}) }, output };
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

function parseFork(
  flags: Readonly<Record<string, FlagValue>>,
  selector: string,
  prompt: AkumaPromptSource | undefined,
  output: "text" | "json",
  fail: (message: string) => never,
): VerbRequest<"fork"> | Extract<PendingRequest, { name: "fork" }> {
  const at = flags.at === undefined ? undefined : stringFlag(flags.at, "--at requires a historyId", fail);
  const name = flags.alias === undefined ? undefined : stringFlag(flags.alias, "--alias requires a name", fail);
  const alias = name === undefined ? undefined : name.startsWith("@") ? name : `@${name}`;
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
  const name = flags.alias === undefined ? undefined : stringFlag(flags.alias, "--alias requires a name", fail);
  const alias = name === undefined ? undefined : name.startsWith("@") ? name : `@${name}`;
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

export function parseAkumaCommand(argv: readonly string[]): CliRequest {
  const candidate = argv[0];
  if (!isAkumaAction(candidate)) throw new CliUsageError(`unknown command: ${candidate ?? ""}`);
  const action = candidate;
  const spec = AKUMA_COMMAND_SPECS[action];
  const fail = (message: string): never => {
    throw new CliUsageError(message, akumaUsageGuide(action));
  };
  const { flags, positionals, stdin } = scanArgs(argv, scanSpec(action, spec), fail);
  const output = flags.json === true ? ("json" as const) : ("text" as const);
  if (action === "report") return parseReport(positionals, stdin !== undefined, output, fail);
  if (action === "spawn" || action === "tell" || action === "fork") {
    const parsed = parsePrompted(action, positionals, stdin !== undefined, fail);
    if (action === "spawn") return parseSpawn(flags, parsed.subject, parsed.prompt, output, fail);
    if (action === "fork") return parseFork(flags, parsed.subject, parsed.prompt, output, fail);
    return parseTell(flags, parsed.subject, parsed.prompt!, output);
  }
  if (action === "history") {
    if (stdin !== undefined) fail("history reads no stdin");
    return parseHistory(positionals, flags, output, fail);
  }
  if (
    spec.arity === "optional"
      ? positionals.length > 1
      : spec.arity === "one-or-more"
        ? positionals.length === 0
        : positionals.length !== spec.arity
  ) {
    if (spec.arity === "optional") fail(`${action} accepts at most one Contract or Akuma selector`);
    if (positionals.length === 0)
      fail(
        spec.arity === "one-or-more"
          ? `${action} requires at least one Contract or Akuma selector`
          : `${action} requires an Akuma selector`,
      );
    else
      fail(
        spec.arity === 1
          ? `${action} accepts one Akuma selector`
          : `${action} accepts exactly ${spec.arity} Akuma selectors`,
      );
  }
  if (stdin !== undefined) fail(`${action} reads no stdin`);
  return parseAddressed(action, positionals, flags, output, fail);
}
