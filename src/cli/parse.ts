import type { VerbInput, VerbName } from "../library/keiyaku-verbs.js";
import { repoUse } from "../library/keiyaku-coordinates.js";
import {
  DEBT_COMMAND_SPECS,
  isDebtAction,
  parseDebtCommand,
  renderDebtHelp,
  type DebtAction,
} from "./commands/debt-grammar.js";
import {
  AKUMA_COMMAND_SPECS,
  isAkumaAction,
  parseAkumaCommand,
  renderAkumaHelp,
  type AkumaAction,
  type AkumaPromptSource,
} from "./commands/akuma-grammar.js";
import {
  INSTALL_ROOT_PURPOSE,
  INSTALL_USAGE,
  parseInstallCommand,
  renderInstallHelp,
  type ParsedInstallCommand,
} from "./commands/install.js";
import { parseContractCommand } from "./commands/contract-grammar.js";
import { CONTRACT_COMMAND_SPECS, renderContractHelp, type ContractCommand } from "./commands/contract-help.js";
import { longOption, ownOption, scanArgs, type LeafSpec, type LeafToken } from "./scan.js";
import {
  CliUsageError,
  commandGuide,
  DEBT_FAMILY_USAGE_GUIDE,
  isBlankInput,
  renderLeafHelp,
  ROOT_USAGE_GUIDE,
  unknownCommandGuide,
} from "./usage.js";

export { CliUsageError } from "./usage.js";

const WHOAMI = {
  usage: "whoami [--repo <path>] [--json]",
  purpose: "Observe self, current Turn initiator, and Akuma profile.",
  details:
    "Read-only. For an Akuma, who started its current turn is shown apart from who spawned it. Missing or unreadable facts stay explicit.",
  flags: { json: "boolean" },
} as const satisfies LeafSpec;

function rootRows(entries: readonly (readonly [string, { purpose: string }])[]): string[] {
  return entries.map(([name, spec]) => `  ${name.padEnd(10)} ${spec.purpose}`);
}

export function renderRootHelp(): string {
  return [
    "keiyaku \u2014 Contract, Debt, and Akuma control for one repository",
    "",
    "usage  keiyaku <command> [options]",
    "      keiyaku <command> --help   shows that command's complete usage",
    "",
    "Contract \u2014 standing acceptance",
    ...rootRows(Object.entries(CONTRACT_COMMAND_SPECS).filter(([command]) => command !== "settings")),
    "",
    "Debt \u2014 unresolved-work ledger",
    "  debt       Debt coordination; see `keiyaku debt --help`.",
    "",
    "Akuma \u2014 contracted demons",
    ...rootRows(Object.entries(AKUMA_COMMAND_SPECS)),
    "",
    "Workspace",
    ...rootRows([
      ["install", { purpose: INSTALL_ROOT_PURPOSE }],
      ["settings", CONTRACT_COMMAND_SPECS.settings],
      ["whoami", WHOAMI],
    ]),
    "",
    "Package",
    "  --version  Print the running package version.",
    "",
    "Global options:",
    "  -C, --cwd <path>    Set the invocation working directory.",
    "  --repo <path>       Select the Git repository coordinate where applicable.",
    "",
    "Outcomes:  exit 0 accepted \u00b7 1 refused \u00b7 2 retryable \u00b7 3 failed \u00b7 4 unsatisfied \u00b7 64 usage \u00b7 75 incomplete",
  ].join("\n");
}

type RequestOutput = Readonly<{ output: "text" | "json" }>;
export type VerbRequest<K extends VerbName = VerbName> = {
  [P in K]: RequestOutput & Readonly<{ name: P; input: VerbInput<P> }>;
}[K];
type DocumentBind = Extract<VerbInput<"bind">, { terms: string }>;
type Acquisitions = {
  bind: { input: Omit<DocumentBind, "terms">; acquire: { markdown: true } };
  amend: { input: Omit<VerbInput<"amend">, "edits">; acquire: { edits: true } };
  review: { input: Omit<VerbInput<"review">, "summary">; acquire: { summary: true } };
  spawn: { input: Omit<VerbInput<"spawn">, "prompt">; acquire: { prompt?: AkumaPromptSource } };
  fork: { input: Omit<VerbInput<"fork">, "prompt">; acquire: { prompt?: AkumaPromptSource } };
  tell: { input: Omit<VerbInput<"tell">, "prompt">; acquire: { prompt: AkumaPromptSource } };
  report: { input: {}; acquire: { prompt: AkumaPromptSource } };
  "debt.addDocument": { input: {}; acquire: { markdown: true } };
  "debt.add": { input: Omit<VerbInput<"debt.add">, "body">; acquire: { body: true } };
  "debt.update":
    | { input: Omit<VerbInput<"debt.update">, "body">; acquire: { body: true } }
    | { input: Omit<VerbInput<"debt.update">, "edits">; acquire: { edits: true } };
};
export type PendingRequest = {
  [K in keyof Acquisitions]: RequestOutput & Readonly<{ name: K }> & Readonly<Acquisitions[K]>;
}[keyof Acquisitions];
export type CliRequest = VerbRequest | PendingRequest;
export type ParsedCommand = CliRequest | ParsedInstallCommand;

type CliHelpCoordinate =
  | Readonly<{ kind: "root" | "install" | "whoami" }>
  | Readonly<{ kind: "contract"; command: ContractCommand }>
  | Readonly<{ kind: "akuma"; action: AkumaAction }>
  | Readonly<{ kind: "debt"; action?: DebtAction }>;

export type ParsedInvocation =
  | Readonly<{ cwd?: string; repo?: string; command: ParsedCommand }>
  | Readonly<{ help: CliHelpCoordinate }>
  | Readonly<{ version: true }>;

function commandCoordinate(root: string | undefined, subcommand?: string): CliHelpCoordinate {
  if (root === "debt") return isDebtAction(subcommand) ? { kind: "debt", action: subcommand } : { kind: "debt" };
  if (root === "install" || root === "whoami") return { kind: root };
  if (isAkumaAction(root)) return { kind: "akuma", action: root };
  if (root !== undefined && Object.hasOwn(CONTRACT_COMMAND_SPECS, root))
    return { kind: "contract", command: root as ContractCommand };
  return { kind: "root" };
}

function leaf(coordinate: CliHelpCoordinate): LeafSpec | undefined {
  switch (coordinate.kind) {
    case "contract":
      return CONTRACT_COMMAND_SPECS[coordinate.command];
    case "akuma":
      return AKUMA_COMMAND_SPECS[coordinate.action];
    case "debt":
      return coordinate.action === undefined ? undefined : DEBT_COMMAND_SPECS[coordinate.action];
    case "whoami":
      return WHOAMI;
    default:
      return undefined;
  }
}

export function renderHelp(coordinate: CliHelpCoordinate): string {
  switch (coordinate.kind) {
    case "root":
      return renderRootHelp();
    case "contract":
      return renderContractHelp(coordinate.command);
    case "akuma":
      return renderAkumaHelp(coordinate.action);
    case "debt":
      return renderDebtHelp(coordinate.action);
    case "install":
      return renderInstallHelp();
    case "whoami":
      return renderLeafHelp("whoami", WHOAMI);
  }
}

function commandName(command: ParsedCommand): string {
  if (!("name" in command)) return command.command;
  if (command.name.startsWith("debt.")) return "debt";
  return command.name === "surveil" && command.input.off === true ? "unsurveil" : command.name;
}

export function usageGuideForCommand(command: ParsedCommand) {
  const name = commandName(command);
  const subcommand =
    name === "debt" && "name" in command
      ? command.name === "debt.addDocument"
        ? "add"
        : command.name.slice(5)
      : undefined;
  const path = subcommand === undefined ? name : `${name} ${subcommand}`;
  return commandGuide(path, name === "install" ? INSTALL_USAGE : leaf(commandCoordinate(name, subcommand))!.usage);
}

export function commandRepoUse(command: ParsedCommand) {
  return "name" in command ? repoUse(command.name, command.input) : "none";
}

export function assertExplicitRepoUse(command: ParsedCommand, repo: string | undefined): void {
  if (repo === undefined || commandRepoUse(command) !== "none") return;
  const name = commandName(command);
  throw new CliUsageError(
    name === "spawn" ? "--repo has no consumer without --contract" : `--repo has no consumer for ${name}`,
  );
}

type InvocationPaths = { cwd?: string; repo?: string };

const HELP_FLAGS: readonly string[] = ["--help", "-h"];

function pathRefusal(
  paths: InvocationPaths,
  name: keyof InvocationPaths,
  flag: string,
  value: string | undefined,
): string | undefined {
  if (paths[name] !== undefined) return `${name === "cwd" ? "-C/--cwd" : "--repo"} may appear only once`;
  if (value === undefined || value.startsWith("-") || isBlankInput(value)) return `${flag} requires a path`;
  paths[name] = value;
  return undefined;
}

export function invocationTokens(argv: readonly string[]) {
  const paths: InvocationPaths = {};
  const words: LeafToken[] = [];
  let pathError: string | undefined;
  let help: CliHelpCoordinate | undefined;
  let coordinate: CliHelpCoordinate = { kind: "root" };
  let literal = false;
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index]!;
    if (literal) {
      words.push({ token, literal: true });
      continue;
    }
    if (token === "--") literal = true;
    const option = longOption(token);
    const name = token === "-C" ? "cwd" : option?.name;
    if (name === "cwd" || name === "repo") {
      const refusal = pathRefusal(paths, name, token === "-C" ? token : `--${name}`, option?.inline ?? argv[index + 1]);
      if (refusal === undefined && option?.inline === undefined) index++;
      pathError ??= refusal;
      continue;
    }
    if (HELP_FLAGS.includes(token)) help ??= coordinate;
    words.push({ token, option: ownOption(option, leaf(coordinate), () => argv[++index]) });
    if (words.length <= 2) coordinate = commandCoordinate(words[0]!.token, words[1]?.token);
  }
  return {
    paths,
    words,
    help,
    coordinate,
    pathError,
    json: words.some(({ token, literal }) => token === "--json" && !literal),
  };
}

function parseWhoami(args: readonly LeafToken[]): VerbRequest<"whoami"> {
  const fail = (message: string): never => {
    throw new CliUsageError(message, commandGuide("whoami", WHOAMI.usage));
  };
  const { flags, positionals } = scanArgs(
    args,
    { subject: "whoami", flags: WHOAMI.flags, stdinRefusal: "whoami reads no stdin" },
    fail,
  );
  if (positionals.length > 0) fail("whoami accepts no arguments");
  return { name: "whoami", input: {}, output: flags.json === true ? "json" : "text" };
}

function unknownCommand(candidate: string, debt = false): never {
  throw new CliUsageError(
    `unknown ${debt ? "debt " : ""}command: ${candidate}`,
    unknownCommandGuide(debt ? DEBT_FAMILY_USAGE_GUIDE : ROOT_USAGE_GUIDE, candidate),
  );
}

export function parseArgv(argv: readonly string[]): ParsedInvocation {
  return parseInvocation(invocationTokens(argv));
}

export function parseInvocation({
  words: [root, ...args],
  help,
  coordinate,
  paths,
  pathError,
}: ReturnType<typeof invocationTokens>): ParsedInvocation {
  if (pathError !== undefined) throw new CliUsageError(pathError, ROOT_USAGE_GUIDE);
  if (help !== undefined) return { help };
  if (root === undefined) return { help: { kind: "root" } };
  if (root.token === "--version" && args.length === 0) return { version: true };
  switch (coordinate.kind) {
    case "contract":
      return { ...paths, command: parseContractCommand(coordinate.command, args) };
    case "akuma":
      return { ...paths, command: parseAkumaCommand(coordinate.action, args) };
    case "whoami":
      return { ...paths, command: parseWhoami(args) };
    case "install":
      return { ...paths, command: parseInstallCommand(args.map(({ token }) => token)) };
    case "debt": {
      if (args.length === 0) return { help: coordinate };
      if (coordinate.action === undefined) return unknownCommand(args[0]!.token, true);
      return { ...paths, command: parseDebtCommand(coordinate.action, args.slice(1)) };
    }
    case "root":
      return unknownCommand(root.token);
  }
}
