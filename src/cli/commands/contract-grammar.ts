import type { CliRequest, PendingRequest, VerbRequest } from "../parse.js";
import { CliUsageError, commandGuide } from "../usage.js";
import { CONTRACT_COMMAND_SPECS, type ContractCommand } from "./contract-help.js";

export type ContractTokens = Readonly<{
  command: ContractCommand;
  flags: Readonly<Record<string, string | true | readonly string[]>>;
  positionals: readonly string[];
  stdin: boolean;
  output: "text" | "json";
}>;

function optionalFlag(flags: ContractTokens["flags"], name: string): string | undefined {
  const value = flags[name];
  return typeof value === "string" ? value : undefined;
}

export function refuse(command: ContractCommand, message: string): never {
  throw new CliUsageError(message, commandGuide(command, CONTRACT_COMMAND_SPECS[command].usage));
}

function parseGateNames(parts: ContractTokens, command: "bind" | "amend"): readonly string[] | undefined {
  const value = optionalFlag(parts.flags, "gates");
  if (value === undefined) return undefined;
  if (value === "") return [];
  const names = value.split(",");
  if (names.some((name) => name.length === 0)) {
    refuse(command, '--gates requires comma-separated names or "" to clear gates');
  }
  return names;
}

function parseBindTarget(parts: ContractTokens): string | null | undefined {
  const target = optionalFlag(parts.flags, "target");
  const noTarget = parts.flags["no-target"] === true;
  if (target !== undefined && noTarget) refuse("bind", "--target and --no-target are mutually exclusive");
  return noTarget ? null : target;
}

function parseBind(parts: ContractTokens): VerbRequest<"bind"> | Extract<PendingRequest, { name: "bind" }> {
  const forkOf = optionalFlag(parts.flags, "fork-of");
  if (forkOf !== undefined) {
    if (parts.stdin) refuse("bind", "fork bind reads no stdin");
    for (const option of ["debt", "after", "gates"]) {
      if (parts.flags[option] !== undefined) refuse("bind", `--${option} is not valid with --fork-of`);
    }
    const target = parseBindTarget(parts);
    return {
      name: "bind",
      input: {
        forkOf,
        ...(target === undefined ? {} : { target }),
      },
      output: parts.output,
    };
  }
  if (!parts.stdin) refuse("bind", "bind requires stdin");
  const debt = optionalFlag(parts.flags, "debt");
  const target = parseBindTarget(parts);
  const after =
    parts.flags.after === undefined ? [] : Array.isArray(parts.flags.after) ? parts.flags.after : [parts.flags.after];
  const gates = parseGateNames(parts, "bind");
  return {
    name: "bind",
    input: {
      ...(debt === undefined ? {} : { debt }),
      ...(target === undefined ? {} : { target }),
      ...(parts.flags.after === undefined ? {} : { after }),
      ...(gates === undefined ? {} : { gates }),
    },
    acquire: { markdown: true },
    output: parts.output,
  };
}

function repeatedFlag(flags: ContractTokens["flags"], name: string): readonly string[] {
  const value = flags[name];
  if (value === undefined || value === true) return [];
  return typeof value === "string" ? [value] : value;
}

function parseAmend(parts: ContractTokens): CliRequest {
  const selector = parts.positionals[0];
  const olds = repeatedFlag(parts.flags, "old");
  const news = repeatedFlag(parts.flags, "new");
  if (parts.stdin && (olds.length > 0 || news.length > 0))
    refuse("amend", "stdin '-' cannot be combined with --old or --new");
  if (olds.length !== news.length) refuse("amend", "--old and --new must be paired");
  if (olds.some((item) => item.length === 0)) refuse("amend", "--old requires a nonempty value");
  const edits = olds.length === 0 ? undefined : olds.map((old, index) => ({ old, new: news[index]! }));
  const after = repeatedFlag(parts.flags, "after");
  if (parts.flags["clear-after"] === true && after.length > 0)
    refuse("amend", "--clear-after and --after are mutually exclusive");
  const gates = parseGateNames(parts, "amend");
  const target = optionalFlag(parts.flags, "target");
  // Omitted fields stay omitted: only an explicit empty selection clears anything.
  const base = {
    ...(selector === undefined ? {} : { selector }),
    ...(parts.flags["clear-after"] === true ? { after: [] } : parts.flags.after === undefined ? {} : { after }),
    ...(gates === undefined ? {} : { gates }),
    ...(target === undefined ? {} : { target }),
  };
  return parts.stdin
    ? { name: "amend", input: base, acquire: { edits: true }, output: parts.output }
    : { name: "amend", input: { ...base, ...(edits === undefined ? {} : { edits }) }, output: parts.output };
}

function parseDeliver(parts: ContractTokens): VerbRequest<"deliver"> {
  const selector = parts.positionals[0];
  const message = optionalFlag(parts.flags, "message");
  const dryRun = parts.flags["dry-run"] === true;
  if (dryRun) {
    for (const flag of ["materialize-conflict", "overwrite", "message"]) {
      if (parts.flags[flag] !== undefined) refuse("deliver", `--${flag} is not valid with --dry-run`);
    }
  }
  const selected = {
    ...(selector === undefined ? {} : { selector }),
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
  const selector = parts.positionals[0];
  const index = optionalFlag(parts.flags, "index");
  if (index !== undefined && (!/^[1-9][0-9]*$/u.test(index) || !Number.isSafeInteger(Number(index))))
    refuse("verify", "--index requires a positive safe integer");
  return {
    name: "verify",
    input: {
      ...(selector === undefined ? {} : { selector }),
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
  const selector = parts.positionals[0];
  const input = {
    ...(selector === undefined ? {} : { selector }),
    verdict: parts.flags.satisfied === true ? ("satisfied" as const) : ("unsatisfied" as const),
  };
  return summary === undefined
    ? { name: "review", input, acquire: { summary: true }, output: parts.output }
    : { name: "review", input: { ...input, summary }, output: parts.output };
}

function showSelector(parts: ContractTokens): string {
  if (parts.positionals.length > 1) refuse("show", "show accepts at most one selector");
  const selected = parts.positionals[0];
  if (selected === undefined) refuse("show", "show requires one explicit selector");
  return selected;
}

function parseStatus(parts: ContractTokens): VerbRequest<"status"> {
  if (parts.positionals.length > 1) refuse("status", "status accepts at most one complete identity or Akuma @alias");
  const selector = parts.positionals[0];
  if (selector === undefined)
    refuse("status", "status requires one complete Contract or Akuma identity or Akuma @alias");
  return { name: "status", input: { selector }, output: parts.output };
}

function parseRegion(parts: ContractTokens): VerbRequest<"region"> {
  const selector = parts.positionals[0];
  const pathFlag = parts.flags.path;
  const paths = pathFlag === undefined ? undefined : Array.isArray(pathFlag) ? pathFlag : [pathFlag];
  const shared = parts.flags.shared === true;
  if (shared && selector !== undefined) refuse("region", "--shared cannot combine with a contract");
  if (shared && paths !== undefined) refuse("region", "--shared cannot combine with --path");
  if (paths !== undefined && selector !== undefined) refuse("region", "--path cannot combine with a contract");
  return {
    name: "region",
    input: shared ? { shared: true } : paths !== undefined ? { paths } : selector === undefined ? {} : { selector },
    output: parts.output,
  };
}

function listLimit(parts: ContractTokens): number | undefined {
  const limit = optionalFlag(parts.flags, "limit");
  if (limit !== undefined && (!/^[1-9][0-9]*$/u.test(limit) || !Number.isSafeInteger(Number(limit))))
    refuse("ls", "--limit requires a positive safe integer");
  return limit === undefined ? undefined : Number(limit);
}

function canonicalCatalogue(selector: string): string {
  if (selector === "kei" || selector === "kei/*") return "kei/";
  if (selector === "debt" || selector === "debt/*") return "debt/";
  if (selector === "aku") return "aku/";
  if (/^aku\/[^/]+\/?$/u.test(selector)) return `${selector.replace(/\/$/u, "")}/*`;
  return selector;
}

function parseLs(parts: ContractTokens): VerbRequest<"ls"> {
  const selector = parts.positionals[0] ?? (parts.flags.mine === true ? "aku/*/*" : undefined);
  if (selector === undefined) refuse("ls", "ls requires a selector");
  const limit = listLimit(parts);
  const bound = limit === undefined ? {} : { limit };
  const mine = parts.flags.mine === true;
  const all = parts.flags.all === true,
    settled = parts.flags.settled === true;
  if (all && settled) refuse("ls", "--all and --settled are mutually exclusive");
  if ((all || settled) && (selector === "aku" || selector === "aku/"))
    refuse("ls", "--all and --settled select Contract, Debt, or Akuma-instance lifecycles only");
  if (["debt", "debt/", "debt/*", "kei", "kei/", "kei/*", "aku", "aku/"].includes(selector)) {
    if (mine) refuse("ls", "--mine selects Akuma instances only");
  }
  return {
    name: "ls",
    input: {
      selector: canonicalCatalogue(selector),
      ...bound,
      ...(mine ? { mine: true } : {}),
      ...(all ? { lifecycle: "all" } : settled ? { lifecycle: "settled" } : {}),
    },
    output: parts.output,
  };
}

export function parseContractCommand(parts: ContractTokens): CliRequest {
  const selector = parts.positionals[0];
  const selected = selector === undefined ? {} : { selector };
  const output = parts.output;
  switch (parts.command) {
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
    case "arc":
      return { name: "arc", input: selected, acquire: { markdown: true }, output };
    case "abandon": {
      const note = optionalFlag(parts.flags, "note");
      return { name: "abandon", input: { ...selected, ...(note === undefined ? {} : { note }) }, output };
    }
    case "show": {
      const selector = showSelector(parts);
      return { name: "show", input: { selector }, output };
    }
    case "kanshi":
      return { name: "kanshi", input: {}, output };
    case "status":
      return parseStatus(parts);
    case "ls":
      return parseLs(parts);
    case "reconcile":
      return { name: "reconcile", input: { ...selected, retryHooks: parts.flags["retry-hooks"] === true }, output };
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
