import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

type PackageManifest = {
  dependencies?: Readonly<Record<string, string>>;
  name: string;
  version: string;
};

const root = resolve(import.meta.dirname, "..");

function command(executable: string, args: readonly string[], cwd: string, shell = false): string {
  return execFileSync(executable, args, {
    cwd,
    encoding: "utf8",
    shell,
    stdio: ["ignore", "pipe", "pipe"],
  }).toString();
}

function npmCommand(args: readonly string[], cwd: string): string {
  return command(process.platform === "win32" ? "npm.cmd" : "npm", args, cwd, process.platform === "win32");
}

function installedCommand(args: readonly string[], cwd: string): string {
  return command(
    process.execPath,
    [join(cwd, "node_modules", "@astrosheep", "keiyaku", "build", "src", "cli", "index.js"), ...args],
    cwd,
  );
}

test("published package installs one keiyaku CLI and runs against a real repository", () => {
  const packed = mkdtempSync(join(tmpdir(), "keiyaku-packed-"));
  const installed = mkdtempSync(join(tmpdir(), "keiyaku-installed-"));
  const cache = mkdtempSync(join(tmpdir(), "keiyaku-npm-cache-"));
  const repository = mkdtempSync(join(tmpdir(), "keiyaku-e2e-repo-"));

  try {
    npmCommand(["pack", "--ignore-scripts", "--pack-destination", packed, "--cache", cache], root);
  const archives = readdirSync(packed).filter((name) => name.endsWith(".tgz"));
  assert.equal(archives.length, 1, `expected one package archive, got ${archives.join(", ")}`);
  const packageArchive = join(packed, archives[0]!);
  const listing = command("tar", ["-tzf", packageArchive], root);
  const archivePaths = listing.split(/\r?\n/u);
  for (const path of [
    "build/src/runtime/proc/windows-launch.exe",
    "build/plugins/.agents/plugins/marketplace.json",
    "build/plugins/.claude-plugin/marketplace.json",
    "build/plugins/antigravity/plugin.json",
    "build/plugins/antigravity/mcp_config.json",
    "build/plugins/antigravity/skills/keiyaku/SKILL.md",
    "build/plugins/claude/.claude-plugin/plugin.json",
    "build/plugins/codex/.codex-plugin/plugin.json",
    "build/plugins/opencode/index.js",
    "build/plugins/opencode/package.json",
    "build/plugins/pi/keiyaku.ts",
    "plugins/pi/keiyaku.ts",
    "build/src/pi/index.js",
    "build/src/pi/index.d.ts",
    "build/skills/keiyaku-akuma/SKILL.md",
    "build/skills/keiyaku-akuma/references/automation.md",
  ]) assert.ok(archivePaths.includes(`package/${path}`), `missing packed asset: ${path}`);
  assert.equal(archivePaths.some((path) => path.includes("/integrations/") || path.includes("/node_modules/")), false);
  assert.equal(archivePaths.some((path) => path.startsWith("package/build/plugins/square/")), false);
  const claudePackage = join(root, "node_modules", "@anthropic-ai", "claude-agent-sdk");
  npmCommand(["pack", "--ignore-scripts", "--pack-destination", packed, "--cache", cache], claudePackage);
  const claudeArchives = readdirSync(packed).filter(
    (name) => name.startsWith("anthropic-ai-claude-agent-sdk-") && name.endsWith(".tgz"),
  );
  assert.equal(claudeArchives.length, 1, `expected one Claude package archive, got ${claudeArchives.join(", ")}`);

  const packageManifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as PackageManifest;
  const dependencies = Object.fromEntries(
    Object.keys(packageManifest.dependencies ?? {}).map((name) => [
      name,
      name === "@anthropic-ai/claude-agent-sdk"
        ? `file:${join(packed, claudeArchives[0]!)}`
        : `file:${join(root, "node_modules", name)}`,
    ]),
  );
  writeFileSync(
    join(installed, "package.json"),
    `${JSON.stringify(
      {
        name: "keiyaku-e2e-consumer",
        private: true,
        dependencies,
      },
      null,
      2,
    )}\n`,
  );
  npmCommand(
    [
      "install",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--prefer-offline",
      "--legacy-peer-deps",
      "--no-bin-links",
      "--package-lock=false",
      packageArchive,
    ],
    installed,
  );

  const installedPackage = JSON.parse(
    readFileSync(join(installed, "node_modules", "@astrosheep", "keiyaku", "package.json"), "utf8"),
  ) as { name: string; version: string; bin: Record<string, string> };
  assert.equal(packageManifest.name, "@astrosheep/keiyaku");
  assert.equal(installedPackage.name, "@astrosheep/keiyaku");
  assert.equal(installedPackage.version, packageManifest.version);
  assert.deepEqual(installedPackage.bin, {
    kei: "build/src/cli/index.js",
    keiyaku: "build/src/cli/index.js",
    "keiyaku-mcp": "build/src/mcp/index.js",
  });

  const installedBuild = join(installed, "node_modules", "@astrosheep", "keiyaku", "build");
  for (const host of ["claude", "codex", "opencode"]) {
    for (const skill of ["keiyaku", "keiyaku-debt", "keiyaku-bind", "keiyaku-workflow", "keiyaku-akuma", "keiyaku-babysit"]) {
      assert.equal(
        readFileSync(join(installedBuild, "plugins", host, "skills", skill, "SKILL.md"), "utf8"),
        readFileSync(join(installedBuild, "skills", skill, "SKILL.md"), "utf8"),
        `${host} must receive a self-contained copy of ${skill}`,
      );
    }
  }
  const claudeMarketplace = JSON.parse(readFileSync(join(installedBuild, "plugins", ".claude-plugin", "marketplace.json"), "utf8"));
  assert.equal(claudeMarketplace.plugins[0].source, "./claude");
  const codexMarketplace = JSON.parse(readFileSync(join(installedBuild, "plugins", ".agents", "plugins", "marketplace.json"), "utf8"));
  assert.equal(codexMarketplace.plugins[0].source.path, "./codex");
  const opencodeLoaded = JSON.parse(
    command(
      "node",
      [
        "--input-type=module",
        "--eval",
        [
          "const { default: plugin } = await import(process.argv.at(-1));",
          "const registered = new Map();",
          "await plugin.setup({ skill: { async transform(cb) { cb({ get: (id) => registered.get(id), add: (s) => registered.set(s.id, s) }); } } });",
          "process.stdout.write(JSON.stringify({ id: plugin.id, skills: [...registered.keys()].sort() }));",
        ].join("\n"),
        pathToFileURL(join(installedBuild, "plugins", "opencode", "index.js")).href,
      ],
      installed,
    ),
  ) as { id: string; skills: string[] };
  assert.deepEqual(opencodeLoaded, {
    id: "keiyaku",
    skills: ["keiyaku", "keiyaku-akuma", "keiyaku-babysit", "keiyaku-bind", "keiyaku-debt", "keiyaku-workflow"],
  });

  const target = join(installedBuild, "src", "cli", "index.js");
  assert.equal(readFileSync(target, "utf8").split("\n", 1)[0], "#!/usr/bin/env node");
  if (process.platform !== "win32") {
    assert.notEqual(statSync(target).mode & 0o111, 0, "installed CLI must be executable");
  }
  const claudeSdk = join(installed, "node_modules", "@anthropic-ai", "claude-agent-sdk");
  renameSync(claudeSdk, `${claudeSdk}.hidden`);
  assert.match(installedCommand(["--help"], installed), /^usage  keiyaku <command> \[options\]$/mu);
  writeFileSync(
    join(installed, "package.json"),
    `${JSON.stringify({ name: "misleading-consumer", version: "0.0.0-misleading" })}\n`,
  );
  assert.equal(installedCommand(["--version"], installed), `${packageManifest.version}\n`);
  writeFileSync(
    join(installed, "node_modules", "@astrosheep", "keiyaku", "package.json"),
    `${JSON.stringify({ ...installedPackage, version: "4.5.20-fresh" })}\n`,
  );
  assert.equal(installedCommand(["--version"], installed), "4.5.20-fresh\n");
  assert.equal(existsSync(join(installed, ".keiyaku")), false);

  command("git", ["init", "--quiet", "--initial-branch=main", repository], repository);
  command("git", ["config", "user.name", "Keiyaku E2E"], repository);
  command("git", ["config", "user.email", "keiyaku-e2e@example.invalid"], repository);
  writeFileSync(join(repository, "README.md"), "initial\n");
  command("git", ["add", "README.md"], repository);
  command("git", ["commit", "--quiet", "-m", "initial"], repository);
  const status = JSON.parse(installedCommand(["-C", repository, "kanshi", "--json"], installed)) as {
    contracts?: unknown;
  };
  assert.deepEqual(
    status.contracts,
    {
      counts: {
        delivered: 0,
        undelivered: 0,
        awaitingReview: 0,
        awaitingVerification: 0,
        negativeEvidence: 0,
        blockedOnPrerequisites: 0,
      },
    },
    "an established empty Git World reports an observed empty Contract section",
  );

  assert.deepEqual(
    JSON.parse(installedCommand(["-C", repository, "region", "--shared", "--json"], installed)),
    { kind: "region-shared" },
    "the packaged shared Region command reports known emptiness",
  );

  const providerRegistry = join(
    installed,
    "node_modules",
    "@astrosheep",
    "keiyaku",
    "build",
    "src",
    "akuma",
    "providers",
    "index.js",
  );
  const inspect = (source: readonly string[]): string =>
    command(
      "node",
      ["--input-type=module", "--eval", source.join("\n"), pathToFileURL(providerRegistry).href],
      installed,
    );
  assert.deepEqual(
    JSON.parse(
      inspect([
        "const { decodeProviderExecution } = await import(process.argv.at(-1));",
        'process.stdout.write(JSON.stringify(decodeProviderExecution({ name: "claude", kind: "claude-agent-sdk" })));',
      ]),
    ),
    { name: "claude", kind: "claude-agent-sdk" },
  );
  assert.deepEqual(
    JSON.parse(
      inspect([
        "const { resolveProviderExecution } = await import(process.argv.at(-1));",
        'const selected = await resolveProviderExecution({ name: "pi", kind: "pi" });',
        "process.stdout.write(JSON.stringify({",
        "  name: selected.execution.name,",
        "  kind: selected.execution.kind,",
        "  hasStart: typeof selected.adapter.start === 'function',",
        "}));",
      ]),
    ),
    { name: "pi", kind: "pi", hasStart: true },
  );
  assert.deepEqual(
    JSON.parse(
      inspect([
        "const { resolveProviderExecution } = await import(process.argv.at(-1));",
        'const selected = await resolveProviderExecution({ name: "claude", kind: "claude-agent-sdk" });',
        "process.stdout.write(JSON.stringify({",
        "  name: selected.execution.name,",
        "  kind: selected.execution.kind,",
        "  hasStart: typeof selected.adapter.start === 'function',",
        "}));",
      ]),
    ),
    { name: "claude", kind: "claude-agent-sdk", hasStart: true },
  );
  assert.throws(
    () =>
      inspect([
        "const { resolveProviderExecution } = await import(process.argv.at(-1));",
        'const selected = await resolveProviderExecution({ name: "claude", kind: "claude-agent-sdk" });',
        'await selected.adapter.start({ launchTells: [{ id: "launch", text: "start" }], cwd: process.cwd(), options: {}, session: { kind: "fresh" } }).result;',
      ]),
    /Cannot find package/u,
  );
  } finally {
    rmSync(packed, { recursive: true, force: true });
    rmSync(installed, { recursive: true, force: true });
    rmSync(cache, { recursive: true, force: true });
    rmSync(repository, { recursive: true, force: true });
  }
});

test("packaging refuses a missing or corrupt Windows launcher artifact", () => {
  const fixture = mkdtempSync(join(tmpdir(), "keiyaku-launcher-refusal-"));
  const artifact = join(fixture, "build", "src", "runtime", "proc", "windows-launch.exe");
  const packed = join(fixture, "packed");
  mkdirSync(join(fixture, "scripts"), { recursive: true });
  mkdirSync(join(fixture, "build", "src", "runtime", "proc"), { recursive: true });
  mkdirSync(packed);
  copyFileSync(join(root, "package.json"), join(fixture, "package.json"));
  copyFileSync(join(root, "scripts", "verify-package.js"), join(fixture, "scripts", "verify-package.js"));
  try {
    writeFileSync(artifact, "corrupt");
    assert.throws(() => npmCommand(["pack", "--pack-destination", packed], fixture), /not a PE image/u);
    assert.equal(readdirSync(packed).filter((name) => name.endsWith(".tgz")).length, 0);
    unlinkSync(artifact);
    assert.throws(() => npmCommand(["pack", "--pack-destination", packed], fixture), /artifact is missing/u);
    assert.equal(readdirSync(packed).filter((name) => name.endsWith(".tgz")).length, 0);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test("postpack verification keeps the caller's explicit pack destination intact", () => {
  const fixture = mkdtempSync(join(tmpdir(), "keiyaku-pack-destination-"));
  const destination = join(fixture, "destination");
  const cache = mkdtempSync(join(tmpdir(), "keiyaku-pack-destination-cache-"));
  mkdirSync(join(fixture, "scripts"), { recursive: true });
  mkdirSync(join(fixture, "build", "src", "runtime", "proc"), { recursive: true });
  mkdirSync(destination);
  copyFileSync(join(root, "package.json"), join(fixture, "package.json"));
  copyFileSync(join(root, "scripts", "verify-package.js"), join(fixture, "scripts", "verify-package.js"));
  copyFileSync(
    join(root, "build", "src", "runtime", "proc", "windows-launch.exe"),
    join(fixture, "build", "src", "runtime", "proc", "windows-launch.exe"),
  );
  try {
    const [entry] = JSON.parse(
      npmCommand(["pack", "--json", "--pack-destination", destination, "--cache", cache], fixture),
    ) as [{ readonly filename: string; readonly shasum: string }];
    assert.ok(entry, "npm pack reported no tarball");
    assert.deepEqual(readdirSync(destination), [entry.filename]);
    const archive = join(destination, entry.filename);
    assert.equal(createHash("sha1").update(readFileSync(archive)).digest("hex"), entry.shasum);
    assert.ok(
      command("tar", ["-tzf", archive], fixture)
        .split(/\r?\n/u)
        .includes("package/build/src/runtime/proc/windows-launch.exe"),
    );
    assert.equal(readdirSync(fixture).filter((name) => name.endsWith(".tgz")).length, 0);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
    rmSync(cache, { recursive: true, force: true });
  }
});
