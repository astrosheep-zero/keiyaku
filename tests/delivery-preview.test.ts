import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, lstatSync, readlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { Keis, Keiyaku, Repo, Settings, type Kei, type ExecutionObservation } from "../src/index.js";
import type { TestGitRepository } from "./support/git.js";
import { cliJson } from "./support/cli-fixtures.js";
import { accepted, document, present, repositoryWithMain } from "./support/library-verbs.js";

function workspaceBytes(directory: string): unknown {
  return readdirSync(directory)
    .sort()
    .filter((name) => name !== ".git")
    .map((name) => {
      const path = join(directory, name);
      const stat = lstatSync(path);
      const contents = stat.isSymbolicLink()
        ? readlinkSync(path)
        : stat.isDirectory()
          ? workspaceBytes(path)
          : readFileSync(path);
      return { name, mode: stat.mode, contents };
    });
}

async function custody(repository: TestGitRepository, worktree: string, contract: Kei) {
  return {
    refs: repository.run(["for-each-ref", "--format=%(refname) %(objectname)"]),
    registrations: repository.run(["worktree", "list", "--porcelain"]),
    history: await contract.history(),
    checkouts: [repository.path, worktree].map((path) => ({
      index: readFileSync(resolve(path, repository.run(["-C", path, "rev-parse", "--git-path", "index"]).trim())),
      files: workspaceBytes(path),
    })),
  };
}

test("native and adapted previews preserve journal, refs, indexes and bytes without Verification or hooks", async () => {
  const repository = repositoryWithMain();
  const root = repository.path;
  const repo = await Repo.at(root);
  const verification = join(root, "verification-ran");
  const hookMarker = join(root, "hook-ran");
  const { contractId, worktreePath: worktree } = accepted(
    await Keis.of(repo).bind({
      terms: document(`touch '${verification}'`),
      gates: ["reviewed", "verified"],
    }),
  );
  assert.ok(worktree);
  const candidate = join(worktree, "candidate.txt");
  writeFileSync(candidate, "staged version\n");
  repository.run(["-C", worktree, "add", "candidate.txt"]);
  writeFileSync(candidate, "final unstaged version\n");
  writeFileSync(join(worktree, "untracked.txt"), "untracked\n");
  const hook = { name: "marker", argv: ["bash", "-c", `touch '${hookMarker}'`], timeoutMs: 5_000 };
  for (const path of [root, worktree]) {
    mkdirSync(join(path, ".keiyaku"), { recursive: true });
    writeFileSync(
      join(path, ".keiyaku", "settings.json"),
      JSON.stringify({ worktree: { create: [hook], destroy: [hook] } }),
    );
  }
  repository.run(["-C", worktree, "add", ".keiyaku/settings.json"]);
  writeFileSync(join(root, "target-only.txt"), "moved\n");
  repository.run(["add", "target-only.txt"]);
  repository.run(["commit", "--quiet", "-m", "advance target"]);
  const targetHead = repository.run(["rev-parse", "HEAD"]).trim();
  const native = Keis.of(repo, { settings: await Settings.load({ cwd: root }) }).kei(contractId);
  const before = await custody(repository, worktree, native);
  const blocked = await native.previewDelivery();
  assert.ok(blocked.kind === "blocked" && blocked.reason.kind === "dirty-workspace");
  const preview = await native.previewDelivery({ includeDirty: true, showDiff: true });
  assert.ok(preview.kind === "ready" && preview.diff?.kind === "present");
  assert.match(preview.diff.text, /final unstaged version/u);
  assert.match(preview.diff.text, /untracked/u);
  assert.doesNotMatch(preview.diff.text, /^\+staged version$/mu);
  assert.deepEqual(
    preview.unmetGates?.find(({ gate }) => gate === "verified"),
    {
      gate: "verified",
      requirement: present(await native.state()).terms.requirements.verified?.[0],
      state: "missing",
    },
  );
  assert.ok(preview.target?.kind === "placeable");
  assert.equal(preview.target.head, targetHead);
  assert.equal(repository.run(["rev-parse", `${preview.integration}^`]).trim(), targetHead);

  const plain = await native.previewDelivery({ includeDirty: true });
  const cli = await cliJson(["-C", root, "deliver", contractId, "--dry-run", "--include-dirty"], { environment: {} });
  assert.equal(cli.exit, 0, cli.stderr);
  assert.deepEqual(cli.value, plain);
  const facet = Keiyaku.for({ cwd: worktree, repo: root, environment: {} });
  const observations: ExecutionObservation[] = [];
  assert.deepEqual(
    await facet.deliver(
      { selector: contractId, dryRun: true, includeDirty: true },
      {
        observe(event) {
          observations.push(event);
        },
      },
    ),
    plain,
  );
  assert.deepEqual(observations, [], "a preview emits no admission or mutation progress");
  assert.deepEqual(await custody(repository, worktree, native), before);
  assert.ok([verification, hookMarker].every((path) => !existsSync(path)));
});

test("preview reports integration conflicts without materializing a merge or changing custody", async () => {
  const repository = repositoryWithMain({ files: { "shared.txt": "base\n" } });
  const { kei, worktreePath: worktree } = accepted(
    await Keis.of(await Repo.at(repository.path)).bind({ terms: document(), gates: [] }),
  );
  assert.ok(worktree);
  for (const [path, content] of [
    [worktree, "candidate"],
    [repository.path, "target"],
  ] as const) {
    writeFileSync(join(path, "shared.txt"), `${content}\n`);
    repository.run(["-C", path, "commit", "-aqm", content]);
  }
  const before = await custody(repository, worktree, kei);
  const result = await kei.previewDelivery({ showDiff: true });
  assert.ok(result.kind === "blocked" && result.reason.kind === "integration-conflict");
  assert.equal(repository.run(["-C", worktree, "ls-files", "-u"]), "");
  assert.deepEqual(await custody(repository, worktree, kei), before);
});
