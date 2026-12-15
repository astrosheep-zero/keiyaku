import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { describe } from "node:test";
import { Keis, Settings } from "../src/index.js";
import { cachedRepoAt } from "./support/git.js";
import { commitCandidate, document, managedCandidate, repositoryWithMain, present, accepted } from "./support/library-verbs.js";

// Each case owns a separate repository and scoped fault injection, never a process-wide mock.
describe("contract-completion isolated repositories", { concurrency: 4 }, () => {
  test("an upstream claim lands a committed after delivery with its existing review and verification", async () => {
    const repository = repositoryWithMain({ files: { "delivered.txt": "base\n" } });
    const upstream = await managedCandidate(repository);
    const contracts = Keis.of(await cachedRepoAt(repository.path));
    const dependent = accepted(await contracts.bind({
      terms: document('test -f candidate.txt && printf x >> "$(git rev-parse --git-common-dir)/checks"'),
      target: "main",
      after: [upstream.id],
      gates: ["reviewed", "verified"],
    }));
    commitCandidate(repository, dependent.worktreePath!);
    const { kei } = dependent;
    accepted(await kei.deliver());
    accepted(await kei.verify());
    const review = accepted(await kei.review({ verdict: "satisfied", summary: "Candidate is ready" }));
    assert.ok(review.placement?.placed === false && review.placement.reason === "prerequisites-unsatisfied");
    const pending = present(await kei.state());

    const result = accepted(await upstream.contract.deliver());
    assert.ok(result.placement?.placed);
    assert.deepEqual(result.continuation, { claimed: [dependent.contractId] });
    const final = present(await contracts.kei(dependent.contractId).state());
    assert.equal(final.terminal?.kind, "claimed");
    assert.equal(final.currentIntegration?.predecessor, result.placement.after);
    assert.deepEqual(final.attestations, pending.attestations);
    assert.equal(readFileSync(join(repository.path, ".git", "checks"), "utf8"), "x");
    assert.equal(readFileSync(join(repository.path, "candidate.txt"), "utf8"), "candidate\n");
    assert.equal(readFileSync(join(repository.path, "delivered.txt"), "utf8"), "candidate\n");
    assert.equal(existsSync(dependent.worktreePath!), false);
  });

  test("a second hop places the recorded delivery and preserves later edits in its worktree", async () => {
    const repository = repositoryWithMain({ files: { "delivered.txt": "base\n" } });
    const upstream = await managedCandidate(repository);
    const contracts = Keis.of(await cachedRepoAt(repository.path));
    const middle = accepted(await contracts.bind({ terms: document(), after: [upstream.id], gates: [] }));
    commitCandidate(repository, middle.worktreePath!);
    accepted(await middle.kei.deliver());
    const last = accepted(await contracts.bind({ terms: document(), after: [middle.contractId], gates: [] }));
    const path = last.worktreePath!;
    const file = join(path, "last.txt");
    writeFileSync(file, "delivered\n");
    repository.run(["-C", path, "add", "last.txt"]);
    repository.run(["-C", path, "commit", "--quiet", "-m", "last"]);
    accepted(await last.kei.deliver());
    writeFileSync(file, "later edit\n");

    const result = accepted(await upstream.contract.deliver());
    assert.deepEqual(result.continuation, { claimed: [middle.contractId, last.contractId] });
    assert.equal(readFileSync(join(repository.path, "last.txt"), "utf8"), "delivered\n");
    assert.equal(readFileSync(file, "utf8"), "later edit\n");
    assert.equal(existsSync(join(path, "candidate.txt")), false);
  });

  test("late target movement refreshes before considering an old strict red gate", async () => {
    const repository = repositoryWithMain();
    mkdirSync(join(repository.path, ".keiyaku"));
    writeFileSync(join(repository.path, ".keiyaku", "settings.json"), '{"verification":{"mode":"strict"}}');
    const settings = await Settings.load({ cwd: repository.path });
    const { kei: contract, worktreePath } = accepted(await Keis.of(await cachedRepoAt(repository.path), { settings }).bind({
      terms: document("test -f target-only.txt"), target: "main", gates: ["reviewed", "verified"],
    }));
    commitCandidate(repository, worktreePath!);
    const delivered = accepted(await contract.deliver());
    const checked = accepted(await contract.verify());
    const before = present(present(await contract.state()).currentIntegration);
    assert.equal(before.snapshot, delivered.integration);
    assert.equal(checked.snapshot, before.snapshot);
    const check = checked.checks[0];
    assert.ok(check?.status === "unsatisfied" && check.admission === "admitted");

    const main = () => repository.run(["rev-parse", "refs/heads/main"]).trim();
    let advanced: { oldHead: string; moved: string } | undefined;
    let movementError: unknown;
    const reviewed = accepted(await contract.review({ verdict: "satisfied", summary: "Completion review passed" }, {
      observe(event) {
        if (advanced !== undefined || event.kind !== "stage" || event.stage !== "placement" || event.state !== "started") return;
        try {
          const oldHead = main();
          writeFileSync(join(repository.path, "target-only.txt"), "moved\n");
          repository.run(["add", "target-only.txt"]);
          repository.run(["commit", "--quiet", "-m", "move target at placement start"]);
          advanced = { oldHead, moved: main() };
        } catch (error) { movementError = error; }
      },
    }));
    if (movementError !== undefined) throw movementError;
    assert.ok(advanced);
    const { oldHead, moved } = advanced;
    assert.equal(oldHead, before.predecessor);
    assert.notEqual(moved, oldHead);
    const after = present(await contract.state());
    const integration = present(after.currentIntegration);
    assert.equal(main(), moved);
    assert.equal(after.terminal, null);
    assert.equal(integration.predecessor, moved, "completion must refresh the recorded predecessor");
    assert.equal(repository.run(["rev-parse", `${integration.snapshot}^`]).trim(), moved);
    const history = await contract.history();
    assert.equal(history.kind, "contract");
    assert.equal(history.events.at(-1)?.kind, "reintegrated");
    assert.deepEqual(reviewed.placement, { placed: false, reason: "gates-unsatisfied", unmet: [{
      gate: "verified", requirement: check.requirement, state: "stale",
      staleReason: "snapshot-changed",
    }] });
  });

  test("pending child refuses a same-path, same-HEAD replacement at review completion", async () => {
    const repository = repositoryWithMain();
    const contracts = Keis.of(await cachedRepoAt(repository.path));
    const parent = accepted(await contracts.bind({ terms: document(), target: "main", gates: ["reviewed"] }));
    const child = accepted(await contracts.bind({ terms: document(), target: parent.contractId, gates: ["reviewed"] }));
    const path = parent.worktreePath!;
    commitCandidate(repository, child.worktreePath!);
    const delivery = accepted(await child.kei.deliver());
    assert.ok(delivery.placement?.placed === false && delivery.placement.reason === "gates-unsatisfied");
    const pending = present(await child.kei.state());
    const target = pending.coordinates.target;
    assert.ok(typeof target === "object");
    const targetRef = `worktrees/${target.worktree.id}/HEAD`;
    const readRef = (ref: string) => repository.run(["rev-parse", "--verify", ref]).trim();
    const old = readRef(targetRef);
    const main = readRef("refs/heads/main");
    const parentBefore = present(await parent.kei.state()).head;
    const oldStat = statSync(path, { bigint: true });
    assert.equal(old, pending.currentIntegration?.predecessor);
    assert.notEqual(old, delivery.integration);
    repository.run(["worktree", "remove", "--force", path]);
    repository.run(["worktree", "add", "--quiet", "--detach", path, old]);
    const newStat = statSync(path, { bigint: true });
    assert.notDeepEqual([newStat.ino, newStat.birthtimeNs], [oldStat.ino, oldStat.birthtimeNs]);
    assert.equal(readRef(targetRef), old);
    assert.equal(repository.run(["-C", path, "rev-parse", "HEAD"]).trim(), old);
    writeFileSync(join(path, "foreign.txt"), "foreign bytes\n");

    const reviewed = accepted(await child.kei.review({ verdict: "satisfied", summary: "Completion review passed" }));
    const after = present(await child.kei.state());
    assert.equal(readRef("refs/heads/main"), main);
    assert.equal(present(await parent.kei.state()).head, parentBefore);
    assert.equal(readFileSync(join(path, "foreign.txt"), "utf8"), "foreign bytes\n");
    assert.equal(after.attestations.at(-1)?.data.verdict, "satisfied");
    assert.equal(reviewed.verdict, "satisfied");
    assert.equal(reviewed.subject, after.attestations.at(-1)?.data.subject);
    assert.deepEqual(reviewed.placement, {
      placed: false, reason: "target-workspace-unavailable", target: parent.contractId, diagnostic: "replaced",
    });
    assert.equal(after.terminal, null);
    assert.equal(readRef(targetRef), old);
    assert.equal(repository.run(["-C", path, "rev-parse", "HEAD"]).trim(), old);
    assert.equal(existsSync(join(path, "candidate.txt")), false);
    const history = await child.kei.history();
    assert.equal(history.kind, "contract");
    assert.equal(history.events.at(-1)?.kind, "attestation");
  });
});
