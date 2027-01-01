import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import test from "node:test";
import { GIT_REF, readRef, repositoryAt, updateRefsAtomically, writeCommit } from "../src/git/repository.js";
import { Keis, Repo, Settings } from "../src/index.js";
import { accepted, document, present, repositoryWithMain } from "./support/library-verbs.js";
import { commitCandidateFiles, waitForFile, withGitShim } from "./support/git.js";
import { cliJson, runCli } from "./support/cli-fixtures.js";
import { temporaryDirectory } from "./support/process.js";

function bindLanding(contracts: Keis, target: string | null = "main", gates: readonly string[] = [], script?: string) {
  return contracts.bind({ terms: document(script), target, gates }).then(accepted);
}

function head(raw: ReturnType<typeof repositoryWithMain>, path = raw.path, ref = "HEAD") {
  return raw.run(["-C", path, "rev-parse", ref]).trim();
}

test("sibling landings compose into their parent, preserving evidence, local bytes, and exact child reachability", async () => {
  const raw = repositoryWithMain({ files: { ".gitignore": "local.txt\nignored.txt\n" } });
  const contracts = Keis.of(await Repo.at(raw.path));
  const { kei: parent, contractId: parentId, worktreePath: parentPath } = await bindLanding(contracts, "main", ["reviewed"]);
  assert.ok(parentPath);
  const parentBefore = present(await parent.state());
  const mainBefore = head(raw);
  const first = await bindLanding(contracts, parentId, ["reviewed", "verified"], "test -f first.txt");
  const second = await bindLanding(contracts, parentId);
  const cycle = await parent.amend({ reason: "Try landing into the second Contract.", target: second.contractId });
  assert.ok(cycle.kind === "refused");
  assert.equal(cycle.reason.kind, "cyclic-target");
  assert.deepEqual(present(await parent.state()), parentBefore);
  const childBefore = present(await second.kei.state());
  assert.equal(typeof childBefore.coordinates.target, "object");
  assert.equal(childBefore.coordinates.start, head(raw, parentPath));
  commitCandidateFiles(raw, first.worktreePath!, { "first.txt": "first\n" });
  commitCandidateFiles(raw, second.worktreePath!, { "second.txt": "second\n", "ignored.txt": "candidate\n" }, { force: true });
  const verified = accepted(await first.kei.verify());
  accepted(await first.kei.deliver());
  assert.equal(present(await first.kei.state()).terminal, null);

  writeFileSync(join(parentPath, "local.txt"), "untouched\n");
  writeFileSync(join(parentPath, "ignored.txt"), "old ignored bytes\n");
  const secondLanded = accepted(await second.kei.deliver());
  assert.equal(secondLanded.placement?.placed, true);
  assert.equal(secondLanded.placement.target, parentId);
  assert.match(secondLanded.placement.diff ?? "", /second\.txt/u);
  assert.equal(present(await second.kei.state()).terminal?.kind, "claimed");
  assert.equal(head(raw, parentPath), secondLanded.integration);
  assert.equal(secondLanded.errors, undefined);
  assert.equal(secondLanded.warnings, undefined);
  assert.equal(raw.run(["-C", parentPath, "show", ":ignored.txt"]), "candidate\n");
  assert.equal(raw.run(["-C", parentPath, "status", "--porcelain"]), "");
  assert.equal(readFileSync(join(parentPath, "ignored.txt"), "utf8"), "candidate\n");
  assert.equal(readFileSync(join(parentPath, "local.txt"), "utf8"), "untouched\n");
  assert.equal(readFileSync(join(parentPath, "second.txt"), "utf8"), "second\n");
  assert.equal(head(raw), mainBefore);
  assert.equal(present(await parent.state()).head, parentBefore.head);

  const reviewed = accepted(await first.kei.review({ verdict: "satisfied", summary: "Landing review passed" }));
  assert.equal(reviewed.placement?.placed, true);
  assert.match(reviewed.placement.diff ?? "", /first\.txt/u);
  const firstState = present(await first.kei.state());
  assert.equal(firstState.terminal?.kind, "claimed");
  assert.equal(firstState.currentIntegration?.predecessor, secondLanded.integration);
  assert.notEqual(firstState.currentIntegration?.snapshot, verified.snapshot);
  assert.deepEqual(firstState.attestations.map(({ data }) => data.gate), ["verified", "reviewed"]);
  assert.equal(readFileSync(join(parentPath, "first.txt"), "utf8"), "first\n");
  assert.deepEqual(present(await parent.state()), parentBefore);
  assert.equal(head(raw), mainBefore);

  commitCandidateFiles(raw, parentPath, { "parent.txt": "parent\n" });
  accepted(await parent.deliver());
  const landed = accepted(await parent.review({ verdict: "satisfied", summary: "Combined patch reviewed" }));
  assert.equal(landed.placement?.placed, true);
  assert.equal(landed.placement.target, "refs/heads/main");
  assert.match(landed.placement.diff ?? "", /parent\.txt/u);
  assert.equal(present(await parent.state()).terminal?.kind, "claimed");
  assert.equal(existsSync(parentPath), false);
  assert.deepEqual(await contracts.reconcile({}), { kind: "world" });
  for (const name of ["first", "second", "parent"]) {
    assert.equal(raw.run(["show", "main:" + name + ".txt"]), name + "\n");
  }
  for (const integration of [secondLanded.integration, present(firstState.currentIntegration).snapshot]) {
    assert.equal(raw.run(["cat-file", "-t", integration]).trim(), "commit");
    assert.ok(raw.run(["for-each-ref", "--contains", integration, "--format=%(refname)"]).trim());
  }
});

test("retained parent checkout follows a terminal original but refuses a same-HEAD replacement", async (t) => {
  for (const replaced of [false, true]) await t.test(replaced ? "replacement" : "terminal original", async () => {
    const raw = repositoryWithMain({ files: { "shared.txt": "base\n" } });
    const contracts = Keis.of(await Repo.at(raw.path));
    const parent = await bindLanding(contracts, "main", ["reviewed"]);
    const child = await bindLanding(contracts, parent.contractId);
    const path = parent.worktreePath!;
    const shared = join(path, "shared.txt");
    commitCandidateFiles(raw, child.worktreePath!, { "shared.txt": "child\n" });
    writeFileSync(shared, "parent edit\n");
    const delivery = accepted(await child.kei.deliver());
    const state = present(await child.kei.state());
    assert.equal(state.terminal?.kind, "claimed");
    assert.equal(readFileSync(shared, "utf8"), "parent edit\n");
    assert.ok(JSON.stringify(delivery).includes("target-checkout-retained"));

    const integration = present(state.currentIntegration).snapshot;
    if (replaced) {
      raw.run(["worktree", "remove", "--force", path]);
      raw.run(["worktree", "add", "--quiet", "--detach", path, integration]);
      writeFileSync(join(path, "preserve.txt"), "replacement\n");
    } else {
      accepted(await parent.kei.abandon());
      assert.equal(existsSync(path), true);
      writeFileSync(shared, "base\n");
      raw.run(["-C", path, "update-index", "--refresh"]);
    }
    const result = await contracts.reconcile({ contract: child.contractId });
    assert.ok(result.kind === "contract");
    if (replaced) {
      assert.ok(result.errors?.some((diagnostic) => diagnostic.includes("target-workspace-retained") && diagnostic.includes("replaced")));
      assert.equal(readFileSync(join(path, "preserve.txt"), "utf8"), "replacement\n");
    } else {
      assert.ok(result.effects?.some((effect) => effect.kind === "target-checkout"), JSON.stringify(result));
      assert.equal(readFileSync(shared, "utf8"), "child\n");
    }
    assert.equal(head(raw, path), integration);
  });
});

test("explicit retarget recovers a child of an accepted or abandoned parent with fresh verification", async (t) => {
  for (const [mode, disposition] of [
    ["optimistic", "abandoned"],
    ["strict", "accepted"],
  ] as const) await t.test(`${mode}: ${disposition}`, async () => {
    const raw = repositoryWithMain();
    mkdirSync(join(raw.path, ".keiyaku"), { recursive: true });
    writeFileSync(join(raw.path, ".keiyaku", "settings.json"), JSON.stringify({ verification: { mode } }));
    const settings = await Settings.load({ cwd: raw.path, home: join(raw.path, ".git", "home") });
    const contracts = Keis.of(await Repo.at(raw.path), { settings });
    const parent = await bindLanding(contracts);
    const child = await bindLanding(contracts, parent.contractId, ["reviewed", "verified"], "test -f child.txt");
    const path = child.worktreePath!;
    commitCandidateFiles(raw, path, { "child.txt": "child\n" });
    const childHead = head(raw, path);
    accepted(await child.kei.review({ verdict: "satisfied", summary: "Child patch reviewed" }));
    const oldVerification = accepted(await child.kei.verify());
    const before = present(await child.kei.state());
    if (disposition === "accepted") accepted(await parent.kei.deliver());
    else accepted(await parent.kei.abandon());
    const stranded = await child.kei.deliver();
    assert.ok(stranded.kind === "refused");
    assert.equal(stranded.reason.kind, "target-contract-terminal");

    const amended = await cliJson<{ kind: string; target?: string }>([
      "-C", raw.path, "amend", before.id, "--reason", "Recover from a settled target", "--target", "main",
    ], { environment: {} });
    assert.equal(amended.value.kind, "accepted", amended.stdout);
    assert.equal(amended.value.target, "refs/heads/main");
    const state = present(await child.kei.state());
    assert.equal(state.coordinates.start, before.coordinates.start);
    assert.equal(state.coordinates.target, "refs/heads/main");
    assert.deepEqual(state.attestations, before.attestations, "amend must not rewrite testimony");
    assert.equal(head(raw, path), childHead);
    const preview = await child.kei.previewDelivery();
    assert.ok(preview.kind === "ready");
    assert.deepEqual(preview.unmetGates?.map(({ gate, state }) => ({ gate, state })), [{ gate: "verified", state: "stale" }]);
    const fresh = accepted(await child.kei.verify());
    if (disposition === "abandoned") assert.equal(fresh.snapshot, oldVerification.snapshot, "equal-head retarget still needs a fresh check");
    assert.ok(fresh.checks[0]?.status === "satisfied");
    assert.equal(fresh.checks[0].admission, "admitted");
    const delivered = accepted(await child.kei.deliver());
    assert.equal(delivered.placement?.placed, true, JSON.stringify(delivered));
    const final = present(await child.kei.state());
    assert.equal(final.terminal?.kind, "claimed");
    assert.equal(final.currentIntegration?.snapshot, fresh.snapshot);
    assert.deepEqual(final.attestations.map(({ data }) => data.gate), ["reviewed", "verified", "verified"]);
    assert.equal(raw.run(["show", "main:child.txt"]), "child\n");
    assert.equal(existsSync(path), false);
  });
});

test("parent terminality during Verification prevents the child's placement", async () => {
  const raw = repositoryWithMain();
  const contracts = Keis.of(await Repo.at(raw.path));
  const parent = await bindLanding(contracts, "main", ["reviewed"]);
  const started = join(raw.path, ".git", "verification-started");
  const release = join(raw.path, ".git", "verification-release");
  const script = `touch '${started}'; while [ ! -e '${release}' ]; do sleep 0.05; done`;
  const child = await bindLanding(contracts, parent.contractId, ["verified"], script);
  commitCandidateFiles(raw, child.worktreePath!, { "child.txt": "child\n" });
  accepted(await child.kei.deliver());
  const landing = child.kei.verify();
  void landing.catch(() => undefined);
  try {
    await waitForFile(started, 15_000);
    accepted(await parent.kei.abandon());
  } finally {
    writeFileSync(release, "go");
    await landing.catch(() => undefined);
  }
  accepted(await landing);
  const childState = present(await child.kei.state());
  assert.equal(childState.terminal, null);
  assert.ok(childState.delivery);
  assert.ok(
    childState.attestations.some((entry) => entry.data.gate === "verified" && entry.data.verdict === "satisfied"),
  );
});

test("parent cleanup waits for an already admitted child follow and retains its unsealed landing", async () => {
  const raw = repositoryWithMain();
  const contracts = Keis.of(await Repo.at(raw.path));
  const { kei: parent, worktreePath: parentPath, contractId: parentId } = await bindLanding(contracts, "main", ["reviewed"]);
  const { kei: child, worktreePath, contractId: childId } = await bindLanding(contracts, parentId);
  assert.ok(parentPath && worktreePath);
  commitCandidateFiles(raw, worktreePath, { "child.txt": "landed\n" });
  const marker = join(raw.path, ".git", "follow-started");
  const release = join(raw.path, ".git", "follow-release");
  await withGitShim(
    [
      'case " $* " in',
      '  *" read-tree -m -u --dry-run "*) ;;',
      '  *" read-tree -m -u "*)',
      '    touch "$FOLLOW_STARTED"',
      '    i=0; while [ ! -e "$FOLLOW_RELEASE" ]; do i=$((i + 1)); if [ "$i" -ge 3000 ]; then exit 1; fi; sleep 0.01; done ;;',
      "esac",
      'exec "$KEIYAKU_REAL_GIT" "$@"',
    ].join("\n"),
    { FOLLOW_STARTED: marker, FOLLOW_RELEASE: release },
    async (gitPath) => {
      const childAtShim = Keis.of(await Repo.at(raw.path, { gitPath })).kei(childId);
      const landing = childAtShim.deliver();
      void landing.catch(() => undefined);
      let ending: ReturnType<typeof parent.abandon> | undefined;
      try {
        await waitForFile(marker, 15_000);
        const state = present(await child.state());
        assert.equal(state.terminal?.kind, "claimed");
        assert.equal(head(raw, parentPath), state.currentIntegration?.snapshot);
        ending = parent.abandon();
        void ending.catch(() => undefined);
        for (let attempt = 0; attempt < 200 && present(await parent.state()).terminal === null; attempt += 1)
          await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(present(await parent.state()).terminal?.kind, "abandoned");
        assert.equal(existsSync(parentPath), true);
        assert.equal(existsSync(join(parentPath, "child.txt")), false);
      } finally {
        writeFileSync(release, "go");
        await landing.catch(() => undefined);
        await ending?.catch(() => undefined);
      }
      accepted(await landing);
      assert.ok(ending);
      accepted(await ending);
      assert.equal(readFileSync(join(parentPath, "child.txt"), "utf8"), "landed\n");
      const integration = present(await child.state()).currentIntegration!.snapshot;
      assert.equal(raw.run(["cat-file", "-t", integration]).trim(), "commit");
      assert.ok(
        raw.run(["for-each-ref", "--format=%(objectname)", "refs/keiyaku/candidate"]).split("\n").includes(integration),
      );
    },
  );
});

test("targetless landings report the actual diff; unrelated targetless work does not retain abandoned bytes", async () => {
  const raw = repositoryWithMain();
  const contracts = Keis.of(await Repo.at(raw.path));
  await bindLanding(contracts, null, ["reviewed"]);
  const doomed = await bindLanding(contracts, null, ["reviewed"]);
  const path = doomed.worktreePath!;
  writeFileSync(join(path, "unsealed.txt"), "unsealed\n");
  const abandoned = accepted(await doomed.kei.abandon());
  assert.equal(existsSync(path), false);
  assert.equal(abandoned.errors, undefined);
  const recovery = raw.run(["fsck", "--unreachable", "--no-reflogs"]).split("\n")
    .flatMap((line) => /^unreachable commit ([0-9a-f]+)$/u.exec(line)?.[1] ?? [])
    .find((oid) => raw.run(["show", "-s", "--format=%s", oid]).includes("ephemeral abandoned-workspace recovery"));
  assert.ok(recovery);
  assert.equal(raw.run(["show", recovery + ":unsealed.txt"]), "unsealed\n");

  for (const changed of [true, false]) {
    const bound = await bindLanding(contracts, null);
    if (changed) commitCandidateFiles(raw, bound.worktreePath!, { "new.txt": "new\n" });
    const result = accepted(await bound.kei.deliver());
    assert.equal(result.placement?.placed, true);
    assert.equal(result.placement.target, undefined);
    assert.equal(result.placement.before, undefined);
    if (changed) assert.match(result.placement.diff ?? "", /new\.txt/u);
    else assert.equal(result.placement.diff, "");
  }
});

test("diffstat command failure is optional and cannot undo a branch placement", async () => {
  const raw = repositoryWithMain();
  await withGitShim(
    'if [ "$1 $2 $3 $4" = "diff --no-ext-diff --no-color --stat=80" ]; then echo stat-failed >&2; exit 73; fi\nexec "$KEIYAKU_REAL_GIT" "$@"',
    {},
    async (gitPath) => {
      const bound = await bindLanding(Keis.of(await Repo.at(raw.path, { gitPath })));
      commitCandidateFiles(raw, bound.worktreePath!, { "new.txt": "new\n" });
      const result = accepted(await bound.kei.deliver());
      assert.equal(result.placement?.placed, true);
      assert.equal(result.placement.diff, undefined);
      assert.ok(
        result.warnings?.some((diagnostic) => diagnostic.includes("stat-failed")),
      );
      assert.equal(present(await bound.kei.state()).terminal?.kind, "claimed");
    },
  );
});


test("binding a child onto a dirty parent worktree warns without refusing and skips forks or clean parents", async () => {
  const raw = repositoryWithMain({ files: { "base.txt": "base\n", ".gitignore": "ignored.txt\n" } });
  const repo = await Repo.at(raw.path);
  const contracts = Keis.of(repo);
  const terms = document().replace("src/**", "base.txt");
  const { contractId: parentId, worktreePath: parentPath } = accepted(
    await contracts.bind({ terms, target: "main", gates: ["reviewed"] }),
  );
  assert.ok(parentPath);
  const parentHead = head(raw, parentPath);

  // Clean parent (even with ignored file) produces no warning.
  writeFileSync(join(parentPath, "ignored.txt"), "local-only\n");
  const cleanChild = accepted(await contracts.bind({ terms, target: parentId, gates: [] }));
  assert.equal(cleanChild.warnings, undefined);

  // Uncommitted edits (unstaged / untracked) warn while still cutting from committed HEAD.
  writeFileSync(join(parentPath, "base.txt"), "dirty-edit\n");
  writeFileSync(join(parentPath, "wip.txt"), "untracked-wip\n");
  // CLI text output surfaces the warning while accepting the bind.
  const cliResult = await runCli(["-C", raw.path, "bind", "--target", parentId, "--gates", "", "-"], {
    readStdin: async () => terms,
    environment: {},
  });
  assert.equal(cliResult.exit, 0, cliResult.stderr);
  assert.match(cliResult.stdout, /warning/u);
  assert.ok(cliResult.stdout.includes(parentId));
  assert.ok(cliResult.stdout.includes(parentHead.slice(0, 7)));

  // Forking from a child targeting the dirty parent keeps source's fixed start, so it does not warn.
  const forked = accepted(await contracts.bind({ forkOf: cleanChild.contractId }));
  assert.equal(forked.warnings, undefined);

  // Warning reflects bind-time dirty state even if parent commits while child's worktree create hook runs.
  mkdirSync(join(raw.path, ".keiyaku"), { recursive: true });
  const create = [{ name: "commit-parent", argv: ["git", "-C", parentPath, "commit", "-am", "commit-during-hook"], timeoutMs: 30000 }];
  writeFileSync(join(raw.path, ".keiyaku", "settings.json"), JSON.stringify({ worktree: { create } }));
  const settings = await Settings.load({ cwd: raw.path, home: join(raw.path, ".git", "home") });
  raw.run(["-C", parentPath, "add", "wip.txt"]);
  const dirtyChild = accepted(await Keis.of(repo, { settings }).bind({ terms, target: parentId, gates: [] }));
  assert.equal(raw.run(["-C", parentPath, "status", "--porcelain"]).trim(), "");
  assert.notEqual(head(raw, parentPath), parentHead);
  assert.equal(present(await dirtyChild.kei.state()).coordinates.start, parentHead);
  assert.equal(existsSync(join(dirtyChild.worktreePath!, "wip.txt")), false);
  assert.equal(readFileSync(join(dirtyChild.worktreePath!, "base.txt"), "utf8"), "base\n");
  assert.equal(dirtyChild.warnings?.length, 1);
  for (const evidence of [parentId, parentPath, parentHead.slice(0, 7)]) {
    assert.ok(dirtyChild.warnings?.[0]?.includes(evidence));
  }
});

test("a linked worktree HEAD and state ref share one expected-head transaction", async (t) => {
  const raw = repositoryWithMain();
  const path = join(temporaryDirectory(t, "keiyaku-target-ref-"), "parent");
  raw.run(["worktree", "add", "--quiet", "--detach", path]);
  const repository = await repositoryAt(raw.path);
  const admin = raw.run(["-C", path, "rev-parse", "--path-format=absolute", "--git-dir"]).trim();
  const ref = `worktrees/${basename(admin)}/HEAD`;
  const initial = head(raw);
  const tree = head(raw, raw.path, "HEAD^{tree}");
  const next = await writeCommit({ repository, tree, parent: initial, message: "landed" });
  const seeded = await updateRefsAtomically(repository, [{ ref: GIT_REF, newOid: next, expectedOid: null }]);
  assert.equal(seeded.kind, "published");
  for (const matches of [false, true]) {
    const moved = await updateRefsAtomically(repository, [
      { ref: GIT_REF, newOid: initial, expectedOid: next },
      { ref, newOid: next, expectedOid: matches ? initial : next },
    ]);
    assert.equal(moved.kind, matches ? "published" : "non-published");
    const expected = matches ? next : initial;
    assert.equal(await readRef(repository, GIT_REF), matches ? initial : next);
    assert.equal(await readRef(repository, ref), expected);
    assert.equal(head(raw, path), expected);
  }
  await assert.rejects(readRef(repository, "worktrees/parent/../HEAD"), /invalid Git ref/u);
});
