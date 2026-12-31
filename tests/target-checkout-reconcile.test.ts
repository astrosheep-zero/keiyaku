import { acceptedDelivery, managedCandidate, repositoryWithMain, TARGET_PLACEMENT_FILES } from "./support/library-verbs.js";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { withGitShim } from "./support/git.js";
import { classifyVerb } from "../src/library/keiyaku-verbs.js";
import { Keis, Repo } from "../src/index.js";
import { HANDOFF_RECEIPT_REF_NAMESPACE, repositoryAt, worktreeGitDirectory } from "../src/git/repository.js";

test("terminal handoff retirement cannot quit a matching merge in the containing checkout", async () => {
  const repository = repositoryWithMain({ files: TARGET_PLACEMENT_FILES });
  const { contract, path } = await managedCandidate(repository, ["reviewed"]);
  writeFileSync(resolve(repository.path, "delivered.txt"), "target\n");
  repository.run(["commit", "--quiet", "-am", "target change"]);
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
  const repository = repositoryWithMain({ files: TARGET_PLACEMENT_FILES });
  const { contract, id, path: candidatePath } = await managedCandidate(repository, []);
  writeFileSync(resolve(candidatePath, "incoming.txt"), "candidate\n");
  repository.run(["-C", candidatePath, "add", "incoming.txt"]);
  repository.run(["-C", candidatePath, "commit", "--quiet", "-m", "add incoming"]);
  const index = readFileSync(resolve(repository.path, ".git", "index"));
  writeFileSync(resolve(repository.path, "incoming.txt"), "local untracked\n");

  const delivered = acceptedDelivery(await contract.deliver());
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
  const reconciled = await Keis.of(await Repo.at(repository.path)).reconcile({ contract: id });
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

test("clean same-file edits follow unstaged without disturbing unrelated staging or repeating on reconcile", async () => {
  const repository = repositoryWithMain({ files: { ...TARGET_PLACEMENT_FILES, "shared.txt": "one\ntwo\nthree\n" } });
  const { contract, id, path } = await managedCandidate(repository);
  writeFileSync(resolve(path, "shared.txt"), "incoming\ntwo\nthree\n");
  repository.run(["-C", path, "commit", "--quiet", "-am", "edit first line"]);
  const local = resolve(repository.path, "shared.txt");
  writeFileSync(local, "one\ntwo\nlocal\n");
  writeFileSync(resolve(repository.path, "local.txt"), "staged\n");
  repository.run(["add", "local.txt"]);
  writeFileSync(resolve(repository.path, "local.txt"), "unstaged\n");
  const index = readFileSync(resolve(repository.path, ".git/index"));
  const attributes = resolve(repository.path, ".git/info/attributes");
  writeFileSync(attributes, "shared.txt -merge\n");
  const blocked = await contract.previewDelivery();
  assert.ok(blocked.kind === "ready" && blocked.target?.kind === "placeable" && blocked.target.checkouts?.length);
  rmSync(attributes);
  const preview = await contract.previewDelivery();
  assert.ok(preview.kind === "ready" && preview.target?.kind === "placeable");
  assert.equal(preview.target.checkouts, undefined);
  assert.deepEqual(readFileSync(resolve(repository.path, ".git/index")), index);
  assert.equal(readFileSync(local, "utf8"), "one\ntwo\nlocal\n");
  const delivery = acceptedDelivery(await contract.deliver());
  assert.equal(delivery.errors, undefined);
  assert.equal(delivery.warnings, undefined);
  assert.equal(repository.run(["show", ":shared.txt"]), "incoming\ntwo\nthree\n");
  assert.equal(readFileSync(local, "utf8"), "incoming\ntwo\nlocal\n");
  assert.equal(repository.run(["show", ":local.txt"]), "staged\n");
  assert.equal(readFileSync(resolve(repository.path, "local.txt"), "utf8"), "unstaged\n");
  const status = await contract.observe();
  assert.ok(status.kind === "contract");
  assert.deepEqual(status.warnings, ["checkout has local changes"]);
  const replay = await Keis.of(await Repo.at(repository.path)).reconcile({ contract: id });
  assert.ok(replay.kind === "contract");
  assert.equal(replay.effects, undefined);
  assert.equal(readFileSync(local, "utf8"), "incoming\ntwo\nlocal\n");
});

test("same-line conflicts retain the whole checkout until safe recovery", async () => {
  const repository = repositoryWithMain({ files: { ...TARGET_PLACEMENT_FILES, "shared.txt": "one\ntwo\nthree\n" } });
  const { contract, id, path } = await managedCandidate(repository);
  writeFileSync(resolve(path, "shared.txt"), "incoming\ntwo\nthree\n");
  repository.run(["-C", path, "commit", "--quiet", "-am", "edit first line"]);
  const shared = resolve(repository.path, "shared.txt");
  writeFileSync(shared, "conflicting\ntwo\nlocal\n");
  const delivery = acceptedDelivery(await contract.deliver());
  assert.equal(delivery.warnings?.length, 1);
  assert.equal(delivery.errors, undefined);
  assert.equal(readFileSync(shared, "utf8"), "conflicting\ntwo\nlocal\n");
  assert.equal(readFileSync(resolve(repository.path, "delivered.txt"), "utf8"), "base\n");
  assert.equal(repository.run(["show", ":shared.txt"]), "one\ntwo\nthree\n");
  writeFileSync(shared, "one\ntwo\nlocal\n");
  await withGitShim([
    'case " $* " in',
    '  *" read-tree -m -u --dry-run "*) ;;',
    '  *" read-tree -m -u "*) "$KEIYAKU_REAL_GIT" "$@" || exit 2; exit 1 ;;',
    'esac',
    'exec "$KEIYAKU_REAL_GIT" "$@"',
  ].join("\n"), {}, async gitPath => {
    const interrupted = await Keis.of(await Repo.at(repository.path, { gitPath })).reconcile({ contract: id });
    assert.ok(interrupted.kind === "contract" && interrupted.errors?.length);
    assert.equal(repository.run(["show", ":shared.txt"]), "one\ntwo\nthree\n");
    assert.equal(readFileSync(shared, "utf8"), "incoming\ntwo\nlocal\n");
  });
  const replay = await Keis.of(await Repo.at(repository.path)).reconcile({ contract: id });
  assert.ok(replay.kind === "contract" && replay.effects?.some(effect => effect.kind === "target-checkout"));
  assert.equal(readFileSync(shared, "utf8"), "incoming\ntwo\nlocal\n");
  assert.equal(readFileSync(resolve(repository.path, "delivered.txt"), "utf8"), "candidate\n");
});
