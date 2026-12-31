import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { Keis, Repo } from "../src/index.js";
import { consumeGitStdout, executeGit, runGitPipe } from "../src/git/process.js";
import { withGitDecodeChannel } from "../src/git/read-observation.js";
import { GIT_REF } from "../src/git/repository.js";
import { cachedRepositoryAt } from "./support/git.js";
import { accepted, document, repositoryWithMain } from "./support/library-verbs.js";
import { restoreEnvironmentValues } from "./support/process.js";

test("Git reads, binds, and pipelines keep pinned custody across ambient Git redirection", async () => {
  const a = repositoryWithMain({ files: { "payload.txt": "pinned payload\n" } });
  const b = repositoryWithMain({ files: { "payload.txt": "foreign payload\n" } });
  a.run(["branch", "-m", "pinned-a"]);
  b.run(["branch", "-m", "foreign-b"]);
  const repo = await Repo.at(a.path);
  const git = await cachedRepositoryAt(a.path);
  const head = a.run(["rev-parse", "HEAD"]).trim();
  const tree = a.run(["rev-parse", "HEAD^{tree}"]).trim();
  const blob = a.run(["rev-parse", "HEAD:payload.txt"]).trim();
  const redirected = {
    GIT_DIR: join(b.path, ".git"),
    GIT_WORK_TREE: b.path,
    GIT_INDEX_FILE: join(b.path, ".git", "index"),
    GIT_OBJECT_DIRECTORY: join(b.path, ".git", "objects"),
    GIT_ALTERNATE_OBJECT_DIRECTORIES: join(b.path, ".git", "objects"),
    GIT_COMMON_DIR: join(b.path, ".git"),
    GIT_NAMESPACE: "foreign",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "keiyaku.environment",
    GIT_CONFIG_VALUE_0: "preserved",
    GIT_AUTHOR_NAME: "Ambient Author",
    GIT_COMMITTER_NAME: "Ambient Committer",
  };
  const previous = Object.fromEntries(Object.keys(redirected).map((key) => [key, process.env[key]]));
  let piped: string;
  Object.assign(process.env, redirected);
  try {
    assert.equal(await repo.currentBranch(), "refs/heads/pinned-a");
    const { kei } = accepted(await Keis.of(repo).bind({ terms: document(), target: null, gates: [] }));
    assert.notEqual(await kei.state(), null, "the journal must also decode under ambient redirection");
    assert.equal((await executeGit(git, ["config", "--get", "keiyaku.environment"])).toString(), "preserved\n");
    const chunks: Buffer[] = [];
    await consumeGitStdout(git, ["show", "HEAD:payload.txt"], (chunk) => chunks.push(chunk));
    assert.equal(Buffer.concat(chunks).toString(), "pinned payload\n");
    await withGitDecodeChannel(git, async (channel) => {
      assert.deepEqual((await channel.readObjects([blob])).get(blob), {
        kind: "present", type: "blob", bytes: Buffer.from("pinned payload\n"),
      });
    });
    piped = (await runGitPipe(git, ["rev-parse", "HEAD"], ["hash-object", "-w", "--stdin"])).toString().trim();
    const commit = (await executeGit(git, ["commit-tree", tree], "explicit identity\n", {
      GIT_AUTHOR_NAME: "Explicit Author",
      GIT_AUTHOR_EMAIL: "author@example.invalid",
      GIT_COMMITTER_NAME: "Explicit Committer",
      GIT_COMMITTER_EMAIL: "committer@example.invalid",
      GIT_AUTHOR_DATE: "2025-01-02T03:04:05Z",
      GIT_COMMITTER_DATE: "2025-01-02T03:04:05Z",
    })).toString().trim();
    assert.equal(
      (await executeGit(git, ["show", "-s", "--format=%an%n%ae%n%cn%n%ce%n%at%n%ct", commit])).toString(),
      "Explicit Author\nauthor@example.invalid\nExplicit Committer\ncommitter@example.invalid\n1735787045\n1735787045\n",
    );
  } finally {
    restoreEnvironmentValues(previous);
  }

  assert.notEqual(a.run(["for-each-ref", "--format=%(refname)", GIT_REF]).trim(), "");
  assert.equal(b.run(["for-each-ref", "--format=%(refname)", "refs/keiyaku", GIT_REF]), "");
  assert.equal(a.run(["cat-file", "blob", piped]), `${head}\n`, "both pipeline commands must use A");
  assert.equal(b.run(["cat-file", "--batch-check"], `${piped}\n`), `${piped} missing\n`, "the sink must not write into B");
});
