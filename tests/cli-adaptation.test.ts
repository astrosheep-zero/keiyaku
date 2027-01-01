import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { main } from "../src/cli/main.js";
import type { ContractId } from "../src/core/facts/types.js";
import { repositoryAt } from "../src/git/repository.js";
import { moveAlias } from "../src/alias/index.js";
import { parseAkumaAlias } from "../src/identity/selector.js";
import { Akumas, Keis, Repo, World, type AkumaList, type BindOutcome, type DeliverOutcome, type VerifyOutcome } from "../src/index.js";
import { bornLineageAkuma } from "./support/akuma-fixtures.js";
import { captureOutput, cliJson, runCli } from "./support/cli-fixtures.js";
import { appointedWorktreePath, makeGitRepository, observeContract, repositoryWithCommit } from "./support/git.js";
import { accepted, commitCandidate, document, repositoryWithMain } from "./support/library-verbs.js";
import { contractMarkdown } from "./support/markdown.js";
import { temporaryDirectory } from "./support/process.js";
import { isolateUserHome } from "./support/user-home.js";

isolateUserHome();

test("show returns native guidance bytes and resolves only the appointed worktree", async () => {
  const repository = repositoryWithMain();
  const library = Keis.of(await Repo.at(repository.path));
  const terms = contractMarkdown("Guidance read", { Intent: "Read native guidance and return admitted terms.", Design: "One owner", Region: "src/**" });
  const bound = accepted(await library.bind({ target: "main", gates: ["reviewed"], terms }));
  const expected = `${terms}\n`;
  assert.deepEqual(await bound.kei.guidance(), { kind: "present", guidance: expected });
  for (const args of [["-C", repository.path, "show", bound.contractId], ["-C", bound.worktreePath!, "show"]]) {
    const shown = await runCli(args, { environment: {} });
    assert.equal(shown.exit, 0, shown.stderr);
    assert.equal(shown.stdout, expected);
  }
  const statusOmitted = await runCli(["-C", bound.worktreePath!, "status"], { environment: {} });
  assert.equal(statusOmitted.exit, 0, statusOmitted.stderr);
  assert.match(statusOmitted.stdout, new RegExp(bound.contractId, "u"));
  const outside = await captureOutput(() => main(["-C", repository.path, "show"]));
  assert.equal(outside.exit, 64);
});

test("edge refusals and failed waits preserve native absence and JSON receipts before I/O", async (t) => {
  const root = temporaryDirectory(t, "keiyaku-cli-edge-");
  await World.at(root);
  const missing = await cliJson<{ kind: string }>(["-C", root, "wait", "aku/worker/1234abcd", "--duration", "0ms"], { environment: {} });
  assert.equal(missing.exit, 3);
  assert.equal(missing.value.kind, "wait");
  const invalid = await cliJson<{ disposition: string; category: string }>(["-C", root, "kill", "invalid"], { environment: {} });
  assert.equal(invalid.exit, 64);
  assert.equal(invalid.value.disposition, "usage");
  assert.equal(invalid.value.category, "invalid-input");
  const untouched = temporaryDirectory(t, "keiyaku-cli-cancel-");
  const controller = new AbortController();
  controller.abort(new Error("cancelled by caller"));
  const cancelled = await cliJson<{ disposition: string }>(["-C", untouched, "debt", "add", "never written"], { environment: {}, signal: controller.signal });
  assert.equal(cancelled.exit, 3);
  assert.equal(cancelled.value.disposition, "failed");
  assert.equal(existsSync(join(untouched, ".keiyaku")), false);
  const unknownRoot = temporaryDirectory(t, "keiyaku-cli-unknown-");
  const refused = await captureOutput(() => main(["-C", unknownRoot, "ask", "@worker", "prompt", "--json"]));
  assert.equal(refused.exit, 64);
  const refusal = JSON.parse(refused.stdout) as { disposition: string; diagnostic: string };
  assert.equal(refusal.disposition, "usage");
  assert.equal(refusal.diagnostic, "unknown command: ask");
  assert.equal(existsSync(join(unknownRoot, ".keiyaku")), false);
  const repository = makeGitRepository();
  const absent = await cliJson(["-C", repository.path, "show", "kei/missing"], { environment: {} });
  assert.equal(absent.exit, 1);
  assert.deepEqual(absent.value, { kind: "missing", id: "kei/missing" });
  const missingContract = await cliJson(["-C", repository.path, "status", "kei/missing"], { environment: {} });
  assert.equal(missingContract.exit, 1, missingContract.stderr);
  assert.deepEqual(missingContract.value, { kind: "contract-missing", id: "kei/missing" });
});

function cliBind(path: string, args: readonly string[], terms = document()) {
  return cliJson<BindOutcome>(["-C", path, "bind", ...args, "-"], { environment: {}, readStdin: async () => terms });
}

async function boundTarget(path: string, id: ContractId) {
  return (await observeContract(await repositoryAt(path), id)).state?.coordinates.target;
}

function writeGateBundles(path: string, bundles: Readonly<Record<string, readonly string[]>>): void {
  mkdirSync(join(path, ".keiyaku"), { recursive: true });
  writeFileSync(
    join(path, ".keiyaku", "settings.json"),
    JSON.stringify({
      gates: Object.fromEntries(Object.entries(bundles).map(([name, gates]) => [name, { kind: "bundle", gates }])),
    }),
  );
}

test("bind selection preserves explicit identity, worktree context, mixed gate bundles, and target escape", async () => {
  const raw = repositoryWithMain();
  await assert.rejects(
    () => runCli(["-C", raw.path, "bind", "--target", "main", "--no-target", "-"]),
    /--target and --no-target are mutually exclusive/u,
  );
  const parent = accepted((await cliBind(raw.path, ["--gates", ""])).value).contractId;
  const child = accepted((await cliBind(raw.path, ["--gates", "", "--target", parent])).value);
  const target = await boundTarget(raw.path, child.contractId);
  assert.ok(typeof target === "object" && target !== null, "missing typed target");
  assert.equal(target.contractId, parent);
  assert.equal(child.target, parent);
  const malformed = await cliBind(raw.path, ["--gates", "", "--target", "kei/"]);
  assert.equal(malformed.value.kind, "refused");
  assert.equal(malformed.value.reason.kind, "invalid-target");
  raw.run(["branch", "kei/example"]);
  const branch = accepted((await cliBind(raw.path, ["--gates", "", "--target", "refs/heads/kei/example"])).value);
  assert.equal(await boundTarget(raw.path, branch.contractId), "refs/heads/kei/example");

  const linked = join(raw.path, "linked-worktree");
  raw.run(["worktree", "add", "--quiet", "-b", "feature", linked]);
  const linkedBound = accepted((await cliBind(linked, ["--gates", ""])).value);
  assert.equal(await boundTarget(raw.path, linkedBound.contractId), "refs/heads/feature");

  const gates = repositoryWithMain();
  writeGateBundles(gates.path, {
    default: ["verified"],
    strict: ["reviewed", "verified"],
    custom: ["security-audited"],
  });
  const repository = await repositoryAt(gates.path);
  const mixed = accepted(
    (await cliBind(gates.path, ["--gates", "reviewed,strict,custom,reviewed"], document("exit 0"))).value,
  ).contractId;
  const observedGates = async () => (await observeContract(repository, mixed)).state?.terms.gates;
  assert.deepEqual(await observedGates(), ["reviewed", "verified", "security-audited"]);
  await runCli(["-C", gates.path, "amend", mixed, "--reason", "Clear acceptance gates", "--gates", ""], {
    environment: {},
    readStdin: async () => {
      throw new Error("gate-only amend must not read stdin");
    },
  });
  assert.deepEqual(await observedGates(), []);

  const rejected = repositoryWithMain();
  const refs = () => rejected.run(["for-each-ref", "--format=%(refname) %(objectname)"]);
  const before = refs();
  const unknownGate = await runCli(["-C", rejected.path, "bind", "--gates", "reveiw", "-"], {
    environment: { KEIYAKU_HOME: join(rejected.path, "empty-home") },
    readStdin: async () => document(),
  });
  assert.notEqual(unknownGate.exit, 0);
  assert.match(unknownGate.stderr, /Unknown gate 'reveiw'\. Known gate names: reviewed, verified/u);
  assert.equal(refs(), before);
});

test("status resolves @alias only as Akuma and listings read no incidental Debt authority", async (t) => {
  const repository = repositoryWithCommit();
  const repo = await Repo.at(repository.path);
  const world = await World.at(repository.path);
  const bound = accepted(await Keis.of(repo).bind({ terms: document(), target: null, gates: ["reviewed"] }));
  const name = `@${bound.contractId.slice(4)}`;
  const missingAlias = await cliJson<{ disposition: string; diagnostic: string }>(["-C", world, "status", name], { environment: {} });
  assert.equal(missingAlias.exit, 1, missingAlias.stderr);
  assert.equal(missingAlias.value.disposition, "refused");
  assert.match(missingAlias.value.diagnostic, /unknown Akuma alias/u);
  const born = await bornLineageAkuma({ root: world, akumaName: "worker", draw: "a0000001", createdAt: "2026-08-09T00:00:00.000Z" });
  await moveAlias({ world, alias: parseAkumaAlias(name), akumaId: born.id });
  repository.run(["update-ref", "refs/heads/keiyaku-state", "HEAD"]);
  const readableAlias = await cliJson<{ kind: string; id: string }>(["-C", world, "status", name], { environment: {} });
  assert.equal(readableAlias.exit, 0, readableAlias.stderr);
  assert.equal(readableAlias.value.kind, "akuma");
  assert.equal(readableAlias.value.id, born.id);
  const unresolved = await cliJson<{ disposition: string; diagnostic: string }>(["-C", world, "status", "@unknown"], { environment: {} });
  assert.equal(unresolved.exit, 1, unresolved.stderr);
  assert.equal(unresolved.value.disposition, "refused");
  assert.match(unresolved.value.diagnostic, /unknown Akuma alias/u);

  const listWorld = await World.at(temporaryDirectory(t, "cli-owner-list-"));
  for (let index = 0; index < 4; index += 1)
    await bornLineageAkuma({ root: listWorld, akumaName: "worker", draw: index.toString(16).padStart(8, "0"), createdAt: `2026-08-09T00:00:0${index}.000Z` });
  const owner = await Akumas.of(listWorld).list({ limit: 2, selection: "all" });
  await moveAlias({ world: listWorld, alias: parseAkumaAlias("@recent"), akumaId: owner.rows![0]!.id });
  mkdirSync(join(listWorld, ".keiyaku", "debts"), { recursive: true });
  writeFileSync(join(listWorld, ".keiyaku", "debts", "bad.md"), "not Debt authority\n");
  const listed = await cliJson<AkumaList>(["-C", listWorld, "ls", "aku", "--limit", "2"], { environment: {} });
  assert.equal(listed.exit, 0, listed.stderr);
  assert.deepEqual(listed.value.rows?.map((row) => row.id), owner.rows!.map((row) => row.id));
  assert.equal(listed.value.more, true);
  assert.deepEqual(listed.value.rows![0]!.aliases, ["@recent"]);
});

async function bindVerifiedCandidate(scripts: readonly string[]) {
  const raw = repositoryWithMain();
  writeGateBundles(raw.path, { default: ["verified"] });
  const terms = contractMarkdown("CLI verification", {
    Intent: "Execute explicit checks on request and retain each requirement's independent evidence.",
    Design: "Invoke the public Contract operation once.",
    Region: "src/**",
    Verification: scripts.map((script) => `~~~bash timeout=5m\n${script}\n~~~`).join("\n\n"),
  });
  const id = accepted((await cliBind(raw.path, ["--target", "refs/heads/main"], terms)).value).contractId;
  const repository = await repositoryAt(raw.path);
  const worktree = await appointedWorktreePath(repository, id);
  commitCandidate(raw, worktree);
  return { raw, id, worktree, repository };
}

test("contextual verify accumulates selected checks and completes an already delivered candidate", async () => {
  const { raw, id, worktree, repository } = await bindVerifiedCandidate(["printf 'first-live-output\\n'", "true"]);
  const delivered = accepted((await cliJson<DeliverOutcome>(["-C", raw.path, "deliver", id], { environment: {} })).value);
  assert.ok(delivered.placement?.placed === false && delivered.placement.reason === "gates-unsatisfied");
  const first = await cliJson<VerifyOutcome>(["-C", worktree, "verify", "--index", "1"], { environment: {} });
  const value = accepted(first.value);
  assert.equal(first.stderr, "", "JSON emits no text activity");
  assert.equal(value.checks.length, 1);
  assert.equal(value.checks[0]?.index, 1);
  assert.equal(value.snapshot, delivered.integration);
  assert.ok(value.placement?.placed === false && value.placement.reason === "gates-unsatisfied");
  if (value.placement?.placed !== false || value.placement.reason !== "gates-unsatisfied") assert.fail("missing unmet requirement");
  assert.deepEqual(value.placement.unmet.map((item) => item.state), ["missing"]);
  const second = accepted((await cliJson<VerifyOutcome>(["-C", worktree, "verify", "--index", "2"], { environment: {} })).value);
  assert.equal(second.snapshot, value.snapshot);
  assert.equal(second.placement?.placed, true);
  if (second.placement?.placed !== true) assert.fail("candidate did not land");
  assert.equal(second.placement.after, delivered.integration);
  assert.equal((await observeContract(repository, id)).state?.terminal?.kind, "claimed");
  assert.equal(existsSync(worktree), false);
});
