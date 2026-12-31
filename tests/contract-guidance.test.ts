import assert from "node:assert/strict";
import test from "node:test";
import { chmodSync, readFileSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONTRACT_ONBOARDING_SKILL, renderContractDocument, renderContractGuidance } from "../src/contract-guidance.js";
import { projectContractWorktree } from "../src/contract-worktree.js";
import { repositoryAt } from "../src/git/repository.js";
import { worktreePath } from "../src/git/workspace.js";
import { appointManagedWorktrees } from "../src/workspace-place.js";
import { repositoryWithMain } from "./support/library-verbs.js";
import {
  contractHead,
  contractId,
  documentKey,
  snapshotId,
  type ContractState,
} from "../src/core/facts/types.js";

const source = "# Guidance\r\n\r\n## Context\r\nExact source bytes.\r\n";

function state(): ContractState {
  return {
    id: contractId("kei/guidance"),
    head: contractHead("head"),
    coordinates: { start: snapshotId("start"), workspace: "worktree" },
    terms: {
      document: { bytes: source, key: documentKey("document") },
      segments: [],
      gates: [],
      requirements: {},
      after: [],
    },
    delivery: null,
    currentIntegration: null,
    attestations: [],
    terminal: null,
  };
}

test("guidance composes admitted terms with Fulfillment", () => {
  assert.ok(CONTRACT_ONBOARDING_SKILL.startsWith("---\nname: keiyaku-onboarding\n"));
  assert.doesNotMatch(CONTRACT_ONBOARDING_SKILL, /\\n/u);
  const current = state();
  const document = renderContractDocument(current);
  assert.equal(document, `${source.trimEnd()}\n`);
  const guidance = renderContractGuidance(current);
  assert.ok(guidance.startsWith("---\ncontract: kei/guidance\n"));
  assert.ok(guidance.includes(`---\n\n${document}\n## Fulfillment\n`));
});

test("guidance repair replaces read-only bytes, preserves protection, and retries unchanged", async () => {
  const repository = repositoryWithMain();
  const git = await repositoryAt(repository.path);
  const current = state();
  const register = await appointManagedWorktrees(git, [current.id]);
  const worktree = worktreePath(git, register.get(current.id)!);
  repository.run(["worktree", "add", "--detach", worktree, "HEAD"]);
  const path = join(worktree, ".keiyaku", "KEIYAKU.md");
  assert.deepEqual((await projectContractWorktree(git, current, register)).lag, []);
  const changed = { ...current, terms: { ...current.terms, document: { ...current.terms.document, bytes: "# Changed\n" } } };
  for (const next of [changed, current]) {
    const result = await projectContractWorktree(git, next, register);
    assert.deepEqual(result.lag, []);
    assert.equal(readFileSync(path, "utf8"), renderContractGuidance(next));
    assert.equal(statSync(path).mode & 0o222, 0);
    const before = statSync(path);
    const retry = await projectContractWorktree(git, next, register);
    assert.deepEqual(retry.lag, []);
    assert.equal(statSync(path).ino, before.ino);
  }
});

test("guidance repair leaves symlink targets alone and reports lag", { skip: process.platform === "win32" }, async () => {
  const repository = repositoryWithMain();
  const git = await repositoryAt(repository.path);
  const current = state();
  const register = await appointManagedWorktrees(git, [current.id]);
  const worktree = worktreePath(git, register.get(current.id)!);
  repository.run(["worktree", "add", "--detach", worktree, "HEAD"]);
  const path = join(worktree, ".keiyaku", "KEIYAKU.md");
  await projectContractWorktree(git, current, register);
  const target = join(worktree, "user-file");
  writeFileSync(target, "user data");
  chmodSync(target, 0o640);
  unlinkSync(path);
  symlinkSync(target, path);
  const result = await projectContractWorktree(git, current, register);
  assert.equal(result.lag[0]?.kind, "contract-file-failed");
  assert.equal(readFileSync(target, "utf8"), "user data");
  assert.equal(statSync(target).mode & 0o777, 0o640);
});
