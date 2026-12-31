import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { main } from "../src/cli/main.js";
import type { ContractId } from "../src/core/facts/types.js";
import { repositoryAt } from "../src/git/repository.js";
import { Kei, Keis, Repo, World, type BindOutcome, type DeliverOutcome, type VerifyOutcome } from "../src/index.js";
import { captureOutput, cliJson, runCli } from "./support/cli-fixtures.js";
import { appointedWorktreePath, makeGitRepository, observeContract } from "./support/git.js";
import { accepted, commitCandidate, document, repositoryWithMain } from "./support/library-verbs.js";
import { contractMarkdown } from "./support/markdown.js";
import { temporaryDirectory } from "./support/process.js";
import { isolateUserHome } from "./support/user-home.js";

isolateUserHome();

test("show reads native bytes once for explicit Contract selection and refuses omission", async (t) => {
  const repository = repositoryWithMain();
  const repo = await Repo.at(repository.path);
  const library = Keis.of(repo);
  const terms = contractMarkdown("Guidance read", {
    Intent: "Read native guidance and return admitted terms.",
    Design: "One owner",
    Region: "src/**",
  });
  const bound = accepted(await library.bind({ target: "main", gates: ["reviewed"], terms }));
  const expected = `${terms}\n`;
  assert.deepEqual(await bound.kei.guidance(), { kind: "present", guidance: expected });
  const read = t.mock.method(Kei.prototype, "guidance");
  const text = await runCli(["-C", repository.path, "show", bound.contractId], { environment: {} });
  assert.equal(text.exit, 0, text.stderr);
  assert.equal(text.stdout, expected);
  assert.equal(read.mock.callCount(), 1);
  const omitted = await runCli(["-C", bound.worktreePath!, "show"], { environment: {} });
  assert.equal(omitted.exit, 0, omitted.stderr);
  assert.equal(omitted.stdout, expected);
  assert.equal(read.mock.callCount(), 2);
  const statusOmitted = await runCli(["-C", bound.worktreePath!, "status"], { environment: {} });
  assert.equal(statusOmitted.exit, 0, statusOmitted.stderr);
  assert.match(statusOmitted.stdout, new RegExp(bound.contractId, "u"));
  const outside = await captureOutput(() => main(["-C", repository.path, "show"]));
  assert.equal(outside.exit, 64);
});

test("wait uses the shared failed exit and input errors retain JSON receipts", async (t) => {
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
  const cancelled = await cliJson<{ disposition: string }>(["-C", untouched, "debt", "add", "never written"], {
    environment: {}, signal: controller.signal,
  });
  assert.equal(cancelled.exit, 3);
  assert.equal(cancelled.value.disposition, "failed");
  assert.equal(existsSync(join(untouched, ".keiyaku")), false);
});

test("show preserves native absence", async () => {
  const repository = makeGitRepository();
  const json = await cliJson(["-C", repository.path, "show", "kei/missing"], { environment: {} });
  assert.equal(json.exit, 1);
  assert.deepEqual(json.value, { kind: "missing", id: "kei/missing" });
});

test("CLI refuses ask as an unknown command before establishing a World", async (t) => {
  const root = temporaryDirectory(t, "keiyaku-cli-unknown-");
  const result = await captureOutput(() => main(["-C", root, "ask", "@worker", "prompt", "--json"]));
  assert.equal(result.exit, 64);
  const refusal = JSON.parse(result.stdout) as { disposition: string; diagnostic: string };
  assert.equal(refusal.disposition, "usage");
  assert.equal(refusal.diagnostic, "unknown command: ask");
  assert.equal(existsSync(join(root, ".keiyaku")), false);
});

function cliBind(path: string, args: readonly string[], terms = document()) {
  return cliJson<BindOutcome>(["-C", path, "bind", ...args, "-"], {
    environment: {},
    readStdin: async () => terms,
  });
}

async function boundTarget(path: string, id: ContractId) {
  return (await observeContract(await repositoryAt(path), id)).state?.coordinates.target;
}

function writeGateBundles(path: string, bundles: Readonly<Record<string, readonly string[]>>): void {
  const gates = Object.fromEntries(Object.entries(bundles).map(([name, gates]) => [name, { kind: "bundle", gates }]));
  mkdirSync(join(path, ".keiyaku"), { recursive: true });
  writeFileSync(join(path, ".keiyaku", "settings.json"), JSON.stringify({ gates }));
}

test("CLI refuses --target together with --no-target", async () => {
  const raw = repositoryWithMain();
  await assert.rejects(
    () => runCli(["-C", raw.path, "bind", "--target", "main", "--no-target", "-"]),
    /--target and --no-target are mutually exclusive/u,
  );
});

test("CLI selects a complete Contract identity and preserves the kei-named branch escape", async () => {
  const raw = repositoryWithMain();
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
});

test("an omitted target reads the explicit linked worktree coordinate, not the primary worktree", async () => {
  const raw = repositoryWithMain();
  const linked = join(raw.path, "linked-worktree");
  raw.run(["worktree", "add", "--quiet", "-b", "feature", linked]);
  const bound = accepted((await cliBind(linked, ["--gates", ""])).value);
  assert.equal(await boundTarget(raw.path, bound.contractId), "refs/heads/feature");
});

test("CLI binds mixed gate selections and amends to an explicit empty selection", async () => {
  const raw = repositoryWithMain();
  writeGateBundles(raw.path, {
    default: ["verified"],
    strict: ["reviewed", "verified"],
    custom: ["security-audited"],
  });
  const repository = await repositoryAt(raw.path);
  const mixed = accepted(
    (await cliBind(raw.path, ["--gates", "reviewed,strict,custom,reviewed"], document("exit 0"))).value,
  ).contractId;
  const gates = async () => (await observeContract(repository, mixed)).state?.terms.gates;
  assert.deepEqual(await gates(), ["reviewed", "verified", "security-audited"]);

  await runCli(["-C", raw.path, "amend", mixed, "--gates", ""], {
    environment: {},
    readStdin: async () => {
      throw new Error("gate-only amend must not read stdin");
    },
  });
  assert.deepEqual(await gates(), []);
});

test("CLI bind rejects unknown gate names without changing Contract authority", async () => {
  const raw = repositoryWithMain();
  const environment = { KEIYAKU_HOME: join(raw.path, "empty-home") };
  const refs = () => raw.run(["for-each-ref", "--format=%(refname) %(objectname)"]);
  const before = refs();
  const rejected = await runCli(["-C", raw.path, "bind", "--gates", "reveiw", "-"], {
    environment,
    readStdin: async () => document(),
  });
  assert.notEqual(rejected.exit, 0);
  assert.match(rejected.stdout, /Unknown gate 'reveiw'\. Known gate names: reviewed, verified/u);
  assert.equal(refs(), before);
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
  const delivered = accepted(
    (await cliJson<DeliverOutcome>(["-C", raw.path, "deliver", id], { environment: {} })).value,
  );
  assert.ok(delivered.placement?.placed === false && delivered.placement.reason === "gates-unsatisfied");
  const first = await cliJson<VerifyOutcome>(["-C", worktree, "verify", "--index", "1"], { environment: {} });
  const value = accepted(first.value);
  assert.equal(first.stderr, "", "JSON emits no text activity");
  assert.equal(value.checks.length, 1);
  assert.equal(value.checks[0]?.index, 1);
  assert.equal(value.snapshot, delivered.integration);
  assert.ok(value.placement?.placed === false && value.placement.reason === "gates-unsatisfied");
  if ((value.placement?.placed !== false || value.placement.reason !== "gates-unsatisfied")) assert.fail("missing unmet requirement");
  assert.deepEqual(
    value.placement.unmet.map((item) => item.state),
    ["missing"],
  );
  const second = accepted(
    (await cliJson<VerifyOutcome>(["-C", worktree, "verify", "--index", "2"], { environment: {} })).value,
  );
  assert.equal(second.snapshot, value.snapshot);
  assert.equal(second.placement?.placed, true);
  if (second.placement?.placed !== true) assert.fail("candidate did not land");
  assert.equal(second.placement.after, delivered.integration);
  assert.equal((await observeContract(repository, id)).state?.terminal?.kind, "claimed");
  assert.equal(existsSync(worktree), false);
});
