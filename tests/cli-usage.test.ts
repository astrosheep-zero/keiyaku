import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { makeGitRepository } from "./support/git.js";
import { captureOutput } from "./support/cli-fixtures.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { main } from "../src/cli/main.js";

function runCli(cwd: string, argv: readonly string[], input?: string) {
  return spawnSync(
    process.execPath,
    [
      ...(import.meta.url.endsWith(".js") ? [] : ["--import", "tsx"]),
      fileURLToPath(
        new URL(import.meta.url.endsWith(".js") ? "../src/cli/index.js" : "../src/cli/index.ts", import.meta.url),
      ),
      "-C",
      cwd,
      ...argv,
    ],
    { encoding: "utf8", env: process.env, ...(input === undefined ? {} : { input }) },
  );
}

function builtCli(): string {
  return fileURLToPath(new URL(import.meta.url.endsWith(".js") ? "../src/cli/index.js" : "../build/src/cli/index.js", import.meta.url));
}

test("invalid spawn options and blank stdin refuse before establishing a World", async (context) => {
  for (const [argv, reason] of [
    [["spawn", "worker", "--workdir", "missing", "prompt"], /workdir is not an existing directory: missing/u],
    [["spawn", "!!!", "prompt"], /invalid akumaName/u],
    [["spawn", "worker", "--alias", "@!", "prompt"], /invalid spawn alias/u],
  ] as const) {
    const root = mkdtempSync(join(tmpdir(), "keiyaku-spawn-invalid-"));
    context.after(() => rmSync(root, { recursive: true, force: true }));
    const result = await captureOutput(() => main(["-C", root, ...argv]));
    assert.equal(result.exit, 64);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, reason);
    assert.equal(existsSync(join(root, ".keiyaku")), false);
  }
  const repository = makeGitRepository();
  try {
    const result = runCli(repository.path, ["bind", "-"], " \n\t");
    assert.equal(result.status, 64);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /^\u00d7 usage  keiyaku bind$/mu);
    assert.match(result.stderr, /  reason  bind requires a nonblank stdin document/u);
    assert.match(result.stderr, /  accepts  keiyaku bind /u);
    assert.match(result.stderr, /  help  keiyaku bind --help/u);
    assert.equal(existsSync(join(repository.path, ".keiyaku")), false);
  } finally {
    rmSync(repository.path, { recursive: true, force: true });
  }
});

test("only an owned --json flag frames a parse refusal as JSON", async () => {
  const incompleteEdit = ["debt", "update", "debt/example", "--old", "--json"];
  const text = await captureOutput(() => main(incompleteEdit));
  assert.equal(text.exit, 64);
  assert.equal(text.stdout, "");
  assert.match(text.stderr, /--old and --new must be paired/u);
  const json = await captureOutput(() => main([...incompleteEdit, "--json"]));
  assert.equal(json.exit, 64);
  assert.equal(json.stderr, "");
  assert.match(JSON.parse(json.stdout).diagnostic, /--old and --new must be paired/u);
});

test("a closed stdout pipe during a blocked large write exits silently", async (context) => {
  const root = mkdtempSync(join(tmpdir(), "keiyaku-cli-pipe-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const added = runCli(root, ["debt", "add", "-", "--json"], `---\ntitle: Title\n---\n\n${"x".repeat(500_000)}`);
  assert.equal(added.status, 0, added.stderr ?? added.error?.message);
  const id = JSON.parse(added.stdout).id as string;
  const child = spawn(process.execPath, [builtCli(), "show", id, "--json"], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr?.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
  let exitCode: number | null | undefined;
  let exitError: Error | undefined;
  const settled = new Promise<void>((resolve) => {
    child.once("close", (code) => { exitCode = code; resolve(); });
    child.once("error", (error) => { exitError = error; resolve(); });
  });
  await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
  await new Promise((resolve) => setTimeout(resolve, 250));
  child.stdout?.destroy();
  await settled;
  assert.equal(exitError, undefined, exitError?.message);
  assert.equal(exitCode, 0);
  assert.equal(stderr, "");
});

test("usage diagnostics name the deepest scope and leaf without touching authority", async (context) => {
  const root = mkdtempSync(join(tmpdir(), "keiyaku-akuma-not-found-"));
  mkdirSync(join(root, ".keiyaku"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const id = "aku/intern/33dd4670";
  const absentId = runCli(root, ["status", id]);
  assert.equal(absentId.status, 1);
  assert.equal(absentId.stdout, "");
  assert.match(absentId.stderr, /reason  Akuma not found/u);
  assert.ok(absentId.stderr.includes(id));
  assert.ok(absentId.stderr.includes("keiyaku status --help"));

  const debt = await captureOutput(() => main(["debt", "nonsense"]));
  assert.equal(debt.exit, 64);
  assert.equal(debt.stdout, "");
  assert.equal(
    debt.stderr,
    [
      "\u00d7 usage  keiyaku debt",
      "  given  nonsense",
      "  accepts  keiyaku debt <command> ...",
      "  help  keiyaku debt --help",
      "",
    ].join("\n"),
  );
  const leaf = await captureOutput(() => main(["bind", "--debt"]));
  assert.equal(leaf.exit, 64);
  assert.match(leaf.stderr, /\u00d7 usage  keiyaku bind/u);
  assert.match(leaf.stderr, /  reason  --debt requires a value/u);
  assert.match(leaf.stderr, /  accepts  keiyaku bind /u);
  assert.match(leaf.stderr, /  help  keiyaku bind --help/u);
  assert.doesNotMatch(leaf.stderr, /Contract \u2014 standing acceptance/u);
  const rootRefusal = await captureOutput(() => main(["--repo", "/one", "--repo", "/two", "status"]));
  assert.equal(rootRefusal.exit, 64);
  assert.equal(
    rootRefusal.stderr,
    [
      "\u00d7 usage  keiyaku",
      "  reason  --repo may appear only once",
      "  accepts  keiyaku <command> [options]",
      "  help  keiyaku --help",
      "",
    ].join("\n"),
  );
  const missingWorld = await captureOutput(() =>
    main(["-C", join(mkdtempSync(join(tmpdir(), "keiyaku-usage-")), "missing-world"), "nonsense"]),
  );
  assert.equal(missingWorld.exit, 64);
  assert.equal(missingWorld.stdout, "");
  assert.match(missingWorld.stderr, /^\u00d7 usage  keiyaku$/mu);
  assert.match(missingWorld.stderr, /^  given  nonsense$/mu);
  assert.doesNotMatch(missingWorld.stderr, /no Keiyaku world/u);
});

test("bare invocation and debt family print a help index instead of a usage refusal", async () => {
  for (const [argv, pattern] of [[[], /^keiyaku \u2014 /u], [["debt"], /debt <command>/u]] as const) {
    const result = await captureOutput(() => main(argv));
    assert.equal(result.exit, 0);
    assert.equal(result.stderr, "");
    assert.match(result.stdout, pattern);
    assert.doesNotMatch(result.stdout, /\u00d7 usage/u);
    if (argv.length === 0) assert.match(result.stdout, /^usage  keiyaku <command> \[options\]$/mu);
  }
});
