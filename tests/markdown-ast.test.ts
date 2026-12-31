import assert from "node:assert/strict";
import test from "node:test";
import { lexMarkdown } from "../src/markdown/lex.js";
import { parseToAST } from "../src/markdown/parse.js";
import { MarkdownParseError } from "../src/markdown/types.js";
import { directChildren, indexDocument, indexedHeadings, rawSlice, sectionContent } from "../src/markdown/query.js";
import { authoredContract } from "./support/library-verbs.js";

test("info-bearing and shorter fence lines never close a fence; real H1 closes H2", () => {
  const lines = ["````markdown", "# Fake H1", "## Fake H2", "````ts", "```", "````"];
  const source = ["# First", "## Design", ...lines, "tail", "# Second", "## Context", "body"].join("\n");
  const document = parseToAST(source);
  const index = indexDocument(document);
  assert.deepEqual(indexedHeadings(index, { level: 1 }).map((node) => node.type === "section" && node.title), ["First", "Second"]);
  assert.deepEqual(indexedHeadings(index, { title: "fake h2", level: 2 }), []);
  const [design] = indexedHeadings(index, { title: "design", level: 2 });
  assert.ok(design?.type === "section");
  const [block] = directChildren(design, "code_block");
  assert.ok(block?.closed);
  assert.deepEqual(block.lines, lines);
  assert.equal(sectionContent(document, design), `${lines.join("\n")}\ntail\n`);
  assert.equal(directChildren(design, "text")[0]?.value, "tail");
});

test("nested lists and blockquotes remain structured with opaque inline and heading bytes", () => {
  const index = indexDocument(parseToAST(authoredContract()));
  assert.deepEqual(indexedHeadings(index, { title: "list decoy", level: 2 }), []);
  assert.deepEqual(indexedHeadings(index, { title: "quote decoy", level: 2 }), []);
  const [intent] = indexedHeadings(index, { title: "intent", level: 2 });
  assert.ok(intent?.type === "section");
  assert.equal(directChildren(intent, "blockquote")[0]?.value, "## Quote decoy\nquoted [link](target)");
  const [list] = directChildren(intent, "list");
  assert.ok(list);
  assert.equal(list.items.length, 1);
  const [outer] = list.items;
  assert.ok(outer);
  assert.equal(directChildren(outer, "text")[0]?.value, "outer [link](target)");
  const [nested] = directChildren(outer, "list");
  assert.deepEqual(nested?.items.map((item) => directChildren(item, "text")[0]?.value.trimEnd()), ["inner **strong**", "## List decoy"]);
});

test("indexed content and UTF-16 spans preserve BOM, CRLF and astral text", () => {
  const source = "\uFEFF# \u{1F680} Start\r\n## \u{1F4CB} Plan\r\nfirst\r\n\r\n- second\r\n";
  const document = parseToAST(source);
  const tokens = lexMarkdown(source);
  assert.equal(document.bomLength, 1);
  const [title, header] = tokens;
  assert.deepEqual(title?.span, { start: 1, end: 13 });
  assert.ok(header?.type === "header");
  assert.deepEqual(header.span, { start: 13, end: 25 });
  assert.equal(header.text, "\u{1F4CB} Plan");
  assert.equal(rawSlice(document, header.span), "## \u{1F4CB} Plan\r\n");
  assert.equal(tokens.map((token) => rawSlice(document, token.span)).join(""), source.slice(document.bomLength));
  const [plan] = indexedHeadings(indexDocument(document), { title: "  \u{1F4CB}   PLAN ", level: 2 });
  assert.ok(plan?.type === "section");
  assert.equal(sectionContent(document, plan), "first\r\n\r\n- second\r\n");
});

test("fence metadata preserves list-item boundaries and exact mixed line endings", () => {
  const nested = "  ~~~txt\r\n## Opaque\r\n  ~~~ \t\r\n";
  const dedented = "  ```txt\nbody\r\n";
  const document = parseToAST(`## Items\r\n- item\n${nested}${dedented}\`\`\`\r\n`);
  const [section] = directChildren(document, "section");
  assert.ok(section);
  assert.equal(section.title, "Items");
  const item = directChildren(section, "list")[0]?.items[0];
  assert.ok(item);
  const fences = directChildren(item, "code_block");
  assert.deepEqual(fences.map((node) => [node.closed, rawSlice(document, node.span)]), [[true, nested], [false, dedented]]);
  const [outside] = directChildren(section, "code_block");
  assert.ok(outside);
  assert.equal(rawSlice(document, outside.span), "```\r\n");
});

test("frontmatter YAML parse failures carry every diagnostic in source order", () => {
  const diagnostics = [
    "Flow sequence in block collection must be sufficiently indented and end with a ]",
    "Flow map in block collection must be sufficiently indented and end with a }",
  ];
  assert.throws(() => parseToAST("---\na: [\nb: {\n---\n# Title\n"), (error: unknown) => {
    assert.ok(error instanceof MarkdownParseError);
    assert.deepEqual(error.diagnostics, diagnostics);
    assert.equal(error.message, diagnostics.join("\n"));
    return true;
  });
});
