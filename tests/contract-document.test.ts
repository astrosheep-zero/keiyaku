import { contractMarkdown } from "./support/markdown.js";
import assert from "node:assert/strict";
import test from "node:test";
import { prepareAmendDocument } from "../src/document/amend.js";
import { decodeContractDocument } from "../src/document/decode.js";
import { KeiyakuError } from "../src/errors.js";

function withSections(intent: string, verification?: string): string {
  return contractMarkdown("Day One", {
    Intent: intent,
    Design: "adapter.",
    Region: "~~~\nsrc/**\n~~~",
    ...(verification === undefined ? {} : { Verification: verification }),
  });
}

function firstFailure(
  markdown: string,
  options?: Readonly<{ requireTimeout?: boolean; allowLegacySections?: boolean }>,
): string {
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
    "## Intent",
    "ship the adapter cleanly.",
    "",
    "## Region",
    "~~~",
    "src/**",
    "~~~",
    "### Region heading",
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
  assert.equal(repaired.intent.trim(), "ship the adapter cleanly.");
  assert.deepEqual(repaired.verification, []);
  assert.equal(repaired.verificationBody?.trim(), "prose instead of a fence");
});

test("Intent accepts prose, bullets, and H3 headings and preserves authored bytes verbatim", () => {
  const source = withSections(
    "Lead prose.\n\n- bullet one\n- bullet two\n\n### Detail\nkept\r\n> quoted ## header\r\n#### Nested\r\n",
  );
  const body = decodeContractDocument(source);
  assert.equal(body.document.bytes, source);
  assert.ok(body.intent.startsWith("Lead prose."));
  assert.match(body.intent, /Lead prose\.\n\n- bullet one\n- bullet two\n\n### Detail\nkept\r\n/u);
  assert.throws(() => decodeContractDocument(withSections("  \r\n")), {
    name: "KeiyakuError",
    category: "invalid-input",
    message: "contract section 'Intent' is empty",
  });
});

test("new admission requires ## Intent while persisted reads remain compatible with legacy 5-section documents", () => {
  const legacy = contractMarkdown("Legacy", {
    Context: "facts.",
    Objective: "ship cleanly.",
    Design: "adapter.",
    Region: "src/**",
    Criteria: "done.",
  });
  assert.equal(firstFailure(legacy), "contract document is missing ## Intent");
  const decoded = decodeContractDocument(legacy, { allowLegacySections: true });
  assert.equal(decoded.legacySections, true);
  assert.equal(decoded.intent.trim(), "ship cleanly.");
  assert.deepEqual(decoded.region, ["src/**"]);
});

test("Verification preserves reference prose and non-executor fences while decoding executor declarations", () => {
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
  assert.equal(body.document.bytes, source);
  assert.deepEqual(body.verification, [{ executor: "bash", script: "echo ok", timeoutMs: 300_000 }]);
  assert.match(body.verificationBody ?? "", /Run only on request\./u);
  assert.match(body.verificationBody ?? "", /~~~json\n\{"note":true\}\n~~~/u);
  assert.match(body.verificationBody ?? "", /```bash timeout=5m\necho ok\n```/u);
  assert.match(body.verificationBody ?? "", /Trailing note\./u);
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
  assert.equal(
    firstFailure(malformed, { requireTimeout: true }),
    "Verification fences must be closed and use bash, zsh, or pwsh with timeout=<duration>",
  );
  for (const header of ["bash  timeout=5m", "bash\ttimeout=30s"]) {
    const decoded = decodeContractDocument(withSections("done", `\`\`\`${header}\ntrue\n\`\`\``), {
      requireTimeout: true,
    });
    assert.equal(decoded.verification.length, 1);
  }
});

test("Intent and Verification amendments revalidate through the same document decoder", () => {
  const current = decodeContractDocument(withSections("### Old\nold"));
  const replaced = prepareAmendDocument([
    { old: "### Old\nold", new: "- replaced\n- prose\n\n- appended" },
  ])(current).document;
  assert.equal(replaced.intent.trim(), "- replaced\n- prose\n\n- appended");
  assert.throws(() => prepareAmendDocument([{ old: "### Old\nold", new: "  \n" }])(current), {
    name: "KeiyakuError",
    category: "invalid-input",
    message: "contract section 'Intent' is empty",
  });
  assert.throws(
    () => prepareAmendDocument([{ old: "### Old\nold", new: "### Old\nold\n\n## Verification\n  \n" }])(current),
    {
      name: "KeiyakuError",
      category: "invalid-input",
      message: "contract section 'Verification' is empty",
    },
  );
  const verdict = prepareAmendDocument([
    {
      old: "### Old\nold",
      new: "### Old\nold\n\n## Verification\nNotes beside checks.\n\n```bash timeout=5m\ntrue\n```\n\nClosing note.",
    },
  ])(current).document;
  assert.deepEqual(verdict.verification, [{ executor: "bash", script: "true", timeoutMs: 300_000 }]);
  assert.match(verdict.verificationBody ?? "", /Notes beside checks\./u);
});
