import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, parse } from "node:path";
import test from "node:test";
import { isKeiyakuError, World } from "../src/index.js";
import { temporaryDirectory } from "./support/process.js";

function checkIsolatedHome(alias: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: alias, TMP: alias, TEMP: alias, HOME: alias, USERPROFILE: alias };
  delete env.NODE_TEST_CONTEXT;
  const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import assert from 'node:assert/strict';
    import { existsSync, realpathSync } from 'node:fs';
    import { homedir, tmpdir } from 'node:os';
    import test, { after } from 'node:test';
    import { isolateUserHome } from ${JSON.stringify(new URL("./support/user-home.js", import.meta.url).href)};
    import { World } from ${JSON.stringify(new URL("../src/world.js", import.meta.url).href)};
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
      assert.equal(process.env.HOME, ${JSON.stringify(alias)});
      assert.equal(process.env.USERPROFILE, ${JSON.stringify(alias)});
      assert.equal(existsSync(home), false);
    });
  `], { encoding: "utf8", env });
  assert.equal(child.status, 0, child.stdout + child.stderr);
  const home = /FIXTURE_HOME=([^\r\n]+)/u.exec(child.stdout)?.[1];
  assert.ok(home, child.stdout);
  assert.equal(existsSync(home), false);
}

test("World discovery follows the nearest marker, proof is physical and write-free, and establishment is explicit", async (t) => {
  const outer = await realpath(temporaryDirectory(t, "keiyaku-world-"));
  const physical = join(outer, "physical");
  const alias = join(outer, "alias");
  const leaf = join(physical, "leaf");
  const file = join(physical, "file");
  mkdirSync(leaf, { recursive: true });
  symlinkSync(physical, alias, "dir");
  writeFileSync(file, "not a directory");
  const aliasedLeaf = join(alias, "leaf");
  const bare = await World.resolve(aliasedLeaf);
  assert.equal(bare.root, null);
  assert.equal(bare.candidate, leaf);

  mkdirSync(join(outer, ".keiyaku"));
  mkdirSync(join(physical, ".keiyaku"));
  const nearest = await World.resolve(aliasedLeaf);
  assert.equal(await World.locate(aliasedLeaf), physical);
  assert.equal(nearest.root, physical);
  assert.equal(nearest.candidate, physical);
  assert.equal(await nearest.establish(), physical);

  const snapshot = () => [outer, physical, leaf].map((path) => readdirSync(path).sort());
  const before = snapshot();
  const proved = await World.prove(leaf);
  assert.equal(proved, leaf);
  assert.equal(await World.established(proved), false);
  for (const invalid of [aliasedLeaf, `${leaf}/.`, ".", file, join(physical, "missing")]) {
    await assert.rejects(World.prove(invalid), (error) => isKeiyakuError(error, "invalid-world"), invalid);
  }
  for (const ordinary of [await realpath(homedir()), parse(outer).root]) {
    assert.equal(await World.prove(ordinary), ordinary);
  }
  assert.deepEqual(snapshot(), before);
  assert.equal(await World.at(aliasedLeaf), proved);
  assert.equal(await World.established(proved), true);
  assert.equal(await World.locate(aliasedLeaf), proved);
  checkIsolatedHome(alias);
});

test("World refuses a symlink marker instead of following it", async (t) => {
  const root = temporaryDirectory(t, "keiyaku-marker-");
  mkdirSync(join(root, "foreign"));
  symlinkSync(join(root, "foreign"), join(root, ".keiyaku"), "dir");
  await assert.rejects(World.locate(root), /world marker is not a directory/u);
  await assert.rejects(World.at(root), /world marker is not a directory/u);
});
