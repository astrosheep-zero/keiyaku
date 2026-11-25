import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { cliJson } from "./support/cli-fixtures.js";
import { makeGitRepository } from "./support/git.js";
import { accepted, document } from "./support/library-verbs.js";
import type { DebtMutationResult, DebtShowResult, DebtUpdateResult } from "../src/debt/index.js";

test("real CLI shares one flat ledger across managed worktrees and nested invocation directories", async (t) => {
  const repository = makeGitRepository();
  t.after(() => rmSync(repository.path, { recursive: true, force: true }));
  repository.run(["commit", "--allow-empty", "--quiet", "-m", "initial"]);
  const environment = { ...process.env, HOME: repository.path, USERPROFILE: repository.path, KEIYAKU_HOME: join(repository.path, "empty-home") };
  const bound = await cliJson<{ kind: string; contractId: string; worktreePath: string }>(
    ["-C", repository.path, "bind", "--gates", "", "-"],
    { environment, readStdin: async () => document() },
  );
  assert.equal(bound.exit, 0, bound.stderr);
  const worktree = bound.value.worktreePath;
  const nested = join(worktree, "src");
  mkdirSync(nested, { recursive: true });
  const cli = resolve("build/src/cli/index.js");
  const added = accepted(JSON.parse(execFileSync(
    process.execPath, [cli, "-C", nested, "debt", "add", "Shared work", "--json"],
    { env: environment, encoding: "utf8" },
  )) as DebtMutationResult);
  assert.match(added.id, /^debt\/shared-work-[0-9a-f]+$/u);
  const child = accepted(JSON.parse(execFileSync(
    process.execPath, [cli, "-C", nested, "debt", "add", "Check shared work", "--needs", added.id, "--json"],
    { env: environment, encoding: "utf8" },
  )) as DebtMutationResult);
  const update = JSON.parse(execFileSync(
    process.execPath, [cli, "-C", repository.path, "debt", "update", added.id, "--state", "done", "--note", "finished", "--json"],
    { env: environment, encoding: "utf8" },
  )) as DebtUpdateResult;
  assert.equal(update.kind, "accepted");
  const shown = JSON.parse(execFileSync(
    process.execPath, [cli, "-C", nested, "show", child.id, "--json"],
    { env: environment, encoding: "utf8" },
  )) as DebtShowResult;
  assert.ok(shown.kind === "debt-complete" && shown.items[0]?.kind === "found");
  assert.deepEqual(shown.items[0].needs, [{ id: added.id, state: "done" }]);
  assert.ok(existsSync(join(repository.path, ".keiyaku", "debts", `${added.id.slice(5)}.md`)));
  assert.equal(existsSync(join(worktree, ".keiyaku", "debts")), false);
});


test("Debt stdin document and body use one acquisition and preserve empty clearing", async (t) => {
  const repository = makeGitRepository();
  t.after(() => rmSync(repository.path, { recursive: true, force: true }));
  const environment = { ...process.env, HOME: repository.path, KEIYAKU_HOME: join(repository.path, "home") };
  let reads = 0;
  const invoke = <T>(args: string[], bytes: string) => cliJson<T>(["-C", repository.path, ...args], {
    environment,
    readStdin: async () => { reads++; return bytes; },
  });
  const blank = await invoke(["debt", "add", "-"], "  ");
  assert.equal(blank.exit, 64);
  assert.equal(reads, 1);
  const added = await invoke<DebtMutationResult>(["debt", "add", "-"], "---\ntitle: Stdin debt\npriority: 1\n---\nInitial body");
  assert.equal(added.exit, 0);
  const id = accepted(added.value).id;
  const updated = await invoke<DebtUpdateResult>(["debt", "update", id, "--body", "-"], "");
  assert.equal(updated.exit, 0);
  assert.equal(updated.value.kind, "accepted");
  assert.equal(reads, 3);
  const shown = await cliJson<DebtShowResult>(["-C", repository.path, "show", id], { environment });
  assert.ok(shown.value.kind === "debt-complete" && shown.value.items[0]?.kind === "found");
  assert.equal(shown.value.items[0].body, undefined);
});
