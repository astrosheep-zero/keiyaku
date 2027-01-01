import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { Keis, Repo } from "../src/index.js";
import { GIT_REF } from "../src/git/repository.js";
import type { DebtDoctorReport, DebtList, DebtMutationResult, DebtShowResult, DebtUpdateResult } from "../src/debt/index.js";
import { cliJson, runCli } from "./support/cli-fixtures.js";
import { accepted, commitCandidate, document, repositoryWithMain } from "./support/library-verbs.js";
import { isolateUserHome } from "./support/user-home.js";
import { temporaryDirectory } from "./support/process.js";

isolateUserHome();

test("Debt CLI shares the worktree World and reads stdin once per document, patch, or body", async (t) => {
  const repository = repositoryWithMain();
  const home = temporaryDirectory(t, "debt-cli-home-");
  let cwd = repository.path;
  let reads = 0;
  const run = <T>(args: string[], stdin?: string) => cliJson<T>(args, {
    cwd,
    environment: { HOME: home, USERPROFILE: home, KEIYAKU_HOME: home },
    readStdin: async () => {
      reads++;
      assert.notEqual(stdin, undefined, "flag-only invocation must not read stdin");
      return stdin!;
    },
  });
  const bound = await run<{ worktreePath: string }>(["bind", "--gates", "", "-"], document());
  assert.equal(bound.exit, 0, bound.stderr);
  const { worktreePath } = bound.value;
  cwd = join(worktreePath, "src");
  mkdirSync(cwd);
  const call = async <T>(args: string[], stdin?: string) => {
    const before = reads;
    const result = await run<T>(args, stdin);
    assert.equal(result.exit, 0, result.stderr);
    assert.equal(reads - before, stdin === undefined ? 0 : 1);
    return result.value;
  };
  const prerequisite = accepted(await call<DebtMutationResult>(["debt", "add", "Shared work", "--body", "-"], "piped body\n")).id;
  const before = reads;
  assert.equal((await run(["debt", "add", "-"], "  ")).exit, 64);
  assert.equal(reads - before, 1);
  const debt = accepted(await call<DebtMutationResult>(["debt", "add", "-"], "# Follow-up\n\nAlpha\nBeta\n")).id;
  accepted(await call<DebtUpdateResult>(["debt", "update", debt, "--needs", prerequisite, "--old", "Alpha", "--new", "First"]));
  accepted(await call<DebtUpdateResult>(["debt", "update", debt, "-"], JSON.stringify([{ oldText: "Beta", newText: "Second" }])));
  cwd = repository.path;
  accepted(await call<DebtUpdateResult>(["debt", "update", prerequisite, "--state", "done"]));
  const parent = await call<DebtShowResult>(["show", prerequisite]);
  assert.ok(parent.kind === "present");
  assert.equal(parent.body, "piped body\n");
  cwd = join(worktreePath, "src");
  const legacy = await run(["debt", "update", debt, "-"], '[{"old":"Second","new":"legacy"}]');
  assert.equal(legacy.exit, 64);
  const shown = await call<DebtShowResult>(["show", debt]);
  assert.ok(shown.kind === "present");
  assert.deepEqual(shown.needs, [{ id: prerequisite, state: "done" }]);
  assert.equal(shown.body, "First\nSecond\n");
  accepted(await call<DebtUpdateResult>(["debt", "update", debt, "--body", "-"], ""));
  const cleared = await call<DebtShowResult>(["show", debt]);
  assert.ok(cleared.kind === "present");
  assert.equal(cleared.body, undefined);
  assert.ok(existsSync(join(repository.path, ".keiyaku", "debts", `${debt.slice(5)}.md`)));
  assert.equal(existsSync(join(worktreePath, ".keiyaku", "debts")), false);
});

test("Debt CLI resolves active, accepted and abandoned Contract prerequisites", async () => {
  const repository = repositoryWithMain();
  const at = { cwd: repository.path };
  const keis = Keis.of(await Repo.at(repository.path));
  const bind = async (title: string) => accepted(await keis.bind({
    terms: document().replace("# Library verbs", `# ${title}`), target: "main", gates: [],
  }));
  const prerequisite = await bind("Accept this prerequisite");
  const abandoned = await bind("Abandon this prerequisite");
  const add = (title: string, need: string) => cliJson<DebtMutationResult>(["debt", "add", title, "--needs", need], at);
  const missing = await add("Missing prerequisite", "kei/missing");
  assert.equal(missing.exit, 1);
  assert.ok(missing.value.kind === "refused" && missing.value.reason === "invalid-graph");

  const { id } = accepted((await add("Follow-up", prerequisite.contractId)).value);
  const listed = async () => (await cliJson<DebtList>(["ls", "debt"], at)).value.rows;
  assert.deepEqual((await listed()).map((row) => [row.id, row.disposition]), [[id, "blocked"]]);
  const shown = async () => {
    const result = await runCli(["show", id], at);
    assert.equal(result.exit, 0, result.stderr);
    return result.stdout;
  };
  assert.ok((await shown()).includes(`needs ${prerequisite.contractId} · active`));
  commitCandidate(repository, prerequisite.worktreePath!);
  assert.equal(accepted(await prerequisite.kei.deliver()).placement?.placed, true);
  assert.equal((await listed())[0]?.disposition, "ready");
  assert.ok((await shown()).includes(`needs ${prerequisite.contractId} · accepted`));

  const update = await cliJson<DebtUpdateResult>(["debt", "update", id, "--needs", abandoned.contractId], at);
  assert.deepEqual(accepted(update.value).changes, ["needs"]);
  accepted(await abandoned.kei.abandon());
  assert.equal((await listed())[0]?.disposition, "blocked");
  assert.ok((await shown()).includes(`needs ${abandoned.contractId} · abandoned`));
});

test("an explicit non-Git Repo does not prevent a Debt update that needs no new proof", async (t) => {
  const repository = repositoryWithMain();
  const at = { cwd: repository.path };
  const { contractId } = accepted(await Keis.of(await Repo.at(repository.path)).bind({ terms: document(), gates: [] }));
  const original = await cliJson<DebtMutationResult>(["debt", "add", "Existing", "--needs", contractId], at);
  const { id } = accepted(original.value);
  const repo = ["--repo", temporaryDirectory(t, "debt-explicit-non-git-")];

  const updated = await cliJson<DebtUpdateResult>([...repo, "debt", "update", id, "--note", "Independent"], at);
  assert.equal(updated.exit, 0, updated.stderr);
  assert.deepEqual(accepted(updated.value).changes, ["note"]);
  const refused = await cliJson<DebtMutationResult>([...repo, "debt", "add", "Refused", "--needs", contractId], at);
  assert.equal(refused.exit, 1);
  assert.ok(refused.value.kind === "refused" && refused.value.reason === "invalid-graph");
});

test("Debt distinguishes unavailable private ref authority from proved absence", async (t) => {
  const repository = repositoryWithMain();
  const at = { cwd: repository.path };
  const { contractId } = accepted(await Keis.of(await Repo.at(repository.path)).bind({ terms: document(), gates: [] }));
  const original = await cliJson<DebtMutationResult>(["debt", "add", "Existing", "--needs", contractId], at);
  const { id } = accepted(original.value);
  const ref = join(repository.path, ".git", GIT_REF);
  const assertState = async (state: "unknown" | "missing", report: DebtDoctorReport) => {
    const shown = await cliJson<DebtShowResult>(["show", id], at);
    assert.equal(shown.value.kind, "present");
    assert.deepEqual(shown.value.needs, [{ id: contractId, state }]);
    const doctor = await cliJson<DebtDoctorReport>(["debt", "doctor"], at);
    assert.equal(doctor.exit, report.issues === undefined ? 0 : 3, doctor.stderr);
    assert.deepEqual(doctor.value, report);
  };
  await t.test("malformed", async () => {
    const bytes = readFileSync(ref);
    try {
      writeFileSync(ref, "malformed object ID\n");
      await assertState("unknown", { kind: "present" });
    } finally {
      writeFileSync(ref, bytes);
    }
  });
  await t.test("unreadable", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
    const mode = statSync(ref).mode & 0o777;
    try {
      chmodSync(ref, 0);
      assert.throws(() => readFileSync(ref), { code: "EACCES" });
      await assertState("unknown", { kind: "present" });
    } finally {
      chmodSync(ref, mode);
    }
  });
  repository.run(["update-ref", "-d", GIT_REF]);
  await assertState("missing", { kind: "present", issues: [{ kind: "missing-target", debtId: id, target: contractId }] });
});

test("Debt CLI refuses to borrow a Contract from outside the Debt World", async (t) => {
  const repository = repositoryWithMain();
  const { contractId } = accepted(await Keis.of(await Repo.at(repository.path)).bind({ terms: document(), gates: [] }));
  const standalone = temporaryDirectory(t, "debt-non-git-world-");
  const nested = join(repository.path, "nested");
  repository.run(["init", "--quiet", "-b", "main", nested]);
  for (const [cwd, coordinates] of [[standalone, []], [nested, ["--repo", repository.path]]] as const) {
    const result = await cliJson<DebtMutationResult>([...coordinates, "debt", "add", "Refused", "--needs", contractId], { cwd });
    assert.equal(result.exit, 1);
    assert.ok(result.value.kind === "refused" && result.value.reason === "invalid-graph");
    const list = await cliJson<DebtList>(["ls", "debt"], { cwd });
    assert.deepEqual(list.value.rows, []);
  }
});
