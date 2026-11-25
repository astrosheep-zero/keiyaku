import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, parse } from "node:path";
import test, { after } from "node:test";
import { resolveInvocationCoordinates } from "../src/cli/coordinates.js";
import { parseArgv as parseInvocation } from "../src/cli/parse.js";
import type { ParsedCommandInvocation } from "../src/cli/runtime.js";
import { World } from "../src/world.js";
import { isKeiyakuError } from "../src/errors.js";

function parseArgv(argv: readonly string[]): ParsedCommandInvocation {
  const parsed = parseInvocation(argv);
  if (!("command" in parsed)) throw new Error("expected executable command");
  return parsed;
}

const temporaryRoots: string[] = [];

after(() => {
  for (const root of temporaryRoots) rmSync(root, { recursive: true, force: true });
});

function temporary(): string {
  const root = mkdtempSync(join(tmpdir(), "keiyaku-world-"));
  temporaryRoots.push(root);
  return root;
}

test("CLI coordinates resolve explicit and ambient cwd", async () => {
  const root = temporary();
  const explicit = join(root, "explicit");
  mkdirSync(explicit);
  const command = parseArgv(["spawn", "worker", "body"]).command;

  const ambient = await resolveInvocationCoordinates({ processCwd: root, command }, {});
  assert.equal(ambient.cwd, await realpath(root));

  const stated = await resolveInvocationCoordinates({ processCwd: root, cwd: "explicit", command }, {});
  assert.equal(stated.cwd, await realpath(explicit));
});

test("World.locate selects the nearest marker without creating one", async () => {
  const outer = temporary(),
    nested = join(outer, "a"),
    leaf = join(nested, "b", "c");
  mkdirSync(join(outer, ".keiyaku"));
  mkdirSync(join(nested, ".keiyaku"), { recursive: true });
  mkdirSync(leaf, { recursive: true });
  assert.equal(await World.locate(leaf), await realpath(nested));
  const bare = join(temporary(), "leaf");
  mkdirSync(bare);
  assert.equal(await World.locate(bare), null);
  const bareResolution = await World.resolve(bare);
  assert.equal(bareResolution.root, null);
  assert.equal(bareResolution.candidate, await realpath(bare));
  assert.equal(existsSync(join(bare, ".keiyaku")), false);
});

test("World resolution reuses a non-Git ancestor marker while World.at remains exact", async () => {
  const marked = temporary(),
    nested = join(marked, "a", "b");
  mkdirSync(join(marked, ".keiyaku"));
  mkdirSync(nested, { recursive: true });
  const resolution = await World.resolve(nested);
  assert.equal(resolution.root, await realpath(marked));
  assert.equal(resolution.candidate, await realpath(marked));
  assert.equal(await resolution.establish(), await realpath(marked));

  const root = temporary(),
    leaf = join(root, "a", "b");
  mkdirSync(leaf, { recursive: true });
  assert.equal(await World.at(leaf), await realpath(leaf));
  assert.equal(existsSync(join(leaf, ".keiyaku")), true);
  assert.equal(existsSync(join(root, ".keiyaku")), false);
});

test("World.prove mints only an exact canonical directory without writing", async () => {
  const root = temporary();
  const nested = join(root, "nested");
  const nestedMarker = join(nested, ".keiyaku");
  const missing = join(root, "missing");
  const file = join(root, "file");
  const markerFile = join(root, ".keiyaku-file");
  mkdirSync(nested);
  mkdirSync(join(root, ".keiyaku"));
  writeFileSync(file, "not a directory");
  writeFileSync(markerFile, "not a marker directory");
  const canonicalRoot = await realpath(root);
  const canonicalNested = await realpath(nested);
  const link = join(canonicalRoot, "world-link");
  symlinkSync(canonicalRoot, link);
  const before = [canonicalRoot, canonicalNested].map((path) => [path, readdirSync(path).sort()]);

  assert.equal(await World.prove(canonicalRoot), canonicalRoot);
  assert.equal(await World.prove(canonicalNested), canonicalNested);
  await assert.rejects(
    World.prove(`${canonicalRoot}/.`),
    (error) => isKeiyakuError(error, "invalid-world"),
  );
  await assert.rejects(World.prove("."), (error) => isKeiyakuError(error, "invalid-world"));
  await assert.rejects(World.prove(link), (error) => isKeiyakuError(error, "invalid-world"));
  await assert.rejects(World.prove(missing), (error) => isKeiyakuError(error, "invalid-world"));
  await assert.rejects(World.prove(file), (error) => isKeiyakuError(error, "invalid-world"));
  await assert.rejects(
    World.prove(markerFile),
    (error) => isKeiyakuError(error, "invalid-world"),
  );
  const canonicalHome = await realpath(homedir());
  assert.equal(await World.prove(canonicalHome), canonicalHome);
  assert.equal(await World.prove(parse(process.cwd()).root), parse(process.cwd()).root);
  assert.equal(existsSync(nestedMarker), false);
  assert.deepEqual(
    [canonicalRoot, canonicalNested].map((path) => [path, readdirSync(path).sort()]),
    before,
  );
});

test("isolated user home is canonical under a symlinked TMPDIR", () => {
  const root = temporary();
  const physical = join(root, "physical");
  const alias = join(root, "alias");
  mkdirSync(physical);
  symlinkSync(physical, alias, "dir");
  const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: alias, TMP: alias, TEMP: alias, HOME: alias, USERPROFILE: alias };
  delete env.NODE_TEST_CONTEXT;
  const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import assert from 'node:assert/strict';
    import { existsSync, realpathSync } from 'node:fs';
    import { homedir, tmpdir } from 'node:os';
    import test, { after } from 'node:test';
    import { isolateUserHome } from ${JSON.stringify(new URL("./support/user-home.js", import.meta.url).href)};
    import { World } from ${JSON.stringify(new URL("../src/world.js", import.meta.url).href)};
    const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    assert.notEqual(tmpdir(), realpathSync.native(tmpdir()));
    const home = isolateUserHome();
    test('canonical home', async () => {
      assert.equal(home, realpathSync.native(home));
      assert.equal(home, homedir());
      assert.equal(process.env.HOME, home);
      assert.equal(process.env.USERPROFILE, home);
      assert.equal(await World.prove(home), home);
      console.log('FIXTURE_HOME=' + home);
    });
    after(() => {
      assert.equal(process.env.HOME, previous.HOME);
      assert.equal(process.env.USERPROFILE, previous.USERPROFILE);
      assert.equal(existsSync(home), false);
    });
  `], { encoding: "utf8", env });
  assert.equal(child.status, 0, child.stdout + child.stderr);
  const home = /FIXTURE_HOME=([^\r\n]+)/u.exec(child.stdout)?.[1];
  assert.ok(home, child.stdout);
  assert.equal(existsSync(home), false);
});

test("World refuses a symlink marker instead of following it", async () => {
  const root = temporary();
  const outside = temporary();
  mkdirSync(join(outside, "debts"));
  symlinkSync(outside, join(root, ".keiyaku"));
  await assert.rejects(World.locate(root), /world marker is not a directory/u);
  await assert.rejects(World.at(root), /world marker is not a directory/u);
});
