import { isKeiyakuError } from "../src/errors.js";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadPreparedArchetype } from "../src/akuma/archetype.js";
import { resolveProviderExecution } from "../src/akuma/providers/index.js";
import { cliJson, runCli } from "./support/cli-fixtures.js";
import { projectSettings, Settings } from "../src/settings.js";
import { Keis, Repo } from "../src/index.js";
import { KeiyakuError } from "../src/library/outcome.js";
import { accepted, commitCandidate, document, present, repositoryWithMain } from "./support/library-verbs.js";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "keiyaku-settings-"));
  const home = join(root, "home");
  const project = join(root, "project");
  mkdirSync(join(home, "akumas"), { recursive: true });
  mkdirSync(join(project, ".keiyaku"), { recursive: true });
  return { root, home, project, close: () => rmSync(root, { recursive: true, force: true }) };
}

type SettingsFixture = ReturnType<typeof fixture>;

function cliRuntime(value: SettingsFixture) {
  return { cwd: value.project, environment: { KEIYAKU_HOME: value.home } };
}

/** Load one akumaName through the same preparation and provider-admission composition publication uses. */
async function loadNamed(value: SettingsFixture, name: string) {
  const akumaName = await loadPreparedArchetype({
    name,
    home: value.home,
    settings: await Settings.load({ cwd: value.project, home: value.home }),
  });
  const adapter = await resolveProviderExecution(akumaName.provider);
  const admission = adapter.admitOptions(akumaName.options);
  if (admission.kind === "refused") throw new TypeError(admission.diagnostic);
  return { ...akumaName, options: admission.options };
}

test("Settings loads only explicit scope, shadows complete entries, and retains provenance", async (t) => {
  const value = fixture();
  t.after(value.close);
  const userSettings = join(value.home, "settings.json");
  const projectSettingsFile = join(value.project, ".keiyaku", "settings.json");
  writeFileSync(userSettings, JSON.stringify({
    sample: { shared: { user: true }, ["__proto__"]: false },
    broken: [],
  }));
  writeFileSync(projectSettingsFile, JSON.stringify({ sample: { shared: { project: true } } }));
  const alias = join(value.root, "same-settings");
  symlinkSync(join(value.project, ".keiyaku"), alias, process.platform === "win32" ? "junction" : "dir");
  const child = join(value.project, "nested");
  mkdirSync(child);
  const previous = process.cwd();
  process.chdir(child);
  try {
    for (const [cwd, home, source, shadowed, selected] of [
      [undefined, value.home, "user", false, { user: true }],
      [child, value.home, "user", false, { user: true }],
      [value.project, alias, "user", false, { project: true }],
      [value.project, value.home, "project", true, { project: true }],
    ] as const) {
      const loaded = await Settings.load(cwd === undefined ? { home } : { cwd, home });
      assert.equal(loaded.scopes.project.kind, shadowed ? "read" : "absent");
      const namespace = loaded.namespace("sample");
      assert.deepEqual(loaded.namespaces?.sample, namespace);
      const entry = namespace.entries?.shared;
      assert.deepEqual(entry, { value: selected, source, ...(shadowed ? { shadows: true } : {}) });
      assert.ok(Object.isFrozen(entry?.value));
    }
  } finally {
    process.chdir(previous);
  }
  const captured = await Settings.load({ cwd: value.project, home: value.home });
  assert.equal(captured.namespace("broken").kind, "failed");
  assert.deepEqual(Object.getOwnPropertyDescriptor(captured.namespace("sample").entries, "__proto__")?.value,
    { source: "user", value: false });
  writeFileSync(projectSettingsFile, "{");
  const failed = (await Settings.load({ cwd: value.project, home: value.home })).namespace("sample");
  assert.ok(failed.kind === "failed");
  assert.deepEqual(failed.failures, [{ scope: "project" }]);
  assert.equal(captured.namespace("sample").entries?.shared?.source, "project");
});

test("archetypes resolve built-in and configured providers without a registry edit", async (t) => {
  const value = fixture();
  t.after(value.close);
  const config = {
    argvBefore: ["serve"], argvAfter: ["stdio"], modelArg: "--model-id",
    systemPromptArg: "--prompt", systemPromptMode: "append",
  };
  writeFileSync(join(value.home, "settings.json"), JSON.stringify({
    providers: { local: { kind: "acp", executable: "other-agent", config } },
  }));
  for (const [name, provider, kind, executable] of [
    ["pilot", "antigravity", "antigravity", "agy"],
    ["kimi", "kimi", "acp", "kimi"],
    ["worker", "local", "acp", "other-agent"],
  ] as const) {
    const prompt = provider === "kimi" ? "" : "Build.";
    writeFileSync(join(value.home, "akumas", `${name}.md`), `---\nprovider: ${provider}\nmodel: fixture\n---\n${prompt}`);
    const resolved = await loadNamed(value, name);
    assert.equal(resolved.provider.name, provider);
    assert.equal(resolved.provider.kind, kind);
    assert.ok("executable" in resolved.provider);
    assert.equal(resolved.provider.executable, executable);
    assert.deepEqual(resolved.options, provider === "kimi"
      ? { model: "fixture" }
      : { model: "fixture", systemPrompt: "Build.", systemPromptMode: "append" });
    if (provider === "local") {
      assert.ok(resolved.provider.kind === "acp");
      assert.equal(resolved.provider.config?.systemPromptArg, "--prompt");
    }
  }
  writeFileSync(join(value.home, "akumas", "worker.md"), "---\nprovider: local\nsystemPromptMode: replace\n---\nBuild.");
  await assert.rejects(loadNamed(value, "worker"), /does not match the configured argument mode/u);
  writeFileSync(join(value.home, "akumas", "worker.md"), "---\nprovider: local\nallowed: []\n---\n");
  writeFileSync(join(value.home, "akumas", "child.md"), "---\nbase: worker\n---\n");
  await assert.rejects(loadNamed(value, "child"), /unknown field: allowed/u);
});

test("Contract delivery consumes captured freshness after a Settings edit", async () => {
  const repository = repositoryWithMain();
  try {
    const repo = await Repo.at(repository.path);
    writeProjectSettings(repository.path, { git: { requireBranchesToBeUpToDate: true } });
    const strict = Keis.of(repo, { settings: await projectSettings(repository.path) });
    const bound = accepted(
      await strict.bind({
        terms: document(),
        target: "main",
        gates: ["reviewed"],
      }),
    );
    assert.ok(bound.worktreePath);
    commitCandidate(repository, bound.worktreePath);
    writeFileSync(join(repository.path, "target.txt"), "target\n");
    repository.run(["add", "target.txt"]);
    repository.run(["commit", "--quiet", "-m", "advance target"]);

    // A later edit cannot relax the composition's already captured freshness policy.
    writeProjectSettings(repository.path, {});
    const refusal = {
      kind: "not-based-on-target",
      targetHead: repository.run(["rev-parse", "main"]).trim(),
    };
    const rejected = await bound.kei.deliver();
    assert.ok(rejected.kind === "refused");
    assert.deepEqual(rejected.reason, refusal);
    assert.equal(present(await bound.kei.state()).delivery, null);
  } finally {
    rmSync(repository.path, { recursive: true, force: true });
  }
});

test("settings CLI shows env keys, keeps opaque values, and retains partial scopes", async (t) => {
  const value = fixture();
  t.after(value.close);
  const load = () => Settings.load({ cwd: value.project, home: value.home });
  assert.deepEqual((await load()).namespace("agents"), { kind: "read" });
  const provider = {
    env: { Z: "provider-secret", A: { token: "nested-secret" } },
    argv: ["node", "scripts/worker.js"],
    pipeline: [{ args: ["serve"], enabled: true }],
    config: { env: { ordinary: "opaque" }, empty: {}, args: [] },
  };
  const user = {
    env: { HOME: "user-secret", "odd key": false },
    providers: { worker: provider, empty: { env: {} } },
    empty: {},
    future: { local: { token: "synthetic" } },
  };
  writeFileSync(join(value.home, "settings.json"), JSON.stringify(user));
  const project = { env: { HOME: { token: "project-secret" } } };
  writeProjectSettings(value.project, project);
  const readable = await load();
  assert.deepEqual(readable.namespace("empty"), { kind: "read", entries: {} });
  assert.ok(Object.isFrozen(readable.namespace("empty").entries));
  assert.deepEqual(readable.namespace("absent"), { kind: "read" });
  const runtime = cliRuntime(value);
  const text = await runCli(["settings"], runtime);
  assert.equal(text.exit, 0, text.stderr);
  assert.doesNotMatch(text.stdout, /provider-secret|nested-secret|user-secret|project-secret/u);
  assert.match(text.stdout, /^  env\n    HOME  \(project \u00b7 shadows user\)\n    "odd key"  \(user\)/mu);
  assert.match(text.stdout, /^    worker  \(user\)\n      env  \[A, Z\]/mu);
  assert.match(text.stdout, /^    empty  \(user\)\n      env  \{\}/mu);
  assert.match(text.stdout, /^      argv  \["node", "scripts\/worker\.js"\]/mu);

  const json = () => cliJson<Pick<Settings, "scopes" | "namespaces">>(["settings"], runtime);
  const available = await json();
  assert.equal(available.exit, 0, available.stderr);
  assert.deepEqual(available.value.namespaces?.env?.entries?.HOME?.value, project.env.HOME);
  assert.deepEqual(available.value.namespaces?.providers?.entries?.worker?.value, provider);

  writeProjectSettings(value.project, null);
  const partial = await json();
  assert.equal(partial.exit, 0, partial.stderr);
  assert.deepEqual(partial.value.scopes, (await load()).scopes);
  assert.deepEqual(partial.value.namespaces?.empty, { kind: "failed", entries: {}, failures: [{ scope: "project" }] });
  assert.deepEqual(partial.value.namespaces?.future, {
    kind: "failed",
    entries: { local: { source: "user", value: user.future.local } },
    failures: [{ scope: "project" }],
  });
  const diagnostic = (await runCli(["settings"], runtime)).stdout;
  assert.equal(diagnostic.match(/settings root must be an object/gu)?.length, 1);
  assert.match(diagnostic, /future  failed\n    ! project\n    local  \(user\)\n      token  "synthetic"/u);
});

function writeProjectSettings(root: string, value: unknown): void {
  mkdirSync(join(root, ".keiyaku"), { recursive: true });
  writeFileSync(join(root, ".keiyaku", "settings.json"), JSON.stringify(value));
}

function invalidInputFromSettings(error: unknown): boolean {
  return error instanceof KeiyakuError && error.category === "invalid-input" && isKeiyakuError(error.cause, "settings");
}

test("invalid namespaces fail only the operation that consumes them", async () => {
  const repository = repositoryWithMain();
  writeProjectSettings(repository.path, { gates: [], verification: { mode: "loose" } });
  const contracts = Keis.of(await Repo.at(repository.path), { settings: await projectSettings(repository.path) });
  await assert.rejects(contracts.bind({ terms: document() }), invalidInputFromSettings);
  const { kei } = accepted(await contracts.bind({ terms: document("true"), gates: [] }));
  const before = await kei.history();
  await assert.rejects(kei.verify(), invalidInputFromSettings);
  assert.deepEqual(await kei.history(), before);
  accepted(await kei.deliver());
});
