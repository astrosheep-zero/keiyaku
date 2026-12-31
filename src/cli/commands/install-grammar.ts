import { CliUsageError, commandGuide, renderLeafHelp } from "../usage.js";

const HARNESS_NAMES = ["codex", "claude", "opencode", "pi", "antigravity"] as const;
export type HarnessName = (typeof HARNESS_NAMES)[number];

export type ParsedInstallCommand = Readonly<{
  command: "install";
  harnesses: readonly HarnessName[];
  output: "text" | "json";
}>;

export const INSTALL_USAGE = `install <${HARNESS_NAMES.join("|")}>\ninstall --all`;
export const INSTALL_ROOT_PURPOSE = "Install the Keiyaku plugin into a supported coding harness.";

function isHarness(value: string | undefined): value is HarnessName {
  return value !== undefined && (HARNESS_NAMES as readonly string[]).includes(value);
}

const INSTALL_GUIDE = commandGuide("install", INSTALL_USAGE);

export function parseInstallCommand(argv: readonly string[]): ParsedInstallCommand {
  let all = false;
  let json = false;
  const positionals: string[] = [];
  for (const token of argv) {
    if (token === "--all") {
      if (all) throw new CliUsageError("duplicate option: --all", INSTALL_GUIDE);
      all = true;
    } else if (token === "--json") {
      if (json) throw new CliUsageError("duplicate option: --json", INSTALL_GUIDE);
      json = true;
    } else if (token.startsWith("--")) {
      throw new CliUsageError(`option ${token} is not valid for install`, INSTALL_GUIDE);
    } else {
      positionals.push(token);
    }
  }
  if (positionals.length > 1) throw new CliUsageError("install accepts at most one harness", INSTALL_GUIDE);
  const harness = positionals[0];
  if (all && harness !== undefined) throw new CliUsageError("install accepts either a harness or --all", INSTALL_GUIDE);
  if (!all && !isHarness(harness))
    throw new CliUsageError("install requires a supported harness or --all", INSTALL_GUIDE);
  return {
    command: "install",
    harnesses: all ? HARNESS_NAMES : [harness as HarnessName],
    output: json ? "json" : "text",
  };
}

export function renderInstallHelp(): string {
  return renderLeafHelp("install", {
    usage: INSTALL_USAGE,
    purpose: INSTALL_ROOT_PURPOSE,
    details: "--all continues past failures and fails if any harness failed.",
  });
}
