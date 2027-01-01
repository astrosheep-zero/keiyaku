import assert from "node:assert/strict";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { DebtMutationResult, DebtShowResult, DebtUpdateResult } from "../src/debt/index.js";
import { cliJson } from "./support/cli-fixtures.js";
import { accepted, document, repositoryWithMain } from "./support/library-verbs.js";
import { temporaryDirectory } from "./support/process.js";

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
