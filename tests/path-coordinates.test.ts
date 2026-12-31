import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import test from "node:test";
import { resolveInvocationCoordinates } from "../src/cli/coordinates.js";
import { parseArgv } from "../src/cli/parse.js";
import { contractId } from "../src/core/facts/types.js";
import { registeredWorktrees, repositoryAt } from "../src/git/repository.js";
import { Keis, Repo, World } from "../src/index.js";
import { cliJson } from "./support/cli-fixtures.js";
import { repositoryWithMain } from "./support/library-verbs.js";
import { contractMarkdown } from "./support/markdown.js";
import { temporaryDirectory } from "./support/process.js";

test("CLI takes relative native paths through managed worktree creation while Repo requires an absolute path", async (t) => {
  const parent = await realpath(temporaryDirectory(t, "keiyaku-coordinates-"));
  const path = join(parent, "repository with spaces");
  const from = relative(process.cwd(), parent);
  // On Windows the test temp and invocation cwd may be on different drives.
  const cwd = isAbsolute(from) ? parent : process.cwd();
  const relativeRepo = relative(cwd, path);
  const git = (...args: string[]) => execFileSync("git", ["-C", path, ...args]);
  mkdirSync(path);
  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.name", "Keiyaku Test");
  git("config", "user.email", "keiyaku@example.invalid");
  git("commit", "--quiet", "--allow-empty", "-m", "initial");

  await assert.rejects(Repo.at(relativeRepo), /repository path must be absolute/u);
  const repo = await Repo.at(path);
  assert.equal(repo.cwd, path);
  assert.equal(repo.root, path);
  assert.equal(await repo.currentBranch(), "refs/heads/main");
  const parsed = parseArgv(["bind", "-"]);
  assert.ok("command" in parsed);
  const { command } = parsed;
  assert.equal((await resolveInvocationCoordinates({ processCwd: path, command }, {})).cwd, path);
  const coordinates = await resolveInvocationCoordinates({ processCwd: cwd, cwd: relativeRepo, repo: ".", command }, {});
  assert.equal(coordinates.cwd, path);
  assert.equal(coordinates.repo?.cwd, path);
  assert.equal(coordinates.repo?.root, path);
  assert.equal(coordinates.world, path);

  const spellings = process.platform === "win32" ? [relativeRepo, path.replaceAll("\\", "/")] : [relativeRepo];
  for (const [index, coordinate] of spellings.entries()) {
    const result = await cliJson<{ kind: string; contractId?: string }>(["-C", coordinate, "--repo", ".", "bind", "-"], {
      cwd,
      environment: {},
      readStdin: async () => contractMarkdown(`Native coordinate ${index}`, {
        Intent: "Create one managed worktree.",
        Design: "Keep filesystem coordinates native.",
        Region: "src/**",
      }),
    });
    assert.equal(result.exit, 0);
    assert.equal(result.value.kind, "accepted");
    assert.ok(result.value.contractId);
    const observed = await Keis.of(repo).kei(contractId(result.value.contractId)).observe();
    assert.equal(observed.kind, "contract");
    assert.ok(observed.worktree && existsSync(observed.worktree));
    const linked = await Repo.at(observed.worktree);
    assert.equal(linked.cwd, observed.worktree);
    assert.equal(linked.root, path);
    assert.equal(await World.locate({ cwd: linked.cwd, repositoryRoot: linked.root }), path);
  }
});

test("registered worktrees retain a prunable record below a regular-file parent", async (t) => {
  const raw = repositoryWithMain();
  const parent = join(temporaryDirectory(t, "keiyaku-missing-worktree-"), "not-a-directory");
  mkdirSync(parent);
  raw.run(["worktree", "add", "--quiet", "--detach", join(parent, "missing")]);
  rmSync(parent, { recursive: true });
  writeFileSync(parent, "not a directory");
  const worktrees = await registeredWorktrees(await repositoryAt(raw.path));
  assert.equal(worktrees.find((worktree) => worktree.path.endsWith(join("not-a-directory", "missing")))?.branch, null);
});
