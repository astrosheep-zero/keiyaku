import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { checkArchitecture, type Diagnostic, type SourceInput } from "../scripts/architecture/engine.js";
import { KEIYAKU_ARCHITECTURE_POLICY } from "../scripts/architecture/policy.js";
import { ARCHITECTURE_SOURCE_EXTENSION, runArchitectureCheck } from "../scripts/check-architecture.js";

function check(files: Readonly<Record<string, string>>): readonly Diagnostic[] {
  const inputs: SourceInput[] = Object.entries(files).map(([path, source]) => ({ path, source }));
  return checkArchitecture(inputs, KEIYAKU_ARCHITECTURE_POLICY).diagnostics;
}

function rules(diagnostics: readonly Diagnostic[]): readonly string[] {
  return diagnostics.map((diagnostic) => diagnostic.rule);
}

type Edge = readonly [target: string, symbol: string, typeOnly?: boolean];

function graph(owner: string, edges: readonly Edge[], prefix = ""): readonly Diagnostic[] {
  const files: Record<string, string> = {};
  const source = [prefix];
  for (const [index, [target, symbol, typeOnly]] of edges.entries()) {
    files[target] =
      (files[target] ?? "") + (typeOnly ? `export type ${symbol} = {};\n` : `export function ${symbol}(): void {}\n`);
    let relative = path.posix.relative(path.posix.dirname(owner), target).replace(/\.ts$/u, ".js");
    if (!relative.startsWith(".")) relative = `./${relative}`;
    source.push(`import ${typeOnly ? "type " : ""}{ ${symbol} as edge${index} } from ${JSON.stringify(relative)};`);
    source.push(typeOnly ? `export type Value${index} = edge${index};` : `export const value${index} = edge${index};`);
  }
  files[owner] = source.join("\n");
  return check(files);
}

const directionCases: readonly (readonly [owner: string, edge: Edge, allowed: boolean])[] = [
  ["index.ts", ["library/keiyaku.ts", "Keiyaku"], true],
  ["index.ts", ["library/keiyaku-verbs.ts", "classifyVerb"], false],
  ["index.ts", ["library/outcome.ts", "FailureReceipt", true], true],
  ["mcp/adapter.ts", ["mcp/call.ts", "callModelTool"], true],
  ["mcp/adapter.ts", ["git/repository.ts", "repositoryAt"], false],
  ["library/keiyaku.ts", ["mcp/adapter.ts", "createKeiyakuMcpServer"], false],
  ["akuma/body.ts", ["plugin/akuma-signals.ts", "emitPluginSignal"], true],
  ["akuma/body.ts", ["plugin/akuma-signals.ts", "pluginRuntime"], false],
  ["akuma/body.ts", ["akuma/body-launch.ts", "BodyLauncher", true], true],
  ["akuma/body.ts", ["runtime/proc/run.ts", "OwnedProcess", true], false],
  ["akuma/retention.ts", ["git/observe.ts", "observeContractAt"], false],
  ["akuma/providers/example/adapter.ts", ["akuma/heart/index.ts", "Heart", true], true],
  ["akuma/providers/example/adapter.ts", ["akuma/heart/index.ts", "writeFact"], false],
  ["protocol/verify.ts", ["verification/execution.ts", "executeVerification"], true],
  ["protocol/completion.ts", ["verification/execution.ts", "executeVerification"], false],
  ["protocol/delivery-preview.ts", ["protocol/deliver.ts", "prepareDelivery"], true],
  ["protocol/delivery-preview.ts", ["protocol/deliver.ts", "admitDeliveryOperation"], false],
  ["core/facts/fold.ts", ["git/repository.ts", "repositoryAt"], false],
  ["cli/commands/contract.ts", ["library/keiyaku.ts", "Keiyaku"], true],
  ["cli/commands/contract.ts", ["core/verbs/bind.ts", "decideBind"], false],
  ["library/kei.ts", ["protocol/completion.ts", "completeCandidate"], true],
  ["library/kei.ts", ["protocol/attempt.ts", "admitDecidedOffer"], false],
];
for (const [owner, edge, allowed] of directionCases) {
  test(`dependency direction: ${owner} -> ${edge[0]}:${edge[1]}`, () => {
    assert.deepEqual(rules(graph(owner, [edge])), allowed ? [] : ["architecture/dependency-direction"]);
  });
}

test("only a top-level composition marker admits cross-product edges", () => {
  const edges: readonly Edge[] = [
    ["akuma/akuma.ts", "runtime"],
    ["debt/index.ts", "debts"],
  ];
  const marker = "/** @architectureCompositionRoot */";
  const owner = "library/composition.ts";
  assert.deepEqual(graph(owner, edges, marker), []);
  for (const prefix of ["", `export const unrelated = true;
${marker}
export function nested() {}`]) {
    assert.deepEqual(rules(graph(owner, edges, prefix)), ["architecture/composition-boundary"]);
  }
});

for (const [owner, module, symbol, rule] of [
  ["runtime/proc/run.ts", "node:child_process", "spawn", ""],
  ["scripts/compile-tests.mjs", "node:module", "stripTypeScriptTypes", ""],
  ["scripts/compile-tests.mjs", "node:module", "createRequire", "capability-import"],
  ["core/verbs/bind.ts", "zod", "z", "capability-import"],
  ["settings.ts", "zod", "z", ""],
  ["settings.ts", "zod", "other", "capability-import"],
  ["akuma/providers/opencode-sdk/client.ts", "@opencode-ai/sdk", "client", ""],
  ["protocol/attempt.ts", "@opencode-ai/sdk", "client", "provider-sdk-boundary"],
] as const) {
  test(`capability: ${owner} imports ${module}:${symbol}`, () => {
    const use = owner === "core/verbs/bind.ts"
      ? `export function decideBind(): void { void ${symbol}; }`
      : `export const value = ${symbol};`;
    const found = check({ [owner]: `import { ${symbol} } from ${JSON.stringify(module)}; ${use}` });
    assert.deepEqual(rules(found), rule ? [`architecture/${rule}`] : []);
  });
}

test("architecture policy keeps runtime cycles and undeclared source visible", () => {
  const diagnostics = check({
    "cli/parse.ts": 'import { contract } from "../library/contract.js"; export const parse = contract;',
    "library/contract.ts": 'import { parse } from "../cli/parse.js"; export const contract = parse;',
    "unowned/model.ts": "export type Model = string;",
  });

  assert.ok(rules(diagnostics).includes("architecture/dependency-cycle"));
  assert.ok(rules(diagnostics).includes("architecture/unowned-source"));
});

test("architecture policy keeps durable source and model refusals", () => {
  const diagnostics = check({
    "akuma/heart/index.ts": 'export const sql = "SELECT * FROM heart";',
    "cli/actor.ts": 'import Database from "better-sqlite3"; export const actor = Database;',
    "core/verbs/bind.ts": "export type OpenData = {}; export function decideBind(): void {}",
    "git/read-observation.ts": 'export const path = "dispatch/item.json";',
  });
  const found = new Set(rules(diagnostics));

  assert.ok(found.has("architecture/forbidden-source-pattern"));
  assert.ok(found.has("architecture/forbidden-module"));
  assert.ok(found.has("architecture/removed-declaration"));
});

test("architecture analysis covers executable JS, MJS, and CJS capability uses", () => {
  const spawn = 'import { spawn } from "node:child_process"; export const run = spawn;';
  const accepted = check({
    "scripts/owned.js": spawn,
    "scripts/owned.mjs": spawn,
    "scripts/owned.cjs": spawn,
    "runtime/proc/run.js": spawn,
  });
  const rejected = check({
    "core/verbs/bind.js": spawn,
    "core/verbs/bind.mjs": 'import { readFileSync } from "node:fs"; export const read = readFileSync;',
    "core/verbs/bind.cjs": "export const environment = process.env;",
  });

  assert.deepEqual(accepted, []);
  assert.deepEqual(rules(rejected), [
    "architecture/capability-use",
    "architecture/capability-import",
    "architecture/capability-import",
  ]);
});

test("architecture analysis detects top-level const container mutation without alias analysis", () => {
  const rejected = check({
    "core/facts/state.ts": [
      "const map = new Map();",
      "const set = new Set();",
      "const list = [];",
      "const record = {};",
      "map.set(1, 2);",
      "set.add(1);",
      "list.push(1);",
      "record.flag = true;",
    ].join("\n"),
  });
  const beforeDeclaration = check({
    "core/facts/state.ts": [
      "function mutate(): void { map.set(1, 2); list.push(1); record.flag = true; set.add(1); }",
      "const map = new Map();",
      "const set = new Set();",
      "const list = [];",
      "const record = {};",
    ].join("\n"),
    "core/facts/state.js": [
      "function mutate() { map.set(1, 2); list.push(1); }",
      "const map = new Map();",
      "const list = [];",
    ].join("\n"),
  });
  const accepted = check({
    "core/facts/state.ts": [
      "const count = 1;",
      "const nested = { items: [] };",
      "export function local(): void {",
      "  const map = new Map();",
      "  map.set(1, 2);",
      "  const list = [];",
      "  list.push(1);",
      "}",
      "nested.items.push(1);",
    ].join("\n"),
  });

  assert.equal(rules(rejected).filter((rule) => rule === "architecture/capability-use").length, 4);
  assert.ok(rejected.every((diagnostic) => diagnostic.detail.includes("module-mutable-state")));
  assert.equal(rules(beforeDeclaration).filter((rule) => rule === "architecture/capability-use").length, 6);
  assert.ok(beforeDeclaration.every((diagnostic) => diagnostic.detail.includes("module-mutable-state")));
  assert.deepEqual(accepted, []);
});

test("architecture policy owns plugin runtime module mutable state exactly", () => {
  const accepted = check({
    "plugin/runtime.ts": "const PROCESS_RUNTIMES = new Map();\nPROCESS_RUNTIMES.set(1, 2);\n",
  });
  const rejected = check({
    "core/facts/state.ts": "const map = new Map();\nmap.set(1, 2);\n",
    "core/facts/state.js": "const list = [];\nlist.push(1);\n",
    "core/facts/state.mjs": "const set = new Set();\nset.add(1);\n",
    "core/facts/state.cjs": "const record = {};\nrecord.flag = true;\n",
  });

  assert.deepEqual(accepted, []);
  assert.equal(rules(rejected).filter((rule) => rule === "architecture/capability-use").length, 4);
  assert.ok(rejected.every((diagnostic) => diagnostic.detail.includes("module-mutable-state")));
});

test("architecture source discovery includes executable JS, MJS, and CJS scripts", () => {
  assert.match("owned.js", ARCHITECTURE_SOURCE_EXTENSION);
  assert.match("owned.mjs", ARCHITECTURE_SOURCE_EXTENSION);
  assert.match("owned.cjs", ARCHITECTURE_SOURCE_EXTENSION);
  assert.doesNotMatch("owned.json", ARCHITECTURE_SOURCE_EXTENSION);

  const root = mkdtempSync(path.join(tmpdir(), "keiyaku-architecture-"));
  try {
    mkdirSync(path.join(root, "src", "core", "verbs"), { recursive: true });
    mkdirSync(path.join(root, "scripts"), { recursive: true });
    writeFileSync(path.join(root, "src", "core", "verbs", "bind.ts"), "export function decideBind(): void {}");
    writeFileSync(
      path.join(root, "scripts", "owned.mjs"),
      'import { spawn } from "node:child_process"; export const run = spawn;\n',
    );
    writeFileSync(
      path.join(root, "src", "core", "verbs", "bind.js"),
      'import { spawn } from "node:child_process"; export const run = spawn;\n',
    );
    assert.equal(runArchitectureCheck(root), 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
