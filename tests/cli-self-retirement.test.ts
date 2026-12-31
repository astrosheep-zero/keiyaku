import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cpSync, existsSync, realpathSync, symlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { Keis, Repo } from "../src/index.js";
import { accepted, commitCandidate, document, repositoryWithMain } from "./support/library-verbs.js";

const run = promisify(execFile);
const build = resolve(import.meta.dirname, import.meta.url.endsWith(".js") ? "../../build" : "../build");
const modules = realpathSync(dirname(dirname(createRequire(import.meta.url).resolve("zod/package.json"))));

test("a worktree-local compiled CLI reports its accepted self-retirement in text", async () => {
  const raw = repositoryWithMain({ files: { ".gitignore": "build/\nnode_modules\n" } });
  const { contractId, worktreePath } = accepted(await Keis.of(await Repo.at(raw.path)).bind({
    terms: document(), target: "refs/heads/main", gates: ["reviewed"],
  }));
  assert.ok(worktreePath);
  cpSync(build, join(worktreePath, "build"), { recursive: true, dereference: true });
  symlinkSync(modules, join(worktreePath, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  commitCandidate(raw, worktreePath);

  const cli = join(worktreePath, "build/src/cli/index.js");
  await run(process.execPath, [cli, "deliver", contractId], { cwd: worktreePath });
  const { stdout, stderr } = await run(process.execPath, [
    cli, "review", contractId, "--satisfied", "--summary", "accepted by the fixture",
  ], { cwd: worktreePath });
  assert.equal(stderr, "");
  assert.deepEqual(stdout.match(/^\u2713 reviewed .+$/gmu), [`\u2713 reviewed  ${contractId} \u00b7 satisfied`]);
  assert.match(stdout, /^ {2}placed -> main \(/mu);
  assert.equal(existsSync(worktreePath), false, "terminal cleanup retired the executing worktree");
});
