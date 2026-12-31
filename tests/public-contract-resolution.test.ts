import assert from "node:assert/strict";
import { mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { Kei, Keis, KeiyakuError, Repo, type ContractResolution } from "../src/index.js";
import { accepted, document, repositoryWithMain } from "./support/library-verbs.js";

test("public resolution uses explicit Repo context and exact canonical managed-worktree coordinates", async () => {
  const repo = await Repo.at(repositoryWithMain().path);
  const library = Keis.of(repo);
  const bound = accepted(await library.bind({ terms: document(), gates: ["reviewed"] }));
  const worktreePath = bound.worktreePath;
  assert.ok(worktreePath);
  const expected: ContractResolution = { kind: "resolved", id: bound.contractId };
  assert.deepEqual(await library.resolve({ selector: bound.contractId }), expected);
  assert.deepEqual(await Keis.of(await Repo.at(worktreePath)).resolve({}), expected);
  const link = join(repo.cwd, "context-link");
  symlinkSync(worktreePath, link, "dir");
  assert.deepEqual(await library.resolve({ cwd: link }), expected);
  const nested = join(worktreePath, "nested");
  mkdirSync(nested);
  const noMatch = (cwd: string) => ({ kind: "refused", refusal: { kind: "no-contextual-match", cwd } });
  assert.deepEqual(await library.resolve({ cwd: nested }), noMatch(nested), "context is exact, not ancestral");
  assert.deepEqual(await library.resolve({}), noMatch(repo.cwd), "omission uses the supplied Repo");
  const selector = `@${bound.contractId.slice("kei/".length)}`;
  const refused = await library.resolve({ selector });
  assert.ok(refused.kind === "refused" && refused.refusal.kind === "invalid-selector");
  assert.equal(refused.refusal.selector, selector);

  rmSync(link);
  accepted(await bound.kei.abandon());
  await assert.rejects(library.resolve({ cwd: worktreePath }), { category: "invalid-input" });
  mkdirSync(worktreePath, { recursive: true });
  assert.deepEqual(await library.resolve({ cwd: worktreePath }), noMatch(worktreePath), "abandon retires the appointment");
});

test("complete identities resolve without authority reads; corrupt contextual authority retains its cause", async () => {
  const repository = repositoryWithMain({ message: "invalid authority" });
  const repo = await Repo.at(repository.path);
  repository.run(["update-ref", "refs/heads/keiyaku-state", "HEAD"]);
  const library = Keis.of(repo);
  const resolved = await library.resolve({ selector: "kei/nonexistent" });
  assert.ok(resolved.kind === "resolved");
  assert.equal(resolved.id, "kei/nonexistent");
  assert.ok(library.kei(resolved.id) instanceof Kei);
  await assert.rejects(library.resolve({}), (error: unknown) => {
    assert.ok(error instanceof KeiyakuError);
    assert.equal(error.category, "authority-corruption");
    assert.ok(error.cause instanceof Error);
    return true;
  });
});
