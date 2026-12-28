import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readlinkSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseArgv } from "../src/cli/parse.js";
import { installOutcome, installHarnesses, renderInstallText } from "../src/cli/commands/install.js";
import type { ProcessInput, ProcessOutcome } from "../src/runtime/proc/run.js";

// The install recipes name the built marketplace root relative to the module that holds them, so the
// expectation follows that same module through the compile seam (.test-build/src links to build/src).
const installModule = fileURLToPath(
  new URL(
    import.meta.url.endsWith(".js") ? "../src/cli/commands/install.js" : "../src/cli/commands/install.ts",
    import.meta.url,
  ),
);
const realInstallModule = realpathSync(installModule);
const assetsRoot = resolve(dirname(realInstallModule), "../../../plugins");
const opencodePluginRoot = join(assetsRoot, "opencode");
const packageRoot = resolve(
  dirname(realInstallModule),
  realInstallModule.endsWith("/src/cli/commands/install.ts") ? "../../.." : "../../../..",
);

const terminal = (code = 0, stderr = "", stdout = ""): ProcessOutcome => ({
  kind: "terminal",
  code,
  stdout,
  stderr,
  truncated: false,
});

const openCodeRunner =
  (version = "opencode v2.0.20\n", calls: string[][] = []) =>
  async (input: ProcessInput): Promise<ProcessOutcome> => {
    calls.push([...input.argv]);
    if (input.argv[0] === "opencode" && input.argv[1] === "--version") return terminal(0, "", version);
    return terminal();
  };

test("install parses one supported harness and --all", () => {
  assert.deepEqual(parseArgv(["install", "claude", "--json"]), {
    command: { command: "install", harnesses: ["claude"], output: "json" },
  });
  assert.deepEqual(parseArgv(["install", "--all"]), {
    command: { command: "install", harnesses: ["codex", "claude", "opencode", "pi", "antigravity"], output: "text" },
  });
});

test("Codex and Claude use their native marketplace recipes", async () => {
  const calls: string[][] = [];
  const runner = async (input: ProcessInput): Promise<ProcessOutcome> => {
    calls.push([...input.argv]);
    return terminal();
  };
  const result = await installHarnesses(["codex", "claude"], {}, runner);
  const root = assetsRoot;
  assert.deepEqual(calls, [
    ["codex", "plugin", "marketplace", "add", root, "--json"],
    ["codex", "plugin", "add", "keiyaku", "--marketplace", "keiyaku", "--json"],
    ["claude", "plugin", "marketplace", "add", root],
    ["claude", "plugin", "install", "keiyaku@keiyaku", "--scope", "user"],
    ["claude", "plugin", "update", "keiyaku@keiyaku", "--scope", "user"],
  ]);
  assert.equal(installOutcome(result), "accepted");
});

test("--all records failure and continues in fixed harness order", async () => {
  const configHome = mkdtempSync(join(tmpdir(), "keiyaku-install-all-"));
  try {
    const calls: string[][] = [];
    const runner = async (input: ProcessInput): Promise<ProcessOutcome> => {
      calls.push([...input.argv]);
      if (input.argv[0] === "claude") return terminal(7, "not configured");
      if (input.argv[0] === "opencode" && input.argv[1] === "--version") return terminal(0, "", "opencode v2.0.20\n");
      return terminal();
    };
    const result = await installHarnesses(
      ["codex", "claude", "opencode", "pi", "antigravity"],
      { XDG_CONFIG_HOME: configHome },
      runner,
    );
    assert.deepEqual(
      result.results.map((item) => [item.harness, item.status]),
      [
        ["codex", "installed"],
        ["claude", "failed"],
        ["opencode", "installed"],
        ["pi", "installed"],
        ["antigravity", "installed"],
      ],
    );
    assert.deepEqual(
      calls.map((argv) => argv[0]),
      ["codex", "codex", "claude", "opencode", "opencode", "pi", "agy"],
    );
    assert.deepEqual(calls[3], ["opencode", "--version"]);
    assert.deepEqual(calls[4], ["opencode", "plugin", "remove", opencodePluginRoot]);
    assert.deepEqual(calls[5], ["pi", "install", packageRoot]);
    assert.deepEqual(calls[6], ["agy", "plugin", "install", join(assetsRoot, "antigravity")]);
    const linkPath = join(configHome, "opencode", "plugins", "keiyaku");
    assert.equal(lstatSync(linkPath).isSymbolicLink(), true);
    assert.equal(readlinkSync(linkPath), opencodePluginRoot);
    assert.equal(installOutcome(result), "failed");
    assert.match(renderInstallText(result), /claude failed: claude exited 7: not configured/);
  } finally {
    rmSync(configHome, { recursive: true, force: true });
  }
});

test("OpenCode install links the v2 plugin idempotently and replaces stale symlinks", async () => {
  const home = mkdtempSync(join(tmpdir(), "keiyaku-install-opencode-"));
  try {
    const pluginsDir = join(home, ".config", "opencode", "plugins");
    const linkPath = join(pluginsDir, "keiyaku");
    mkdirSync(pluginsDir, { recursive: true });
    symlinkSync(join(home, "nonexistent-old-plugin"), linkPath, process.platform === "win32" ? "junction" : "dir");

    const calls: string[][] = [];
    const first = await installHarnesses(["opencode"], { HOME: home }, openCodeRunner("opencode v2.0.20\n", calls));
    assert.equal(installOutcome(first), "accepted");
    assert.deepEqual(calls, [
      ["opencode", "--version"],
      ["opencode", "plugin", "remove", opencodePluginRoot],
    ]);
    assert.equal(readlinkSync(linkPath), opencodePluginRoot);

    const second = await installHarnesses(["opencode"], { HOME: home }, openCodeRunner("opencode v2.0.20\n"));
    assert.equal(installOutcome(second), "accepted");
    assert.equal(readlinkSync(linkPath), opencodePluginRoot);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("OpenCode install refuses unsupported versions and non-symlink plugin paths", async () => {
  const configHome = mkdtempSync(join(tmpdir(), "keiyaku-install-opencode-refuse-"));
  try {
    const v1Calls: string[][] = [];
    const v1 = await installHarnesses(
      ["opencode"],
      { XDG_CONFIG_HOME: configHome },
      openCodeRunner("opencode v1.4.2\n", v1Calls),
    );
    assert.equal(installOutcome(v1), "failed");
    assert.deepEqual(v1Calls, [["opencode", "--version"]]);
    assert.match(renderInstallText(v1), /unsupported; upgrade to OpenCode 2\.x/);

    const existingDir = join(configHome, "opencode", "plugins", "keiyaku");
    mkdirSync(existingDir, { recursive: true });
    const blocked = await installHarnesses(
      ["opencode"],
      { XDG_CONFIG_HOME: configHome },
      openCodeRunner("opencode v2.0.20\n"),
    );
    assert.equal(installOutcome(blocked), "failed");
    assert.match(renderInstallText(blocked), /refusing to overwrite non-symlink/);
    assert.equal(lstatSync(existingDir).isDirectory(), true);
  } finally {
    rmSync(configHome, { recursive: true, force: true });
  }
});
