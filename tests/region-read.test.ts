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

async function fixture() {
  const repository = repositoryWithMain();
  const world = await World.at(repository.path);
  const repo = await Repo.at(repository.path);
  const kanshi = Kanshi.of({ world, repo });
  const bind = async (
    title: string,
    patterns: readonly string[],
    options: { gates?: readonly string[] } = { gates: [] },
  ) => accepted(await Keis.of(repo).bind({ terms: document(title, patterns), ...options }));
  return {
    repository,
    world,
    repo,
    bind,
    read: (region: KanshiRegionSelection | Readonly<Record<string, never>> = {}) => kanshi.region(region),
  };
}

test("Kanshi Region reads own declarations, grouped contract overlaps, and query-pattern overlaps", async () => {
  const { bind, read } = await fixture();
  const firstPatterns = ["src/**", "docs/guide/**"] as const;
  const secondPatterns = ["src/cli/**", "tests/**"] as const;
  const first = await bind("Region first", firstPatterns);
  const second = await bind("Region second", secondPatterns);

  const own = await read({ kind: "contract", contract: first.contractId });
  assert.deepEqual(own, {
    kind: "contract-region",
    id: first.contractId,
    patterns: firstPatterns,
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
  const declarations = [
    { id: first.contractId, patterns: firstPatterns },
    { id: second.contractId, patterns: secondPatterns },
  ].sort((left, right) => left.id.localeCompare(right.id));
  assert.deepEqual(await read(), { kind: "region-declarations", declarations });

  const patterns = ["src/cli/**", "src/cli/invoke.ts"] as const;
  const path = await read({ kind: "path", patterns });
  assert.ok(path.kind === "region-overlaps");
  assert.deepEqual(path, {
    kind: "region-overlaps",
    overlaps: declarations.map(({ id, patterns: [theirs] }) => ({
      contractId: id,
      patterns: [
        { mine: patterns[0], theirs, ...(id === first.contractId ? { relation: "mine-within-theirs" } : {}) },
        { mine: patterns[1], theirs, relation: "mine-within-theirs" },
      ],
    })),
  });
  const text = renderRegionText(path);
  assert.match(text, /src\/cli\/\*\* ~ src\/cli\/\*\* \(exact match\)/u);
  assert.match(text, /src\/cli\/invoke\.ts ~ src\/cli\/\*\* \(mine-within-theirs\)/u);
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
  const [patternLine, ...declaringIds] = renderRegionText(selected).split("\n");
  assert.equal(patternLine, JSON.stringify(pattern));
  assert.ok(!patternLine!.includes("\u0007"));
  assert.equal(JSON.parse(patternLine!), pattern);
  assert.deepEqual(declaringIds, [`  ${first}`, `  ${second}`]);
});

test("shared Region read is exposed by observation, verb, CLI text and JSON without changing existing reads", async () => {
  const { repository, bind, read } = await fixture();
  const first = await bind("Shared alpha", ["src/file.ts", "src/file.ts", "src/**"]);
  const second = await bind("Shared beta", ["src/file.ts"]);
  const third = await bind("Shared gamma", ["src/file.ts"]);
  const fourth = await bind("Shared delta", ["src/a.ts"]);
  const fifth = await bind("Shared epsilon", ["src/b.ts"]);
  const settled = await bind("Shared settled", ["src/file.ts", "src/z.ts"]);
  accepted(await settled.kei.abandon());
  const declarations = await read();
  assert.ok(declarations.kind === "region-declarations" && declarations.declarations);
  const declarationOrder = new Map(declarations.declarations.map((item, index) => [item.id, index]));
  assert.equal(declarationOrder.has(settled.contractId), false);
  const ordered = (...items: readonly ContractId[]): readonly ContractId[] =>
    [...items].sort((left, right) => declarationOrder.get(left)! - declarationOrder.get(right)!);
  const side = (pattern: string, ids: readonly ContractId[]) => ({ pattern, contracts: ordered(...ids) });
  const fileDeclarers = [first.contractId, second.contractId, third.contractId];
  const expectedGroups: readonly RegionSharedGroup[] = [
    {
      left: side("src/**", [first.contractId]),
      right: side("src/file.ts", fileDeclarers),
      relation: "theirs-within-mine",
    },
    { left: side("src/file.ts", fileDeclarers) },
    { left: side("src/**", [first.contractId]), right: side("src/a.ts", [fourth.contractId]), relation: "theirs-within-mine" },
    { left: side("src/**", [first.contractId]), right: side("src/b.ts", [fifth.contractId]), relation: "theirs-within-mine" },
  ];
  const shared: RegionRead = { kind: "region-shared", groups: expectedGroups };
  assert.deepEqual(await read({ kind: "shared" }), shared);

  const facet = Keiyaku.for({ cwd: repository.path, environment: {} });
  assert.deepEqual(await facet.region({ shared: true }), shared);
  assert.deepEqual(await facet.region({ shared: false }), declarations);
  assert.deepEqual(await facet.region({}), declarations);
  for (const input of [{ shared: true, paths: ["src/**"] }, { shared: true, selector: "kei/example" }] as const) {
    await assert.rejects(
      () => Keiyaku.for({ cwd: "/nonexistent-region-shared-discovery", environment: {} }).region(input),
      /shared cannot combine with selector or paths/u,
    );
  }

  const cli = await cliJson<RegionRead>(["-C", repository.path, "region", "--shared"]);
  assert.equal(cli.exit, 0);
  assert.deepEqual(cli.value, shared);
  const textResult = await runCli(["-C", repository.path, "region", "--shared"]);
  assert.equal(textResult.exit, 0);
  const blocks = textResult.stdout.trimEnd().split("\n\n");
  const equality = blocks.filter((block) => block.startsWith("src/file.ts\n"));
  assert.deepEqual(equality.map((block) => block.split("\n").slice(1).map((line) => line.trim())), [ordered(...fileDeclarers)]);
  for (const [pattern, ids] of [["file", fileDeclarers], ["a", [fourth.contractId]], ["b", [fifth.contractId]]] as const) {
    const block = blocks.find((text) => text.startsWith(`src/** ~ src/${pattern}.ts  `));
    assert.ok(block?.includes("right within left"), textResult.stdout);
    for (const id of [first.contractId, ...ids]) assert.ok(block?.includes(id), id);
  }
  assert.ok(!textResult.stdout.includes(settled.contractId));

  const pathRead = await read({ kind: "path", patterns: ["src/z.ts"] });
  assert.ok(pathRead.kind === "region-overlaps");
  assert.deepEqual(pathRead.overlaps?.map(({ contractId }) => contractId), [first.contractId]);
  assert.deepEqual(await read({ kind: "contract", contract: settled.contractId }), {
    kind: "contract-terminal",
    id: settled.contractId,
  });
});

test("shared Region distinguishes empty, self-only, absent and failed reads", async () => {
  const { repository, world, bind, read } = await fixture();
  const shared = () => read({ kind: "shared" });
  const empty: RegionRead = { kind: "region-shared" };
  assert.deepEqual(await shared(), empty);
  assert.equal(renderRegionText(empty), "region  none");
  assert.equal((await runCli(["-C", repository.path, "region", "--shared"])).stdout.trim(), "region  none");
  assert.deepEqual((await cliJson<RegionRead>(["-C", repository.path, "region", "--shared"])).value, empty);
  assert.deepEqual(await Kanshi.of({ world: null }).region({ kind: "shared" }), { kind: "absent" });

  await bind("Self only", ["src/**", "src/a.ts", "src/a.ts"]);
  assert.deepEqual(await shared(), empty);
  const settled = await bind("Settled peer", ["src/**", "src/a.ts"]);
  accepted(await settled.kei.abandon());
  assert.deepEqual(await shared(), empty);

  const shim = "case \"$*\" in *ls-tree*) echo \"region read unavailable\" >&2; exit 128;; esac\nexec \"$KEIYAKU_REAL_GIT\" \"$@\"";
  await withGitShim(shim, {}, async (gitPath) => {
    const failed = await Kanshi.of({
      world,
      repo: await Repo.at(repository.path, { gitPath }),
    }).region({ kind: "shared" });
    assert.ok(failed.kind === "failed");
    assert.match(failed.diagnostic, /region read unavailable/u);
    const text = renderRegionText(failed);
    assert.match(text, /\u00d7 region/u);
    assert.match(text, /region read unavailable/u);
  });
});

test("bind exposes only live-peer Region witnesses from one document read", async () => {
  const { bind } = await fixture();
  const first = await bind("First", ["src/**"], {});
  const second = await bind("Second", ["src/api/**"], {});

  assert.deepEqual(second.overlaps, [
    {
      contractId: first.contractId,
      patterns: [{ mine: "src/api/**", theirs: "src/**", relation: "mine-within-theirs" }],
    },
  ]);
  assert.equal(second.warnings, undefined);
});
