import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { Kei, Keis, Repo, World } from "../src/index.js";
import { main } from "../src/cli/main.js";
import { captureOutput, cliJson, runCli } from "./support/cli-fixtures.js";
import { makeGitRepository } from "./support/git.js";
import { accepted } from "./support/library-verbs.js";
import { temporaryDirectory } from "./support/process.js";
import { contractMarkdown } from "./support/markdown.js";
import { isolateUserHome } from "./support/user-home.js";

isolateUserHome();

test("show reads native bytes once for explicit Contract selection and refuses omission", async (t) => {
  const repository = makeGitRepository();
  t.after(() => rmSync(repository.path, { recursive: true, force: true }));
  repository.run(["commit", "--allow-empty", "--quiet", "-m", "initial"]);
  const repo = await Repo.at(repository.path);
  const library = Keis.of(repo);
  const bound = accepted(
    await library.bind({
      target: "main",
      gates: ["reviewed"],
      terms: contractMarkdown("Guidance read", {
        Intent: "Read native guidance and return admitted terms.",
        Design: "One owner",
        Region: "src/**",
      }),
    }),
  );
  const expected = await bound.kei.guidance();
  assert.equal(expected.kind, "present");
  if (expected.kind !== "present") assert.fail("missing native guidance");
  const read = t.mock.method(Kei.prototype, "guidance");
  const text = await runCli(["-C", repository.path, "show", bound.contractId], { environment: {} });
  assert.equal(text.exit, 0, text.stderr);
  assert.equal(text.stdout, expected.guidance.endsWith("\n") ? expected.guidance : `${expected.guidance}\n`);
  assert.equal(read.mock.callCount(), 1);
  const omitted = await runCli(["-C", bound.worktreePath!, "show"], { environment: {} });
  assert.equal(omitted.exit, 0, omitted.stderr);
  assert.equal(omitted.stdout, expected.guidance.endsWith("\n") ? expected.guidance : `${expected.guidance}\n`);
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

test("show preserves native absence", async (t) => {
  const repository = makeGitRepository();
  t.after(() => rmSync(repository.path, { recursive: true, force: true }));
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