import { accepted, repositoryWithMain } from "./support/library-verbs.js";
import { contractMarkdown } from "./support/markdown.js";
import { cliJson, runCli } from "./support/cli-fixtures.js";
import { withGitShim } from "./support/git.js";
import assert from "node:assert/strict";
import test from "node:test";
import { contractId, type ContractId } from "../src/core/facts/types.js";
import { assertRegionPattern } from "../src/document/region.js";
import { Keis, Keiyaku, Repo } from "../src/index.js";
import { Kanshi, type KanshiRegionSelection, type RegionRead } from "../src/kanshi/index.js";
import type { RegionSharedGroup } from "../src/kanshi/report.js";
import { selectRegion } from "../src/kanshi/select.js";
import { renderRegionText } from "../src/cli/render/region.js";
import { World } from "../src/world.js";

function document(title: string, patterns: readonly string[]): string {
  return contractMarkdown(title, {
    Intent: "Read current Region declarations as typed values.",
    Design: "Use the Region owner.",
    Region: ["~~~", ...patterns, "~~~"].join("\n"),
  });
}

async function bind(
  repository: ReturnType<typeof repositoryWithMain>,
  title: string,
  patterns: readonly string[],
  options: { gates?: readonly string[] } = { gates: [] },
) {
  return accepted(await Keis.of(await Repo.at(repository.path)).bind({ terms: document(title, patterns), ...options }));
}

async function read(
  repository: ReturnType<typeof repositoryWithMain>,
  region: KanshiRegionSelection,
): Promise<RegionRead> {
  const world = await World.at(repository.path);
  const repo = await Repo.at(repository.path);
  return Kanshi.of({ world, repo }).region(region);
}

test("Kanshi Region reads own declarations, grouped contract overlaps, and query-pattern overlaps", async () => {
  const repository = repositoryWithMain();
  const first = await bind(repository, "Region first", ["src/**", "docs/guide/**"]);
  const second = await bind(repository, "Region second", ["src/cli/**", "tests/**"]);
  const firstIsLeft = first.contractId.localeCompare(second.contractId) < 0;

  const own = await read(repository, { kind: "contract", contract: first.contractId });
  assert.deepEqual(own, {
    kind: "contract-region",
    id: first.contractId,
    patterns: ["src/**", "docs/guide/**"],
    overlaps: [
      { contractId: second.contractId, patterns: [{ mine: "src/**", theirs: "src/cli/**", relation: "theirs-within-mine" }] },
    ],
  });

  assert.ok(own.kind === "contract-region");
  assert.equal(renderRegionText(own), [
    first.contractId,
    "  src/**",
    "  docs/guide/**",
    `  overlap  ${second.contractId}`,
    "    src/** ~ src/cli/** (theirs-within-mine)",
  ].join("\n"));
  const declarations = await Kanshi.of({ world: await World.at(repository.path), repo: await Repo.at(repository.path) }).region();
  assert.ok(declarations.kind === "region-declarations");
  assert.deepEqual(renderRegionText(declarations).split("\n\n").sort(), [
    `${first.contractId}\n  src/**\n  docs/guide/**`,
    `${second.contractId}\n  src/cli/**\n  tests/**`,
  ].sort());

  const path = await read(repository, { kind: "path", patterns: ["src/cli/invoke.ts"] });
  assert.deepEqual(path, {
    kind: "region-overlaps",
    overlaps: firstIsLeft
      ? [
          {
            contractId: first.contractId,
            patterns: [{ mine: "src/cli/invoke.ts", theirs: "src/**", relation: "mine-within-theirs" }],
          },
          {
            contractId: second.contractId,
            patterns: [{ mine: "src/cli/invoke.ts", theirs: "src/cli/**", relation: "mine-within-theirs" }],
          },
        ]
      : [
          {
            contractId: second.contractId,
            patterns: [{ mine: "src/cli/invoke.ts", theirs: "src/cli/**", relation: "mine-within-theirs" }],
          },
          {
            contractId: first.contractId,
            patterns: [{ mine: "src/cli/invoke.ts", theirs: "src/**", relation: "mine-within-theirs" }],
          },
        ],
  });
});

test("Region text preserves exact and containment pairs in the same peer", async () => {
  const repository = repositoryWithMain();
  const first = await bind(repository, "Mixed overlap", ["src/**"]);
  const result = await read(repository, { kind: "path", patterns: ["src/**", "src/file.ts"] });
  assert.deepEqual(result, { kind: "region-overlaps", overlaps: [{ contractId: first.contractId, patterns: [
    { mine: "src/**", theirs: "src/**" },
    { mine: "src/file.ts", theirs: "src/**", relation: "mine-within-theirs" },
  ] }] });
  assert.ok(result.kind === "region-overlaps");
  const text = renderRegionText(result);
  assert.match(text, /src\/\*\* ~ src\/\*\* \(exact match\)/u);
  assert.match(text, /src\/file.ts ~ src\/\*\* \(mine-within-theirs\)/u);
  assert.equal(renderRegionText({ kind: "region-overlaps" }), "overlap  none");
});

test("selectRegion shared groups canonical patterns once in ranked distinct-participant order", () => {
  const a = contractId("kei/a");
  const b = contractId("kei/b");
  const c = contractId("kei/c");
  const d = contractId("kei/d");
  const e = contractId("kei/e");
  const f = contractId("kei/f");
  const declarations = [
    { id: b, patterns: ["src/**", "src/**", "src/ui.ts", "docs/**"] },
    { id: a, patterns: ["src/ui.ts", "src/a.ts", "docs/**"] },
    { id: c, patterns: ["src/a.ts", "loose/a*"] },
    { id: d, patterns: ["loose/*b"] },
    { id: e, patterns: ["loose/a*"] },
    { id: f, patterns: ["self/**", "self/*"] },
  ];
  assert.deepEqual(selectRegion({ declarations, selection: { kind: "shared" } }), {
    kind: "region-shared",
    groups: [
      {
        left: { pattern: "loose/*b", contracts: [d] },
        right: { pattern: "loose/a*", contracts: [c, e] },
        relation: "intersect",
      },
      {
        left: { pattern: "src/**", contracts: [b] },
        right: { pattern: "src/a.ts", contracts: [a, c] },
        relation: "theirs-within-mine",
      },
      { left: { pattern: "docs/**", contracts: [b, a] } },
      { left: { pattern: "loose/a*", contracts: [c, e] } },
      {
        left: { pattern: "src/**", contracts: [b] },
        right: { pattern: "src/ui.ts", contracts: [b, a] },
        relation: "theirs-within-mine",
      },
      { left: { pattern: "src/a.ts", contracts: [a, c] } },
      { left: { pattern: "src/ui.ts", contracts: [b, a] } },
    ],
  });
  const composed = contractId("kei/composed");
  const decomposed = contractId("kei/decomposed");
  const extra = contractId("kei/extra");
  const composedPattern = "caf\u00e9/x";
  const decomposedPattern = "cafe\u0301/x";
  assert.equal(composedPattern.localeCompare(decomposedPattern), 0);
  assert.deepEqual(
    selectRegion({
      declarations: [
        { id: composed, patterns: [composedPattern] },
        { id: decomposed, patterns: [decomposedPattern] },
        { id: extra, patterns: [composedPattern, decomposedPattern] },
      ],
      selection: { kind: "shared" },
    }),
    {
      kind: "region-shared",
      groups: [
        { left: { pattern: decomposedPattern, contracts: [decomposed, extra] } },
        { left: { pattern: composedPattern, contracts: [composed, extra] } },
      ],
    },
  );
});

test("shared Region text quotes an admissible control-bearing pattern reversibly for an equality group", () => {
  const pattern = assertRegionPattern("src/\u0007*");
  const first = contractId("kei/control-a");
  const second = contractId("kei/control-b");
  const selected = selectRegion({
    declarations: [
      { id: first, patterns: [pattern] },
      { id: second, patterns: [pattern] },
    ],
    selection: { kind: "shared" },
  });
  assert.equal(selected.kind, "region-shared");
  if (selected.kind !== "region-shared") throw new Error("expected shared region");
  assert.deepEqual(selected.groups, [{ left: { pattern, contracts: [first, second] } }]);
  const text = renderRegionText(selected);
  const [patternLine, ...declaringIds] = text.split("\n");
  assert.equal(patternLine, JSON.stringify(pattern));
  assert.ok(!patternLine!.includes("\u0007"));
  assert.equal(JSON.parse(patternLine!), pattern);
  assert.deepEqual(declaringIds, [`  ${first}`, `  ${second}`]);
});

test("shared Region read is exposed by observation, verb, CLI text and JSON without changing existing reads", async () => {
  const repository = repositoryWithMain();
  const first = await bind(repository, "Shared alpha", ["src/file.ts", "src/file.ts", "src/**"]);
  const second = await bind(repository, "Shared beta", ["src/file.ts"]);
  const third = await bind(repository, "Shared gamma", ["src/file.ts"]);
  const fourth = await bind(repository, "Shared delta", ["src/a.ts"]);
  const fifth = await bind(repository, "Shared epsilon", ["src/b.ts"]);
  const settled = await bind(repository, "Shared settled", ["src/file.ts", "src/z.ts"]);
  accepted(await settled.kei.abandon());
  const world = await World.at(repository.path);
  const repo = await Repo.at(repository.path);

  const declarations = await Kanshi.of({ world, repo }).region();
  assert.equal(declarations.kind, "region-declarations");
  if (declarations.kind !== "region-declarations") throw new Error("expected default declarations");
  const declarationOrder = new Map((declarations.declarations ?? []).map((item, index) => [item.id, index]));
  assert.ok(!(declarations.declarations ?? []).some(({ id }) => id === settled.contractId));
  const ordered = (...items: readonly ContractId[]): readonly ContractId[] =>
    [...items].sort((left, right) => declarationOrder.get(left)! - declarationOrder.get(right)!);
  const side = (pattern: string, ids: readonly ContractId[]) => ({ pattern, contracts: ordered(...ids) });
  const expectedGroups: readonly RegionSharedGroup[] = [
    {
      left: side("src/**", [first.contractId]),
      right: side("src/file.ts", [first.contractId, second.contractId, third.contractId]),
      relation: "theirs-within-mine",
    },
    { left: side("src/file.ts", [first.contractId, second.contractId, third.contractId]) },
    { left: side("src/**", [first.contractId]), right: side("src/a.ts", [fourth.contractId]), relation: "theirs-within-mine" },
    { left: side("src/**", [first.contractId]), right: side("src/b.ts", [fifth.contractId]), relation: "theirs-within-mine" },
  ];
  const shared: RegionRead = { kind: "region-shared", groups: expectedGroups };
  const observed = await Kanshi.of({ world, repo }).region({ kind: "shared" });
  assert.deepEqual(observed, shared);
  assert.equal(JSON.stringify(observed).includes(settled.contractId), false);

  const facet = Keiyaku.for({ cwd: repository.path, environment: {} });
  assert.deepEqual(await facet.region({ shared: true }), shared);
  assert.deepEqual(await facet.region({ shared: false }), declarations);
  assert.deepEqual(await facet.region({}), declarations);
  await assert.rejects(
    () =>
      Keiyaku.for({ cwd: "/nonexistent-region-shared-discovery", environment: {} }).region({
        shared: true,
        paths: ["src/**"],
      }),
    /shared cannot combine with selector or paths/u,
  );
  await assert.rejects(
    () =>
      Keiyaku.for({ cwd: "/nonexistent-region-shared-discovery", environment: {} }).region({
        shared: true,
        selector: "kei/example",
      }),
    /shared cannot combine with selector or paths/u,
  );

  const cli = await cliJson<RegionRead>(["-C", repository.path, "region", "--shared"]);
  assert.equal(cli.exit, 0);
  assert.deepEqual(cli.value, shared);
  const textResult = await runCli(["-C", repository.path, "region", "--shared"]);
  assert.equal(textResult.exit, 0);
  const text = textResult.stdout;
  const blocks = text.trimEnd().split("\n\n");
  const lines = text.split("\n");
  assert.equal(lines.filter((line) => line === "src/file.ts").length, 1);
  const fileBlock = blocks.find((block) => block.split("\n")[0] === "src/file.ts");
  assert.ok(fileBlock !== undefined);
  assert.deepEqual(
    fileBlock.split("\n").slice(1).map((line) => line.trim()),
    ordered(first.contractId, second.contractId, third.contractId),
  );
  const filePair = blocks.find((block) => block.split("\n")[0]?.startsWith("src/** ~ src/file.ts  "));
  assert.ok(filePair !== undefined);
  assert.match(filePair.split("\n")[0]!, /right within left/u);
  for (const id of ordered(first.contractId, second.contractId, third.contractId)) assert.ok(filePair.includes(id));
  const aBlock = blocks.find((block) => block.split("\n")[0]?.startsWith("src/** ~ src/a.ts  "));
  const bBlock = blocks.find((block) => block.split("\n")[0]?.startsWith("src/** ~ src/b.ts  "));
  assert.ok(aBlock?.includes(fourth.contractId) === true);
  assert.ok(bBlock?.includes(fifth.contractId) === true);
  assert.ok(aBlock?.includes(first.contractId) === true);
  assert.ok(!lines.some((line) => line.includes("src/a.ts") && line.includes("src/b.ts")));
  assert.equal(text.includes(settled.contractId), false);

  const pathRead = await read(repository, { kind: "path", patterns: ["src/z.ts"] });
  assert.equal(pathRead.kind, "region-overlaps");
  if (pathRead.kind !== "region-overlaps") throw new Error("expected path overlaps");
  assert.ok((pathRead.overlaps ?? []).length > 0);
  assert.ok((pathRead.overlaps ?? []).every(({ contractId: id }) => id !== settled.contractId));
  const addressed = await read(repository, { kind: "contract", contract: first.contractId });
  assert.equal(addressed.kind, "contract-region");
  assert.deepEqual(await read(repository, { kind: "contract", contract: settled.contractId }), {
    kind: "contract-terminal",
    id: settled.contractId,
  });
});

test("shared Region distinguishes empty, self-only, absent and failed reads", async () => {
  const repository = repositoryWithMain();
  const world = await World.at(repository.path);
  const repo = await Repo.at(repository.path);
  const empty: RegionRead = { kind: "region-shared" };
  assert.deepEqual(await Kanshi.of({ world, repo }).region({ kind: "shared" }), empty);
  assert.equal(renderRegionText(empty), "region  none");
  assert.equal((await runCli(["-C", repository.path, "region", "--shared"])).stdout.trim(), "region  none");
  assert.deepEqual((await cliJson<RegionRead>(["-C", repository.path, "region", "--shared"])).value, empty);
  assert.deepEqual(await Kanshi.of({ world: null }).region({ kind: "shared" }), { kind: "absent" });

  await bind(repository, "Self only", ["src/**", "src/a.ts", "src/a.ts"]);
  assert.deepEqual(await Kanshi.of({ world, repo }).region({ kind: "shared" }), empty);
  const settled = await bind(repository, "Settled peer", ["src/**", "src/a.ts"]);
  accepted(await settled.kei.abandon());
  assert.deepEqual(await Kanshi.of({ world, repo }).region({ kind: "shared" }), empty);

  const shim = "case \"$*\" in *ls-tree*) echo \"region read unavailable\" >&2; exit 128;; esac\nexec \"$KEIYAKU_REAL_GIT\" \"$@\"";
  await withGitShim(shim, {}, async (gitPath) => {
    const failed = await Kanshi.of({
      world,
      repo: await Repo.at(repository.path, { gitPath }),
    }).region({ kind: "shared" });
    assert.equal(failed.kind, "failed");
    if (failed.kind !== "failed") throw new Error("expected failed observation");
    assert.match(failed.diagnostic, /region read unavailable/u);
    const text = renderRegionText(failed);
    assert.match(text, /× region/u);
    assert.match(text, /region read unavailable/u);
  });
});

test("bind exposes only live-peer Region witnesses from one document read", async () => {
  const repository = repositoryWithMain();
  const first = await bind(repository, "First", ["src/**"], {});
  const second = await bind(repository, "Second", ["src/api/**"], {});

  assert.deepEqual(second.overlaps, [
    {
      contractId: first.contractId,
      patterns: [{ mine: "src/api/**", theirs: "src/**", relation: "mine-within-theirs" }],
    },
  ]);
  assert.equal(second.warnings, undefined);
});
