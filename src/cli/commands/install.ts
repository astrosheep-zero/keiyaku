import type { CliOutcome } from "../streams.js";
import { lstat, mkdir, readlink, stat, symlink, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ProcessInput, ProcessOutcome } from "../../runtime/proc/run.js";
import { CliUsageError, commandGuide, renderLeafHelp } from "../usage.js";

const HARNESS_NAMES = ["codex", "claude", "opencode", "pi", "antigravity"] as const;
type HarnessName = (typeof HARNESS_NAMES)[number];

export type ParsedInstallCommand = Readonly<{
  command: "install";
  harnesses: readonly HarnessName[];
  output: "text" | "json";
}>;

type HarnessInstallResult = Readonly<{
  harness: HarnessName;
  status: "installed" | "failed";
  diagnostic?: string;
}>;

export type InstallInvocationResult = Readonly<{
  kind: "install";
  results: readonly HarnessInstallResult[];
}>;

type InstallRunner = (input: ProcessInput) => Promise<ProcessOutcome>;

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

const INSTALL_TIMEOUT_MS = 5 * 60 * 1000;
const MODULE_URL = import.meta.url;
const INSTALL_DIR = dirname(fileURLToPath(MODULE_URL));
const ASSET_ROOT = resolve(INSTALL_DIR, "../../../plugins");
const OPENCODE_PLUGIN_ROOT = resolve(ASSET_ROOT, "opencode");
const PI_PACKAGE_SOURCE = resolve(
  INSTALL_DIR,
  MODULE_URL.endsWith("/src/cli/commands/install.ts") ? "../../.." : "../../../..",
);

function recipes(harness: Exclude<HarnessName, "opencode">): readonly (readonly string[])[] {
  switch (harness) {
    case "codex":
      return [
        ["codex", "plugin", "marketplace", "add", ASSET_ROOT, "--json"],
        ["codex", "plugin", "add", "keiyaku", "--marketplace", "keiyaku", "--json"],
      ];
    case "claude":
      return [
        ["claude", "plugin", "marketplace", "add", ASSET_ROOT],
        ["claude", "plugin", "install", "keiyaku@keiyaku", "--scope", "user"],
        ["claude", "plugin", "update", "keiyaku@keiyaku", "--scope", "user"],
      ];
    case "antigravity":
      return [["agy", "plugin", "install", resolve(ASSET_ROOT, "antigravity")]];
    case "pi":
      return [["pi", "install", PI_PACKAGE_SOURCE]];
  }
}

function parseOpenCodeMajor(output: string): number | undefined {
  const match = /^(?:opencode[ \t]+)?v?(\d+)\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?(?:\s|$)/iu.exec(output.trim());
  return match ? Number(match[1]) : undefined;
}

function openCodePluginsDir(environment: NodeJS.ProcessEnv): string {
  const xdg = environment.XDG_CONFIG_HOME?.trim();
  if (xdg) return resolve(xdg, "opencode", "plugins");
  const home = environment.HOME?.trim() || environment.USERPROFILE?.trim() || homedir();
  return resolve(home, ".config", "opencode", "plugins");
}

async function lstatOrMissing(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function linkOpenCodePlugin(environment: NodeJS.ProcessEnv): Promise<string | undefined> {
  const pluginsDir = openCodePluginsDir(environment);
  const linkPath = join(pluginsDir, "keiyaku");
  try {
    const source = await stat(OPENCODE_PLUGIN_ROOT);
    if (!source.isDirectory()) return `bundled opencode plugin is not a directory: ${OPENCODE_PLUGIN_ROOT}`;
    await mkdir(pluginsDir, { recursive: true });
    const existing = await lstatOrMissing(linkPath);
    if (existing !== undefined) {
      if (!existing.isSymbolicLink()) return `refusing to overwrite non-symlink at ${linkPath}`;
      if ((await readlink(linkPath)) === OPENCODE_PLUGIN_ROOT) return undefined;
      await unlink(linkPath);
    }
    await symlink(OPENCODE_PLUGIN_ROOT, linkPath, process.platform === "win32" ? "junction" : "dir");
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

async function installOpenCode(environment: NodeJS.ProcessEnv, run: InstallRunner): Promise<string | undefined> {
  const versionArgv = ["opencode", "--version"] as const;
  const versionOutcome = await run({ argv: versionArgv, env: environment, timeoutMs: INSTALL_TIMEOUT_MS });
  const versionError = diagnostic(versionArgv, versionOutcome);
  if (versionError.length > 0) return versionError;
  const versionText =
    versionOutcome.kind === "terminal" ? versionOutcome.stdout.trim() || versionOutcome.stderr.trim() : "";
  const major = parseOpenCodeMajor(versionText);
  if (major === undefined) return `opencode returned an unrecognized version: ${JSON.stringify(versionText)}`;
  if (major < 2) return `opencode ${versionText} is unsupported; upgrade to OpenCode 2.x`;

  const removeArgv = ["opencode", "plugin", "remove", OPENCODE_PLUGIN_ROOT] as const;
  const removeError = diagnostic(
    removeArgv,
    await run({ argv: removeArgv, env: environment, timeoutMs: INSTALL_TIMEOUT_MS }),
  );
  if (removeError.length > 0) return removeError;
  return linkOpenCodePlugin(environment);
}

function diagnostic(argv: readonly string[], outcome: ProcessOutcome): string {
  if (outcome.kind === "spawn-error") return `${argv[0]} unavailable: ${outcome.diagnostic}`;
  if (outcome.kind === "timeout") return `${argv[0]} timed out`;
  if (outcome.kind === "unknown-exit") return `${argv[0]} exited without a status`;
  if (outcome.kind === "cancelled") return `${argv[0]} cancelled`;
  if (outcome.code === 0) return "";
  const detail = outcome.stderr.trim() || outcome.stdout.trim();
  return `${argv[0]} exited ${outcome.code}${detail.length === 0 ? "" : `: ${detail}`}`;
}

export async function installHarnesses(
  harnesses: readonly HarnessName[],
  environment: NodeJS.ProcessEnv,
  runner?: InstallRunner,
): Promise<InstallInvocationResult> {
  const run = runner ?? (await import("../../runtime/proc/run.js")).runCrossPlatformProcess;
  const results: HarnessInstallResult[] = [];
  for (const harness of harnesses) {
    let failure: string | undefined;
    if (harness === "opencode") {
      failure = await installOpenCode(environment, run);
    } else {
      for (const argv of recipes(harness)) {
        const detail = diagnostic(argv, await run({ argv, env: environment, timeoutMs: INSTALL_TIMEOUT_MS }));
        if (detail.length > 0) {
          failure = detail;
          break;
        }
      }
    }
    results.push({
      harness,
      status: failure === undefined ? "installed" : "failed",
      ...(failure === undefined ? {} : { diagnostic: failure }),
    });
  }
  return { kind: "install", results };
}

export function renderInstallText(result: InstallInvocationResult): string {
  return result.results
    .map((item) =>
      item.status === "installed" ? `${item.harness} installed` : `${item.harness} failed: ${item.diagnostic}`,
    )
    .join("\n");
}

export function installOutcome(result: InstallInvocationResult): CliOutcome {
  return result.results.some((item) => item.status === "failed") ? "failed" : "accepted";
}
