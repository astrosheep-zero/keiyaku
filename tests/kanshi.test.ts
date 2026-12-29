import { accepted, commitCandidate, present } from "./support/library-verbs.js";
import { isolateUserHome } from "./support/user-home.js";
isolateUserHome();
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import {
  breakBody,
  beginTurn,
  endTurn,
  appendActivity,
  HeldAkumaLeash,
  initializeHeart,
} from "../src/akuma/heart/index.js";
import { AkumaOwner } from "../src/akuma/akuma-owner.js";
import { bornBody, bornDirectAkuma, bornLineageAkuma, allocatedHeart } from "./support/akuma-fixtures.js";
import { assertWireRoundTrip } from "./support/schema-parity.js";
import { allocateAkumaDirectory } from "../src/akuma/identity.js";
import { moveAlias } from "../src/alias/index.js";
import { renderKanshiText } from "../src/cli/render/kanshi.js";
import { contractId } from "../src/core/facts/types.js";
import { publishDispatch } from "../src/dispatch/index.js";
import {
  GIT_FORMAT_PATH,
  updateRefsAtomically,
  writeBlob,
  writeStateCommit,
  repositoryAt,
} from "../src/git/repository.js";
import { contractJournalPath } from "../src/git/identity.js";
import { executeGit, withPrivateGitIndex } from "../src/git/process.js";
import { withGitDecodeChannel, withGitReadObservation } from "../src/git/read-observation.js";
import type { AkumaAlias } from "../src/identity/selector.js";
import { callModelTool } from "../src/mcp/call.js";
import { KeiyakuError } from "../src/errors.js";
import { Akumas, Keis, Keiyaku, Repo, Settings } from "../src/index.js";
import { akumaCatalogueSchema } from "../src/akuma/selection-observation.js";
import { Kanshi } from "../src/kanshi/index.js";
import { observeKanshi } from "../src/kanshi/read.js";
import type { AkumaKanshiRow, ContractKanshiDetail, KanshiContractReport, KanshiReport } from "../src/kanshi/index.js";

function worldReport(report: KanshiReport | KanshiContractReport): KanshiReport {
  if (!("contracts" in report)) throw new Error("expected a World report");
  return report;
}

function contractReport(report: KanshiReport | KanshiContractReport): ContractKanshiDetail {
  if (!("kind" in report) || report.kind !== "contract") throw new Error("expected an exact Contract report");
  return report;
}
import { Debts } from "../src/debt/index.js";
import type { WorldRoot } from "../src/world.js";
import { World } from "../src/world.js";
import { makeGitRepository, withGitShim } from "./support/git.js";
import { cliJson, runCli } from "./support/cli-fixtures.js";
import { contractMarkdown } from "./support/markdown.js";

function document(title = "Kanshi contract"): string {
  return contractMarkdown(title, {
    Intent: "render",
    Design: "project public values",
    Region: "```\nsrc/**\n```",
  });
}

async function bornAkuma(root: string, suffix: string, createdAt = "2026-08-09T00:00:00.000Z", settle = false) {
  const allocated = await allocateAkumaDirectory({ worldRoot: root, akumaName: "watcher", draw: () => suffix });
  await initializeHeart(allocated.paths);
  const leash = (await HeldAkumaLeash.try(allocated.paths))!;
  await leash.birth(allocated.paths, {
    id: allocated.id,
    akumaName: "watcher",
    provider: { name: "claude", kind: "claude-agent-sdk" },
    options: {},
    cwd: root,
    origin: { kind: "direct" },
    createdAt,
  });
  if (settle) {
    const body = await leash.recordBody(allocated.paths, { leashTakenAt: createdAt });
    await breakBody(allocated.paths, { sequence: body.sequence, end: "put-down", at: createdAt });
  }
  leash.release();
  return allocated.id;
}

test("Kanshi captures immutable coordinates without observation and reads fresh owner state", async (t) => {
  const unobserved = Kanshi.of({ world: "/missing-kanshi-world" as WorldRoot, repo: null });
  assert.ok(Object.isFrozen(unobserved));
  for (const input of [null, [], { world: " " }, { repo: {} }, { extra: true }])
    assert.throws(
      () => Kanshi.of(input as never),
      (error: unknown) => error instanceof KeiyakuError && error.category === "invalid-input",
    );

  const repository = fixtureRepository(t);
  repository.run(["commit", "--allow-empty", "--quiet", "-m", "initial"]);
  const world = await World.at(repository.path);
  const repo = await Repo.at(repository.path);
  const scope: { world: WorldRoot | null; repo: Repo | null } = { world, repo };
  const view = Kanshi.of(scope);
  scope.world = null;
  scope.repo = null;
  assert.equal((await view.counts()).contracts, 0);
  assert.deepEqual(await view.region(), { kind: "region-declarations" });
  const bound = accepted(await Keis.of(repo).bind({ terms: document(), gates: [] }));
  const id = present(await bound.kei.state()).id;
  const debts = Debts.of(world);
  accepted(await debts.add({ title: "Fresh debt" }));
  const board = await view.board();
  assert.ok(!("kind" in board.contracts) && !("kind" in board.debts));
  assert.deepEqual(board.contracts.rows?.map(row => row.id), [id]);
  assert.equal(board.debts.rows?.length, 1);
  assert.equal((await view.counts()).contracts, 1);
  assert.equal((await view.contract(id)).kind, "contract");
  await assert.rejects(
    view.board({ akumaLimit: 0 }),
    (error: unknown) => error instanceof KeiyakuError && error.category === "invalid-input",
  );
});

function fixtureRepository(t: TestContext) {
  const repository = makeGitRepository();
  t.after(() => rmSync(repository.path, { recursive: true, force: true }));
  return repository;
}

async function replacePrivateState(
  repository: ReturnType<typeof makeGitRepository>,
  replacements: ReadonlyMap<string, string | null>,
) {
  const git = await repositoryAt(repository.path);
  const snapshot = await withGitDecodeChannel(git, (channel) =>
    withGitReadObservation(git, channel, (observation) => observation.snapshot),
  );
  // Corruption fixtures deliberately replace whole authority subtrees. Native Git
  // constructs those invalid trees without weakening production leaf-write guards.
  const tree = await withPrivateGitIndex(async (environment) => {
    const config = ["-c", "core.splitIndex=false", "-c", "core.sparseCheckout=false", "-c", "index.sparse=false"];
    await executeGit(git, [...config, "read-tree", snapshot.tree ?? "--empty"], undefined, environment);
    for (const [path, bytes] of replacements) {
      const descendants = await executeGit(git, [...config, "ls-files", "-z", "--", `:(literal)${path}`], undefined, environment);
      await executeGit(git, [...config, "update-index", "--force-remove", "-z", "--stdin"], descendants, environment);
      if (bytes === null) continue;
      const oid = await writeBlob(git, bytes);
      await executeGit(git, [...config, "update-index", "-z", "--index-info"], `100644 ${oid}\t${path}\0`, environment);
    }
    return (await executeGit(git, [...config, "write-tree"], undefined, environment)).toString("ascii").trim();
  });
  const commit = await writeStateCommit({ repository: git, tree, parent: snapshot.commit });
  assert.equal(
    (
      await updateRefsAtomically(git, [
        { ref: "refs/heads/keiyaku-state", newOid: commit, expectedOid: snapshot.commit },
      ])
    ).kind,
    "published",
  );
}

async function populatedWorld(t: TestContext) {
  const repository = fixtureRepository(t);

  repository.run(["commit", "--allow-empty", "--quiet", "-m", "initial"]);
  const debts = Debts.of(await World.at(repository.path));
  const added = await debts.add({ title: "Render status", priority: 0 });
  assert.ok(added.kind === "accepted", 'expected added.kind = "accepted"');
  const bound = accepted(
    await Keis.of(await Repo.at(repository.path)).bind({
      debt: added.id,
      terms: document(),
      target: "main",
    }),
  );
  const contract = present(await bound.kei.state());
  const renamed = await debts.debt(added.id).update({ title: "Investigate status rendering" });
  assert.equal(renamed.kind, "accepted");
  const akumaId = await bornAkuma(repository.path, "a0000001");
  assert.equal(
    (
      await publishDispatch({
        repository: await repositoryAt(repository.path),
        akumaId: akumaId,
        contractId: contract.id,
      })
    ).kind,
    "dispatched",
  );
  await moveAlias({ world: repository.path as WorldRoot, alias: "@watch" as AkumaAlias, akumaId: akumaId });
  return { repository, contract, keiyaku: bound.kei, debtId: added.id, akumaId };
}

test("World selects active Akumas before bounding and exposes native work under its Contract", async (t) => {
  const repository = fixtureRepository(t);
  repository.run(["commit", "--allow-empty", "--quiet", "-m", "initial"]);
  const world = await World.at(repository.path);
  const repo = await Repo.at(repository.path);
  const held = accepted(await Debts.of(world).add({ title: "Dispatch holder" }));
  const bound = accepted(await Keis.of(repo).bind({ terms: document(), gates: [], debt: held.id }));
  const free = await bornLineageAkuma({ root: world, akumaName: "watcher", draw: "cafe0010", createdAt: "2026-10-31T00:00:00.000Z" });
  const workers: Awaited<ReturnType<typeof bornBody>>[] = [];
  try {
    for (const [suffix, command] of [["cafe0011", "npm test"], ["cafe0012", "square perceive"]] as const) {
      const born = await bornBody(world, suffix, "2026-10-30T00:00:00.000Z");
      workers.push(born);
      const turn = await beginTurn(born.allocated.paths, { bodySequence: born.body.sequence, startedAt: "2026-10-30T00:00:01.000Z" });
      await appendActivity(born.allocated.paths, {
        turnSequence: turn.sequence, at: "2026-10-30T00:00:02.000Z",
        event: { type: "tool", phase: "started", id: command, name: "bash", call: { kind: "run", command } },
      });
    }
    const child = workers[0]!.allocated.id;
    const missingContract = contractId("kei/not-observed");
    assert.equal((await publishDispatch({ repository: await repositoryAt(world), akumaId: child, contractId: bound.contractId })).kind, "dispatched");
    assert.equal((await publishDispatch({ repository: await repositoryAt(world), akumaId: workers[1]!.allocated.id, contractId: missingContract })).kind, "dispatched");
    const view = Kanshi.of({ world, repo });
    const limited = await view.board({ akumaLimit: 1 });
    assert.ok(!("kind" in limited.akumas));
    assert.deepEqual(limited.akumas.rows?.map(row => row.id), [child]);
    assert.equal(limited.akumas.more, true);
    const report = await view.board();
    assert.ok(!("kind" in report.akumas));
    assert.deepEqual(report.akumas.rows?.map(row => row.id), workers.map(worker => worker.allocated.id));
    for (const [index, command] of ["npm test", "square perceive"].entries()) {
      const row: AkumaKanshiRow | undefined = report.akumas.rows?.find(row => row.id === workers[index]!.allocated.id);
      assert.ok(row?.work && row.work.kind !== "unavailable");
      assert.equal(row.work.summary?.text, `run $ ${command}`);
      const exact = await Akumas.of(world).status({ akuma: row.id });
      assert.equal(exact.activity, row.work.summary?.text);
      assert.equal(exact.activityId, row.work.summary?.id);
      assert.equal(exact.turn, `turn/${row.work.turn!.sequence}`);
      const retained = await Akumas.of(world).history({ akuma: row.id, id: String(row.work.summary!.id) });
      assert.ok(retained.kind === "akuma-activity" && retained.row.kind === "tool");
      assert.equal(retained.row.toolId, command);
    }
    assert.deepEqual(
      report.akumas.rows?.find(row => row.id === workers[1]!.allocated.id)?.contract,
      missingContract,
      "a Dispatch to an unobserved Contract keeps its observed association",
    );
    await moveAlias({ world: repository.path as WorldRoot, alias: "@watch" as AkumaAlias, akumaId: child });
    assertWireRoundTrip(akumaCatalogueSchema, await Akumas.of(world).list());

    const unmatched = accepted(await Keis.of(repo).bind({ terms: document("Unmatched work"), gates: [] }));
    const badId = workers[1]!.allocated.id;
    const badPath = `dispatch/${createHash("sha256").update(badId).digest("hex")}.json`;
    await replacePrivateState(repository, new Map([[badPath,
      `${JSON.stringify({ akuId: badId, contractId: missingContract, dispatchedAt: "2026-08-09T00:00:00.000Z" })}\n`,
    ]]));
    const board = await view.board();
    assert.ok(!("kind" in board.contracts) && !("kind" in board.akumas));
    assert.equal(board.contracts.dispatchPartial, 1);
    assert.equal(board.contracts.dispatchUnavailable, undefined);
    const linkedRow = board.contracts.rows?.find(({ id }) => id === bound.contractId);
    assert.deepEqual(linkedRow?.akumas, [{ id: child, aliases: ["@watch"] }]);
    assert.equal(linkedRow?.debt, held.id);
    assert.equal(board.contracts.rows?.find(({ id }) => id === unmatched.contractId)?.akumas, undefined);
    assert.deepEqual(board.akumas.rows?.map(({ id, contract }) => [id, contract]), [[child, bound.contractId], [badId, undefined]]);
    assert.equal(board.akumas.warnings?.length, 1);
    const warning = board.akumas.warnings![0]!;
    assert.match(warning, /akuma association partial: 1 bad Dispatch slot; unmatched links unknown/u);
    assert.ok(warning.includes(badPath));
    const text = renderKanshiText(board);
    assert.match(text, /^\s*●\s+Kanshi contract$/mu);
    assert.match(text, /^\s*\?\s+Unmatched work$/mu);
    assert.equal(text.split(warning).length, 2, "one shared diagnostic");

    const detail = contractReport(await view.contract(bound.contractId));
    assert.deepEqual(detail.akumas, linkedRow?.akumas);
    assert.equal(detail.debt, held.id);
    assert.ok(detail.warnings?.includes(warning));
    assert.ok(renderKanshiText(detail).includes(warning));
    const akumas = Akumas.of(world);
    const roster = await akumas.list({ repo });
    assertWireRoundTrip(akumaCatalogueSchema, roster);
    assert.deepEqual(roster.rows?.map(({ id, contract }) => [id, contract]), [[child, bound.contractId], [badId, undefined]]);
    assert.deepEqual(roster.warnings, [warning]);
    const cli = await runCli(["ls", "aku/*/*"], { cwd: repository.path, environment: process.env });
    assert.equal(cli.exit, 0, cli.stderr);
    for (const fact of ["@watch", bound.contractId, warning]) assert.ok(cli.stdout.includes(fact), fact);
    const healthy = await akumas.status({ akuma: child, repo });
    assert.equal(healthy.contract, bound.contractId);
    const unreadable = await akumas.status({ akuma: badId, repo });
    assert.equal(unreadable.contract, undefined);
    assert.ok(unreadable.warnings?.some((item) => item.includes(badPath)));
    const absent = await akumas.status({ akuma: free.id, repo });
    assert.equal(absent.contract, undefined);
    assert.ok(!absent.warnings?.some((item) => /association unavailable/iu.test(item)));

    await replacePrivateState(repository, new Map([["dispatch", "not a Dispatch tree\n"]]));
    const obstructed = await akumas.status({ akuma: free.id, repo });
    assert.ok(obstructed.warnings?.some((item) => /Dispatch authority root is not a tree/u.test(item)));
    const failed = worldReport(await view.board());
    assert.ok(!("kind" in failed.contracts) && !("kind" in failed.akumas) && !("kind" in failed.debts));
    const boardRow = failed.contracts.rows?.find(row => row.id === bound.contractId);
    assert.equal(boardRow?.debt, held.id);
    assert.equal(boardRow?.akumas, undefined);
    assert.equal(failed.contracts.dispatchUnavailable, true);
    assert.equal(failed.contracts.dispatchPartial, undefined);
    assert.equal(failed.akumas.warnings?.length, 1);
    assert.match(failed.akumas.warnings![0]!, /akuma association unavailable.*Dispatch/iu);
    const heldRow = "kind" in failed.debts ? undefined : failed.debts.rows?.find(row => row.id === held.id);
    assert.deepEqual(heldRow?.contract, {
      kind: "associated",
      contractId: bound.contractId,
    });
    const exact = contractReport(await view.contract(bound.contractId));
    assert.equal(exact.debt, held.id);
    assert.deepEqual(exact.warnings, failed.akumas.warnings);
    const failedChild = failed.akumas.rows?.find(row => row.id === child);
    assert.equal(failedChild?.contract, undefined);
    assert.match(failedChild?.warnings?.[0] ?? "", /contract association unavailable/u);
    assert.deepEqual(failedChild?.aliases, ["@watch"]);
    const failedText = renderKanshiText(failed, { columns: 100, color: false });
    assert.match(failedText, /^\s*\?\s+Kanshi contract$/mu);
    assert.equal(failedText.match(/akuma association unavailable/gu)?.length, 1);
    assert.match(failedText, /contract association unavailable/u);
  } finally { for (const worker of workers) worker.holder.release(); }
});

test("Kanshi keeps independent sections and associations across Debt and Git format failures", async (t) => {
  const { repository, contract, debtId, akumaId } = await populatedWorld(t);
  const view = Kanshi.of({ world: await World.at(repository.path), repo: await Repo.at(repository.path) });
  const selected = contractReport(await view.contract(contract.id));
  const { contracts } = await view.board();
  assert.ok(!("kind" in contracts));
  assert.equal(selected.id, contract.id);
  assert.equal(selected.debt, debtId);
  assert.deepEqual(selected.akumas, [{ id: akumaId, aliases: ["@watch"] }]);
  const boardRow = contracts.rows?.find((row) => row.id === contract.id);
  assert.equal(boardRow?.debt, selected.debt);
  assert.deepEqual(boardRow?.akumas, [{ id: akumaId, aliases: ["@watch"], life: "untidy" }]);
  assert.match(renderKanshiText(selected, { columns: 100, color: false }), new RegExp(`holder  ${debtId}`, "u"));
  assert.match(renderKanshiText(selected, { columns: 60, color: false }), new RegExp(debtId, "u"));

  writeFileSync(join(repository.path, ".keiyaku", "debts", "bad.md"), "not a debt document\n");
  const debtFailed = worldReport(await view.board());
  const debtSelected = contractReport(await view.contract(contract.id));
  assert.ok(!("kind" in debtFailed.contracts) && !("kind" in debtFailed.akumas));
  assert.ok("kind" in debtFailed.debts && debtFailed.debts.kind === "failed");
  assert.equal(debtSelected.debt, debtId, "the holder remains independent of Debt board failure");
  assert.equal(debtSelected.warnings, undefined);
  assert.equal(debtFailed.akumas.rows?.some((row) => row.id === akumaId), true);
  const debtText = renderKanshiText(debtFailed, { columns: 80, color: false });
  assert.equal(
    (debtText.match(/debt\/bad · debt document must begin with YAML front matter/gu) ?? []).length,
    1,
  );
  rmSync(join(repository.path, ".keiyaku", "debts", "bad.md"));

  const changedAkuma = await bornAkuma(repository.path, "a0000002");
  assert.equal(
    (
      await publishDispatch({
        repository: await repositoryAt(repository.path),
        akumaId: changedAkuma,
        contractId: contract.id,
      })
    ).kind,
    "dispatched",
  );
  await replacePrivateState(repository, new Map([[GIT_FORMAT_PATH, "not the current format\n"]]));

  const observation = await observeKanshi({
    world: await World.at(repository.path),
    repo: await Repo.at(repository.path),
  });
  const report = worldReport(observation);
  assert.ok("kind" in report.contracts && report.contracts.kind === "failed");
  assert.match(report.contracts.diagnostic, /Git format is not current: meta\/format\.json/u);
  assert.ok(!("kind" in report.debts) && !("kind" in report.akumas));

  assert.equal(
    report.debts.rows?.some((row) => row.id === debtId),
    true,
  );
  const ordinary = report.akumas.rows?.find((row) => row.id === akumaId);
  assert.deepEqual(ordinary?.aliases, ["@watch"]);
  const changed = report.akumas.rows?.find((row) => row.id === changedAkuma);
  assert.equal(changed?.contract, undefined);
  assert.match(changed?.warnings?.[0] ?? "", /contract association unavailable/u);
  const exact = await Kanshi.of({ world: await World.at(repository.path), repo: await Repo.at(repository.path) }).contract(contract.id);
  assert.equal(exact.kind, "contract-failed", "the Contract's own decode failure stays on its exact report");
  if (exact.kind === "contract-failed") assert.match(exact.diagnostic, /Git format is not current/u);
  const text = renderKanshiText(report, { columns: 100, color: false });
  assert.match(text, /contract association unavailable/iu);
  assert.match(text, /@watch/u);
});

test("shared holder and Alias read failures retain their causes once across Contracts", async (t) => {
  const { repository, contract, debtId, akumaId } = await populatedWorld(t);
  const world = await World.at(repository.path);
  const repo = await Repo.at(repository.path);
  const peer = accepted(await Keis.of(repo).bind({ terms: document("Peer"), gates: [] }));
  const view = Kanshi.of({ world, repo });
  await replacePrivateState(repository, new Map([["settlement/task-holders", "invalid holder tree\n"]]));
  writeFileSync(join(world, ".keiyaku", "akuma", "alias.json"), "invalid Alias\n");
  const board = await view.board();
  assert.ok(!("kind" in board.contracts) && !("kind" in board.debts) && !("kind" in board.akumas));
  assert.deepEqual(new Set(board.contracts.rows?.map(row => row.id)), new Set([contract.id, peer.contractId]));
  assert.deepEqual(board.debts.rows?.find(row => row.id === debtId)?.contract, { kind: "unavailable" });
  assert.equal(board.akumas.rows?.find(row => row.id === akumaId)?.contract, contract.id);
  assert.equal(board.debts.warnings?.length, 1);
  assert.match(board.debts.warnings![0]!, /holder association unavailable.*DebtHolder/iu);
  assert.equal(board.akumas.warnings?.length, 1);
  assert.match(board.akumas.warnings![0]!, /aliases unavailable.*invalid Alias/u);
  const selected = contractReport(await view.contract(contract.id));
  assert.deepEqual(selected.akumas, [{ id: akumaId }]);
  assert.equal(selected.debt, undefined);
  assert.deepEqual(selected.warnings, [...board.debts.warnings!, ...board.akumas.warnings!]);
  const text = renderKanshiText(board);
  assert.equal(text.match(/holder association unavailable/gu)?.length, 1);
  assert.equal(text.match(/aliases unavailable/gu)?.length, 1);
});

test("exact target movement names only the owner-witnessed predecessor", async (t) => {
  const repository = fixtureRepository(t);
  repository.run(["commit", "--allow-empty", "--quiet", "-m", "initial"]);
  const repo = await Repo.at(repository.path);
  const world = await World.at(repository.path);
  const bound = accepted(
    await Keis.of(repo).bind({
      terms: document("Target movement"),
      target: "main",
      gates: ["reviewed"],
    }),
  );
  const id = present(await bound.kei.state()).id;
  const worktree = bound.worktreePath!;
  writeFileSync(join(worktree, "candidate.txt"), "candidate\n");
  repository.run(["-C", worktree, "add", "candidate.txt"]);
  repository.run(["-C", worktree, "commit", "--quiet", "-m", "candidate"]);
  const placed = accepted(await bound.kei.deliver());
  assert.ok(
    placed.placement?.placed === false && placed.placement.reason === "gates-unsatisfied",
    "the delivery is admitted and placed, but the missing reviewed gate blocks completion",
  );
  const integration = present(await bound.kei.state()).currentIntegration;
  assert.ok(integration !== null, "the blocked delivery retains its admitted integration");
  const unchanged = repository.run(["rev-parse", "refs/heads/main"]).trim();
  assert.equal(integration.predecessor, unchanged, "the admitted candidate integrated against the main head");

  const still = contractReport(await Kanshi.of({ world, repo }).contract(id));
  assert.equal(still.targetHead, unchanged);
  assert.equal(still.expectedTargetHead, unchanged);
  assert.doesNotMatch(renderKanshiText(still, { columns: 100, color: false }), /target moved/u);

  writeFileSync(join(repository.path, "advance.txt"), "advance\n");
  repository.run(["add", "advance.txt"]);
  repository.run(["commit", "--quiet", "-m", "advance main"]);
  const movedHead = repository.run(["rev-parse", "refs/heads/main"]).trim();

  const moved = contractReport(await Kanshi.of({ world, repo }).contract(id));
  assert.equal(moved.expectedTargetHead, integration.predecessor);
  assert.equal(moved.targetHead, movedHead);
  assert.equal(moved.worktreeState, "clean");
  assert.equal(moved.targetBehind, 1);
  const movement = new RegExp(`^  target moved  ${integration.predecessor.slice(0, 7)} -> ${movedHead.slice(0, 7)}$`, "mu");
  assert.match(renderKanshiText(moved), movement);
});

test("thin catalogue reads no current frontiers while World keeps its original aperture", async (t) => {
  const repository = fixtureRepository(t);
  const world = await World.at(repository.path);
  const status = t.mock.method(AkumaOwner.prototype, "status", async () => assert.fail("full status read"));
  for (let index = 0; index < 11; index += 1) {
    const at = `2026-08-09T00:00:${String(index).padStart(2, "0")}.000Z`;
    const born = await bornDirectAkuma({ root: world, akumaName: "worker", draw: index.toString(16).padStart(8, "0"), createdAt: at });
    try {
      const body = await born.leash.recordBody(born.paths, { leashTakenAt: at });
      const turn = await beginTurn(born.paths, { bodySequence: body.sequence, startedAt: at });
      await endTurn(born.paths, { turnSequence: turn.sequence, completedAt: at, outcome: { kind: "answered", session: { sessionId: `session-${index}` }, answer: `answer ${index}` } });
    } finally { born.leash.release(); }
  }
  const catalogue = await Akumas.of(world).list({ limit: 10 });
  assertWireRoundTrip(akumaCatalogueSchema, catalogue);
  assert.equal(catalogue.more, true);
  assert.ok(catalogue.rows!.every(row => !("work" in row)));
  const view = Kanshi.of({ world });
  const report = await view.board();
  assert.ok(!("kind" in report.akumas), JSON.stringify(report));
  const rows = report.akumas.rows!;
  assert.deepEqual(rows.map(row => row.id), catalogue.rows!.map(row => row.id));
  assert.equal(report.akumas.total, 11);
  assert.deepEqual(rows.flatMap(row => row.work === undefined ? [] : [row.id]), rows.map(row => row.id));
  assert.ok(rows.every(row => row.work?.kind === "idle" && row.work.outcome?.verdict === "answered"));
  const bounded = await view.board({ akumaLimit: 2 });
  assert.ok(!("kind" in bounded.akumas));
  assert.deepEqual(bounded.akumas.rows, rows.slice(0, 2));
  assert.equal(bounded.akumas.total, 11);
  assert.equal(bounded.akumas.more, true);
  assert.equal(report.akumas.more, true);
  assert.equal(status.mock.callCount(), 0);
});

test("birthless members retain associations without timelines and born snapshot failure preserves peers", async (t) => {
  const repository = fixtureRepository(t);
  const world = await World.at(repository.path);
  const repo = await Repo.at(repository.path);
  const unborn = await allocatedHeart(world, "worker", "a0000000");
  const stillborn = await allocatedHeart(world, "worker", "a0000002");
  const born = await bornDirectAkuma({ root: world, akumaName: "worker", draw: "a0000001", createdAt: "2026-08-09T00:00:00.000Z" });
  const at = born.soul.createdAt;
  const body = await born.leash.recordBody(born.paths, { leashTakenAt: at });
  const turn = await beginTurn(born.paths, { bodySequence: body.sequence, startedAt: at });
  await appendActivity(born.paths, { turnSequence: turn.sequence, at, event: { type: "assistant", text: "work" } });
  born.leash.release();
  using heart = new DatabaseSync(born.paths.heart);
  heart.exec("UPDATE activity SET event_json = '{}'");
  const peer = await bornDirectAkuma({ root: world, akumaName: "worker", draw: "a0000003", createdAt: "2026-08-09T00:00:01.000Z" });
  peer.leash.release();
  // A failed birth seal is native allocation evidence, not a failed status snapshot.
  const claim = (await HeldAkumaLeash.try(stillborn.paths))!;
  await claim.sealIfUnborn(stillborn.paths, { evidence: "birth failed", at: "2026-08-09T00:00:00.000Z" });
  claim.release();
  for (const id of [unborn.id, stillborn.id]) assert.equal((await publishDispatch({ repository: await repositoryAt(repository.path), akumaId: id, contractId: contractId("kei/catalogue") })).kind, "dispatched");
  const catalogue = await Akumas.of(world).list({ repo });
  assertWireRoundTrip(akumaCatalogueSchema, catalogue);
  assert.deepEqual(catalogue.rows!.map(row => row.id), [born.id, unborn.id, peer.id]);
  const all = await Akumas.of(world).list({ repo, selection: "all" });
  assert.deepEqual(all.rows!.map(row => row.id), [born.id, unborn.id, stillborn.id, peer.id]);
  for (const row of all.rows!.filter(row => row.life === "unborn" || row.life === "stillborn"))
    assert.deepEqual(row.contract, "kei/catalogue");
  const report = await Kanshi.of({ world, repo }).board();
  assert.ok(!("kind" in report.akumas));
  const rows = report.akumas.rows!;
  assert.deepEqual(rows.map(row => row.id), catalogue.rows!.map(row => row.id));
  assert.deepEqual(rows.map(row => row.work?.kind), ["unavailable", undefined, "idle"]);
  const work = rows[0]!.work;
  assert.match(work?.kind === "unavailable" ? work.diagnostic : "", /invalid_union/u);
});

test("catalogue Alias failures survive empty and readable membership; source failures stay hard", async (t) => {
  const repository = fixtureRepository(t);
  const world = await World.at(repository.path);
  const directory = join(world, ".keiyaku", "akuma");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "alias.json"), "invalid Alias\n");
  const empty = await Akumas.of(world).list();
  assert.equal(empty.rows, undefined);
  assert.ok(empty.warnings?.[0]);
  const emptyReport = worldReport(await Kanshi.of({ world }).board());
  assert.ok(!("kind" in emptyReport.akumas) && emptyReport.akumas.warnings?.length);
  assert.equal(emptyReport.akumas.rows, undefined, "an empty roster omits rows");
  const emptyText = renderKanshiText(emptyReport, { columns: 100, color: false });
  assert.match(emptyText, /^AKUMA$/mu);
  assert.match(emptyText, /aliases unavailable/iu);
  assert.doesNotMatch(emptyText, /AKUMA \/\/ unavailable|world empty/u);
  const born = await bornAkuma(world, "a0000001");
  const nonempty = await Akumas.of(world).list();
  assert.equal(nonempty.rows![0]!.id, born);
  assert.ok(nonempty.warnings?.[0]);
  assert.equal(nonempty.rows![0]!.aliases, undefined);
  const readableReport = worldReport(await Kanshi.of({ world }).board());
  assert.ok(!("kind" in readableReport.akumas) && readableReport.akumas.warnings?.length);
  assert.equal(readableReport.akumas.rows?.find(row => row.id === born)?.aliases, undefined);
  // The actual roster root is replaced with a file, making enumeration fail.
  const { akumaRunRoot } = await import("../src/akuma/identity.js");
  const root = akumaRunRoot(world);
  renameSync(root, `${root}-saved`);
  writeFileSync(root, "not a roster directory\n");
  await assert.rejects(Akumas.of(world).list(), /ENOTDIR/u);
  const report = await Kanshi.of({ world }).board();
  assert.ok("kind" in report.akumas && report.akumas.kind === "failed");
  assert.match(report.akumas.diagnostic, /ENOTDIR/u);
  assert.deepEqual(report.akumas.warnings, nonempty.warnings);
  assert.deepEqual(report.contracts, { kind: "absent" });
  assert.deepEqual(report.debts, {});
  const text = renderKanshiText(report);
  assert.ok(text.includes(report.akumas.diagnostic));
  assert.ok(text.includes(nonempty.warnings![0]!));
  assert.equal(text.match(/aliases unavailable/giu)?.length, 1);
});

test("World Contracts retain old deliveries, overlapping gate facts and direct prerequisites on CLI and Lead", async (t) => {
  const repository = fixtureRepository(t);
  repository.run(["commit", "--allow-empty", "--quiet", "-m", "initial"]);
  const world = await World.at(repository.path);
  const repo = await Repo.at(repository.path);
  writeFileSync(
    join(world, ".keiyaku", "settings.json"),
    JSON.stringify({ gates: { qa: { kind: "bundle", gates: ["qa"] } } }),
  );
  const keis = Keis.of(repo, { settings: await Settings.load({ cwd: world }) });
  const bind = async (title: string, options: Partial<Parameters<typeof keis.bind>[0]> = {}) =>
    accepted(await keis.bind({ terms: document(title), target: "main", gates: [], ...options }));
  function commit(worktree: string, file: string, bytes: string): void {
    writeFileSync(join(worktree, file), bytes);
    repository.run(["-C", worktree, "add", file]);
    repository.run(["-C", worktree, "commit", "--quiet", "-m", bytes]);
  }

  const predecessor = await bind("Accepted foundation");
  commit(predecessor.worktreePath!, "foundation", "first foundation");
  assert.equal(accepted(await predecessor.kei.deliver()).placement?.placed, true);
  const old = await bind("Old waiting delivery", { gates: ["reviewed"] });
  commit(old.worktreePath!, "old.txt", "old patch");
  accepted(await old.kei.deliver());
  const abandoned = await bind("Abandoned predecessor");
  const missing = await bind("Missing predecessor");
  const unknown = await bind("Unreadable predecessor");
  const title = "Fan-in delivery coordinates the terrain editor, native terrarium renderer, and complete browser playthrough";
  const checks = ["true", "exit 1", "echo third", "echo fourth"]
    .map((body) => `\`\`\`bash timeout=10s\n${body}\n\`\`\``)
    .join("\n\n");
  const fan = await bind(title, {
    terms: `${document(title)}\n\n## Verification\n\n${checks}\n`,
    gates: ["reviewed", "verified", "qa"],
    after: [predecessor, old, abandoned, missing, unknown].map(({ contractId }) => contractId),
  });
  const blocked = await bind("Waiting on foundation work", { after: [old.contractId] });
  const linked = await bind("Linked but not started", { after: [old.contractId] });
  const asleepChild = await bornLineageAkuma({ root: world, akumaName: "watcher", draw: "fab10000", createdAt: "2026-08-09T00:00:00.000Z" });
  const faultedChild = await bornAkuma(world, "fab10001", "2026-08-09T00:00:00.000Z", true);
  const liveChild = await bornBody(world, "fab10002", "2026-08-09T00:00:01.000Z");
  t.after(() => liveChild.holder.release());
  const git = await repositoryAt(world);
  assert.equal((await publishDispatch({ repository: git, akumaId: asleepChild.id, contractId: linked.contractId })).kind, "dispatched");
  assert.equal((await publishDispatch({ repository: git, akumaId: faultedChild, contractId: linked.contractId })).kind, "dispatched");
  assert.equal((await publishDispatch({ repository: git, akumaId: liveChild.allocated.id, contractId: linked.contractId })).kind, "dispatched");
  await moveAlias({ world, alias: "@retired" as AkumaAlias, akumaId: asleepChild.id });
  await moveAlias({ world, alias: "@broken" as AkumaAlias, akumaId: faultedChild });
  await moveAlias({ world, alias: "@assigned" as AkumaAlias, akumaId: liveChild.allocated.id });
  accepted(await abandoned.kei.abandon());

  commit(blocked.worktreePath!, "blocked.txt", "blocked patch");
  accepted(await blocked.kei.deliver());
  commit(fan.worktreePath!, "fan.txt", "first fan-in patch");
  accepted(await fan.kei.deliver());
  assert.equal(accepted(await fan.kei.verify({ index: 4 })).checks[0]?.status, "satisfied");
  commit(fan.worktreePath!, "fan.txt", "changed fan-in patch");
  accepted(await fan.kei.deliver());
  assert.equal(accepted(await fan.kei.verify({ index: 2 })).checks[0]?.status, "unsatisfied");
  for (let index = 0; index < 10; index++) await bind(`New unassigned work ${index + 1}`);

  await replacePrivateState(repository, new Map([
    [contractJournalPath(missing.contractId, "active"), null],
    [contractJournalPath(unknown.contractId, "active"), "not a journal\n"],
  ]));
  const board = await Kanshi.of({ world, repo }).board();
  assert.ok(!("kind" in board.contracts));
  const { rows, counts, skipped } = board.contracts;
  assert.deepEqual(counts, {
    delivered: 3,
    undelivered: 11,
    awaitingReview: 2,
    awaitingVerification: 1,
    negativeEvidence: 1,
    blockedOnPrerequisites: 3,
  });
  assert.equal(typeof rows?.find(({ delivered }) => delivered)?.deliveredAt, "string");
  assert.equal(rows?.find(({ delivered }) => !delivered)?.deliveredAt, undefined);
  assert.equal(skipped, 1);
  assert.equal(rows?.at(-1)?.id, old.contractId, "the oldest waiting delivery is not lost to the ten newer bindings");
  const observed = rows?.find(({ id }) => id === fan.contractId);
  assert.deepEqual(observed?.prerequisites, [
    { contractId: old.contractId, state: "active" },
    { contractId: abandoned.contractId, state: "abandoned" },
    { contractId: missing.contractId, state: "missing" },
    { contractId: unknown.contractId, state: "unknown" },
  ]);
  const verified = observed?.gates?.find(({ gate }) => gate === "verified");
  assert.deepEqual(verified?.unmet?.map(({ index, state }) => [index, state]), [
    [1, "missing"],
    [2, "unsatisfied"],
    [3, "missing"],
    [4, "stale"],
  ]);
  assert.equal(new Set(verified?.unmet?.map(({ requirement }) => requirement)).size, 4);
  const linkedAkumas = [...(rows?.find(({ id }) => id === linked.contractId)?.akumas ?? [])].sort((a, b) =>
    a.id.localeCompare(b.id),
  );
  assert.deepEqual(linkedAkumas, [
    { id: liveChild.allocated.id, aliases: ["@assigned"] },
    { id: faultedChild, aliases: ["@broken"], life: "stranded" },
  ]);
  assert.equal(typeof observed?.lastActivityAt, "string");
  assert.deepEqual(observed?.diffStat, { insertions: 1, deletions: 0 });

  const runtime = { cwd: repository.path, environment: process.env };
  const cli = await runCli(["kanshi"], runtime);
  assert.equal(cli.exit, 0);
  const lead = await callModelTool("kanshi", {}, runtime);
  const normalizeAges = (text: string) =>
    text
      .replaceAll(/\[x\] deliver \((?:\d+[smhd] ago|now)\)/gu, "[x] deliver (<age>)")
      .replaceAll(/ · (?:\d+[smhd] ago|now)$/gmu, " · <age>");
  assert.equal(normalizeAges(lead.content[0]?.text ?? ""), normalizeAges(cli.stdout.trimEnd()));
  assert.equal((cli.stdout.match(/\[x\] deliver \((?:\d+[smhd] ago|now)\)/gu) ?? []).length, 3);
  assert.equal(((lead.content[0]?.text ?? "").match(/\[x\] deliver \((?:\d+[smhd] ago|now)\)/gu) ?? []).length, 3);
  assert.deepEqual((await cliJson<KanshiReport>(["kanshi"], runtime)).value.contracts, board.contracts);
  const text = cli.stdout;
  assert.match(text, /^CONTRACTS\s+14 readable$/mu);
  assert.match(text, /^! 1 journal skipped$/mu);
  assert.ok(!text.includes("Delivered"));
  assert.ok(!text.includes("Undelivered"));
  const contractsBlock = text.split("\n\nAKUMA")[0] ?? text;
  assert.ok(!contractsBlock.includes("@retired"), "settled Akumas are omitted from the World Contract board");
  assert.ok(contractsBlock.includes("@broken (stranded)"), "faulted Akumas stay visible with fault state");
  assert.ok(text.indexOf(fan.contractId) < text.indexOf(blocked.contractId));
  assert.ok(text.indexOf(blocked.contractId) < text.indexOf(old.contractId));
  assert.match(
    text,
    /\[x\] deliver \((?:\d+[smhd] ago|now)\) {2}\[ \] review {2}\[!\] verify \(#2 failed; #4 stale: candidate changed; #1, #3 missing\) {2}\[ \] qa · \+1 -0 · (?:\d+[smhd] ago|now)/u,
  );
  const lines = text.split("\n");
  const rowLine = (id: string) => lines.findIndex((line) => line.trimStart().startsWith(id));
  assert.match(lines[rowLine(fan.contractId) - 2] ?? "", /^\s*✗/u);
  assert.ok((lines[rowLine(fan.contractId) - 2] ?? "").includes(title));
  assert.match(lines[rowLine(fan.contractId) - 1] ?? "", /^\s*\[x\] deliver \((?:\d+[smhd] ago|now)\)/u);
  assert.match(lines[rowLine(blocked.contractId) - 2] ?? "", /^\s*‖/u);
  assert.match(lines[rowLine(old.contractId) - 2] ?? "", /^\s*⧗/u);
  assert.match(lines[rowLine(linked.contractId) - 2] ?? "", /^\s*●/u);
  const linkedLine = lines[rowLine(linked.contractId)] ?? "";
  assert.ok(linkedLine.includes("@assigned"));
  assert.ok(linkedLine.includes("@broken (stranded)"));
  assert.ok(linkedLine.includes(`needs ${old.contractId.slice(4)}`));
  assert.match(text, /^\s*○\s+New unassigned work/mu);

  const debts = Debts.of(world);
  const p2 = accepted(await debts.add({ title: "Lower priority recent", priority: 2 }));
  const p0 = accepted(await debts.add({ title: "Critical priority", priority: 0 }));
  assert.equal((await debts.debt(p2.id).update({ title: "Lower priority touched last" })).kind, "accepted");
  const debtBoard = await Kanshi.of({ world, repo }).board();
  assert.ok(!("kind" in debtBoard.debts));
  assert.deepEqual(debtBoard.debts.rows?.map((row) => [row.priority, row.id]), [
    [0, p0.id],
    [2, p2.id],
  ]);
  const debtText = renderKanshiText(debtBoard);
  assert.match(debtText, /^DEBTS  2$/mu);
  assert.ok(debtText.indexOf(p0.id) < debtText.indexOf(p2.id));
});

test("World delivered ages follow the current recorded delivery across reuse, evidence and replacement", async (t) => {
  const repository = fixtureRepository(t);
  repository.run(["commit", "--allow-empty", "--quiet", "-m", "initial"]);
  const world = await World.at(repository.path);
  const repo = await Repo.at(repository.path);
  const keis = Keis.of(repo);
  const blocker = accepted(await keis.bind({ terms: document("Blocking prerequisite"), target: "main", gates: [] }));
  const blockerId = present(await blocker.kei.state()).id;
  const subject = accepted(
    await keis.bind({
      terms: `${document("Delivered candidate age")}\n\n## Verification\n\n\`\`\`bash timeout=10s\ntrue\n\`\`\`\n`,
      target: "main",
      gates: ["reviewed", "verified"],
      after: [blockerId],
    }),
  );
  const id = present(await subject.kei.state()).id;
  const worktree = subject.worktreePath!;
  const observe = async () => {
    const report = worldReport(await Kanshi.of({ world, repo }).board());
    assert.ok(!("kind" in report.contracts));
    const rows = report.contracts.rows ?? [];
    return {
      row: rows.find((row) => row.id === id),
      blockerRow: rows.find((row) => row.id === blockerId),
    };
  };

  commitCandidate(repository, worktree);
  accepted(await subject.kei.deliver());
  const firstState = present(await subject.kei.state());
  const firstDelivery = firstState.delivery;
  assert.ok(firstDelivery !== null);
  const firstDeliveryAt = firstDelivery.at;
  const firstDeliveryEntry = firstDelivery.entry;
  const initial = await observe();
  assert.equal(initial.row?.delivered, true);
  assert.equal(initial.row?.deliveredAt, firstDeliveryAt);
  assert.equal(initial.blockerRow?.delivered, undefined);
  assert.equal(initial.blockerRow !== undefined && "deliveredAt" in initial.blockerRow, false);

  const reused = accepted(await subject.kei.deliver());
  assert.equal(reused.admission, "reused");
  const afterReuse = present(await subject.kei.state());
  assert.equal(afterReuse.delivery?.entry, firstDeliveryEntry);
  assert.equal(afterReuse.delivery?.at, firstDeliveryAt);
  assert.equal((await observe()).row?.deliveredAt, firstDeliveryAt);

  writeFileSync(join(repository.path, "target-only.txt"), "moved\n");
  repository.run(["add", "target-only.txt"]);
  repository.run(["commit", "--quiet", "-m", "advance target"]);
  const verified = accepted(await subject.kei.verify({ index: 1 }));
  assert.ok(verified.placement?.placed === false);
  const afterVerify = present(await subject.kei.state());
  assert.equal(afterVerify.delivery?.at, firstDeliveryAt);
  assert.notEqual(afterVerify.currentIntegration?.snapshot, firstState.currentIntegration?.snapshot);
  assert.equal((await observe()).row?.deliveredAt, firstDeliveryAt);

  const reviewed = accepted(await subject.kei.review({ verdict: "satisfied", summary: "Reviewed delivery age" }));
  assert.ok(reviewed.placement?.placed === false);
  assert.equal(present(await subject.kei.state()).delivery?.at, firstDeliveryAt);
  accepted(await subject.kei.amend({ edits: [{ old: "## Intent\nrender", new: "## Intent\nRevised intent." }] }));
  assert.equal(present(await subject.kei.state()).delivery?.at, firstDeliveryAt);
  assert.equal((await observe()).row?.deliveredAt, firstDeliveryAt);

  writeFileSync(join(worktree, "candidate.txt"), "replacement\n");
  repository.run(["-C", worktree, "add", "candidate.txt"]);
  repository.run(["-C", worktree, "commit", "--quiet", "-m", "replacement candidate"]);
  const replacement = accepted(await subject.kei.deliver());
  assert.notEqual(replacement.admission, "reused");
  const replaced = present(await subject.kei.state());
  const replacementDelivery = replaced.delivery;
  assert.ok(replacementDelivery !== null);
  assert.notEqual(replacementDelivery.entry, firstDeliveryEntry);
  const afterReplacement = await observe();
  assert.equal(afterReplacement.row?.deliveredAt, replacementDelivery.at);
  assert.equal(afterReplacement.blockerRow !== undefined && "deliveredAt" in afterReplacement.blockerRow, false);
});

test("addressed status shows both directions of current direct dependencies, unlike the board", async (t) => {
  const repository = fixtureRepository(t);
  repository.run(["commit", "--allow-empty", "--quiet", "-m", "initial"]);
  const repo = await Repo.at(repository.path);
  const contracts = Keis.of(repo);
  const view = Kanshi.of({ repo });
  const bind = async (title: string, after: readonly ReturnType<typeof contractId>[] = [], target = "main") =>
    accepted(await contracts.bind({ terms: document(title), gates: [], after, target }));
  const first = await bind("First prerequisite");
  const second = await bind("Second prerequisite");
  const selected = await bind("Selected", [first.contractId, second.contractId]);
  accepted(await second.kei.abandon());
  const delivered = await bind("Delivered dependent", [selected.contractId]);
  assert.ok(delivered.worktreePath);
  commitCandidate(repository, delivered.worktreePath);
  const delivery = accepted(await delivered.kei.deliver());
  assert.ok(delivery.placement?.placed === false && delivery.placement.reason === "prerequisites-unsatisfied");
  const incoming = await bind("New dependent");
  accepted(await incoming.kei.amend({ after: [selected.contractId] }));
  const outgoing = await bind("Former dependent", [selected.contractId]);
  accepted(await outgoing.kei.amend({ after: [] }));
  const indirect = await bind("Indirect dependent", [incoming.contractId]);
  const terminal = await bind("Terminal dependent", [selected.contractId]);
  accepted(await terminal.kei.abandon());
  await bind("Stacking target only", [], selected.contractId);

  const report = contractReport(await view.contract(selected.contractId));
  assert.deepEqual(report.blockedBy, [
    { contractId: first.contractId, state: "active" },
    { contractId: second.contractId, state: "abandoned" },
  ]);
  assert.ok(report.requiredBy);
  assert.deepEqual(new Set(report.requiredBy), new Set([delivered.contractId, incoming.contractId]));
  assert.equal(report.requiredBy.length, 2);
  assert.deepEqual(contractReport(await view.contract(indirect.contractId)).requiredBy, []);
  assert.deepEqual(contractReport(await view.contract(second.contractId)).requiredBy, [selected.contractId]);
  assert.equal("requiredBy" in await selected.kei.observe(), false, "native internal detail does not expand its read");

  const cli = { cwd: repository.path };
  const json = await cliJson<ContractKanshiDetail>(["status", selected.contractId], cli);
  assert.equal(json.exit, 0);
  assert.deepEqual(json.value.blockedBy, report.blockedBy);
  assert.deepEqual(json.value.requiredBy, report.requiredBy);
  const text = await runCli(["status", selected.contractId], cli);
  assert.equal(text.exit, 0);
  const dependencyPanel = [
    `  Requires      ${first.contractId}`,
    `                ${second.contractId} · abandoned`,
    `  Required by   ${report.requiredBy[0]}`,
    `                ${report.requiredBy[1]}`,
  ].join("\n");
  assert.ok(text.stdout.includes(dependencyPanel), text.stdout);
  t.diagnostic(dependencyPanel);
  const board = await view.board();
  assert.ok(!("kind" in board.contracts));
  const rows = board.contracts.rows;
  assert.ok(rows !== undefined && rows.some(({ id }) => id === selected.contractId));
  assert.ok(rows.every((row) => !("requiredBy" in row)));
  assert.doesNotMatch(renderKanshiText(board), /Required by/u);

  const invalidJournal = new Map([[contractJournalPath(outgoing.contractId), "not a journal\n"]]);
  await replacePrivateState(repository, invalidJournal);
  const partial = contractReport(await view.contract(selected.contractId));
  assert.deepEqual(partial.requiredBy, report.requiredBy);
  assert.match(renderKanshiText(partial), /required by.*partial.*1 journal.*skipped/iu);
  const noProvenMatch = contractReport(await view.contract(indirect.contractId));
  assert.equal(noProvenMatch.requiredBy, undefined);
  assert.match(noProvenMatch.warnings?.join(" ") ?? "", /required by.*partial/iu);
  assert.equal((await view.contract(outgoing.contractId)).kind, "contract-failed");
});

test("addressed status batches reverse evidence without reading dependent worktrees or targets", async (t) => {
  const repository = fixtureRepository(t);
  repository.run(["commit", "--allow-empty", "--quiet", "-m", "initial"]);
  repository.run(["branch", "other-target"]);
  const contracts = Keis.of(await Repo.at(repository.path));
  const selected = accepted(await contracts.bind({ terms: document("Selected"), target: "main", gates: [] }));
  const dependent = async (index: number) => accepted(await contracts.bind({
    terms: document(`Dependent ${index}`), target: "other-target", gates: [], after: [selected.contractId],
  }));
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
        assert.ok(physical.some((command) => command.startsWith(`-C ${selected.worktreePath} `)));
        assert.ok(physical.every((command) => command.startsWith(`-C ${selected.worktreePath} `)), physical.join("\n"));
        assert.ok(commands.every((command) => !command.includes("refs/heads/other-target")));
        return { ids: report.requiredBy, batches: commands.filter((command) => command === "cat-file --batch").length };
      };
      const one = await read();
      assert.deepEqual(one.ids, [first.contractId]);
      const ids = [first.contractId];
      for (let index = 2; index <= 5; index++) ids.push((await dependent(index)).contractId);
      const many = await read();
      assert.deepEqual(new Set(many.ids), new Set(ids));
      assert.equal(many.batches, one.batches);
    },
  );

  const journal = repository.run(["rev-parse", `keiyaku-state:${contractJournalPath(first.contractId)}`]).trim();
  const tree = repository.run(["rev-parse", "main^{tree}"]).trim();
  repository.run(["replace", "-f", journal, tree]);
  const report = contractReport(await Kanshi.of({ repo: await Repo.at(repository.path) }).contract(selected.contractId));
  assert.equal(report.requiredBy, undefined);
  assert.match(renderKanshiText(report), /required by unavailable.*not a blob/iu);
});

test("invocation cancellation stops an issued addressed Contract observation", async (t) => {
  const repository = fixtureRepository(t);
  repository.run(["commit", "--allow-empty", "--quiet", "-m", "initial"]);
  const contracts = Keis.of(await Repo.at(repository.path));
  const selected = accepted(await contracts.bind({ terms: document(), gates: [] }));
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
