import { normalizeCatalogueSelector } from "../../identity/catalogue.js";
import type { CliRequest, PendingRequest, VerbRequest } from "../parse.js";
import { editPairs, repeatedFlag, scanArgs, type LeafSpec, type LeafToken } from "../scan.js";
import { CliUsageError, commandGuide } from "../usage.js";

type ContractOperands = Readonly<{ positional: "none" | "optional"; stdin: "none" | "optional" }>;

function contractSpec(
  usage: string,
  flags: LeafSpec["flags"] = {},
  { positional = "optional", stdin = "none" }: Partial<ContractOperands> = {},
): LeafSpec & ContractOperands {
  return { usage, flags: { ...flags, json: "boolean" }, positional, stdin };
}

const BIND_OPTIONS =
  "[--debt <debt/...>] [--target <branch|kei/...> | --no-target] [--after <kei/...>]... [--gates <name,...>] [--repo <path>]";
const LIST_LIMIT = "[--limit <count>]";
const LIST_FILTERS = `[--mine] [--active | --settled | --all] ${LIST_LIMIT}`;

export const CONTRACT_COMMAND_SPECS = {
  bind: contractSpec(
    `bind ${BIND_OPTIONS} -\nbind --fork-of <kei/...> ${BIND_OPTIONS}`,
    {
      debt: "value",
      target: "value",
      "no-target": "boolean",
      after: "repeat",
      gates: "raw-value",
      "fork-of": "value",
    },
    { positional: "none", stdin: "optional" },
  ),
  amend: contractSpec(
    "amend [<kei/...>] --reason <text> [--old <text> --new <text>]... [--after <kei/...> [--after <kei/...>]... | --clear-after] [--gates <name,...>] [--target <branch|kei/...> | --no-target] [--repo <path>] [-]",
    {
      reason: "value",
      old: "raw-repeat",
      new: "raw-repeat",
      after: "repeat",
      "clear-after": "boolean",
      gates: "raw-value",
      target: "value",
      "no-target": "boolean",
    },
    { stdin: "optional" },
  ),
  deliver: contractSpec(
    "deliver [<kei/...>] [--message <text>] [--include-dirty] [--materialize-conflict] [--overwrite] [--repo <path>]\ndeliver [<kei/...>] --dry-run [--include-dirty] [--repo <path>]",
    {
      message: "value",
      "dry-run": "boolean",
      "include-dirty": "boolean",
      "materialize-conflict": "boolean",
      overwrite: "boolean",
    },
  ),
  verify: contractSpec("verify [<kei/...>] [--index <n>] [--include-dirty] [--repo <path>]", {
    index: "value",
    "include-dirty": "boolean",
  }),
  review: contractSpec(
    "review [<kei/...>] (--satisfied | --unsatisfied) (--summary <text> | -) [--repo <path>]",
    { satisfied: "boolean", unsatisfied: "boolean", summary: "value" },
    { stdin: "optional" },
  ),
  abandon: contractSpec("abandon [<kei/...>] [--reason <text>] [--repo <path>]", { reason: "value" }),
  show: contractSpec("show [<kei/...>] [--repo <path>]\nshow <debt/...>"),
  kanshi: contractSpec("kanshi [--repo <path>]", {}, { positional: "none" }),
  status: contractSpec("status [<kei/...|aku/...|@alias>] [--repo <path>]"),
  ls: contractSpec(
    `ls debt[/] ${LIST_FILTERS}
ls kei[/] ${LIST_FILTERS}
ls aku[/] ${LIST_FILTERS}
ls aku/<name>[/] ${LIST_FILTERS}
ls names[/] ${LIST_LIMIT}`,
    { limit: "value", mine: "boolean", active: "boolean", settled: "boolean", all: "boolean" },
  ),
  reconcile: contractSpec("reconcile [<kei/...|aku/...|@alias>] [--retry-hooks] [--repo <path>]", {
    "retry-hooks": "boolean",
  }),
  nuke: contractSpec("nuke [--confirm <world-directory>]", { confirm: "value" }, { positional: "none" }),
  settings: contractSpec("settings", {}, { positional: "none" }),
  region: contractSpec(
    "region [<kei/...>] [--repo <path>]\nregion --path <pattern> [--path <pattern>]... [--repo <path>]\nregion --shared [--repo <path>]",
    { path: "repeat", shared: "boolean" },
  ),
};

export type ContractCommand = keyof typeof CONTRACT_COMMAND_SPECS;

type ContractTokens = Readonly<{
  flags: Readonly<Record<string, string | true | readonly string[]>>;
  selected: Readonly<{ selector?: string }>;
  stdin: boolean;
  output: "text" | "json";
}>;

function optionalFlag(flags: ContractTokens["flags"], name: string): string | undefined {
  const value = flags[name];
  return typeof value === "string" ? value : undefined;
}

function refuse(command: ContractCommand, message: string): never {
  throw new CliUsageError(message, commandGuide(command, CONTRACT_COMMAND_SPECS[command].usage));
}

function parseGateNames(parts: ContractTokens, command: "bind" | "amend"): readonly string[] | undefined {
  const value = optionalFlag(parts.flags, "gates");
  if (value === undefined) return undefined;
  if (value === "") return [];
  const names = value.split(",").map((name) => name.trim());
  if (names.some((name) => name.length === 0)) {
    refuse(command, '--gates requires comma-separated names or "" to clear gates');
  }
  return names;
}

function parseTargetOption(parts: ContractTokens, command: "bind" | "amend"): string | null | undefined {
  const target = optionalFlag(parts.flags, "target");
  const noTarget = parts.flags["no-target"] === true;
  if (target !== undefined && noTarget) refuse(command, "--target and --no-target are mutually exclusive");
  return noTarget ? null : target;
}

function parseBind(parts: ContractTokens): VerbRequest<"bind"> | Extract<PendingRequest, { name: "bind" }> {
  const forkOf = optionalFlag(parts.flags, "fork-of");
  const debt = optionalFlag(parts.flags, "debt");
  const target = parseTargetOption(parts, "bind");
  const after = repeatedFlag(parts.flags, "after");
  const gates = parseGateNames(parts, "bind");
  const common = {
    ...(debt === undefined ? {} : { debt }),
    ...(target === undefined ? {} : { target }),
    ...(parts.flags.after === undefined ? {} : { after }),
    ...(gates === undefined ? {} : { gates }),
  };
  if (forkOf !== undefined) {
    if (parts.stdin) refuse("bind", "fork bind reads no stdin");
    return { name: "bind", input: { forkOf, ...common }, output: parts.output };
  }
  if (!parts.stdin) refuse("bind", "bind requires stdin");
  return { name: "bind", input: common, acquire: { markdown: true }, output: parts.output };
}

function parseAmend(parts: ContractTokens): CliRequest {
  const reason = optionalFlag(parts.flags, "reason");
  if (reason === undefined) refuse("amend", "amend requires --reason <text>");
  const edits = editPairs(parts.flags, parts.stdin, (message) => refuse("amend", message));
  const after = repeatedFlag(parts.flags, "after");
  if (parts.flags["clear-after"] === true && after.length > 0)
    refuse("amend", "--clear-after and --after are mutually exclusive");
  const gates = parseGateNames(parts, "amend");
  const target = parseTargetOption(parts, "amend");
  if (
    !parts.stdin &&
    edits === undefined &&
    target === undefined &&
    gates === undefined &&
    after.length === 0 &&
    parts.flags["clear-after"] !== true
  ) {
    refuse("amend", "amend requires a document edit, target, gates, or prerequisites");
  }
  // Omitted fields stay omitted: only an explicit empty selection clears anything.
  const base = {
    ...parts.selected,
    reason,
    ...(parts.flags["clear-after"] === true ? { after: [] } : parts.flags.after === undefined ? {} : { after }),
    ...(gates === undefined ? {} : { gates }),
    ...(target === undefined ? {} : { target }),
  };
  return parts.stdin
    ? { name: "amend", input: base, acquire: { edits: true }, output: parts.output }
    : { name: "amend", input: { ...base, ...(edits === undefined ? {} : { edits }) }, output: parts.output };
}

function parseDeliver(parts: ContractTokens): VerbRequest<"deliver"> {
  const message = optionalFlag(parts.flags, "message");
  const dryRun = parts.flags["dry-run"] === true;
  if (dryRun) {
    for (const flag of ["materialize-conflict", "overwrite", "message"]) {
      if (parts.flags[flag] !== undefined) refuse("deliver", `--${flag} is not valid with --dry-run`);
    }
  }
  const selected = {
    ...parts.selected,
    includeDirty: parts.flags["include-dirty"] === true,
  };
  return {
    name: "deliver",
    input: dryRun
      ? { ...selected, dryRun: true }
      : {
          ...selected,
          ...(message === undefined ? {} : { message }),
          materializeConflict: parts.flags["materialize-conflict"] === true,
          overwrite: parts.flags.overwrite === true,
        },
    output: parts.output,
  };
}

function parseVerify(parts: ContractTokens): VerbRequest<"verify"> {
  const index = optionalFlag(parts.flags, "index");
  if (index !== undefined && (!/^[1-9][0-9]*$/u.test(index) || !Number.isSafeInteger(Number(index))))
    refuse("verify", "--index requires a positive safe integer");
  return {
    name: "verify",
    input: {
      ...parts.selected,
      ...(index === undefined ? {} : { index: Number(index) }),
      includeDirty: parts.flags["include-dirty"] === true,
    },
    output: parts.output,
  };
}

function parseReview(parts: ContractTokens): CliRequest {
  if (Number(parts.flags.satisfied === true) + Number(parts.flags.unsatisfied === true) !== 1) {
    refuse("review", "review requires exactly one verdict flag");
  }
  const summary = optionalFlag(parts.flags, "summary");
  if (parts.stdin === (summary !== undefined)) {
    refuse("review", "review requires exactly one of --summary <text> or stdin '-'");
  }
  const input = {
    ...parts.selected,
    verdict: parts.flags.satisfied === true ? ("satisfied" as const) : ("unsatisfied" as const),
  };
  return summary === undefined
    ? { name: "review", input, acquire: { summary: true }, output: parts.output }
    : { name: "review", input: { ...input, summary }, output: parts.output };
}

function parseRegion(parts: ContractTokens): VerbRequest<"region"> {
  const selector = parts.selected.selector;
  const pathFlag = parts.flags.path;
  const paths = pathFlag === undefined ? undefined : Array.isArray(pathFlag) ? pathFlag : [pathFlag];
  const shared = parts.flags.shared === true;
  if (shared && selector !== undefined) refuse("region", "--shared cannot combine with a contract");
  if (shared && paths !== undefined) refuse("region", "--shared cannot combine with --path");
  if (paths !== undefined && selector !== undefined) refuse("region", "--path cannot combine with a contract");
  return {
    name: "region",
    input: shared ? { shared: true } : paths !== undefined ? { paths } : parts.selected,
    output: parts.output,
  };
}

function listLimit(parts: ContractTokens): number | undefined {
  const limit = optionalFlag(parts.flags, "limit");
  if (limit !== undefined && (!/^[1-9][0-9]*$/u.test(limit) || !Number.isSafeInteger(Number(limit))))
    refuse("ls", "--limit requires a positive safe integer");
  return limit === undefined ? undefined : Number(limit);
}

function parseLs(parts: ContractTokens): VerbRequest<"ls"> {
  const raw = parts.selected.selector;
  if (raw === undefined) refuse("ls", "ls requires a selector (kei, debt, aku, aku/<name>, or names)");
  const selector = normalizeCatalogueSelector(raw);
  const limit = listLimit(parts);
  const mine = parts.flags.mine === true;
  const lifecycles = (["active", "settled", "all"] as const).filter((flag) => parts.flags[flag] === true);
  if (lifecycles.length > 1) refuse("ls", "--active, --settled, and --all are mutually exclusive");
  const [lifecycle] = lifecycles;
  if (selector === "names") {
    if (lifecycle !== undefined) refuse("ls", `--${lifecycle} is not valid with the Akuma-name catalogue`);
    if (mine) refuse("ls", "--mine is not valid with the Akuma-name catalogue");
  }
  return {
    name: "ls",
    input: {
      selector,
      ...(limit === undefined ? {} : { limit }),
      ...(mine ? { mine: true } : {}),
      ...(lifecycle === undefined ? {} : { lifecycle }),
    },
    output: parts.output,
  };
}

export function parseContractCommand(command: ContractCommand, args: readonly LeafToken[]): CliRequest {
  const spec = CONTRACT_COMMAND_SPECS[command];
  const {
    flags,
    positionals,
    stdin: reader,
  } = scanArgs(
    args,
    {
      subject: command,
      flags: spec.flags,
      ...(spec.stdin === "none" ? {} : { stdin: "input" }),
      stdinRefusal: `${command} reads no stdin`,
    },
    (message) => refuse(command, message),
  );
  const stdin = reader !== undefined;
  if (spec.positional === "none" && positionals.length > 0) refuse(command, `${command} accepts no contract`);
  if (spec.positional === "optional" && positionals.length > 1 && command !== "status" && command !== "show")
    refuse(command, `${command} accepts at most one ${command === "ls" ? "selector" : "contract"}`);
  const output = flags.json === true ? "json" : "text";
  const selector = positionals[0];
  const selected = selector === undefined ? {} : { selector };
  const parts: ContractTokens = { flags, selected, stdin, output };
  switch (command) {
    case "bind":
      return parseBind(parts);
    case "amend":
      return parseAmend(parts);
    case "deliver":
      return parseDeliver(parts);
    case "verify":
      return parseVerify(parts);
    case "review":
      return parseReview(parts);
    case "abandon": {
      const reason = optionalFlag(parts.flags, "reason");
      return { name: "abandon", input: { ...selected, ...(reason === undefined ? {} : { reason }) }, output };
    }
    case "show":
      if (positionals.length > 1) refuse("show", "show accepts at most one selector");
      return { name: command, input: selected, output };
    case "kanshi":
      return { name: "kanshi", input: {}, output };
    case "status":
      if (positionals.length > 1) refuse("status", "status accepts at most one complete identity or Akuma @alias");
      return { name: command, input: selected, output };
    case "ls":
      return parseLs(parts);
    case "reconcile":
      return {
        name: "reconcile",
        input: parts.flags["retry-hooks"] === true ? { ...selected, retryHooks: true } : selected,
        output,
      };
    case "nuke": {
      const confirm = optionalFlag(parts.flags, "confirm");
      return { name: "nuke", input: confirm === undefined ? {} : { confirm }, output };
    }
    case "settings":
      return { name: "settings", input: {}, output };
    case "region":
      return parseRegion(parts);
  }
}
