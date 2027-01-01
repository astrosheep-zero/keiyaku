import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Akumas, Debts, Keis, Keiyaku, Repo, World } from "../src/index.js";
import { appendActivity, beginTurn, breakBody, finishBodyIfIdle } from "../src/akuma/heart/index.js";
import type { AkumaId } from "../src/akuma/identity.js";
import { moveAlias } from "../src/alias/index.js";
import { contractId, type ContractId } from "../src/core/facts/types.js";
import { publishDispatch } from "../src/dispatch/index.js";
import { KeiyakuError } from "../src/errors.js";
import { contractJournalPath } from "../src/git/identity.js";
import { executeGit, withPrivateGitIndex } from "../src/git/process.js";
import { withGitDecodeChannel, withGitReadObservation } from "../src/git/read-observation.js";
import { GIT_FORMAT_PATH, GIT_REF, repositoryAt, updateRefsAtomically, writeBlob, writeStateCommit } from "../src/git/repository.js";
import { parseAkumaAlias } from "../src/identity/selector.js";
import { renderKanshiText } from "../src/cli/render/kanshi.js";
import type { ContractKanshiDetail, KanshiReport } from "../src/kanshi/report.js";
import { Kanshi } from "../src/kanshi/index.js";
import type { WorldRoot } from "../src/world.js";
import { allocatedHeart, bornBody } from "./support/akuma-fixtures.js";
import { cliJson, runCli } from "./support/cli-fixtures.js";
import { withGitShim, type TestGitRepository } from "./support/git.js";
import { accepted, commitCandidate, present, repositoryWithMain } from "./support/library-verbs.js";
import { contractMarkdown } from "./support/markdown.js";
import { isolateUserHome } from "./support/user-home.js";

isolateUserHome();

const at = "2026-08-09T00:00:00.000Z";
const sections = { Intent: "render", Design: "project public values", Region: "src/**" };

function contractReport(report: Awaited<ReturnType<Kanshi["contract"]>>): ContractKanshiDetail {
  assert.equal(report.kind, "contract");
  return report;
}

async function fixture() {
  const repository = repositoryWithMain();
  const world = await World.at(repository.path);
  const repo = await Repo.at(world);
  const keis = Keis.of(repo);
  const bind = async (title: string, options: Partial<Parameters<typeof keis.bind>[0]> = {}) =>
    accepted(await keis.bind({ terms: contractMarkdown(title, sections), gates: [], target: "main", ...options }));
  const dispatch = async (akumaId: AkumaId, contractId: ContractId) => {
    const result = await publishDispatch({ repository: await repositoryAt(world), akumaId, contractId });
    assert.equal(result.kind, "dispatched");
  };
  return { repository, world, repo, view: Kanshi.of({ world, repo }), debts: Debts.of(world), bind, dispatch };
}

async function replacePrivateState(repository: TestGitRepository, replacements: Record<string, string | null>) {
  const git = await repositoryAt(repository.path);
  const snapshot = await withGitDecodeChannel(git, (channel) =>
    withGitReadObservation(git, channel, (observation) => observation.snapshot),
  );
  // Build invalid subtrees with native Git, not by bypassing the production leaf-write guard.
  const tree = await withPrivateGitIndex(async (environment) => {
    const config = ["-c", "core.splitIndex=false", "-c", "core.sparseCheckout=false", "-c", "index.sparse=false"];
    const run = (...args: string[]) => executeGit(git, [...config, ...args], undefined, environment);
    await run("read-tree", snapshot.tree ?? "--empty");
    for (const [path, bytes] of Object.entries(replacements)) {
      const descendants = await run("ls-files", "-z", "--", `:(literal)${path}`);
      await executeGit(git, [...config, "update-index", "--force-remove", "-z", "--stdin"], descendants, environment);
      if (bytes !== null) {
        const oid = await writeBlob(git, bytes);
        await executeGit(git, [...config, "update-index", "-z", "--index-info"], `100644 ${oid}\t${path}\0`, environment);
      }
    }
    return (await run("write-tree")).toString("ascii").trim();
  });
  const commit = await writeStateCommit({ repository: git, tree, parent: snapshot.commit });
  const publication = await updateRefsAtomically(git, [
    { ref: "refs/heads/keiyaku-state", newOid: commit, expectedOid: snapshot.commit },
  ]);
  assert.equal(publication.kind, "published");
}

function commitFile(repository: TestGitRepository, worktree: string, file: string, bytes: string): void {
  writeFileSync(join(worktree, file), bytes);
  repository.run(["-C", worktree, "add", file]);
  repository.run(["-C", worktree, "commit", "--quiet", "-m", file]);
}

test("Kanshi captures immutable coordinates without observation and identifies absent sections", async () => {
  const unobserved = Kanshi.of({ world: "/missing-kanshi-world" as WorldRoot, repo: null });
  assert.ok(Object.isFrozen(unobserved));
  assert.throws(() => Kanshi.of({ world: " " } as never), (error: unknown) =>
    error instanceof KeiyakuError && error.category === "invalid-input");
  const absent = await Kanshi.of({ world: null }).board();
  assert.deepEqual([absent.kind, absent.contracts, absent.debts, absent.akumas],
    ["world", { kind: "absent" }, { kind: "absent" }, { kind: "absent" }]);
});

test("a separate Repo cannot attach its DebtHolder evidence to the selected World", async () => {
  const worldA = await World.at(repositoryWithMain().path);
  const { world: worldB, repo: repoB, repository, debts, bind, view: sameWorld } = await fixture();
  const debt = accepted(await debts.add({ title: "World-local Debt" }));
  const { contractId } = await bind("Holder in World B", { debt: debt.id });
  // Copy canonical authority to create a deterministic collision of independent local IDs.
  const directory = join(worldA, ".keiyaku", "debts");
  const filename = `${debt.id.slice("debt/".length)}.md`;
  mkdirSync(directory, { recursive: true });
  copyFileSync(join(worldB, ".keiyaku", "debts", filename), join(directory, filename));

  const worldOnly = (await Kanshi.of({ world: worldA }).board()).debts;
  assert.ok(!("kind" in worldOnly));
  assert.deepEqual(worldOnly.rows?.map(({ id }) => id), [debt.id]);
  const mixed = Kanshi.of({ world: worldA, repo: repoB });
  const board = await mixed.board();
  assert.ok(!("kind" in board.contracts));
  assert.equal(board.contracts.rows?.find(({ id }) => id === contractId)?.debt, debt.id);
  assert.deepEqual(board.debts, worldOnly);

  await replacePrivateState(repository, { "settlement/task-holders": "invalid holder tree\n" });
  const damaged = (await sameWorld.board()).debts;
  assert.match(damaged.warnings?.join(" ") ?? "", /holder association unavailable/u);
  assert.deepEqual((await mixed.board()).debts, worldOnly);
});

test("Kanshi projects Contract prerequisites from this World and distinguishes missing from unreadable", async () => {
  const { bind, world, view, repository } = await fixture();
  const prerequisite = await bind("Contract prerequisite");
  const facet = Keiyaku.for({ cwd: world, environment: {} });
  const { id } = accepted(await facet.debtAdd({ title: "Follow-up", needs: [prerequisite.contractId] }));
  const disposition = async (selected = view) => {
    const { debts } = await selected.board();
    assert.ok(!("kind" in debts));
    return debts.rows?.find((row) => row.id === id)?.disposition;
  };
  assert.equal(await disposition(), "blocked");
  commitCandidate(repository, prerequisite.worktreePath!);
  assert.equal(accepted(await prerequisite.kei.deliver()).placement?.placed, true);
  assert.equal(await disposition(), "ready");
  assert.equal(await disposition(Kanshi.of({ world, repo: await Repo.at(repositoryWithMain().path) })), "blocked");

  const journal = contractJournalPath(prerequisite.contractId, "terminal");
  await replacePrivateState(repository, { [journal]: "unreadable journal\n" });
  assert.equal(await disposition(), "blocked");
  const unknown = await facet.show({ selector: id });
  assert.ok(unknown.kind === "present" && "id" in unknown);
  assert.deepEqual(unknown.needs, [{ id: prerequisite.contractId, state: "unknown" }]);
  assert.deepEqual(await facet.debtDoctor(), { kind: "present" });
  await replacePrivateState(repository, { [journal]: null });
  assert.equal(await disposition(), "blocked");
  assert.deepEqual(await facet.debtDoctor(), {
    kind: "present",
    issues: [{ kind: "missing-target", debtId: id, target: prerequisite.contractId }],
  });
});

test("Kanshi does not observe a Contract need below the visible Debt rows", async () => {
  const { bind, debts, repository, world } = await fixture();
  const prerequisite = await bind("Offscreen prerequisite");
  for (let index = 0; index < 10; index++) {
    accepted(await debts.add({ title: `Visible Debt ${index + 1}`, priority: 1 }));
  }
  const facet = Keiyaku.for({ cwd: world, environment: {} });
  const hidden = accepted(await facet.debtAdd({ title: "Hidden Debt", priority: 3, needs: [prerequisite.contractId] }));
  const trace = join(repository.path, ".git", "state-read-trace");
  await withGitShim([
    `if [ "$1 $2 $3 $4" = "rev-parse --verify --quiet ${GIT_REF}" ]; then`,
    '  printf "state read\\n" >> "$TRACE"',
    "fi",
    'exec "$KEIYAKU_REAL_GIT" "$@"',
  ].join("\n"), { TRACE: trace }, async (gitPath) => {
    const repo = await Repo.at(world, { gitPath });
    const { debts } = await Kanshi.of({ world, repo }).board();
    assert.ok(!("kind" in debts));
    assert.equal(debts.total, 11);
    assert.equal(debts.more, true);
    assert.equal(debts.rows?.length, 10);
    assert.ok(debts.rows?.every(({ id }) => id !== hidden.id));
    assert.equal(readFileSync(trace, "utf8"), "state read\n");
  });
});

test("the ranked World retains readable peers through independent association and owner failures", async (t) => {
  const { world, repository, repo, debts, bind, dispatch } = await fixture();
  const scope: { world: WorldRoot | null; repo: Repo | null } = { world, repo };
  const view = Kanshi.of(scope);
  scope.world = scope.repo = null;
  assert.deepEqual(await view.region(), { kind: "region-declarations" });
  assert.deepEqual(await view.region({ kind: "path", patterns: ["src/**"] }), { kind: "region-overlaps" });
  assert.equal((await view.counts()).contracts, 0);
  const held = accepted(await debts.add({ title: "Dispatch holder" }));
  const bound = await bind("Assigned", { debt: held.id });
  const settled = await bornBody(world, "cafe0014", "2026-08-07T00:00:00.000Z");
  try {
    await finishBodyIfIdle(settled.allocated.paths, {
      sequence: settled.body.sequence, at: "2026-08-10T00:00:00.000Z",
    });
  } finally {
    settled.holder.release();
  }
  const older = "2026-08-08T00:00:00.000Z";
  const faulted = await bornBody(world, "cafe0010", older);
  try {
    await breakBody(faulted.allocated.paths, { sequence: faulted.body.sequence, end: "put-down", at: older });
  } finally {
    faulted.holder.release();
  }
  const child = await bornBody(world, "cafe0011", at);
  t.after(() => child.holder.release());
  const peer = await bornBody(world, "cafe0012", at);
  t.after(() => peer.holder.release());
  const id = child.allocated.id;
  const peerId = peer.allocated.id;
  const settledId = settled.allocated.id;
  const faultedId = faulted.allocated.id;
  const turn = await beginTurn(child.allocated.paths, { bodySequence: child.body.sequence, startedAt: at });
  await appendActivity(child.allocated.paths, {
    turnSequence: turn.sequence, at,
    event: { type: "tool", phase: "started", id: "test", name: "bash", call: { kind: "run", command: "npm test" } },
  });
  for (const akumaId of [id, settledId, faultedId]) await dispatch(akumaId, bound.contractId);
  const missing = contractId("kei/not-observed");
  await dispatch(peerId, missing);
  await moveAlias({ world, alias: parseAkumaAlias("@watch"), akumaId: id });
  await moveAlias({ world, alias: parseAkumaAlias("@finished"), akumaId: settledId });

  let snapshots = 0;
  const exec = DatabaseSync.prototype.exec;
  const probe = t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
    if (sql === "BEGIN DEFERRED" && this.location() === child.allocated.paths.heart) snapshots++;
    return exec.call(this, sql);
  });
  const board = await view.board();
  probe.mock.restore();
  assert.equal(snapshots, 1, "running roster facts and work share one Heart transaction");
  assert.equal((await view.counts()).contracts, 1);
  assert.ok(!("kind" in board.contracts) && !("kind" in board.akumas) && !("kind" in board.debts));
  const active = board.akumas.rows?.find((row) => row.id === id);
  assert.ok(active?.work?.kind === "open");
  assert.equal(active.work.summary?.text, "run $ npm test");
  assert.equal((await Akumas.of(world).status({ akuma: id })).activityId, active.work.summary?.id);
  assert.equal(board.akumas.rows?.find((row) => row.id === peerId)?.contract, missing);
  assert.deepEqual(board.akumas.rows?.map(({ id, life }) => [id, life]), [
    [id, "running"], [peerId, "running"], [settledId, "asleep"], [faultedId, "stranded"],
  ]);
  assert.equal(board.akumas.rows?.[0]?.contract, bound.contractId);
  assert.equal(board.contracts.rows?.[0]?.debt, held.id);
  assert.deepEqual(board.debts.rows?.[0]?.contract, { kind: "associated", contractId: bound.contractId });
  const exact = contractReport(await view.contract(bound.contractId));
  assert.deepEqual(exact.akumas, [
    { id: faultedId, life: "stranded" },
    { id, aliases: ["@watch"], life: "running" },
    { id: settledId, aliases: ["@finished"], life: "asleep" },
  ]);
  const cli = await cliJson<ContractKanshiDetail>(["status", bound.contractId], { cwd: repository.path });
  assert.equal(cli.exit, 0);
  assert.deepEqual(cli.value.akumas, exact.akumas);
  const text = await runCli(["status", bound.contractId], { cwd: repository.path });
  assert.deepEqual(text.stdout.split("\n").filter((line) => line.startsWith("  akuma  ")), [
    `  akuma  ! ${faultedId} \u00b7 stranded`,
    `  akuma  \u25cf ${id} (@watch) \u00b7 running`,
    "  akuma  1 settled (@finished)",
  ]);

  const limited = await view.board({ akumaLimit: 3 });
  assert.ok(!("kind" in limited.akumas) && !("kind" in limited.contracts));
  assert.deepEqual(limited.akumas.rows?.map((row) => row.id), [id, peerId, settledId]);
  assert.equal(limited.akumas.total, 4);
  assert.equal(limited.akumas.more, true);
  assert.deepEqual(limited.contracts.rows?.[0]?.akumas, [
    { id: faultedId, life: "stranded" }, { id, aliases: ["@watch"], life: "running" },
  ]);

  const unreadable = await allocatedHeart(world, "worker", "cafe0015");
  writeFileSync(unreadable.paths.heart, "not a Heart database");
  const paged = await view.board({ akumaLimit: 1 });
  assert.ok(!("kind" in paged.akumas) && !("kind" in paged.contracts));
  assert.deepEqual(paged.akumas.rows?.map((row) => row.id), [id]);
  assert.equal(paged.akumas.skipped, 1);
  assert.deepEqual(paged.contracts.rows?.[0]?.akumas, limited.contracts.rows?.[0]?.akumas);
  assert.match(renderKanshiText(paged), /^  \u25cf  Assigned$/mu);
  assert.match(renderKanshiText(paged), /@watch/u);

  await t.test("Contract, Git, Debt, holder and Alias failures", () =>
    checkOwnerFailures(repository, world, repo, view, bound.contractId, held.id, id));
  await t.test("partial and unavailable Dispatch coverage", async () => {
    const broken = `dispatch/${createHash("sha256").update(peerId).digest("hex")}.json`;
    await replacePrivateState(repository, { [broken]: "invalid Dispatch\n" });
    const partial = await view.board();
    assert.ok(!("kind" in partial.contracts) && !("kind" in partial.akumas));
    assert.equal(partial.contracts.dispatchPartial, 1);
    assert.equal(partial.akumas.rows?.find((row) => row.id === id)?.contract, bound.contractId);
    assert.equal(partial.akumas.rows?.find((row) => row.id === peerId)?.contract, undefined);
    assert.equal(partial.akumas.warnings?.length, 1);
    assert.ok(partial.akumas.warnings?.[0]?.includes(broken));

    await replacePrivateState(repository, { dispatch: "not a Dispatch tree\n" });
    const failed = await view.board();
    assert.ok(!("kind" in failed.contracts) && !("kind" in failed.akumas));
    assert.equal(failed.contracts.dispatchUnavailable, true);
    assert.equal(failed.contracts.rows?.[0]?.debt, held.id);
    assert.equal(failed.contracts.rows?.[0]?.akumas, undefined);
    assert.deepEqual(failed.akumas.rows?.find((row) => row.id === id)?.aliases, ["@watch"]);
    assert.match(failed.akumas.warnings?.[0] ?? "", /akuma association unavailable.*Dispatch/iu);
  });
});

async function checkOwnerFailures(
  repository: TestGitRepository, world: WorldRoot, repo: Repo, view: Kanshi,
  boundId: ContractId, debtId: string, akumaId: AkumaId,
) {
  const alias = join(world, ".keiyaku", "akuma", "alias.json");
  const originalAlias = readFileSync(alias);
  const originalState = repository.run(["rev-parse", "refs/heads/keiyaku-state"]).trim();
  const badDebt = join(world, ".keiyaku", "debts", "bad.md");

  const journal = contractJournalPath(boundId, "active");
  const oid = repository.run(["rev-parse", `refs/heads/keiyaku-state:${journal}`]).trim();
  const faults = {
    journal: `
      if [ "$1 $2" = "cat-file --batch" ]; then
        input=$(mktemp)
        trap 'rm -f "$input"' EXIT
        cat > "$input"
        if grep -qx "$JOURNAL" "$input"; then echo board-read-failed >&2; exit 1; fi
        "$KEIYAKU_REAL_GIT" "$@" < "$input"
        exit $?
      fi`,
    channel: 'if [ "$1 $2" = "rev-parse --verify" ]; then echo channel-failed >&2; exit 2; fi',
  };
  for (const [fault, script] of Object.entries(faults)) {
    await withGitShim(`${script}\nexec "$KEIYAKU_REAL_GIT" "$@"`, { JOURNAL: oid }, async (gitPath) => {
      const report = await Kanshi.of({ world, repo: await Repo.at(repository.path, { gitPath }) }).board();
      assert.ok("kind" in report.contracts && report.contracts.kind === "failed");
      assert.ok(!("kind" in report.akumas) && !("kind" in report.debts));
      const akuma = report.akumas.rows?.find(({ id }) => id === akumaId);
      const debt = report.debts.rows?.find(({ id }) => id === debtId);
      assert.ok(akuma && debt);
      if (fault === "journal") {
        assert.match(report.contracts.diagnostic, /board-read-failed/u);
        assert.equal(akuma.contract, boundId);
        assert.deepEqual(debt.contract, { kind: "associated", contractId: boundId });
      } else {
        assert.match(report.akumas.warnings?.join(" ") ?? "", /akuma association unavailable.*channel-failed/iu);
        assert.match(report.debts.warnings?.join(" ") ?? "", /holder.*channel-failed/iu);
      }
    });
  }

  try {
    writeFileSync(badDebt, "not a debt document\n");
    const debtFailure = await view.board();
    assert.ok("kind" in debtFailure.debts && debtFailure.debts.kind === "failed");
    assert.ok(!("kind" in debtFailure.contracts) && !("kind" in debtFailure.akumas));
    assert.equal(contractReport(await view.contract(boundId)).debt, debtId);
    assert.equal(debtFailure.akumas.rows?.find(({ id }) => id === akumaId)?.contract, boundId);
    rmSync(badDebt);

    await replacePrivateState(repository, { "settlement/task-holders": "invalid holder tree\n" });
    writeFileSync(alias, "invalid Alias\n");
    const selected = contractReport(await view.contract(boundId));
    assert.equal(selected.debt, undefined);
    assert.ok(selected.akumas?.some((link) => link.id === akumaId && link.life === "running" && link.aliases === undefined));
    const repoOnly = contractReport(await Kanshi.of({ repo }).contract(boundId));
    assert.deepEqual(repoOnly.akumas?.find(({ id }) => id === akumaId), { id: akumaId });
    assert.match(selected.warnings?.join("\n") ?? "", /holder association unavailable.*DebtHolder/iu);
    assert.match(selected.warnings?.join("\n") ?? "", /aliases unavailable.*invalid Alias/u);

    await replacePrivateState(repository, { [GIT_FORMAT_PATH]: "not the current format\n" });
    const gitFailure = await view.board();
    assert.ok("kind" in gitFailure.contracts && gitFailure.contracts.kind === "failed");
    assert.match(gitFailure.contracts.diagnostic, /Git format is not current/u);
    assert.ok(!("kind" in gitFailure.akumas) && !("kind" in gitFailure.debts));
    assert.equal(gitFailure.debts.rows?.[0]?.id, debtId);
    assert.match(gitFailure.akumas.rows?.find(({ id }) => id === akumaId)?.warnings?.join(" ") ?? "", /contract association unavailable/u);
    assert.equal((await view.contract(boundId)).kind, "contract-failed");
  } finally {
    repository.run(["update-ref", "refs/heads/keiyaku-state", originalState]);
    writeFileSync(alias, originalAlias);
    rmSync(badDebt, { force: true });
  }
}

test("failed Heart reads leave addressed Dispatch links and born and birthless peers observable", async (t) => {
  const { world, bind, dispatch, view } = await fixture();
  const { contractId: boundId } = await bind("Unobserved Akumas");
  const unborn = await allocatedHeart(world, "worker", "dead0001");
  const unreadable = await allocatedHeart(world, "worker", "dead0002");
  writeFileSync(unreadable.paths.heart, "not a Heart database");
  for (const { id } of [unborn, unreadable]) await dispatch(id, boundId);
  assert.deepEqual(contractReport(await view.contract(boundId)).akumas, [
    { id: unborn.id }, { id: unreadable.id },
  ]);

  const worker = await bornBody(world, "a0000001", at);
  t.after(() => worker.holder.release());
  const turn = await beginTurn(worker.allocated.paths, { bodySequence: worker.body.sequence, startedAt: at });
  await appendActivity(worker.allocated.paths, {
    turnSequence: turn.sequence, at, event: { type: "assistant", text: "work" },
  });
  using heart = new DatabaseSync(worker.allocated.paths.heart);
  heart.exec("UPDATE activity SET event_json = '{}'");
  const board = await view.board();
  assert.ok(!("kind" in board.akumas));
  const rows = board.akumas.rows;
  const failed = rows?.find((row) => row.id === worker.allocated.id);
  assert.ok(failed?.work?.kind === "unavailable");
  assert.match(failed.work.diagnostic, /invalid_union/u);
  const peer = rows?.find((row) => row.id === unborn.id);
  assert.equal(peer?.life, "unborn");
  assert.equal(peer?.work, undefined);
});

test("World keeps old deliveries, per-check evidence and distinct direct prerequisites", async () => {
  const { bind, view, repository } = await fixture();
  const old = await bind("Old waiting delivery", { gates: ["reviewed"] });
  commitCandidate(repository, old.worktreePath!);
  accepted(await old.kei.deliver());
  const abandoned = await bind("Abandoned predecessor");
  const missing = await bind("Missing predecessor");
  const unreadable = await bind("Unreadable predecessor");
  const title = "Fan-in delivery";
  const checks = ["true", "exit 1", "echo third"].map((body) => `\`\`\`bash timeout=10s\n${body}\n\`\`\``).join("\n\n");
  const fan = await bind(title, {
    terms: contractMarkdown(title, { ...sections, Verification: checks }),
    gates: ["reviewed", "verified"],
    after: [old, abandoned, missing, unreadable].map(({ contractId }) => contractId),
  });
  accepted(await abandoned.kei.abandon());
  commitCandidate(repository, fan.worktreePath!);
  accepted(await fan.kei.deliver());
  assert.equal(accepted(await fan.kei.verify({ index: 3 })).checks[0]?.status, "satisfied");
  commitFile(repository, fan.worktreePath!, "candidate.txt", "replacement\n");
  accepted(await fan.kei.deliver());
  assert.equal(accepted(await fan.kei.verify({ index: 2 })).checks[0]?.status, "unsatisfied");
  for (let index = 0; index < 10; index++) await bind(`New unassigned work ${index + 1}`);
  await replacePrivateState(repository, {
    [contractJournalPath(missing.contractId, "active")]: null,
    [contractJournalPath(unreadable.contractId, "active")]: "not a journal\n",
  });

  const { contracts } = await view.board();
  assert.ok(!("kind" in contracts));
  assert.equal(contracts.skipped, 1);
  assert.equal(contracts.rows?.at(-1)?.id, old.contractId);
  assert.deepEqual(contracts.counts, {
    delivered: 2, undelivered: 10, awaitingReview: 2, awaitingVerification: 1,
    negativeEvidence: 1, blockedOnPrerequisites: 1,
  });
  const row = contracts.rows?.find(({ id }) => id === fan.contractId);
  assert.deepEqual(row?.prerequisites, [
    { contractId: old.contractId, state: "active" },
    { contractId: abandoned.contractId, state: "abandoned" },
    { contractId: missing.contractId, state: "missing" },
    { contractId: unreadable.contractId, state: "unknown" },
  ]);
  const verified = row?.gates?.find(({ gate }) => gate === "verified");
  assert.deepEqual(verified?.unmet?.map(({ index, state }) => [index, state]), [
    [1, "missing"], [2, "unsatisfied"], [3, "stale"],
  ]);
  const json = await cliJson<KanshiReport>(["kanshi"], { cwd: repository.path });
  assert.equal(json.exit, 0);
  assert.deepEqual(json.value.contracts, contracts);
});

test("delivery age follows the current recorded delivery, not reuse or new evidence", async () => {
  const { repository, bind, view } = await fixture();
  const blocker = await bind("Blocking prerequisite");
  const subject = await bind("Delivered candidate age", {
    gates: ["reviewed"], after: [blocker.contractId],
  });
  const worktree = subject.worktreePath!;
  const observe = async () => {
    const { contracts } = await view.board();
    assert.ok(!("kind" in contracts));
    const blockerRow = contracts.rows?.find((row) => row.id === blocker.contractId);
    assert.ok(blockerRow && !("deliveredAt" in blockerRow));
    return contracts.rows?.find((row) => row.id === subject.contractId);
  };
  commitCandidate(repository, worktree);
  accepted(await subject.kei.deliver());
  const first = present(present(await subject.kei.state()).delivery);
  assert.equal((await observe())?.deliveredAt, first.at);
  assert.equal(accepted(await subject.kei.deliver()).admission, "reused");
  assert.equal((await observe())?.deliveredAt, first.at);

  commitFile(repository, repository.path, "target-only.txt", "advanced\n");
  const detail = contractReport(await view.contract(subject.contractId));
  assert.equal(detail.expectedTargetHead, first.data.integration.predecessor);
  assert.equal(detail.targetHead, repository.run(["rev-parse", "refs/heads/main"]).trim());
  assert.equal(detail.targetBehind, 1);
  accepted(await subject.kei.review({ verdict: "satisfied", summary: "Retains prior delivery" }));
  assert.equal((await observe())?.deliveredAt, first.at);

  commitFile(repository, worktree, "candidate.txt", "replacement\n");
  assert.notEqual(accepted(await subject.kei.deliver()).admission, "reused");
  const replacement = present(present(await subject.kei.state()).delivery);
  assert.notEqual(replacement.entry, first.entry);
  assert.notEqual(replacement.at, first.at);
  assert.equal((await observe())?.deliveredAt, replacement.at);
});

test("addressed status reads current direct dependencies in both directions, unlike the board", async () => {
  const { bind, view, repository } = await fixture();
  const first = await bind("Active prerequisite");
  const second = await bind("Abandoned prerequisite");
  const selected = await bind("Selected", { after: [first.contractId, second.contractId], gates: ["reviewed"] });
  const id = selected.contractId;
  accepted(await second.kei.abandon());
  const incoming = await bind("New dependent");
  accepted(await incoming.kei.amend({ reason: "Link the incoming prerequisite.", after: [id] }));
  const outgoing = await bind("Former dependent", { after: [id] });
  accepted(await outgoing.kei.amend({ reason: "Clear the outgoing prerequisite.", after: [] }));
  const indirect = await bind("Indirect dependent", { after: [incoming.contractId] });
  await bind("Stacking target only", { target: id });

  const report = contractReport(await view.contract(id));
  const native = await selected.kei.observe();
  assert.ok(native.kind === "contract" && native.gates?.length);
  assert.deepEqual(report.gates, native.gates);
  assert.deepEqual(contractReport(await view.contract(outgoing.contractId)), {
    ...await outgoing.kei.observe(), requiredBy: [],
  });
  assert.deepEqual(report.blockedBy, [
    { contractId: first.contractId, state: "active" },
    { contractId: second.contractId, state: "abandoned" },
  ]);
  assert.deepEqual(report.requiredBy, [incoming.contractId]);
  const cli = await runCli(["status", id], { cwd: repository.path });
  assert.equal(cli.exit, 0, cli.stderr);
  const panel = [
    `  Requires      ${first.contractId}`,
    `                ${second.contractId} \u00b7 abandoned`,
    `  Required by   ${incoming.contractId}`,
  ].join("\n");
  assert.ok(cli.stdout.includes(panel), cli.stdout);
  const { contracts } = await view.board();
  assert.ok(!("kind" in contracts) && contracts.rows?.every((row) => !("requiredBy" in row)));

  await replacePrivateState(repository, { [contractJournalPath(outgoing.contractId)]: "not a journal\n" });
  const partial = contractReport(await view.contract(id));
  assert.deepEqual(partial.requiredBy, report.requiredBy);
  assert.match(partial.warnings?.join(" ") ?? "", /required by.*partial/iu);
  const unproved = contractReport(await view.contract(indirect.contractId));
  assert.equal(unproved.requiredBy, undefined);
  assert.match(unproved.warnings?.join(" ") ?? "", /required by.*partial/iu);
});

test("addressed status batches reverse evidence without reading dependent worktrees or targets", async () => {
  const { repository, bind } = await fixture();
  repository.run(["branch", "other-target"]);
  const selected = await bind("Selected");
  const dependent = (index: number) => bind(`Dependent ${index}`, {
    target: "other-target", after: [selected.contractId],
  });
  const first = await dependent(1);
  const trace = join(repository.path, ".git", "status-commands");
  await withGitShim(
    'printf "%s\\n" "$*" >> "$TRACE"\nexec "$KEIYAKU_REAL_GIT" "$@"',
    { TRACE: trace },
    async (gitPath) => {
      const view = Kanshi.of({ repo: await Repo.at(repository.path, { gitPath }) });
      const read = async () => {
        writeFileSync(trace, "");
        const report = contractReport(await view.contract(selected.contractId));
        const commands = readFileSync(trace, "utf8").trim().split("\n");
        const physical = commands.filter((command) => command.startsWith("-C "));
        assert.ok(physical.length);
        assert.ok(physical.every((command) => command.startsWith(`-C ${selected.worktreePath} `)), physical.join("\n"));
        assert.ok(commands.every((command) => !command.includes("refs/heads/other-target")));
        return { ids: report.requiredBy, batches: commands.filter((command) => command === "cat-file --batch").length };
      };
      const one = await read();
      assert.deepEqual(one.ids, [first.contractId]);
      const second = await dependent(2);
      const many = await read();
      assert.deepEqual(new Set(many.ids), new Set([first.contractId, second.contractId]));
      assert.equal(many.batches, one.batches);
    },
  );
});

test("invocation cancellation stops an issued addressed Contract observation", async (t) => {
  const { repository, bind } = await fixture();
  const selected = await bind("Selected");
  const invocation = Keiyaku.for({ cwd: repository.path, environment: {} });
  const input = { selector: selected.contractId };
  const controller = new AbortController();
  const { signal } = controller;
  const reason = new Error("caller stopped Contract status");
  const listen = signal.addEventListener.bind(signal);
  // Abort once the read has taken cancellation custody, not before invocation entry.
  t.mock.method(signal, "addEventListener", (...args: Parameters<AbortSignal["addEventListener"]>) => {
    listen(...args);
    queueMicrotask(() => controller.abort(reason));
  });
  await assert.rejects(
    invocation.run("status", input, { signal }),
    (error: unknown) => error === reason || (error instanceof Error && error.cause === reason),
  );
  assert.equal((await invocation.run("status", input)).kind, "contract");
});
