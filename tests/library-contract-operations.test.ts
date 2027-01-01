import assert from "node:assert/strict";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { contractPhysicalName } from "../src/git/identity.js";
import { GIT_REF, HANDOFF_RECEIPT_REF_NAMESPACE, readBlob, readRef } from "../src/git/repository.js";
import { Keis } from "../src/index.js";
import { readManagedWorktreeAppointment } from "../src/workspace-place.js";
import { cachedRepoAt, cachedRepositoryAt, commitCandidateFiles, withGitShim } from "./support/git.js";
import { accepted, document, present, repositoryWithMain } from "./support/library-verbs.js";

test("bind and amend preserve exact authored bytes and report changed sections", async () => {
  const repository = repositoryWithMain();
  const raw = document().replace(/\n## Design/u, "\n\n\n## Design");
  const terms = `${raw.trimEnd()}\n\n## Verification\n\nReference notes only.\n`;
  const { kei } = accepted(await Keis.of(await cachedRepoAt(repository.path)).bind({ terms }));
  assert.equal(present(await kei.state()).terms.document.bytes, terms);
  const renamed = accepted(await kei.amend({ reason: "Clarify the title and intent.", edits: [
    { oldText: "# Library verbs", newText: "# Renamed library verbs" },
    { oldText: "Keep the CLI from owning a second lifecycle.", newText: "A sharpened intent." },
  ] }));
  assert.deepEqual(renamed.changes, ["title", "intent"]);
  const detail = await kei.observe();
  assert.ok(detail.kind === "contract");
  assert.equal(detail.title, "Renamed library verbs");
  const bytes = present(await kei.state()).terms.document.bytes;
  assert.equal(bytes, terms.replace("# Library verbs", "# Renamed library verbs")
    .replace("Keep the CLI from owning a second lifecycle.", "A sharpened intent."));
  const amended = accepted(await kei.amend({ reason: "Update the verification notes.", edits: [{ oldText: "Reference notes only.", newText: "Changed reference notes." }] }));
  assert.deepEqual(amended.changes, ["verification"]);
  assert.equal(present(await kei.state()).terms.document.bytes, bytes.replace("Reference notes only.", "Changed reference notes."));
});

for (const conflict of [true, false]) {
  test(`explicit handoff checks the moved target for an unchanged delivery (${conflict ? "conflict" : "clean"})`, async () => {
    const repository = repositoryWithMain({ files: { "a.txt": "base\n" } });
    const { kei: contract, worktreePath } = accepted(await Keis.of(await cachedRepoAt(repository.path)).bind({
      terms: document(), target: "main", gates: ["reviewed"],
    }));
    assert.ok(worktreePath);
    commitCandidateFiles(repository, worktreePath, { "a.txt": "candidate\n" });
    const first = accepted(await contract.deliver());
    const git = await cachedRepositoryAt(repository.path);
    const journal = await readRef(git, GIT_REF);
    commitCandidateFiles(repository, repository.path, conflict ? { "a.txt": "target\n" } : { "b.txt": "target\n" });
    const targetHead = repository.run(["rev-parse", "refs/heads/main"]).trim();

    const result = await contract.deliver({ materializeConflict: true, overwrite: false });
    if (conflict) {
      assert.equal(result.kind, "handoff", JSON.stringify(result));
      assert.match(readFileSync(join(worktreePath, "a.txt"), "utf8"), /<<<<<<< /u);
      assert.equal(repository.run(["-C", worktreePath, "rev-parse", "MERGE_HEAD"]).trim(), targetHead);
      assert.equal(await readRef(git, GIT_REF), journal);
    } else {
      const reused = accepted(result);
      assert.equal(reused.candidate, first.candidate);
      const history = await contract.history();
      assert.equal(history.kind, "contract");
      if (history.kind !== "contract") throw new Error("expected contract history");
      assert.equal(history.events.filter((event) => event.kind === "deliver").length, 1);
    }
  });
}

test("plain conflict is inert; an older delivery cannot retire a newer handoff", async () => {
  const repository = repositoryWithMain({ files: { "a.txt": "base\n", "z.txt": "base\n" } });
  const contracts = Keis.of(await cachedRepoAt(repository.path));
  const { contractId: id, kei: contract, worktreePath } = accepted(await contracts.bind({
    terms: document(), target: "main", gates: ["reviewed"],
  }));
  assert.ok(worktreePath);
  const run = (...args: string[]) => repository.run(["-C", worktreePath, ...args]);
  const head = (ref: string) => run("rev-parse", "--verify", ref).trim();
  const index = () => run("ls-files", "--stage");
  const bytes = () => readFileSync(join(worktreePath, "a.txt"), "utf8");
  commitCandidateFiles(repository, repository.path, { "a.txt": "target\n", "z.txt": "target\n" });
  commitCandidateFiles(repository, worktreePath, { "a.txt": "tender\n", "z.txt": "tender\n" });
  const targetHead = head("refs/heads/main");
  const candidateHead = head("HEAD");
  const git = await cachedRepositoryAt(repository.path);
  const journal = await readRef(git, GIT_REF);
  assert.deepEqual(await contract.deliver(), {
    kind: "refused",
    contractId: id,
    reason: { kind: "integration-conflict", targetHead, conflictPaths: ["a.txt", "z.txt"] },
  });
  const initial = present(await contract.state());
  assert.equal(initial.delivery, null);
  assert.equal(initial.terminal, null);
  assert.equal(await readRef(git, GIT_REF), journal);
  assert.equal(head("refs/heads/main"), targetHead);
  assert.throws(() => run("rev-parse", "-q", "--verify", "MERGE_HEAD"));

  run("checkout", "--detach", "--quiet", `${candidateHead}^`);
  accepted(await contract.deliver());
  const older = present(await contract.state());
  assert.notEqual(older.delivery, null);
  assert.equal(head("refs/heads/main"), targetHead);
  run("checkout", "--detach", "--quiet", candidateHead);
  const handoff = await contract.deliver({ includeDirty: true, materializeConflict: true });
  assert.ok(handoff.kind === "handoff", JSON.stringify(handoff));
  const appointment = await readManagedWorktreeAppointment(git, id);
  assert.ok(appointment.kind === "appointed");
  const receiptRef = `${HANDOFF_RECEIPT_REF_NAMESPACE}/${contractPhysicalName(id)}/${appointment.place}`;
  const receiptOid = await readRef(git, receiptRef);
  assert.ok(receiptOid);
  assert.equal(head("MERGE_HEAD"), targetHead);
  const conflictedIndex = index();
  const conflictedBytes = bytes();
  assert.equal((await contracts.reconcile({ contract: id })).kind, "contract");
  assert.deepEqual(present(await contract.state()), older);
  assert.equal(await readRef(git, receiptRef), receiptOid);
  assert.equal(head("MERGE_HEAD"), targetHead);
  assert.equal(index(), conflictedIndex);
  assert.equal(bytes(), conflictedBytes);

  // Resolution consumes the exact receipt. Interrupt its physical retirement once, then replay.
  writeFileSync(join(worktreePath, "a.txt"), "resolved a\n");
  writeFileSync(join(worktreePath, "z.txt"), "resolved z\n");
  run("add", "a.txt", "z.txt");
  accepted(await contract.review({ verdict: "satisfied", summary: "Resolved handoff review passed" }));
  const resolvedIndex = index();
  const refuse = join(repository.path, ".git", "merge-quit-refused");
  const fired = `${refuse}-fired`;
  writeFileSync(refuse, "");
  await withGitShim(`
case " $* " in
  *" merge --quit "*)
    if [ -e "$REFUSE" ]; then : > "$FIRED"; exit 1; fi ;;
esac
exec "$KEIYAKU_REAL_GIT" "$@"
`, { REFUSE: refuse, FIRED: fired }, async (gitPath) => {
    const traced = Keis.of(await cachedRepoAt(repository.path, gitPath));
    const delivered = accepted(await traced.kei(id).deliver({ includeDirty: true }));
    assert.equal(existsSync(fired), true, "the post-admission merge-quit refusal must fire");
    assert.equal(delivered.placement?.placed, true);
    assert.ok(delivered.errors?.some((diagnostic) => diagnostic.includes("reconcile-failed")));
    assert.equal(repository.run(["show", `${delivered.candidate}:a.txt`]), "resolved a\n");
    unlinkSync(refuse);

    const consumedOid = await readRef(git, receiptRef);
    assert.ok(consumedOid);
    assert.notEqual(consumedOid, receiptOid);
    const proof = JSON.parse((await readBlob(git, consumedOid)).toString("utf8")) as Record<string, unknown>;
    assert.equal(proof.consumed, true);
    assert.equal(proof.head, handoff.handoffBase);
    assert.equal(proof.mergeHead, targetHead);
    assert.equal(head("MERGE_HEAD"), targetHead);
    assert.equal(index(), resolvedIndex);
    const mainIndex = repository.run(["ls-files", "--stage", "--", "a.txt", "z.txt"]);
    const mainFile = join(repository.path, "a.txt");
    const mainBytes = readFileSync(mainFile);
    const afterDelivery = present(await contract.state());
    assert.equal(afterDelivery.terminal?.kind, "claimed");
    assert.equal((await traced.reconcile({ contract: id })).kind, "contract");
    assert.deepEqual(present(await contract.state()), afterDelivery);
    assert.equal(await readRef(git, receiptRef), null);
    assert.equal(repository.run(["ls-files", "--stage", "--", "a.txt", "z.txt"]), mainIndex);
    assert.deepEqual(readFileSync(mainFile), mainBytes);
    assert.equal(repository.run(["show", `${delivered.candidate}:z.txt`]), "resolved z\n");
    assert.equal(existsSync(worktreePath), false, "terminal cleanup follows the retired handoff");
  });
});
