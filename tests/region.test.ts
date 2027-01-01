import assert from "node:assert/strict";
import test from "node:test";
import { prepareAmendDocument } from "../src/document/amend.js";
import { decodeContractDocument } from "../src/document/decode.js";
import { decodeRegion, RegionDocumentError } from "../src/document/region.js";
import { parseToAST } from "../src/markdown/parse.js";
import { authoredContract } from "./support/library-verbs.js";

function region(body: string): readonly string[] {
  const document = parseToAST(`## Region\n${body}`);
  const [section] = document.children;
  assert.ok(section?.type === "section");
  return decodeRegion(document, section);
}

test("Region unions bare lines, list items and fences into normalized path patterns", () => {
  const body = `literal.name
./src/foo.ts

~~~
**
src/*/file?.ts

~~~

~~~txt
dir/**/nested
~~~

- \`src/cli/parse.ts\`
- \`src/cli/\`
-   ./src/bar/  `;
  assert.deepEqual(region(body), ["literal.name", "src/foo.ts", "**", "src/*/file?.ts", "dir/**/nested", "src/cli/parse.ts", "src/cli/**", "src/bar/**"]);
});

test("Region rejects patterns outside its closed positive path grammar", () => {
  for (const pattern of ["/src", "src//file", "src/../file", "src/foo..bar", "src/**file", "src/***/file", "!src", "src/[file]", "src/{file}"]) {
    assert.throws(() => region(`~~~\n${pattern}\n~~~`), RegionDocumentError, pattern);
  }
  for (const pattern of ["``", "./", "./../escape"]) {
    assert.throws(() => region(`- ${pattern}`), RegionDocumentError, pattern);
  }
});

test("Region refuses foreign blocks and requires closed fences with no info or exact txt", () => {
  for (const [body, message] of [
    ["~~~\nsrc/**", "Region fence must be closed"],
    ...["text", "TXT", "txt extra"].map((info) => [
      `~~~${info}\nsrc/**\n~~~`, "Region fence may not carry an info string other than the exact 'txt'",
    ] as const),
    ["### heading\n", "Region may not contain a heading block"],
    ["> quoted\n", "Region may not contain a blockquote block"],
    ["---\n", "Region may not contain a thematic break block"],
    ["<div>\n", "Region may not contain an HTML block"],
    ["| path | note |\n| --- | --- |\n| src/** | x |\n", "Region may not contain a table block"],
  ] as const) {
    assert.throws(() => region(body), { name: "RegionDocumentError", message }, body);
  }
});

test("contract binding and amendment use the same Region refusal", () => {
  const source = authoredContract();
  const edit = { oldText: "src/**", newText: "src/**file" };
  const expected = {
    name: "KeiyakuError", category: "invalid-input",
    message: "Region pattern 'src/**file' may use ** only as a complete segment",
  };
  assert.throws(() => decodeContractDocument(source.replace(edit.oldText, edit.newText)), expected);
  assert.throws(() => prepareAmendDocument([edit])(decodeContractDocument(source)), expected);
});
