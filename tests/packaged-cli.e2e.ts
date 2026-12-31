import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { commitCandidate, document, repositoryWithMain } from "./support/library-verbs.js";
import { temporaryDirectory } from "./support/process.js";

const root = resolve(import.meta.dirname, import.meta.url.endsWith(".js") ? "../.." : "..");
const windows = process.platform === "win32";
const artifact = "build/src/runtime/proc/windows-launch.exe";

function npm(args: readonly string[], cwd: string): string {
  return execFileSync(windows ? "npm.cmd" : "npm", args, { cwd, encoding: "utf8", shell: windows, stdio: "pipe" });
}

test("one published package survives postpack, installs and runs against a real repository", (t) => {
  const fixture = temporaryDirectory(t, "keiyaku-package-");
  const destination = join(fixture, "packed");
  const installed = join(fixture, "installed");
  const cache = join(fixture, "cache");
  const sdkPack = join(fixture, "sdk");
  for (const path of [destination, installed, cache, sdkPack]) mkdirSync(path);
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const [{ filename, shasum }] = JSON.parse(npm(["pack", "--json", "--pack-destination", destination, "--cache", cache], root));
  assert.deepEqual(readdirSync(destination), [filename], "postpack preserves the caller's destination");
  assert.equal(existsSync(join(root, filename)), false);
  const archive = join(destination, filename);
  assert.equal(createHash("sha1").update(readFileSync(archive)).digest("hex"), shasum);
  const paths = execFileSync("tar", ["-tzf", archive], { encoding: "utf8" }).split(/\r?\n/u);
  for (const path of [
    artifact,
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
    "build/skills/keiyaku-akuma/references/automation.md",
  ]) assert.ok(paths.includes(`package/${path}`), `missing packed asset: ${path}`);
  assert.ok(paths.every((path) => !/\/(?:integrations|node_modules)\/|^package\/build\/plugins\/square\//u.test(path)));

  // Install against locked local dependencies; pack the Claude dependency so hiding it cannot change the source tree.
  const claude = "@anthropic-ai/claude-agent-sdk";
  const [{ filename: sdkArchive }] = JSON.parse(npm(
    ["pack", "--json", "--ignore-scripts", "--pack-destination", sdkPack, "--cache", cache],
    join(root, "node_modules", claude),
  ));
  const dependencies = Object.fromEntries(Object.keys(manifest.dependencies).map((name) => [
    name, `file:${name === claude ? join(sdkPack, sdkArchive) : join(root, "node_modules", name)}`,
  ]));
  writeFileSync(join(installed, "package.json"), JSON.stringify({ name: "external-consumer", private: true, dependencies }));
  npm([
    "install", "--ignore-scripts", "--no-audit", "--no-fund", "--prefer-offline", "--legacy-peer-deps",
    "--no-bin-links", "--package-lock=false", archive,
  ], installed);

  const pkg = join(installed, "node_modules", "@astrosheep", "keiyaku");
  const pkgJson = join(pkg, "package.json");
  const metadata = JSON.parse(readFileSync(pkgJson, "utf8"));
  assert.equal(metadata.name, "@astrosheep/keiyaku");
  assert.equal(metadata.version, manifest.version);
  assert.deepEqual(metadata.bin, {
    kei: "build/src/cli/index.js", keiyaku: "build/src/cli/index.js", "keiyaku-mcp": "build/src/mcp/index.js",
  });
  const target = join(pkg, metadata.bin.keiyaku);
  assert.equal(readFileSync(target, "utf8").split("\n", 1)[0], "#!/usr/bin/env node");
  if (!windows) assert.notEqual(statSync(target).mode & 0o111, 0, "installed CLI must be executable");

  const build = join(pkg, "build");
  const skills = ["keiyaku", "keiyaku-akuma", "keiyaku-babysit", "keiyaku-bind", "keiyaku-debt", "keiyaku-workflow"];
  for (const host of ["claude", "codex", "opencode"]) {
    for (const skill of skills) {
      const path = join("skills", skill, "SKILL.md");
      assert.deepEqual(readFileSync(join(build, "plugins", host, path)), readFileSync(join(build, path)), `${host}: ${skill}`);
    }
  }
  const marketplace = (path: string) => JSON.parse(readFileSync(join(build, "plugins", path), "utf8")).plugins[0].source;
  assert.equal(marketplace(".claude-plugin/marketplace.json"), "./claude");
  assert.equal(marketplace(".agents/plugins/marketplace.json").path, "./codex");

  const node = (args: readonly string[], input?: string) => execFileSync(process.execPath, args, {
    cwd: installed, encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"],
  });
  const inspect = (path: string, source: string) =>
    node(["--input-type=module", "--eval", source, pathToFileURL(join(build, path)).href]);
  assert.deepEqual(JSON.parse(inspect("plugins/opencode/index.js", `
    const { default: plugin } = await import(process.argv.at(-1));
    const registered = new Map();
    await plugin.setup({ skill: { async transform(cb) { cb({ get: (id) => registered.get(id), add: (s) => registered.set(s.id, s) }); } } });
    process.stdout.write(JSON.stringify({ id: plugin.id, skills: [...registered.keys()].sort() }));
  `)), { id: "keiyaku", skills });

  const installedSdk = join(installed, "node_modules", claude);
  renameSync(installedSdk, `${installedSdk}.hidden`);
  assert.match(node([target, "--help"]), /^usage  keiyaku <command> \[options\]$/mu);
  writeFileSync(join(installed, "package.json"), JSON.stringify({ name: "misleading-consumer", version: "0.0.0-misleading" }));
  assert.equal(node([target, "--version"]), `${manifest.version}\n`);
  writeFileSync(pkgJson, JSON.stringify({ ...metadata, version: "4.5.20-fresh" }));
  assert.equal(node([target, "--version"]), "4.5.20-fresh\n");
  assert.equal(existsSync(join(installed, ".keiyaku")), false);

  const raw = repositoryWithMain({ files: { "README.md": "initial\n" } });
  const cli = (args: readonly string[], input?: string) => node([target, "-C", raw.path, ...args], input);
  assert.equal(JSON.parse(cli(["kanshi", "--json"])).contracts.counts.undelivered, 0);
  assert.deepEqual(JSON.parse(cli(["region", "--shared", "--json"])), { kind: "region-shared" });
  const terms = document();
  const bound = JSON.parse(cli(["bind", "--gates", "", "--json", "-"], terms));
  assert.equal(bound.kind, "accepted");
  assert.equal(cli(["show", bound.contractId]), terms);
  commitCandidate(raw, bound.worktreePath);
  const delivered = JSON.parse(cli(["deliver", bound.contractId, "--json"]));
  assert.equal(delivered.placement.placed, true);
  assert.equal(raw.run(["show", "HEAD:candidate.txt"]), "candidate\n");
  assert.equal(existsSync(bound.worktreePath), false);

  const { config, pi, launch } = JSON.parse(inspect("src/akuma/providers/index.js", `
    const { decodeProviderExecution, resolveProviderExecution } = await import(process.argv.at(-1));
    const config = { name: "claude", kind: "claude-agent-sdk" };
    const claude = await resolveProviderExecution(config);
    const pi = await resolveProviderExecution({ name: "pi", kind: "pi" });
    let launch;
    try {
      await claude.start({ launchTells: [{ id: "launch", text: "start" }], cwd: process.cwd(), options: {}, session: { kind: "fresh" } }).result;
    } catch (error) { launch = error.message; }
    process.stdout.write(JSON.stringify({ config: decodeProviderExecution(config), pi: typeof pi.start, launch }));
  `));
  assert.deepEqual(config, { name: "claude", kind: "claude-agent-sdk" });
  assert.equal(pi, "function");
  assert.match(launch, /Cannot find package.*claude-agent-sdk/u);
});

test("packaging refuses a missing or corrupt Windows launcher artifact", (t) => {
  const fixture = temporaryDirectory(t, "keiyaku-launcher-refusal-");
  const packed = join(fixture, "packed");
  for (const path of ["scripts", "build/src/runtime/proc", "packed"]) mkdirSync(join(fixture, path), { recursive: true });
  for (const path of ["package.json", "scripts/verify-package.js"]) copyFileSync(join(root, path), join(fixture, path));
  const pack = () => npm(["pack", "--pack-destination", packed], fixture);
  writeFileSync(join(fixture, artifact), "corrupt");
  assert.throws(pack, /not a PE image/u);
  unlinkSync(join(fixture, artifact));
  assert.throws(pack, /artifact is missing/u);
  assert.deepEqual(readdirSync(packed), []);
});
