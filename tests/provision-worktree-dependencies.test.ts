import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";

const provision = resolve("scripts/provision-worktree-dependencies.js");
const execFileAsync = promisify(execFile);
const skip = process.platform !== "darwin" && process.platform !== "linux";
const manifest = "package.json";
const lockfile = "package-lock.json";
const workspace = "packages/example";
const workspaceLink = "node_modules/example";
const payload = "node_modules/payload";

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keiyaku-deps-test-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const primary = join(root, "primary");
  const bin = join(root, "bin");
  const cache = join(root, "cache");
  const installs = join(root, "installs.log");
  mkdirSync(join(primary, workspace), { recursive: true });
  mkdirSync(bin);
  writeFileSync(installs, "");
  const env = {
    ...process.env,
    PATH: [bin, process.env.PATH].join(delimiter),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    KEIYAKU_DEPS_CACHE_DIR: cache,
    INSTALLS_LOG: installs,
  };
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: primary, env });
  const executable = (name: string, source: string) => writeFileSync(join(bin, name), source, { mode: 0o755 });
  // A fake npm checks the staged workspace input and creates a relative link the real clone must preserve.
  executable(
    "npm",
    `#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
assert.deepEqual(process.argv.slice(2), ['ci', '--ignore-scripts', '--prefer-offline']);
assert.equal(JSON.parse(fs.readFileSync('${manifest}', 'utf8')).name, 'fixture');
assert.equal(JSON.parse(fs.readFileSync('${workspace}/${manifest}', 'utf8')).name, 'example');
assert.equal(fs.existsSync('node_modules'), false, 'install started with a partial clone');
fs.appendFileSync(process.env.INSTALLS_LOG, process.cwd() + '\\n');
fs.mkdirSync('node_modules');
fs.symlinkSync('../${workspace}', '${workspaceLink}');
fs.writeFileSync('${payload}', 'clean');
`,
  );
  writeFileSync(join(primary, manifest), JSON.stringify({ name: "fixture", workspaces: [workspace] }));
  writeFileSync(join(primary, workspace, manifest), JSON.stringify({ name: "example" }));
  writeFileSync(
    join(primary, lockfile),
    JSON.stringify({ lockfileVersion: 3, packages: { [workspaceLink]: { link: true, resolved: workspace } } }),
  );
  git("init", "--quiet");
  git("add", manifest, lockfile, workspace);
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "fixture");
  return {
    primary,
    cache,
    executable,
    checkout(path: string) {
      const checkout = join(primary, path);
      git("worktree", "add", "--quiet", "--detach", checkout, "HEAD");
      return checkout;
    },
    run: (cwd: string) => execFileAsync(process.execPath, [provision], { cwd, env, timeout: 5000 }),
    installs: () => readFileSync(installs, "utf8").trim().split("\n").filter(Boolean),
  };
}

function key(cwd: string): string {
  return createHash("sha256")
    .update(readFileSync(join(cwd, lockfile)))
    .update(process.version)
    .update(process.platform)
    .update(process.arch)
    .digest("hex");
}

test("concurrent scratch checkouts reuse one isolated workspace-aware template per lockfile", { skip }, async (t) => {
  const f = fixture(t);
  const first = f.checkout("../first");
  const second = f.checkout("../second");
  const entry = join(f.cache, key(first));
  const oldLock = join(entry, "populate.lock");
  mkdirSync(oldLock, { recursive: true });
  utimesSync(oldLock, 0, 0);
  await Promise.all([f.run(first), f.run(second)]);
  assert.equal(f.installs().length, 1);
  assert.equal(lstatSync(join(second, "node_modules")).isDirectory(), true);
  assert.equal(realpathSync(join(second, workspaceLink)), join(second, workspace));

  writeFileSync(join(first, payload), "scratch edit");
  rmSync(join(second, payload));
  assert.equal(readFileSync(join(entry, payload), "utf8"), "clean");
  await f.run(second);
  assert.equal(f.installs().length, 1);
  assert.equal(readFileSync(join(second, payload), "utf8"), "clean");

  appendFileSync(join(second, lockfile), "\n");
  await f.run(second);
  assert.equal(f.installs().length, 2);
  assert.equal(readFileSync(join(f.cache, key(second), payload), "utf8"), "clean");
  assert.notEqual(key(first), key(second));
});

test("clone failure removes partial output before installing in scratch", { skip }, async (t) => {
  const f = fixture(t);
  const first = f.checkout("../first");
  const second = f.checkout("../second");
  await f.run(first);
  f.executable("cp", '#!/bin/sh\nfor target do :; done\nmkdir "$target"\nexit 1\n');
  await f.run(second);
  assert.equal(f.installs().at(-1), second);
  assert.equal(readFileSync(join(second, payload), "utf8"), "clean");
});

test("managed worktrees only remove a legacy link and leave local dependencies alone", { skip }, async (t) => {
  const f = fixture(t);
  const managed = f.checkout(".keiyaku/wt/managed");
  const local = join(managed, "node_modules");
  const shared = join(f.primary, "node_modules");
  mkdirSync(shared);
  symlinkSync(shared, local);
  await f.run(managed);
  assert.equal(existsSync(local), false);
  mkdirSync(local);
  writeFileSync(join(managed, payload), "local");
  await f.run(managed);
  assert.equal(readFileSync(join(managed, payload), "utf8"), "local");
  assert.deepEqual(f.installs(), []);
  assert.equal(existsSync(f.cache), false);
});
