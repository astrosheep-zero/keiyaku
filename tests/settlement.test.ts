import { accepted, commitCandidate, document, present, repositoryWithMain } from "./support/library-verbs.js";
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { describe } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { Keis } from "../src/index.js";
import { classifyVerb } from "../src/library/keiyaku-classify.js";
import { privateStatePublicationSeatPath } from "../src/git/private-state-seat.js";
import { acquireSqliteTransactionLock } from "../src/coordination/sqlite-transaction-lock.js";
import type { ContractState } from "../src/core/facts/types.js";
import { GitPlumbingError, type GitRepository } from "../src/git/process.js";
import { GIT_REF } from "../src/git/repository.js";
import { withGitDecodeChannel, withGitReadObservation } from "../src/git/read-observation.js";
import { readDebtHoldersAt } from "../src/settlement/holder.js";
import { settle, type SettlementReport } from "../src/settlement/settle.js";

import { Debts, type DebtMutationResult } from "../src/debt/index.js";
import { renderVerb } from "../src/cli/render/verbs.js";
import { cliJson } from "./support/cli-fixtures.js";
import { World } from "../src/world.js";
import { cachedRepoAt, cachedRepositoryAt, waitForFile, withGitShim } from "./support/git.js";
import { debtAuthorityPath, type DebtId } from "../src/debt/identity.js";
import { deferred } from "./support/process.js";

async function settlementWorld() {
  const world = repositoryWithMain();
  writeFileSync(join(world.path, ".git", "info", "exclude"), ".keiyaku/locks/\n");
  const contracts = Keis.of(await cachedRepoAt(world.path));
  const debts = Debts.of(await World.at(world.path));
  return { world, contracts, debts, git: await cachedRepositoryAt(world.path) };
}

type SettlementWorld = Awaited<ReturnType<typeof settlementWorld>>;

function bindDebt(contracts: Keis, debt: DebtId, title: string) {
  return contracts.bind({ debt, terms: document().replace("# Library verbs", `# ${title}`), gates: [] }).then(accepted);
}

function holders({ git }: SettlementWorld) {
  return withGitDecodeChannel(git, (channel) =>
    withGitReadObservation(git, channel, (read) => readDebtHoldersAt(read.snapshot, read.readBlobs)),
  );
}

async function bindOwedDebt({ world, contracts, debts }: SettlementWorld, title: string) {
  const { id: debtId } = accepted(await debts.add({ title }));
  const debt = debts.debt(debtId);
  accepted(await debt.update({ state: "drop" }));
  const { kei } = await bindDebt(contracts, debtId, title);
  writeFileSync(join(world.path, `${debtId.slice("debt/".length)}.txt`), "candidate\n");
  const delivered = accepted(await kei.deliver({ includeDirty: true }));
  assert.ok(delivered.errors?.some((diagnostic) => diagnostic.includes("settlement-failed")));
  return { debtId, debt, state: present(await kei.state()) };
}

async function owedSettlement(title: string) {
  const fixture = await settlementWorld();
  const owed = await bindOwedDebt(fixture, title);
  accepted(await owed.debt.update({ state: "open" }));
  return { ...fixture, ...owed };
}

function assertHolder(fixture: SettlementWorld, debtId: string, disposition: "held" | "released") {
  return holders(fixture).then((entries) => assert.equal(entries.find((holder) => holder.debtId === debtId)?.disposition, disposition));
}

function settleAt(repository: GitRepository, state: ContractState) {
  return withGitDecodeChannel(repository, (channel) => settle({ repository, channel, state }));
}

test("bind and abandon retain accepted facts and the shared holder fence retirement warning", async (t) => {
  const fixture = await settlementWorld();
  const title = "Fence retirement";
  const { id: debtId } = accepted(await fixture.debts.add({ title }));
  const exec = DatabaseSync.prototype.exec;
  let failed = 0;
  t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
    exec.call(this, sql);
    if (sql === "ROLLBACK" && this.location()?.includes("/locks/settlement/")) {
      failed++;
      throw new Error("injected holder fence retirement failure");
    }
  });
  const bound = await bindDebt(fixture.contracts, debtId, title);
  assert.equal(failed, 1);
  assert.match(bound.warnings?.[0] ?? "", /holder fence.*injected holder fence retirement failure/u);
  assert.equal(bound.errors, undefined);
  assert.equal(present(await bound.kei.state()).terminal, null);
  await assertHolder(fixture, debtId, "held");
  const abandoned = accepted(await bound.kei.abandon());
  assert.equal(failed, 2);
  assert.match(abandoned.warnings?.[0] ?? "", /holder fence.*injected holder fence retirement failure/u);
  assert.equal(abandoned.errors, undefined);
  assert.equal(present(await bound.kei.state()).terminal?.kind, "abandoned");
  await assertHolder(fixture, debtId, "released");
});

test("review from a retiring worktree observes only open Debts made ready by placement", async () => {
  const { world, contracts, debts } = await settlementWorld();
  const bind = async (title: string) => accepted(await contracts.bind({
    terms: document().replace("# Library verbs", `# ${title}`), gates: ["reviewed"],
  }));
  const { contractId, worktreePath } = await bind("Unlock work");
  const other = await bind("Still active");
  const add = async (title: string, priority: number, ...needs: string[]) => {
    const result = await cliJson<DebtMutationResult>(
      ["debt", "add", title, "--priority", String(priority), "--needs", needs.join(",")], { cwd: world.path },
    );
    assert.equal(result.exit, 0, result.stderr);
    return { id: accepted(result.value).id, priority, title };
  };
  const last = await add("A later priority", 2, contractId);
  const second = await add("Z second", 1, contractId);
  const first = await add("B first", 1, contractId);
  await add("Still blocked", 0, contractId, other.contractId);
  accepted(await debts.add({ title: "Already ready" }));

  const cwd = worktreePath!;
  commitCandidate(world, cwd);
  const kei = Keis.of(await cachedRepoAt(cwd)).kei(contractId);
  assert.equal(accepted(await kei.deliver()).continuation, undefined);
  const input = { verdict: "satisfied", summary: "Reviewed candidate" } as const;
  const reviewed = accepted(await kei.review(input));
  assert.equal(reviewed.placement?.placed, true);
  assert.equal(existsSync(cwd), false);
  assert.deepEqual(reviewed.continuation, { unlockedDebts: [first, second, last] });
  const text = renderVerb("review", input, { kind: "returned", value: reviewed }, { columns: 120, color: false });
  assert.ok(text.includes(`  Unblocked\n    \u25cb ${first.id} \u00b7 P1 \u2014 B first`));
});

test("verification placement observes a dependent Debt after settling the held Debt", async () => {
  const { world, contracts, debts } = await settlementWorld();
  const { id: debt } = accepted(await debts.add({ title: "Held work" }));
  const title = "Debt-only follow-up";
  const { id } = accepted(await debts.add({ title, needs: [debt], priority: 0 }));
  const { kei, worktreePath } = accepted(await contracts.bind({ debt, terms: document("echo passed"), gates: ["verified"] }));
  commitCandidate(world, worktreePath!);
  const delivered = accepted(await kei.deliver());
  assert.equal(delivered.placement?.placed, false);
  const verified = accepted(await kei.verify());
  assert.equal(verified.placement?.placed, true);
  assert.deepEqual(verified.continuation, { unlockedDebts: [{ id, priority: 0, title }] });
  const held = await debts.debt(debt).read();
  assert.equal(held.kind === "present" ? held.state : held.kind, "done");
});

test("unreadable Debt authority warns without changing accepted delivery placement", async () => {
  const { world, contracts, debts } = await settlementWorld();
  const { id } = accepted(await debts.add({ title: "Corrupt authority" }));
  writeFileSync(debtAuthorityPath(join(world.path, ".keiyaku", "debts"), id), "Not a valid Debt document\n");
  const { kei, worktreePath } = accepted(await contracts.bind({ terms: document(), gates: [] }));
  commitCandidate(world, worktreePath!);
  const delivered = accepted(await kei.deliver());
  assert.equal(classifyVerb("deliver", { kind: "returned", value: delivered }), "accepted");
  assert.equal(delivered.placement?.placed, true);
  assert.equal(present(await kei.state()).terminal?.kind, "claimed");
  assert.equal(delivered.continuation, undefined);
  assert.match(delivered.warnings?.join("\n") ?? "", /Debt unlock observation unavailable:/u);
});

// Three independent worlds: each case owns its repository snapshot, Git shim, temporary
// home, SQLite seat and signal. Only the witness pays the real 15s production seat timeout,
// so let the two short cases overlap it instead of serializing three separate worlds.
describe("settlement isolated worlds", { concurrency: 2 }, () => {
  test("a publication-seat timeout leaves addressed replay lag and world reconciliation continues", async () => {
    const fixture = await owedSettlement("First contention");
    const { contracts, debtId, state, git } = fixture;
    const later = await bindOwedDebt(fixture, "Later settlement");
    assert.ok(state.id < later.state.id);
    const seat = await acquireSqliteTransactionLock({ path: privateStatePublicationSeatPath(git), mode: "immediate" });
    try {
      const report = await contracts.reconcile({});
      assert.ok(report.kind === "world");
      const first = report.contracts?.find((row) => row.contractId === state.id);
      assert.deepEqual(first?.effects, [{ kind: "debt-settled", debtId }]);
      assert.equal(first?.retryable, true);
      assert.ok(first);
      assert.equal(classifyVerb("reconcile", { kind: "returned", value: { ...first, kind: "contract" } }), "retryable");
      const contention = first.errors?.[0];
      assert.ok(contention?.includes(debtId));
      assert.match(contention ?? "", /settlement-failed: debt-holder: .*Debt holder release requires retry: SQLite lock timed out/u);
      const laterReport = report.contracts?.find((row) => row.contractId === later.state.id);
      assert.equal(laterReport?.retryable, undefined);
      assert.equal(classifyVerb("reconcile", { kind: "returned", value: report }), "failed");
      const next = laterReport?.errors?.[0];
      assert.ok(next?.includes(later.debtId));
      assert.match(next ?? "", /settlement-failed: debt: .*Debt settlement refused: .*\(drop\)$/u);
      await assertHolder(fixture, debtId, "held");
    } finally {
      seat.close();
    }
    assert.deepEqual(await contracts.reconcile({ contract: state.id }), { kind: "contract", contractId: state.id });
    await assertHolder(fixture, debtId, "released");
  });

  test("Settlement rereads the holder under the fence before touching Debt authority", async () => {
    const fixture = await owedSettlement("Superseded holder");
    const { world, contracts, debtId, state } = fixture;
    const captured = join(world.path, ".git", "hint-captured");
    const resume = join(world.path, ".git", "hint-resume");
    const pending = withGitShim(
      [
        `if [ "$1 $2 $3 $4" = "rev-parse --verify --quiet ${GIT_REF}" ] && [ ! -f "$CAPTURED" ]; then`,
        '  old=$("$KEIYAKU_REAL_GIT" "$@") || exit $?',
        '  touch "$CAPTURED"',
        '  while [ ! -f "$RESUME" ]; do sleep 0.02; done',
        '  printf "%s\\n" "$old"',
        "  exit 0",
        "fi",
        'exec "$KEIYAKU_REAL_GIT" "$@"',
      ].join("\n"),
      { CAPTURED: captured, RESUME: resume },
      async (gitPath) => settleAt(await cachedRepositoryAt(world.path, gitPath), state),
    );
    let successor: string;
    try {
      await waitForFile(captured, 10_000);
      successor = (await bindDebt(contracts, debtId, "New holder")).contractId;
      // Debt access would now raise corruption rather than returning an inert report.
      writeFileSync(join(world.path, ".keiyaku", "debts", `${debtId.slice("debt/".length)}.md`), "corrupt debt authority\n");
    } finally {
      writeFileSync(resume, "");
    }
    assert.deepEqual(await pending, { actions: [], lags: [] });
    assert.deepEqual(await holders(fixture), [{ version: 1, debtId, contractId: successor, disposition: "held" }]);
  });

  test("Settlement proves an unknown release after private state advances even when the caller cancels", async () => {
    const fixture = await owedSettlement("Unknown holder release");
    const { world, contracts, debtId, debt, state, git } = fixture;
    const readState = async () => {
      const detail = await debt.read();
      assert.equal(detail.kind, "present");
      return detail.state;
    };
    const held = await acquireSqliteTransactionLock({ path: privateStatePublicationSeatPath(git), mode: "immediate" });
    const arrival = deferred();
    const advanced = join(world.path, ".git", "externally-advanced");
    const cancellation = new AbortController();
    const pending = withGitShim(
      [
        'if [ "$1" = "update-ref" ]; then',
        '  "$KEIYAKU_REAL_GIT" "$@" || exit $?',
        '  current=$("$KEIYAKU_REAL_GIT" rev-parse "$STATE_REF")',
        '  tree=$("$KEIYAKU_REAL_GIT" rev-parse "$current^{tree}")',
        '  next=$("$KEIYAKU_REAL_GIT" commit-tree "$tree" -p "$current" -m external)',
        '  "$KEIYAKU_REAL_GIT" update-ref "$STATE_REF" "$next" "$current" || exit $?',
        '  touch "$ADVANCED"',
        "  exec sleep 20",
        "fi",
        'exec "$KEIYAKU_REAL_GIT" "$@"',
      ].join("\n"),
      { ADVANCED: advanced, STATE_REF: GIT_REF },
      async (gitPath) => {
        const repository = {
          ...(await cachedRepositoryAt(world.path, gitPath)),
          signal: cancellation.signal,
          onPrivateStateSeatContention: () => arrival.resolve(),
        };
        let report: SettlementReport | undefined;
        try {
          await withGitDecodeChannel(repository, async (channel) => {
            report = await settle({ repository, channel, state });
          });
        } catch (error) {
          // Caller-channel retirement is independent of the already resolved Settlement.
          if (report === undefined || !(error instanceof GitPlumbingError) || !cancellation.signal.aborted) throw error;
        }
        assert.ok(report);
        return report;
      },
    );
    try {
      try {
        await Promise.race([arrival.promise, pending]);
        assert.equal(await readState(), "done");
        assert.deepEqual(await holders(fixture), [{ version: 1, debtId, contractId: state.id, disposition: "held" }]);
        const before = world.run(["rev-parse", GIT_REF]).trim();
        const tree = world.run(["rev-parse", `${before}^{tree}`]).trim();
        const after = world.run(["commit-tree", tree, "-p", before, "-m", "before seat"]).trim();
        world.run(["update-ref", GIT_REF, after, before]);
      } finally {
        held.close();
      }
      await waitForFile(advanced, 15_000);
    } finally {
      cancellation.abort();
    }
    const report = await pending;
    assert.deepEqual(report.lags, []);
    await assertHolder(fixture, debtId, "released");
    accepted(await debt.update({ state: "open" }));
    assert.deepEqual(await contracts.reconcile({ contract: state.id }), { kind: "contract", contractId: state.id });
    assert.equal(await readState(), "open");
  });
});
