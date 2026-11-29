import { contractMarkdown } from "./support/markdown.js";
import assert from "node:assert/strict";
import test from "node:test";
import { prepareAmendDocument } from "../src/document/amend.js";
import { decodeContractDocument } from "../src/document/decode.js";
import { decodeCanonicalContractDocument, renderContractBody } from "../src/document/render.js";
import { KeiyakuError } from "../src/errors.js";

function withSections(criteria: string, verification?: string): string {
  return contractMarkdown("Day One", {
    Context: "facts.",
    Objective: "ship.",
    Design: "adapter.",
    Region: "~~~\nsrc/**\n~~~",
    Criteria: criteria,
    ...(verification === undefined ? {} : { Verification: verification }),
  });
}

function firstFailure(markdown: string, options?: Readonly<{ requireTimeout?: boolean }>): string {
  try {
    decodeContractDocument(markdown, options);
  } catch (error) {
    assert.ok(error instanceof KeiyakuError);
    assert.equal(error.category, "invalid-input");
    return error.message;
  }
  return "accepted";
}

test("contract Markdown still reports the first structural failure and admits prose terms after repair", () => {
  const source = [
    "# Broken",
    "",
    "## Context",
    "facts.",
    "",
    "## Objective",
    "ship.",
    "",
    "## Region",
    "~~~",
    "src/**",
    "~~~",
    "### Region heading",
    "",
    "## Criteria",
    "- flat criterion",
    "",
    "## Verification",
    "prose instead of a fence",
    "",
    "## Gates",
    "reserved",
  ].join("\n");
  const withDesign = source.replace("## Region", "## Design\nKeep one adapter.\n\n## Region");
  const withoutReserved = withDesign.replace("\n\n## Gates\nreserved", "");
  const withoutRegionHeading = withoutReserved.replace("### Region heading\n", "");

  assert.equal(firstFailure(source), "contract document is missing ## Design");
  assert.equal(firstFailure(withDesign), "gates is not a contract Markdown section");
  assert.equal(firstFailure(withoutReserved), "Region may not contain a heading block");
  const repaired = decodeContractDocument(withoutRegionHeading);
  assert.deepEqual(repaired.region, ["src/**"]);
  assert.equal(repaired.criteria.trim(), "- flat criterion");
  assert.deepEqual(repaired.verification, []);
  assert.equal(repaired.verificationBody?.trim(), "prose instead of a fence");
});

test("Criteria accepts prose, bullets, and H3 headings and preserves authored bytes", () => {
  const source = withSections(
    "Lead prose.\n\n- bullet one\n- bullet two\n\n### Detail\nkept\r\n> quoted ## header\r\n#### Nested\r\n",
  );
  const body = decodeContractDocument(source);
  assert.ok(body.criteria.startsWith("Lead prose."));
  assert.match(body.criteria, /Lead prose\.\n\n- bullet one\n- bullet two\n\n### Detail\nkept\r\n/u);
  const rendered = renderContractBody(body);
  assert.match(rendered, /## Criteria\n\nLead prose\.\n\n- bullet one\n- bullet two\n\n### Detail\nkept\r\n/u);
  assert.equal(decodeCanonicalContractDocument(rendered).document.bytes, rendered);
  assert.throws(() => decodeContractDocument(withSections("  \r\n")), {
    name: "KeiyakuError",
    category: "invalid-input",
    message: "contract section 'Criteria' is empty",
  });
});

test("Verification preserves reference prose and non-executor fences while canonicalizing executor fences", () => {
  const source = withSections(
    "### Done\nshipped",
    [
      "Run only on request.",
      "",
      "~~~json",
      '{"note":true}',
      "~~~",
      "",
      "```bash timeout=300s",
      "echo ok",
      "```",
      "",
      "Trailing note.",
    ].join("\n"),
  );
  const body = decodeContractDocument(source);
  assert.deepEqual(body.verification, [{ executor: "bash", script: "echo ok", timeoutMs: 300_000 }]);
  assert.match(body.verificationBody ?? "", /Run only on request\./u);
  assert.match(body.verificationBody ?? "", /~~~json\n\{"note":true\}\n~~~/u);
  assert.match(body.verificationBody ?? "", /```bash timeout=5m\necho ok\n```/u);
  assert.match(body.verificationBody ?? "", /Trailing note\./u);

  const rendered = renderContractBody(body);
  const canonical = decodeCanonicalContractDocument(rendered);
  assert.equal(canonical.document.bytes, rendered);
  assert.equal(decodeCanonicalContractDocument(canonical.document.bytes).document.bytes, rendered);
});

test("reference-only Verification decodes without declarations and blank Verification is refused", () => {
  const body = decodeContractDocument(withSections("done", "Reference notes only.\n\n~~~txt\nnot a check\n~~~"));
  assert.deepEqual(body.verification, []);
  assert.match(body.verificationBody ?? "", /Reference notes only\./u);
  assert.throws(() => decodeContractDocument(withSections("done", "\r\n \r\n")), {
    name: "KeiyakuError",
    category: "invalid-input",
    message: "contract section 'Verification' is empty",
  });
});

test("malformed and unclosed executor fences are refused", () => {
  const malformed = withSections("done", "```bash timout=5m\ntrue\n```");
  assert.equal(
    firstFailure(malformed),
    "Verification fences must be closed and use bash, zsh, or pwsh with optional timeout=<duration>",
  );
  const flags = withSections("done", "```bash timeout=5m extra\ntrue\n```");
  assert.equal(
    firstFailure(flags),
    "Verification fences must be closed and use bash, zsh, or pwsh with optional timeout=<duration>",
  );
  assert.equal(firstFailure(withSections("done", "```bash timeout=5m\ntrue\n")), "Verification fences must be closed");
  assert.equal(
    firstFailure(withSections("done", "- note\n\n  ~~~bash timeout=5m\n  true\n")),
    "Verification fences must be closed",
  );
  const missingTimeout = withSections("done", "```bash\ntrue\n```");
  assert.equal(
    firstFailure(missingTimeout, { requireTimeout: true }),
    "Verification declarations must specify timeout=<duration>",
  );
});

test("Criteria amendments use the prose path while Verification amendments stay fenced and timed", () => {
  const current = decodeContractDocument(renderContractBody(decodeContractDocument(withSections("### Old\nold"))));
  const replaced = decodeContractDocument(
    prepareAmendDocument("## Replace: Criteria\n- replaced\n- prose\n\n## Append: Criteria\n- appended\n")(current)
      .document,
  );
  assert.equal(replaced.criteria.trim(), "- replaced\n- prose\n\n- appended");
  assert.throws(() => prepareAmendDocument("## Add: Criteria\n### Extra\nextra\n")(current), {
    name: "KeiyakuError",
    category: "invalid-input",
    message: "Add does not support Criteria",
  });
  assert.throws(() => prepareAmendDocument("## Replace: Criteria\n  \n")(current), {
    name: "KeiyakuError",
    category: "invalid-input",
    message: "Criteria operation body must be nonblank",
  });
  assert.throws(() => prepareAmendDocument("## Replace: Verification\n  \n")(current), {
    name: "KeiyakuError",
    category: "invalid-input",
    message: "Verification operation body must be nonblank",
  });
  const verdict = decodeContractDocument(
    prepareAmendDocument(
      "## Replace: Verification\nNotes beside checks.\n\n```bash timeout=5m\ntrue\n```\n\nClosing note.\n",
    )(current).document,
  );
  assert.deepEqual(verdict.verification, [{ executor: "bash", script: "true", timeoutMs: 300_000 }]);
  assert.match(verdict.verificationBody ?? "", /Notes beside checks\./u);
  assert.equal(
    decodeCanonicalContractDocument(renderContractBody(verdict)).document.bytes,
    renderContractBody(verdict),
  );
});
