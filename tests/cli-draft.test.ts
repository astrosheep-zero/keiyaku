import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BindDraftError, preserveBindDraft } from "../src/cli/draft.js";
import { acquireContractRequest, runContractRequest } from "../src/cli/commands/contract.js";
import { resolveInvocationCoordinates } from "../src/cli/coordinates.js";
import { parseArgv } from "../src/cli/parse.js";
import { writeExecutionProgress, type CliRuntime } from "../src/cli/runtime.js";
import { cliExitCode } from "../src/cli/streams.js";
import { captureOutput, runCli } from "./support/cli-fixtures.js";
import { renderBindDraftReceipt } from "../src/cli/render/refusal.js";
import { renderVerb } from "../src/cli/render/verbs.js";
import { World, type WorldRoot } from "../src/world.js";
import { Keiyaku } from "../src/index.js";
import { document, repositoryWithMain } from "./support/library-verbs.js";

async function draftWorld(): Promise<WorldRoot> {
  return World.at(mkdtempSync(join(tmpdir(), "keiyaku-bind-draft-")));
}

test("bind draft preservation repairs corrupted content and renews equal receipt custody", async () => {
  const world = await draftWorld();
  const bytes = "same refused input\n";
  const first = await preserveBindDraft(world, bytes);
  if (first.path === undefined) throw new Error(first.warning);
  const path = resolve(world, first.path);
  writeFileSync(path, "corrupt");

  const repaired = await preserveBindDraft(world, bytes);
  assert.equal(repaired.path, first.path);
  assert.equal(readFileSync(path, "utf8"), bytes);

  const now = Date.now();
  const expired = new Date(now - 8 * 24 * 60 * 60 * 1_000);
  utimesSync(path, expired, expired);
  const renewed = await preserveBindDraft(world, bytes, now);
  assert.equal(renewed.path, first.path);
  await preserveBindDraft(world, "another failure\n", now + 1);
  assert.equal(readFileSync(path, "utf8"), bytes);
});

test("a successful draft write sweeps only expired content-addressed bind drafts", async () => {
  const world = await draftWorld();
  const directory = resolve(world, ".keiyaku/draft");
  mkdirSync(directory, { recursive: true });
  const expired = resolve(directory, `bind-${"0".repeat(64)}.md`);
  const unrelated = resolve(directory, "notes.md");
  writeFileSync(expired, "expired");
  writeFileSync(unrelated, "keep");
  const now = Date.now();
  utimesSync(expired, new Date(now - 8 * 24 * 60 * 60 * 1_000), new Date(now - 8 * 24 * 60 * 60 * 1_000));

  const receipt = await preserveBindDraft(world, "fresh\n", now);

  assert.notEqual(receipt.path, undefined);
  assert.equal(existsSync(expired), false);
  assert.equal(readFileSync(unrelated, "utf8"), "keep");
});

test("malformed bind terms fail as a document error before Repo discovery", async () => {
  const root = mkdtempSync(join(tmpdir(), "keiyaku-bind-document-"));
  try {
    const facet = Keiyaku.for({ cwd: root, environment: {} });
    await assert.rejects(facet.run("bind", { terms: "invalid markdown" }), {
      code: "contract-document", category: "invalid-input", message: /exactly one H1 title/u,
    });
    const badRegion = "# Work\n\n## Intent\nWork\n\n## Design\nDesign\n\n## Region\n../outside\n";
    await assert.rejects(facet.run("bind", { terms: badRegion }), { code: "contract-document" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CLI preserves malformed bind terms in the invocation directory without a Repo", async (context) => {
  const root = mkdtempSync(join(tmpdir(), "keiyaku-bind-draft-cli-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const markdown = "invalid markdown\n";
  const result = await runCli(["bind", "-"], {
    cwd: root,
    environment: {},
    readStdin: async () => markdown,
  });
  assert.equal(result.exit, 1);
  assert.match(result.stdout, /invalid document/iu);
  assert.doesNotMatch(result.stdout, /draft warning/u);
  const digest = createHash("sha256").update(markdown, "utf8").digest("hex");
  assert.equal(readFileSync(join(root, ".keiyaku", "draft", `bind-${digest}.md`), "utf8"), markdown);
  const json = await runCli(["bind", "-", "--json"], {
    cwd: root,
    environment: {},
    readStdin: async () => markdown,
  });
  const receipt = JSON.parse(json.stdout);
  assert.equal(json.exit, cliExitCode(receipt.disposition));
  assert.equal(receipt.disposition, "refused");
  assert.equal(receipt.code, "contract-document");
  assert.match(receipt.diagnostic, /H1/u);
  assert.ok(receipt.draft.path);
});

test("CLI bind reports an unknown gate as usage without writing a draft", async (context) => {
  const { path: cwd } = repositoryWithMain();
  context.after(() => rmSync(cwd, { recursive: true, force: true }));
  const result = await runCli(["bind", "-", "--gates", "reveiw", "--json"], {
    cwd,
    environment: { KEIYAKU_HOME: join(cwd, "empty-home") },
    readStdin: async () => document(),
  });
  const receipt = JSON.parse(result.stdout);
  assert.equal(result.exit, cliExitCode("usage"));
  assert.equal(receipt.disposition, "usage");
  assert.match(receipt.diagnostic, /Unknown gate 'reveiw'/u);
  assert.equal(receipt.draft, undefined);
  assert.equal(existsSync(join(cwd, ".keiyaku", "draft")), false);
});

test("BindDraftError keeps the original failure when draft custody is a warning", async (context) => {
  const world = await draftWorld();
  writeFileSync(resolve(world, ".keiyaku/draft"), "not a directory");
  const original = new TypeError("first diagnostic\nsecond diagnostic");
  const draft = await preserveBindDraft(world, "cannot persist\n");
  const error = new BindDraftError(original, draft);

  assert.equal(error.message, original.message);
  assert.equal(error.original, original);
  assert.equal(error.draft.path, undefined);
  assert.match(error.draft.warning ?? "", /could not be preserved/u);
  assert.match(renderBindDraftReceipt(error.draft), /^! draft warning  /u);

  const root = mkdtempSync(join(tmpdir(), "keiyaku-draft-coordinate-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const absent = join(root, "nonexistent-cwd");
  const early = await runCli(["-C", absent, "bind", "-"], {
    environment: {},
    readStdin: async () => "invalid markdown",
  });
  assert.equal(early.exit, 1);
  assert.match(early.stdout, /invalid document/iu);
  assert.match(early.stdout, /draft warning/u);
  assert.equal((early.stdout.match(/invocation cwd is not an existing directory/gu) ?? []).length, 1);
  assert.doesNotMatch(early.stdout, /× usage/u);
  assert.doesNotMatch(early.stdout, /draft  \.keiyaku\/draft\//u);
  assert.equal(existsSync(absent), false);

  const repository = repositoryWithMain();
  const facet = Keiyaku.for({ cwd: repository.path, environment: {}, home: root });
  const markdown = document();
  const refusal = await facet.run("bind", { terms: markdown, target: "missing-target" });
  assert.equal(refusal.kind, "refused");
  if (refusal.kind !== "refused") throw new Error("expected native bind refusal");
  assert.equal(refusal.reason.kind, "target-missing");
  for (const output of ["text", "json"] as const) {
    const parsed = parseArgv(["bind", "-", "--target", "missing-target", ...(output === "json" ? ["--json"] : [])]);
    if (
      !("command" in parsed) ||
      !("name" in parsed.command) ||
      parsed.command.name !== "bind" ||
      !("acquire" in parsed.command)
    )
      throw new Error("expected bind");
    const command = parsed.command;
    const runtime: CliRuntime = {
      environment: {},
      facet,
      recoveryCoordinates: { cwd: repository.path },
      readStdin: async () => markdown,
      draftWorld: async () =>
        (await resolveInvocationCoordinates({ processCwd: root, command }, { KEIYAKU_GIT_PATH: " " })).establishWorld(),
      signal: new AbortController().signal,
      progress: writeExecutionProgress,
    };
    const result = await captureOutput(async () =>
      cliExitCode(await runContractRequest(await acquireContractRequest(command, runtime), runtime)),
    );
    assert.equal(result.exit, 1);
    if (output === "json") {
      assert.deepEqual(JSON.parse(result.stdout), refusal);
    } else {
      const originalText: string = renderVerb(
        "bind", { terms: markdown, target: "missing-target" },
        { kind: "returned", value: refusal }, { columns: 100, color: false },
      );
      assert.ok(result.stdout.startsWith(`${originalText}\n`));
      assert.equal(result.stdout.split(originalText).length - 1, 1);
      assert.match(result.stdout, /draft warning/u);
      assert.equal((result.stdout.match(/KEIYAKU_GIT_PATH requires a nonblank value/gu) ?? []).length, 1);
      assert.doesNotMatch(result.stdout, /draft  \.keiyaku\/draft\//u);
    }
  }
});
