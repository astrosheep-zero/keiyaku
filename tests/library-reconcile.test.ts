import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Debts, Keis, Keiyaku, Repo, Settings, World, isKeiyakuError } from "../src/index.js";
import { akumaRunRoot } from "../src/akuma/identity.js";
import { renderVerb } from "../src/cli/render/verbs.js";
import { classifyVerb } from "../src/library/keiyaku-verbs.js";
import { modelOutputSchemas, modelToolOutput } from "../src/library/model-tools.js";
import { accepted, document, repositoryWithMain } from "./support/library-verbs.js";
import { appointedWorktreePath, cachedRepositoryAt } from "./support/git.js";
import { temporaryDirectory } from "./support/process.js";
import { bornLineageAkuma } from "./support/akuma-fixtures.js";
import { runCli } from "./support/cli-fixtures.js";

test("invocation reconciliation requires authority without creating a missing World", async (t) => {
  const directory = temporaryDirectory(t, "keiyaku-reconcile-");
  const noAuthority = Keiyaku.for({ cwd: directory, environment: {} });
  await assert.rejects(noAuthority.reconcile(), (error) => isKeiyakuError(error, "no-git-world"));
  assert.equal(existsSync(join(directory, ".keiyaku")), false);

  const { path } = repositoryWithMain();
  const gitOnly = Keiyaku.for({ cwd: path, environment: {}, home: join(path, ".git", "isolated-home") });
  const value = await gitOnly.reconcile();
  assert.deepEqual(value, { kind: "world" });
  assert.equal(existsSync(join(path, ".keiyaku")), false);
  assert.deepEqual(
    modelOutputSchemas.reconcile.parse(modelToolOutput("reconcile", { kind: "returned", value }, "accepted").structuredContent),
    value,
  );
});

test("world reconcile removes only empty unregistered orphans and reports retained entries without failing", async () => {
  const { path, run } = repositoryWithMain({ files: { "tracked.txt": "checkout\n" } });
  const active = accepted(await Keis.of(await Repo.at(path)).bind({ terms: document() }));
  assert.ok(active.worktreePath);
  const managed = dirname(active.worktreePath);
  const empty = join(managed, "empty");
  const linked = join(managed, "linked");
  const occupied = join(managed, "occupied");
  const registered = join(managed, "registered");
  const outside = join(path, "outside");
  mkdirSync(empty);
  mkdirSync(outside);
  mkdirSync(occupied);
  writeFileSync(join(occupied, ".keep"), "foreign bytes\n");
  symlinkSync(outside, linked, "junction");
  run(["worktree", "add", "--quiet", "--detach", registered]);
  unlinkSync(join(registered, ".git"));
  unlinkSync(join(registered, "tracked.txt"));

  const invocation = Keiyaku.for({ cwd: path, environment: {} });
  const value = await invocation.reconcile();
  const warnings = [linked, occupied, registered].map((entry) => `orphan worktree retained: ${entry}`);
  assert.deepEqual(value, { kind: "world", orphanWorktreesRemoved: [empty], warnings });
  const completion = { kind: "returned", value } as const;
  assert.equal(classifyVerb("reconcile", completion), "accepted");
  const text = renderVerb("reconcile", {}, completion, { columns: 120, color: false });
  assert.ok(text.includes(`  worktree removed  ${empty}`), text);
  assert.ok(text.includes(warnings[1]!), text);
  assert.equal(existsSync(empty), false);
  assert.equal(lstatSync(linked).isSymbolicLink(), true);
  assert.equal(existsSync(outside), true);
  assert.equal(readFileSync(join(occupied, ".keep"), "utf8"), "foreign bytes\n");
  assert.equal(existsSync(registered), true);
  assert.equal(readFileSync(join(active.worktreePath, "tracked.txt"), "utf8"), "checkout\n");
  assert.deepEqual(await invocation.reconcile(), { kind: "world", warnings });
});

test("world reconciliation does not remove empty directories through a linked managed root", async () => {
  const { path } = repositoryWithMain();
  const outside = join(path, "outside");
  const empty = join(outside, "empty");
  const managed = join(path, ".keiyaku", "wt");
  mkdirSync(empty, { recursive: true });
  mkdirSync(dirname(managed));
  symlinkSync(outside, managed, "junction");
  const result = await Keis.of(await Repo.at(path)).reconcile({});
  assert.equal(result.kind, "world");
  assert.match(result.warnings?.[0] ?? "", /orphan worktree scan skipped/u);
  assert.equal(existsSync(empty), true);
});

test("a later Heart discovery failure preserves an orphan-only world receipt", async () => {
  const { path } = repositoryWithMain();
  const cwd = await World.at(path);
  const heartRoot = akumaRunRoot(cwd);
  mkdirSync(dirname(heartRoot), { recursive: true });
  writeFileSync(heartRoot, "not a run directory");
  const empty = join(cwd, ".keiyaku", "wt", "empty");
  const file = join(dirname(empty), "file");
  mkdirSync(empty, { recursive: true });
  writeFileSync(file, "foreign bytes\n");

  await assert.rejects(Keiyaku.for({ cwd, environment: {} }).reconcile(), (error) => {
    assert.ok(isKeiyakuError(error));
    assert.match(error.message, /ENOTDIR/u);
    assert.deepEqual(error.outcome, {
      kind: "world",
      orphanWorktreesRemoved: [empty],
      warnings: [`orphan worktree retained: ${file}`],
    });
    return true;
  });
  assert.equal(existsSync(empty), false);
  assert.equal(readFileSync(file, "utf8"), "foreign bytes\n");
});

test("Akuma reconcile ignores an unused Repo, but still refuses globs and hook retry", async (t) => {
  const cwd = await World.at(temporaryDirectory(t, "keiyaku-reconcile-heart-"));
  const { id } = await bornLineageAkuma({ root: cwd, akumaName: "worker", draw: "1234abcd", createdAt: "2026-10-30T00:00:00.000Z" });
  const repo = join(cwd, "no-such-repo");
  const invocation = Keiyaku.for({ cwd, repo, environment: {} });
  assert.deepEqual(await invocation.reconcile({ selector: id }), { kind: "akuma", akumaId: id });
  const cli = await runCli(["reconcile", "--repo", repo, id, "--json"], { cwd });
  assert.equal(cli.exit, 0, cli.stderr);
  assert.deepEqual(JSON.parse(cli.stdout), { kind: "akuma", akumaId: id });

  await assert.rejects(invocation.reconcile({ selector: "aku/*/*" }), /expected a Contract ID, Akuma ID or alias/u);
  const invalid = await runCli(["reconcile", "@legacy", "--repo", repo, "--retry-hooks"], { cwd: join(cwd, "missing") });
  assert.notEqual(invalid.exit, 0);
  assert.match(invalid.stderr, /only valid for Contract/u);
});

test("create hooks stop at the first failure and receipts only report completed commands in this invocation", async () => {
  const repository = repositoryWithMain();
  const repo = await Repo.at(repository.path);
  const terms = document().replace("src/**", "src/index.ts");
  const plain = accepted(await Keis.of(repo).bind({ terms }));
  assert.equal("createHooks" in plain, false);
  const modelBind = (value: typeof plain) =>
    modelOutputSchemas.bind.parse(modelToolOutput("bind", { kind: "returned", value }, "accepted").structuredContent);
  assert.equal("createHooks" in modelBind(plain), false);

  const blocker = join(repository.path, ".git", "block-hook");
  const trace = join(repository.path, ".git", "create-hooks");
  const create = (failPrepare = false) => ["prepare", "finish"].map((name) => ({
    name, timeoutMs: 10_000,
    argv: [process.execPath, "-e", `
      const fs = require('node:fs');
      const [trace, blocker, name] = process.argv.slice(1);
      fs.appendFileSync(trace, name + '\\n');
      if (${failPrepare && name === "prepare"} || (fs.existsSync(blocker) && fs.readFileSync(blocker, 'utf8') === name)) {
        console.error(name + ' failed');
        process.exit(7);
      }
    `, trace, blocker, name],
  }));
  const withHooks = async (failPrepare = false) => {
    writeFileSync(join(repository.path, ".keiyaku", "settings.json"), JSON.stringify({ worktree: { create: create(failPrepare) } }));
    const settings = await Settings.load({ cwd: repository.path, home: join(repository.path, ".git", "isolated-home") });
    return Keis.of(repo, { settings });
  };
  const failed = accepted(await (await withHooks(true)).bind({ terms }));
  assert.ok(failed.worktreePath && existsSync(failed.worktreePath));
  assert.equal(failed.worktreePath, await appointedWorktreePath(await cachedRepositoryAt(repository.path), failed.contractId));
  const lag = failed.errors?.find((line) => line.includes("worktree-hook-failed"));
  assert.ok(lag);
  for (const evidence of ["create", failed.worktreePath, "prepare", "exit 7", "prepare failed"]) assert.ok(lag.includes(evidence), lag);
  assert.equal(readFileSync(trace, "utf8"), "prepare\n");
  const contracts = await withHooks();
  const retried = await contracts.reconcile({ contract: failed.contractId, retryHooks: true });
  assert.equal(retried.kind, "contract");
  assert.equal(retried.errors, undefined);
  assert.equal(readFileSync(trace, "utf8"), "prepare\nprepare\nfinish\n");

  const bound = accepted(await contracts.bind({ terms }));
  const { contractId, worktreePath } = bound;
  assert.ok(worktreePath);
  assert.deepEqual(bound.createHooks, ["prepare", "finish"]);
  assert.deepEqual(modelBind(bound).createHooks, bound.createHooks);

  writeFileSync(blocker, "finish");
  assert.deepEqual(await contracts.reconcile({ contract: contractId }), { kind: "contract", contractId });
  assert.deepEqual(await contracts.reconcile({}), { kind: "world" });

  const partial = await contracts.reconcile({ contract: contractId, retryHooks: true });
  assert.equal(partial.kind, "contract");
  assert.deepEqual(partial.effects, [{ kind: "worktree-hooks", phase: "create", path: worktreePath, hooks: ["prepare"] }]);
  assert.match(partial.errors?.[0] ?? "", /worktree-hook-failed: .*: create: finish: .*exit.*7/iu);
});

test("delivery from an appointed worktree reconciles accepted dependents after removing that worktree", async () => {
  const repository = repositoryWithMain();
  const contracts = Keis.of(await Repo.at(repository.path));
  const first = accepted(await contracts.bind({ terms: document(), target: null, gates: [] }));
  const second = accepted(await contracts.bind({
    terms: document(), target: null, gates: [], after: [first.contractId],
  }));
  assert.ok(first.worktreePath && second.worktreePath);
  const pending = accepted(await second.kei.deliver());
  assert.notEqual(pending.placement?.placed, true);
  assert.equal(existsSync(second.worktreePath), true);

  const fromWorktree = Keis.of(await Repo.at(first.worktreePath)).kei(first.contractId);
  const delivered = accepted(await fromWorktree.deliver());
  assert.equal(delivered.placement?.placed, true);
  assert.equal(delivered.errors, undefined);
  assert.equal((await second.kei.state())?.terminal?.kind, "claimed");
  assert.equal(existsSync(first.worktreePath), false);
  assert.equal(existsSync(second.worktreePath), false);
});

test("world reconciliation settles each Contract before its own removal, even when another cleanup lags", async () => {
  const repository = repositoryWithMain();
  const repo = await Repo.at(repository.path);
  const debts = Debts.of(await World.at(repository.path));
  const firstDebt = await debts.add({ title: "First reconcile debt" });
  const secondDebt = await debts.add({ title: "Second reconcile debt" });
  assert.ok(firstDebt.kind === "accepted" && secondDebt.kind === "accepted");
  const debtIds = [firstDebt.id, secondDebt.id];
  const debtPaths = debtIds.map((id) => join(repository.path, ".keiyaku", "debts", `${id.slice(5)}.md`));
  const marker = join(repository.path, ".git", "world-ready");
  const log = join(repository.path, ".git", "world-cleanup");
  const failOnce = join(repository.path, ".git", "world-fail-first");
  const members = Keis.of(repo);
  const unchanged = accepted(await members.bind({ terms: document(), gates: ["reviewed"] }));
  const claimed = [];
  const destroy = {
    name: "witness settlement",
    timeoutMs: 10_000,
    argv: [
      process.execPath,
      "-e",
      [
        'const fs = require("node:fs");',
        `if (!fs.existsSync(${JSON.stringify(marker)})) process.exit(7);`,
        `const paths = ${JSON.stringify(debtPaths)};`,
        'const done = paths.map((path) => /^state: done$/m.test(fs.readFileSync(path, "utf8")));',
        `fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify([process.cwd(), done]) + "\\n");`,
        `if (!fs.existsSync(${JSON.stringify(failOnce)})) { fs.writeFileSync(${JSON.stringify(failOnce)}, "failed"); process.exit(8); }`,
      ].join(" "),
    ],
  };
  writeFileSync(
    join(repository.path, ".keiyaku", "settings.json"),
    JSON.stringify({ worktree: { destroy: [destroy] } }),
  );
  const settings = await Settings.load({ cwd: repository.path, home: join(repository.path, ".git", "isolated-home") });
  const contracts = Keis.of(repo, { settings });
  for (const [index, debt] of debtIds.entries()) {
    const bound = accepted(await contracts.bind({ terms: document(), debt, gates: [], target: null }));
    const worktreePath = bound.worktreePath;
    assert.ok(worktreePath);
    const file = debtPaths[index]!;
    renameSync(file, `${file}.pending`);
    try {
      const delivery = accepted(await bound.kei.deliver());
      assert.equal(delivery.placement?.placed, true);
      assert.equal(existsSync(worktreePath), true);
    } finally {
      renameSync(`${file}.pending`, file);
    }
    claimed.push({ contractId: bound.contractId, worktreePath });
  }
  writeFileSync(marker, "ready\n");
  const report = await contracts.reconcile({});
  assert.equal(report.kind, "world");
  const rows = report.contracts ?? [];
  assert.equal(rows.length, 2);
  assert.ok(rows.every((row) => row.contractId !== unchanged.contractId));
  const [first, second] = rows;
  assert.ok(first && second);
  const firstIndex = claimed.findIndex((bound) => bound.contractId === first.contractId);
  const secondIndex = claimed.findIndex((bound) => bound.contractId === second.contractId);
  assert.ok(firstIndex >= 0 && secondIndex >= 0 && firstIndex !== secondIndex);
  const firstPath = claimed[firstIndex]!.worktreePath;
  const secondPath = claimed[secondIndex]!.worktreePath;
  const witnesses = readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((row) => JSON.parse(row));
  assert.deepEqual(witnesses, [
    [firstPath, debtIds.map((_, index) => index === firstIndex)],
    [secondPath, [true, true]],
  ]);
  assert.deepEqual(first.effects, [{ kind: "debt-settled", debtId: debtIds[firstIndex] }]);
  assert.match(first.errors?.[0] ?? "", /worktree-hook-failed/u);
  assert.equal(second.errors, undefined);
  assert.deepEqual(
    second.effects?.filter((effect) => effect.kind !== "ref"),
    [
      { kind: "debt-settled", debtId: debtIds[secondIndex] },
      { kind: "worktree-removed", path: secondPath },
    ],
  );
  assert.equal(existsSync(firstPath), true);
  assert.equal(existsSync(secondPath), false);

  const retried = await contracts.reconcile({ contract: first.contractId });
  assert.equal(retried.kind, "contract");
  assert.equal(retried.errors, undefined);
  assert.deepEqual(
    retried.effects?.filter((effect) => effect.kind !== "ref"),
    [{ kind: "worktree-removed", path: firstPath }],
  );
  assert.deepEqual(await contracts.reconcile({}), { kind: "world" });
});
