import assert from "node:assert/strict";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { cachedRepoAt, commitCandidateFiles, withGitShim } from "./support/git.js";
import { accepted, repositoryWithMain, TARGET_PLACEMENT_FILES, targetPlacementDocument } from "./support/library-verbs.js";
import { classifyVerb } from "../src/library/keiyaku-verbs.js";
import { Keis, Repo } from "../src/index.js";
import { HANDOFF_RECEIPT_REF_NAMESPACE, repositoryAt, worktreeGitDirectory } from "../src/git/repository.js";

async function checkoutFixture(
  candidate: Readonly<Record<string, string>>,
  predecessor: Readonly<Record<string, string>> = {},
  gates: readonly string[] = [],
) {
  const repository = repositoryWithMain({ files: { ...TARGET_PLACEMENT_FILES, ...predecessor } });
  const contracts = Keis.of(await cachedRepoAt(repository.path));
  const { kei: contract, contractId: id, worktreePath: path } = accepted(
    await contracts.bind({ terms: targetPlacementDocument(), target: "main", gates }),
  );
  assert.ok(path);
  commitCandidateFiles(repository, path, { "delivered.txt": "candidate\n", ...candidate });
  return { repository, contract, path, reconcile: () => contracts.reconcile({ contract: id }) };
}

test("terminal handoff retirement cannot quit a matching merge in the containing checkout", async () => {
  const { repository, contract, path } = await checkoutFixture({}, {}, ["reviewed"]);
  commitCandidateFiles(repository, repository.path, { "delivered.txt": "target\n" });
  const handoff = await contract.deliver({ materializeConflict: true, includeDirty: true });
  assert.ok(handoff.kind === "handoff");
  const [receipt] = repository.run(["for-each-ref", "--format=%(objectname)", HANDOFF_RECEIPT_REF_NAMESPACE]).trim().split("\n");
  assert.ok(receipt);
  const { issuance } = JSON.parse(repository.run(["cat-file", "blob", receipt])) as { issuance: string };
  assert.ok(issuance);
  const admin = await worktreeGitDirectory(await repositoryAt(repository.path), path);
  assert.equal(readFileSync(resolve(admin, "MERGE_MSG"), "utf8").includes(issuance), false);

  // Lose the linked checkout but retain its Git registration and replace its directory.
  renameSync(path, `${path}-parked`);
  mkdirSync(path);
  repository.run(["checkout", "--detach", "--quiet", handoff.handoffBase]);
  assert.throws(() => repository.run(["merge", "--no-commit", handoff.targetHead]));
  const mergeMessage = resolve(repository.path, ".git", "MERGE_MSG");
  const originalMessage = readFileSync(mergeMessage);
  assert.equal(repository.run(["-C", path, "rev-parse", "MERGE_HEAD"]).trim(), handoff.targetHead);

  const abandoned = await contract.abandon();
  assert.equal(abandoned.kind, "accepted");
  assert.match(abandoned.errors?.join(" ") ?? "", /conflict handoff retirement retained: receipt-mismatch/u);
  assert.equal(repository.run(["rev-parse", "MERGE_HEAD"]).trim(), handoff.targetHead);
  assert.deepEqual(readFileSync(mergeMessage), originalMessage);
  assert.equal(repository.run(["for-each-ref", "--format=%(objectname)", HANDOFF_RECEIPT_REF_NAMESPACE]).trim(), receipt);
});

test("a native untracked collision keeps the whole predecessor until reconciliation follows", async () => {
  const { repository, contract, reconcile } = await checkoutFixture({ "incoming.txt": "candidate\n" });
  const index = readFileSync(resolve(repository.path, ".git", "index"));
  writeFileSync(resolve(repository.path, "incoming.txt"), "local untracked\n");

  const delivered = accepted(await contract.deliver());
  assert.equal(delivered.placement?.placed, true);
  assert.equal(repository.run(["rev-parse", "refs/heads/main"]).trim(), delivered.integration);
  assert.equal(classifyVerb("deliver", { kind: "returned", value: delivered }), "accepted");
  assert.equal(delivered.errors, undefined);
  assert.equal(delivered.warnings?.filter(diagnostic => diagnostic.includes("target-checkout-retained")).length, 1);
  const retained = await contract.observe();
  assert.ok(retained.kind === "contract");
  assert.equal(retained.targetBehind, undefined);
  assert.match(retained.warnings?.join(" ") ?? "", /checkout retained.*incoming.txt/u);
  assert.equal(readFileSync(resolve(repository.path, "delivered.txt"), "utf8"), "base\n");
  assert.equal(repository.run(["show", ":delivered.txt"]), "base\n");
  assert.equal(readFileSync(resolve(repository.path, "incoming.txt"), "utf8"), "local untracked\n");
  assert.deepEqual(readFileSync(resolve(repository.path, ".git", "index")), index);

  rmSync(resolve(repository.path, "incoming.txt"));
  const reconciled = await reconcile();
  assert.ok(reconciled.kind === "contract");
  assert.equal(reconciled.errors, undefined);
  assert.equal(reconciled.warnings, undefined);
  assert.deepEqual(
    (reconciled.effects ?? []).filter((effect) => effect.kind === "target-checkout"),
    [{ kind: "target-checkout", path: repository.path, target: "refs/heads/main" }],
  );
  assert.equal(readFileSync(resolve(repository.path, "delivered.txt"), "utf8"), "candidate\n");
  assert.equal(readFileSync(resolve(repository.path, "incoming.txt"), "utf8"), "candidate\n");
  assert.equal(repository.run(["status", "--porcelain"]), "");
});

test("checkout follow carries clean unstaged edits or retains conflicts for safe recovery", async (t) => {
  for (const conflict of [false, true]) await t.test(conflict ? "same-line conflict" : "clean three-way", async () => {
    const { repository, contract, reconcile } = await checkoutFixture(
      { "shared.txt": "incoming\ntwo\nthree\n" }, { "shared.txt": "one\ntwo\nthree\n" },
    );
    const shared = resolve(repository.path, "shared.txt");
    const staged = resolve(repository.path, "local.txt");
    const local = "one\ntwo\nlocal\n";
    const merged = "incoming\ntwo\nlocal\n";
    const conflicting = "conflicting\ntwo\nlocal\n";
    const bytes = () => readFileSync(shared, "utf8");
    const indexFile = () => readFileSync(resolve(repository.path, ".git", "index"));
    const indexed = (file: string) => repository.run(["show", ":" + file]);
    writeFileSync(shared, conflict ? conflicting : local);
    if (!conflict) {
      writeFileSync(staged, "staged\n");
      repository.run(["add", "local.txt"]);
      writeFileSync(staged, "unstaged\n");
      const stagedIndex = indexFile();
      const attributes = resolve(repository.path, ".git", "info", "attributes");
      writeFileSync(attributes, "shared.txt -merge\n");
      const blocked = await contract.previewDelivery();
      assert.ok(blocked.kind === "ready" && blocked.target?.kind === "placeable" && blocked.target.checkouts?.length);
      rmSync(attributes);
      const preview = await contract.previewDelivery();
      assert.ok(preview.kind === "ready" && preview.target?.kind === "placeable");
      assert.equal(preview.target.checkouts, undefined);
      assert.deepEqual(indexFile(), stagedIndex);
      assert.equal(bytes(), local);
    }
    const delivered = accepted(await contract.deliver());
    assert.equal(delivered.placement?.placed, true);
    assert.equal(delivered.errors, undefined);
    if (conflict) {
      assert.equal(delivered.warnings?.length, 1);
      assert.equal(bytes(), conflicting);
      assert.equal(readFileSync(resolve(repository.path, "delivered.txt"), "utf8"), "base\n");
      assert.equal(indexed("shared.txt"), "one\ntwo\nthree\n");
      writeFileSync(shared, local);
      await withGitShim(`
case " $* " in
  *" read-tree -m -u --dry-run "*) ;;
  *" read-tree -m -u "*) "$KEIYAKU_REAL_GIT" "$@" || exit 2; exit 1 ;;
esac
exec "$KEIYAKU_REAL_GIT" "$@"
`, {}, async (gitPath) => {
        const traced = Keis.of(await Repo.at(repository.path, { gitPath }));
        const interrupted = await traced.reconcile({ contract: contract.id });
        assert.ok(interrupted.kind === "contract" && interrupted.errors?.length);
        assert.equal(indexed("shared.txt"), "one\ntwo\nthree\n");
        assert.equal(bytes(), merged);
      });
      const replay = await reconcile();
      assert.ok(replay.kind === "contract" && replay.effects?.some((effect) => effect.kind === "target-checkout"));
    } else {
      assert.equal(delivered.warnings, undefined);
      assert.equal(bytes(), merged);
      assert.equal(indexed("local.txt"), "staged\n");
      assert.equal(readFileSync(staged, "utf8"), "unstaged\n");
      const status = await contract.observe();
      assert.ok(status.kind === "contract");
      assert.deepEqual(status.warnings, ["checkout has local changes"]);
      const replay = await reconcile();
      assert.ok(replay.kind === "contract");
      assert.equal(replay.effects, undefined);
    }
    assert.equal(indexed("shared.txt"), "incoming\ntwo\nthree\n");
    assert.equal(bytes(), merged);
    assert.equal(readFileSync(resolve(repository.path, "delivered.txt"), "utf8"), "candidate\n");
  });
});
