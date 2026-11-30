import assert from "node:assert/strict";
import { mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { Kei, Keis, KeiyakuError, Repo, type ContractResolution } from "../src/index.js";
import { makeGitRepository } from "./support/git.js";
import { accepted } from "./support/library-verbs.js";
import { contractMarkdown } from "./support/markdown.js";

const markdown = contractMarkdown("Resolve Contract", {
  Context: "public selection",
  Objective: "resolve",
  Design: "one complete board",
  Region: "src/**",
  Criteria: "### Selection\nContract identity remains owner-resolved.",
});

test("public resolution uses explicit Repo context and exact canonical managed-worktree coordinates", async () => {
  const repository = makeGitRepository();
  repository.run(["commit", "--allow-empty", "--quiet", "-m", "initial"]);
  const repo = await Repo.at(repository.path);
  const library = Keis.of(repo);
  const bound = accepted(await library.bind({ terms: markdown, gates: ["reviewed"] }));
  const worktreePath = bound.worktreePath;
  assert.ok(worktreePath);
  const expected: ContractResolution = { kind: "resolved", id: bound.contractId };
  assert.deepEqual(await library.resolve({ selector: bound.contractId }), expected);
  assert.deepEqual(await Keis.of(await Repo.at(worktreePath)).resolve({}), expected);
  const link = join(repository.path, "context-link");
  symlinkSync(worktreePath, link, "dir");
  assert.deepEqual(await library.resolve({ cwd: link }), expected);
  const nested = join(worktreePath, "nested");
  mkdirSync(nested);
  assert.deepEqual(
    await library.resolve({ cwd: nested }),
    {
      kind: "refused",
      refusal: { kind: "no-contextual-match", cwd: nested },
    },
    "context is exact, not an ancestor lookup",
  );
  assert.deepEqual(
    await library.resolve({}),
    {
      kind: "refused",
      refusal: { kind: "no-contextual-match", cwd: repo.cwd },
    },
    "omission uses the supplied Repo, not the test process directory",
  );
  const shortSelector = `@${bound.contractId.slice("kei/".length)}`;
  const refused = await library.resolve({ selector: shortSelector });
  assert.equal(refused.kind, "refused");
  if (refused.kind === "refused") {
    assert.equal(refused.refusal.kind, "invalid-selector");
    assert.equal(refused.refusal.selector, shortSelector);
  }

  rmSync(link);
  accepted(await bound.kei.abandon());
  await assert.rejects(library.resolve({ cwd: worktreePath }), { category: "invalid-input" });
  mkdirSync(worktreePath, { recursive: true });
  assert.deepEqual(
    await library.resolve({ cwd: worktreePath }),
    {
      kind: "refused",
      refusal: { kind: "no-contextual-match", cwd: worktreePath },
    },
    "abandoning removes the managed worktree from contextual selection",
  );
});

test("complete identities resolve without authority reads; corrupt contextual authority retains its cause", async () => {
  const repository = makeGitRepository();
  const repo = await Repo.at(repository.path);
  repository.run(["commit", "--allow-empty", "--quiet", "-m", "invalid authority"]);
  repository.run(["update-ref", "refs/heads/keiyaku-state", "HEAD"]);
  const library = Keis.of(repo);
  const resolved = await library.resolve({ selector: "kei/nonexistent" });
  assert.equal(resolved.kind, "resolved");
  if (resolved.kind === "resolved") {
    assert.equal(resolved.id, "kei/nonexistent");
    assert.ok(library.kei(resolved.id) instanceof Kei);
  }
  await assert.rejects(library.resolve({}), (error: unknown) => {
    assert.ok(error instanceof KeiyakuError);
    assert.equal(error.category, "authority-corruption");
    assert.ok(error.cause instanceof Error);
    return true;
  });
});
