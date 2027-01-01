import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { describe } from "node:test";
import type { ContractId } from "../src/core/facts/types.js";
import { Keis, Settings } from "../src/index.js";
import { classifyVerb } from "../src/library/keiyaku-verbs.js";
import { modelToolOutput } from "../src/library/model-tools.js";
import { cachedRepoAt, commitCandidateFiles, waitForFile, withGitShim } from "./support/git.js";
import { document, managedCandidate, repositoryWithMain, present, accepted } from "./support/library-verbs.js";

// Each case owns a separate repository and scoped fault injection, never a process-wide mock.
describe("contract-completion isolated repositories", { concurrency: 4 }, () => {
  test("a prerequisite claim reuses standing evidence and places both recorded deliveries without capturing later edits", async () => {
    const repository = repositoryWithMain({ files: { "delivered.txt": "base\n" } });
    const upstream = await managedCandidate(repository);
    const contracts = Keis.of(await cachedRepoAt(repository.path));
    const dependent = accepted(await contracts.bind({
      terms: document('test -f candidate.txt && printf x >> "$(git rev-parse --git-common-dir)/checks"'),
      target: "main",
      after: [upstream.id],
      gates: ["reviewed", "verified"],
    }));
    commitCandidateFiles(repository, dependent.worktreePath!);
    const { kei } = dependent;
    accepted(await kei.deliver());
    accepted(await kei.verify());
    const review = accepted(await kei.review({ verdict: "satisfied", summary: "Candidate is ready" }));
    assert.ok(review.placement?.placed === false && review.placement.reason === "prerequisites-unsatisfied");
    const pending = present(await kei.state());

    const last = accepted(await contracts.bind({ terms: document(), after: [dependent.contractId], gates: [] }));
    const path = last.worktreePath!;
    const file = join(path, "last.txt");
    commitCandidateFiles(repository, path, { "last.txt": "delivered\n" });
    accepted(await last.kei.deliver());
    writeFileSync(file, "later edit\n");

    const conflict = accepted(await contracts.bind({ terms: document(), target: "main", after: [upstream.id], gates: [] }));
    commitCandidateFiles(repository, conflict.worktreePath!, { "delivered.txt": "conflicting\n" });
    accepted(await conflict.kei.deliver());

    const result = accepted(await upstream.contract.deliver());
    const completion = { kind: "returned", value: result } as const;
    const disposition = classifyVerb("deliver", completion);
    assert.equal(disposition, "accepted");
    assert.equal(modelToolOutput("deliver", completion, disposition).isError, false);
    assert.equal(result.errors, undefined);
    assert.ok(result.placement?.placed);
    assert.equal(result.placement.target, "refs/heads/main");
    assert.match(result.placement.diff ?? "", /delivered\.txt/u);
    assert.deepEqual(result.continuation, {
      claimed: [dependent.contractId, last.contractId],
      stopped: [{ contractId: conflict.contractId, reason: "integration-conflict", diagnostic: "delivered.txt" }],
    });
    assert.equal(present(await conflict.kei.state()).terminal, null);
    const final = present(await contracts.kei(dependent.contractId).state());
    assert.equal(final.terminal?.kind, "claimed");
    assert.equal(final.currentIntegration?.predecessor, result.placement.after);
    assert.deepEqual(final.attestations, pending.attestations);
    assert.equal(readFileSync(join(repository.path, ".git", "checks"), "utf8"), "x");
    assert.equal(readFileSync(join(repository.path, "candidate.txt"), "utf8"), "candidate\n");
    assert.equal(readFileSync(join(repository.path, "delivered.txt"), "utf8"), "candidate\n");
    assert.equal(existsSync(dependent.worktreePath!), false);
    assert.equal(readFileSync(join(repository.path, "last.txt"), "utf8"), "delivered\n");
    assert.equal(readFileSync(file, "utf8"), "later edit\n");
    assert.equal(existsSync(join(path, "candidate.txt")), false);
  });

  test("late target movement refreshes before considering an old strict red gate", async () => {
    const repository = repositoryWithMain();
    mkdirSync(join(repository.path, ".keiyaku"));
    writeFileSync(join(repository.path, ".keiyaku", "settings.json"), '{"verification":{"mode":"strict"}}');
    const settings = await Settings.load({ cwd: repository.path, home: join(repository.path, ".git", "home") });
    const { kei: contract, worktreePath } = accepted(await Keis.of(await cachedRepoAt(repository.path), { settings }).bind({
      terms: document("test -f target-only.txt"), target: "main", gates: ["reviewed", "verified"],
    }));
    commitCandidateFiles(repository, worktreePath!);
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
          commitCandidateFiles(repository, repository.path, { "target-only.txt": "moved\n" });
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
      gate: "verified", requirement: check.requirement, state: "stale", index: 1,
      staleReason: "snapshot-changed",
    }] });
  });

  test("review completion and fork refuse a same-path, same-HEAD replacement", async () => {
    const repository = repositoryWithMain();
    const contracts = Keis.of(await cachedRepoAt(repository.path));
    const parent = accepted(await contracts.bind({ terms: document(), target: "main", gates: ["reviewed"] }));
    const child = accepted(await contracts.bind({ terms: document(), target: parent.contractId, gates: ["reviewed"] }));
    const path = parent.worktreePath!;
    commitCandidateFiles(repository, child.worktreePath!);
    const delivery = accepted(await child.kei.deliver());
    assert.ok(delivery.placement?.placed === false && delivery.placement.reason === "gates-unsatisfied");
    const pending = present(await child.kei.state());
    const target = pending.coordinates.target;
    assert.ok(typeof target === "object");
    const fork = accepted(await contracts.bind({ forkOf: child.contractId }));
    const inherited = present(await fork.kei.state());
    assert.deepEqual(inherited.coordinates.target, target);
    assert.equal(inherited.coordinates.start, pending.coordinates.start);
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
    assert.deepEqual(await contracts.bind({ forkOf: child.contractId }), {
      kind: "refused",
      reason: { kind: "target-workspace-unavailable", targetContractId: parent.contractId, reason: "replaced" },
    });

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

  test("review-triggered fan-in attempts delivered work once and checks freshly amended prerequisites", async () => {
    const repository = repositoryWithMain();
    const upstream = await managedCandidate(repository, ["reviewed"]);
    const contracts = Keis.of(await cachedRepoAt(repository.path));
    const bind = async (title: string, after: readonly (typeof upstream.id)[], gates: string[] = [], terms = document()) =>
      accepted(await contracts.bind({ terms: terms.replace("# Library verbs", `# ${title}`), target: null, after, gates }));
    accepted(await upstream.contract.deliver());
    const left = await bind("Left branch", [upstream.id]);
    const right = await bind("Right branch", [upstream.id]);
    const shared = await bind("Shared descendant", [left.contractId, right.contractId], ["reviewed", "verified"],
      document(":\n~~~\n\n~~~bash timeout=5m\n:\n~~~\n\n~~~bash timeout=5m\nfalse"));
    const remaining = await bind("Remaining prerequisite", []);
    const stillBlocked = await bind("Still blocked", [upstream.id, remaining.contractId]);
    const fresh = await bind("Fresh prerequisite check", [upstream.id]);
    for (const candidate of [left, right, shared, stillBlocked, fresh]) {
      commitCandidateFiles(repository, candidate.worktreePath!);
      accepted(await candidate.kei.deliver());
    }
    const before = present(await stillBlocked.kei.state()).head;
    const starts: string[] = [];
    const checked: string[] = [];
    const armed = join(repository.path, ".git", "pause-discovery");
    const pinned = armed + "-pinned";
    const release = armed + "-release";
    const result = await withGitShim(`
if [ "$1 $2 $3 $4" = "ls-tree -z -r -t" ] && [ -e "$ARMED" ] && [ ! -e "$PINNED" ]; then
  touch "$PINNED"
  i=0; while [ ! -e "$RELEASE" ]; do i=$((i + 1)); [ "$i" -lt 1500 ] || exit 1; sleep 0.01; done
fi
exec "$KEIYAKU_REAL_GIT" "$@"
`, { ARMED: armed, PINNED: pinned, RELEASE: release }, async (gitPath) => {
      const parent = Keis.of(await cachedRepoAt(repository.path, gitPath)).kei(upstream.id);
      const landing = parent.review({ verdict: "satisfied", summary: "Upstream ready" }, {
        observe(event) {
          if (event.kind === "stage" && event.state === "started") {
            if (event.stage === "placement") starts.push(event.contractId);
            if (event.stage === "continuation") writeFileSync(armed, "");
          }
          if (event.kind === "verification") checked.push(event.contractId);
        },
      });
      void landing.catch(() => undefined);
      try {
        await waitForFile(pinned, 5000);
        accepted(await fresh.kei.amend({ reason: "Wait for the remaining prerequisite.", after: [upstream.id, remaining.contractId] }));
      } finally {
        writeFileSync(release, "");
        await landing.catch(() => undefined);
      }
      return accepted(await landing);
    });
    assert.ok(result.placement?.placed);
    assert.equal(result.errors, undefined);
    assert.deepEqual(result.continuation?.claimed, [left.contractId, right.contractId]);
    const stops = result.continuation?.stopped ?? [];
    assert.equal(stops.length, 2);
    const [prerequisiteStop, gateStop] = stops;
    assert.deepEqual(prerequisiteStop, {
      contractId: fresh.contractId, reason: "prerequisites-unsatisfied",
      blockedBy: [{ contractId: remaining.contractId, state: "active" }],
    });
    assert.ok(gateStop?.reason === "gates-unsatisfied");
    assert.equal(gateStop.contractId, shared.contractId);
    assert.deepEqual(gateStop.unmet.map(({ gate, state, index }) => [gate, state, index]), [
      ["reviewed", "missing", undefined], ["verified", "missing", 1], ["verified", "missing", 3],
    ]);
    assert.deepEqual(starts, [upstream.id, fresh.contractId, left.contractId, right.contractId, shared.contractId]);
    assert.deepEqual(checked, []);
    assert.equal(result.continuation?.undelivered, undefined);
    assert.equal(present(await stillBlocked.kei.state()).head, before);
    assert.equal(present(await fresh.kei.state()).terminal, null);
  });

  test("verify reports undelivered unlocks without attempts; later continuation preserves its claim on cancellation", async () => {
    const repository = repositoryWithMain();
    const contracts = Keis.of(await cachedRepoAt(repository.path));
    const bind = (after: readonly ContractId[], target: string | null = null) =>
      contracts.bind({ terms: document(), target, after, gates: [] }).then(accepted);
    const parent = accepted(await contracts.bind({ terms: document(":"), target: null, gates: ["verified"] }));
    const other = await bind([]);
    const ready = await bind([parent.contractId], "main");
    const waiting = await bind([parent.contractId, other.contractId]);
    const child = await bind([ready.contractId]);
    const downstream = await bind([child.contractId]);
    const readyBefore = present(await ready.kei.state()).head;
    const waitingBefore = present(await waiting.kei.state()).head;
    for (const candidate of [parent, child]) {
      commitCandidateFiles(repository, candidate.worktreePath!);
      accepted(await candidate.kei.deliver());
    }

    const attempts: string[] = [];
    const verified = accepted(await parent.kei.verify(undefined, {
      observe(event) {
        if (event.kind === "stage" && event.stage === "placement" && event.state === "started") attempts.push(event.contractId);
      },
    }));
    assert.ok(verified.placement?.placed);
    assert.deepEqual(verified.continuation, { undelivered: [ready.contractId] });
    assert.deepEqual(attempts, [parent.contractId]);
    assert.equal(present(await ready.kei.state()).head, readyBefore);
    assert.equal(present(await waiting.kei.state()).head, waitingBefore);

    commitCandidateFiles(repository, ready.worktreePath!, { "ready.txt": "ready\n" });
    const controller = new AbortController();
    const result = accepted(await ready.kei.deliver({ signal: controller.signal }, {
      observe(event) {
        if (event.kind === "stage" && event.stage === "placement" && event.state === "finished" && event.contractId === child.contractId)
          controller.abort(new Error("stop after child placed"));
      },
    }));
    assert.ok(result.placement?.placed);
    assert.deepEqual(result.continuation, { claimed: [child.contractId] });
    assert.ok(result.errors?.some((error) => error.includes("stop after child placed")));
    assert.equal(present(await child.kei.state()).terminal?.kind, "claimed");
    assert.equal(present(await downstream.kei.state()).delivery, null);
  });
});
