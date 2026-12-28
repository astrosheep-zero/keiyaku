import { contractMarkdown } from "./support/markdown.js";
import assert from "node:assert/strict";
import test from "node:test";
import { prepareAmendDocument } from "../src/document/amend.js";
import { decodeContractDocument } from "../src/document/decode.js";
import { decodeRegion, RegionDocumentError } from "../src/document/region.js";
import { KeiyakuError } from "../src/errors.js";
import { parseToAST } from "../src/markdown/parse.js";
import type { SectionNode } from "../src/markdown/types.js";

function region(patterns: readonly string[], info = ""): readonly string[] {
  const document = parseToAST(["## Region", `~~~${info}`, ...patterns, "~~~"].join("\n"));
  const section = document.children[0];
  assert.ok(section?.type === "section");
  return decodeRegion(document, section as SectionNode);
}

function contract(pattern: string, regionInfo = ""): string {
  return contractMarkdown("Region", {
    Intent: "Validate region pattern parsing.",
    Design: "design",
    Region: [`~~~${regionInfo}`, pattern, "~~~"].join("\n"),
  });
}

test("Region accepts only its closed positive path grammar", () => {
  const accepted = [["**"], ["src/*/file?.ts"], ["dir/**/nested"], ["literal.name"]] as const;
  const refused = [
    ["/src"],
    ["src//file"],
    ["src/../file"],
    ["src/foo..bar"],
    ["src/**file"],
    ["src/***/file"],
    ["!src"],
    ["src/[file]"],
    ["src/{file}"],
  ] as const;

  for (const patterns of accepted) assert.deepEqual(region(patterns), patterns);
  assert.deepEqual(region(["src/"]), ["src/**"]);
  for (const patterns of refused) {
    assert.throws(() => region(patterns), RegionDocumentError);
  }
});

test("Region accepts one fence with no info string or the exact txt, and refuses an unclosed fence", () => {
  assert.deepEqual(region(["src/**"]), ["src/**"]);
  assert.deepEqual(region(["src/**"], "txt"), ["src/**"]);
  const invalidLabels = [
    "## Region\n~~~text\nsrc/**\n~~~",
    "## Region\n~~~TXT\nsrc/**\n~~~",
    "## Region\n~~~txt extra\nsrc/**\n~~~",
  ];
  for (const source of invalidLabels) {
    const document = parseToAST(source);
    const section = document.children[0];
    assert.ok(section?.type === "section");
    assert.throws(
      () => decodeRegion(document, section as SectionNode),
      (error: unknown) =>
        error instanceof RegionDocumentError && error.message.includes("info string other than the exact 'txt'"),
    );
  }

  const unclosed = parseToAST("## Region\n~~~\nsrc/**");
  const unclosedSection = unclosed.children[0];
  assert.ok(unclosedSection?.type === "section");
  assert.throws(
    () => decodeRegion(unclosed, unclosedSection as SectionNode),
    (error: unknown) => error instanceof RegionDocumentError && error.message === "Region fence must be closed",
  );
});

test("Region decodes fences, list items, and bare lines to the same patterns and unions them", () => {
  const decode = (source: string) => {
    const document = parseToAST(source);
    const section = document.children[0];
    assert.ok(section?.type === "section");
    return decodeRegion(document, section as SectionNode);
  };

  assert.deepEqual(decode("## Region\n~~~\nsrc/a\nsrc/b\n~~~"), ["src/a", "src/b"]);
  assert.deepEqual(decode("## Region\n- src/a\n- src/b\n"), ["src/a", "src/b"]);
  assert.deepEqual(decode("## Region\nsrc/a\nsrc/b\n"), ["src/a", "src/b"]);
  assert.deepEqual(decode("## Region\n~~~\nsrc/a\n~~~\n\n- src/b\n"), ["src/a", "src/b"]);
  assert.deepEqual(decode("## Region\n~~~\nsrc/a\n~~~\nextra\n"), ["src/a", "extra"]);
  assert.deepEqual(decode("## Region\n\n\nsrc/a\n\n"), ["src/a"]);
  assert.deepEqual(decode("## Region\n- `src/cli/parse.ts`\n- `src/cli/`\n- ./src/foo.ts\n-   ./src/bar/  \n"), [
    "src/cli/parse.ts",
    "src/cli/**",
    "src/foo.ts",
    "src/bar/**",
  ]);
  for (const invalid of ["## Region\n- ``\n", "## Region\n- ./\n", "## Region\n- ./../escape\n"]) {
    assert.throws(() => decode(invalid), RegionDocumentError, invalid);
  }
});

test("Region refuses foreign block kinds by name", () => {
  const cases: readonly (readonly [string, string])[] = [
    ["## Region\n### heading\n", "Region may not contain a heading block"],
    ["## Region\n> quoted\n", "Region may not contain a blockquote block"],
    ["## Region\n---\n", "Region may not contain a thematic break block"],
    ["## Region\n<div>\n", "Region may not contain an HTML block"],
    ["## Region\n| path | note |\n| --- | --- |\n| src/** | x |\n", "Region may not contain a table block"],
  ];
  for (const [source, diagnostic] of cases) {
    const document = parseToAST(source);
    const section = document.children[0];
    assert.ok(section?.type === "section");
    assert.throws(
      () => decodeRegion(document, section as SectionNode),
      (error: unknown) => error instanceof RegionDocumentError && error.message === diagnostic,
    );
  }
});

test("contract decoding and amendment share Region validation", () => {
  const current = decodeContractDocument(contract("src/**"));
  assert.deepEqual(decodeContractDocument(contract("src/**", "txt")).region, ["src/**"]);
  const amendment = prepareAmendDocument([{ old: "src/**", new: "tests/**" }])(current);
  assert.deepEqual(amendment.document.region, ["tests/**"]);
  assert.deepEqual([...amendment.changedSections], ["region"]);
  assert.throws(
    () => decodeContractDocument(contract("src/**file")),
    (error: unknown) =>
      error instanceof KeiyakuError &&
      error.category === "invalid-input" &&
      error.message.includes("Region pattern 'src/**file' may use ** only as a complete segment"),
  );
  assert.throws(
    () => prepareAmendDocument([{ old: "src/**", new: "src/**file" }])(current),
    (error: unknown) =>
      error instanceof KeiyakuError &&
      error.category === "invalid-input" &&
      error.message.includes("Region pattern 'src/**file' may use ** only as a complete segment"),
  );
});
