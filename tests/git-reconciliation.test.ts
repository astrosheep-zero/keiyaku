import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { Keis, Repo } from "../src/index.js";
import { acquireSqliteTransactionLock } from "../src/coordination/sqlite-transaction-lock.js";
import { privateStatePublicationSeatPath } from "../src/git/private-state-seat.js";
import {
  withGitDecodeChannel,
  withGitReadObservation,
  type GitDecodeChannel,
  type GitReadObservation,
} from "../src/git/read-observation.js";
import { GIT_REF, readGitPaths, readRef, repositoryAt, updateGitTree, writeBlob, type TreeChange } from "../src/git/repository.js";
import { captureWorkspaceTree } from "../src/git/workspace.js";
import { classifyVerb } from "../src/library/keiyaku-classify.js";
import { readManagedWorktreeAppointment } from "../src/workspace-place.js";
import { appointedWorktreePath, candidatePinRefFor, deliveryRefFor, makeGitRepository } from "./support/git.js";
import { accepted, commitCandidate, document, present, repositoryWithMain } from "./support/library-verbs.js";

async function withPlaceWritesBlocked<T>(git: Awaited<ReturnType<typeof repositoryAt>>, run: () => Promise<T>) {
  const directory = join(git.commonDirectory, "keiyaku");
  chmodSync(directory, 0o555);
  try {
    return await run();
  } finally {
    chmodSync(directory, 0o755);
  }
}

test("Git reconciliation retains typed retryability when the publication seat is contended", async () => {
  const repository = repositoryWithMain();
  const keis = Keis.of(await Repo.at(repository.path));
  const bound = accepted(await keis.bind({ terms: document(), target: null, gates: ["reviewed"] }));
  const git = await repositoryAt(repository.path);
  const seat = await acquireSqliteTransactionLock({ path: privateStatePublicationSeatPath(git), mode: "immediate" });
  try {
    const report = await keis.reconcile({ contract: bound.contractId });
    assert.ok(report.kind === "contract");
    assert.equal(report.retryable, true);
    assert.match(report.errors?.[0] ?? "", /SQLite lock timed out/u);
    assert.equal(classifyVerb("reconcile", { kind: "returned", value: report }), "retryable");
  } finally {
    seat.close();
  }
  assert.deepEqual(await keis.reconcile({ contract: bound.contractId }), { kind: "contract", contractId: bound.contractId });
});

test("rewritten target history repairs missing custody without reporting target movement", async () => {
  const repository = repositoryWithMain({ files: { "shared.txt": "base\n" } });
  const repo = await Repo.at(repository.path);
  const bound = accepted(
    await Keis.of(repo).bind({ terms: document(), target: "refs/heads/main", gates: ["reviewed"] }),
  );
  const contract = bound.kei;
  const state = present(await contract.state());
  const worktree = await appointedWorktreePath(await repositoryAt(repository.path), state.id);
  commitCandidate(repository, worktree);
  await contract.deliver();
  writeFileSync(join(repository.path, "target-only.txt"), "target only\n");
  repository.run(["add", "target-only.txt"]);
  repository.run(["commit", "--quiet", "-m", "target only"]);
  const git = await repositoryAt(repository.path);
  await withPlaceWritesBlocked(git, () =>
    contract.review({ verdict: "satisfied", summary: "Reconciliation review passed" }),
  );
  const reviewed = present(await contract.state());
  assert.equal(reviewed.terminal?.kind, "claimed");
  assert.equal(existsSync(worktree), false);
  assert.equal((await readManagedWorktreeAppointment(git, reviewed.id)).kind, "appointed");
  const tender = reviewed.delivery?.data.tenderSnapshot;
  const integration = reviewed.currentIntegration?.snapshot ?? reviewed.delivery?.data.integration.snapshot;
  assert.ok(tender);
  assert.ok(integration);
  assert.notEqual(tender, integration);
  repository.run(["update-ref", "-d", deliveryRefFor(reviewed.id)]);
  repository.run(["update-ref", "-d", candidatePinRefFor(reviewed.id)]);
  const tree = repository.run(["rev-parse", "HEAD^{tree}"]).trim();
  const rewritten = repository.run(["commit-tree", tree, "-m", "rewritten target"]).trim();
  repository.run(["update-ref", "refs/heads/main", rewritten]);

  const report = await Keis.of(repo).reconcile({ contract: reviewed.id });
  assert.ok(report.kind === "contract");
  assert.deepEqual(report.effects, [
    { kind: "ref", name: deliveryRefFor(reviewed.id), before: null, after: tender },
    { kind: "ref", name: candidatePinRefFor(reviewed.id), before: null, after: integration },
  ]);
  assert.equal(await readRef(git, deliveryRefFor(reviewed.id)), tender);
  assert.equal(await readRef(git, candidatePinRefFor(reviewed.id)), integration);
  assert.equal(repository.run(["rev-parse", "refs/heads/main"]).trim(), rewritten);
  assert.equal((report.errors ?? []).length, 0);
});

test("Git read observation returns typed missing objects and closes its capabilities", async () => {
  const repository = makeGitRepository();
  const missingOid = "0".repeat(40);
  let retained: GitReadObservation | undefined;
  let retainedChannel: GitDecodeChannel | undefined;
  const git = await repositoryAt(repository.path);
  const result = await withGitDecodeChannel(git, (channel) => {
    retainedChannel = channel;
    return withGitReadObservation(git, channel, async (observation) => {
      retained = observation;
      return (await observation.readBlobs([missingOid])).get(missingOid);
    });
  });
  assert.deepEqual(result, { kind: "missing" });
  await assert.rejects(readGitPaths(git, ["../invalid"]), /invalid Git path/u);
  await assert.rejects(retained!.selectPaths([]), /Git read observation is closed/u);
  await assert.rejects(retained!.readBlobs([]), /Git read observation is closed/u);
  await assert.rejects(retained!.resolveRef("refs/heads/main"), /Git read observation is closed/u);
  await assert.rejects(retainedChannel!.readObjects([]), /Git decode channel is closed/u);
  await assert.rejects(retainedChannel!.readRef(GIT_REF), /Git decode channel is closed/u);
  await assert.rejects(retainedChannel!.readTreeSelection(missingOid, {}), /Git decode channel is closed/u);
});

test("native private-tree publication preserves unknown leaves and literal paths while pruning empty directories", async () => {
  const raw = repositoryWithMain();
  const repository = await repositoryAt(raw.path);
  const blob = await writeBlob(repository, "unknown authority\n");
  const replacement = await writeBlob(repository, "new authority\n");
  const commit = raw.run(["rev-parse", "HEAD"]).trim();
  const leaves = new Map<string, TreeChange>([
    ["authority/journal", { oid: blob }],
    ["authority/delete", { oid: blob }],
    ["unknown/executable", { oid: blob, mode: "100755" }],
    ["unknown/symlink", { oid: blob, mode: "120000" }],
    ["unknown/gitlink", { oid: commit, mode: "160000", type: "commit" }],
    ["unknown/tab\tline\nback\\slash", { oid: blob }],
    ["unknown/:(literal)*[name]", { oid: blob }],
  ]);
  const initial = await updateGitTree(repository, null, leaves);
  assert.equal(raw.run(["show", `${initial}:authority/journal`]), "unknown authority\n");
  const empty = raw.run(["mktree"], "").trim();
  const base = raw.run(["mktree", "-z"], raw.run(["ls-tree", "-z", initial]) + `040000 tree ${empty}\tempty\0`).trim();
  const before = raw.run(["ls-tree", "-r", "-z", base]).split("\0").filter(Boolean);
  const result = await updateGitTree(
    repository,
    base,
    new Map([
      ["authority/journal", { oid: replacement }],
      ["authority/delete", null],
      ["unknown/:(literal)*[name]", { oid: replacement, mode: "100755" }],
    ]),
  );
  const after = raw.run(["ls-tree", "-r", "-z", result]).split("\0").filter(Boolean);
  const preserved = (records: readonly string[]) =>
    records.filter((record) => {
      const path = record.slice(record.indexOf("\t") + 1);
      return !["authority/journal", "authority/delete", "unknown/:(literal)*[name]"].includes(path);
    });
  assert.deepEqual(preserved(after), preserved(before));
  assert.equal(raw.run(["show", `${result}:authority/journal`]), "new authority\n");
  assert.equal(
    after.some((record) => record.endsWith("\tauthority/delete")),
    false,
  );
  assert.ok(after.includes(`100755 blob ${replacement}\tunknown/:(literal)*[name]`));
  assert.equal(raw.run(["ls-tree", result, "--", "empty"]), "");
  assert.equal(await updateGitTree(repository, null, new Map()), empty);
});

test("fresh capture takes final staged, unstaged, deleted and untracked bytes", async () => {
  const repository = repositoryWithMain({ files: { "tracked.txt": "base\n", "deleted.txt": "delete\n" } });
  writeFileSync(join(repository.path, "tracked.txt"), "staged\n");
  repository.run(["add", "tracked.txt"]);
  writeFileSync(join(repository.path, "tracked.txt"), "final\n");
  rmSync(join(repository.path, "deleted.txt"));
  writeFileSync(join(repository.path, "untracked.txt"), "new\n");

  const index = repository.run(["rev-parse", "--path-format=absolute", "--git-path", "index"]).trim();
  const originalIndex = readFileSync(index);
  const originalHead = repository.run(["rev-parse", "HEAD"]).trim();
  const captured = await captureWorkspaceTree(await repositoryAt(repository.path), repository.path);
  assert.deepEqual(readFileSync(index), originalIndex);
  assert.equal(repository.run(["rev-parse", "HEAD"]).trim(), originalHead);
  assert.equal(captured.head, originalHead);

  assert.equal(captured.dirty, true);
  assert.equal(repository.run(["show", `${captured.tree}:tracked.txt`]), "final\n");
  assert.equal(repository.run(["show", `${captured.tree}:untracked.txt`]), "new\n");
  assert.equal(repository.run(["ls-tree", "--name-only", captured.tree]), "tracked.txt\nuntracked.txt\n");
});
