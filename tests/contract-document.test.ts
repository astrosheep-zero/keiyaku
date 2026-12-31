import assert from "node:assert/strict";
import test from "node:test";
import { decodeContractDocument } from "../src/document/decode.js";
import { KeiyakuError } from "../src/errors.js";
import { authoredContract } from "./support/library-verbs.js";
import { contractMarkdown } from "./support/markdown.js";

function firstFailure(markdown: string, requireTimeout = false): string {
  try {
    decodeContractDocument(markdown, { requireTimeout });
  } catch (error) {
    assert.ok(error instanceof KeiyakuError);
    assert.equal(error.category, "invalid-input");
    return error.message;
  }
  assert.fail("expected an invalid document");
}

test("binding reports one structural failure at a time and preserves repaired prose terms", () => {
  const region = "~~~\nsrc/**\n~~~";
  const source = authoredContract({ Region: `${region}\n### Region heading`, Verification: "prose instead of a fence", Gates: "reserved" });
  const untitled = source.replace("# Current\n\n", "");
  assert.equal(firstFailure(untitled), "contract document requires exactly one H1 title");
  assert.equal(firstFailure(source.replace("## Design\ndesign\n\n", "")), "contract document is missing ## Design");
  assert.equal(firstFailure(source), "gates is not a contract Markdown section");
  const withoutReserved = source.replace("\n\n## Gates\nreserved", "");
  assert.equal(firstFailure(withoutReserved), "Region may not contain a heading block");
  const repaired = decodeContractDocument(withoutReserved.replace("\n### Region heading", ""));
  assert.deepEqual(repaired.region, ["src/**"]);
  assert.equal(repaired.verificationBody, "prose instead of a fence");
  assert.deepEqual(repaired.verification, []);
  assert.equal(firstFailure(authoredContract({ Intent: "  \r\n" })), "contract section 'Intent' is empty");
  assert.equal(firstFailure(authoredContract({ Verification: "\r\n \r\n" })), "contract section 'Verification' is empty");
});

test("authored bytes stay exact while Verification decodes checks alongside reference prose and fences", () => {
  const reference = 'Run only on request.\n\n~~~json\n{"note":true}\n~~~';
  const source = authoredContract({ Verification: `${reference}\n\n\`\`\`bash timeout=300s\necho ok\n\`\`\`\n\nTrailing note.` });
  const body = decodeContractDocument(source);
  assert.equal(body.document.bytes, source);
  assert.match(body.intent, /^Lead prose\.  \r\n/u);
  assert.match(body.intent, /- outer \[link\]\(target\)/u);
  assert.match(body.intent, /### Detail\nBefore\.\r\n/u);
  assert.deepEqual(body.verification, [{ executor: "bash", script: "echo ok", timeoutMs: 300_000 }]);
  assert.equal(body.verificationBody, `${reference}\n\n\`\`\`bash timeout=5m\necho ok\n\`\`\`\n\nTrailing note.`);
  const referenceOnly = decodeContractDocument(authoredContract({ Verification: reference }));
  assert.deepEqual(referenceOnly.verification, []);
  assert.equal(referenceOnly.verificationBody, reference);
});

test("new documents require Intent while legacy persisted terms still read", () => {
  const legacy = contractMarkdown("Legacy", { Context: "facts.", Objective: "ship cleanly.", Design: "design", Region: "src/**", Criteria: "done." });
  assert.equal(firstFailure(legacy), "contract document is missing ## Intent");
  const decoded = decodeContractDocument(legacy, { allowLegacySections: true });
  assert.equal(decoded.legacySections, true);
  assert.equal(decoded.intent.trim(), "ship cleanly.");
  assert.deepEqual(decoded.region, ["src/**"]);
});

test("executor fences require valid headers and closure, and new declarations require a deadline", () => {
  const invalidHeader = "Verification fences must be closed and use bash, zsh, or pwsh with";
  for (const [fence, diagnostic, requireTimeout] of [
    ["```bash timout=5m\ntrue\n```", `${invalidHeader} optional timeout=<duration>`, false],
    ["```bash timeout=5m extra\ntrue\n```", `${invalidHeader} optional timeout=<duration>`, false],
    ["```bash timeout=5m\ntrue\n", "Verification fences must be closed", false],
    ["- note\n\n  ~~~bash timeout=5m\n  true\n", "Verification fences must be closed", false],
    ["```bash\ntrue\n```", "Verification declarations must specify timeout=<duration>", true],
    ["```bash timout=5m\ntrue\n```", `${invalidHeader} timeout=<duration>`, true],
  ] as const) {
    assert.equal(firstFailure(authoredContract({ Verification: fence }), requireTimeout), diagnostic, fence);
  }
  for (const [header, timeoutMs] of [["bash  timeout=5m", 300_000], ["bash\ttimeout=30s", 30_000]] as const) {
    const { verification } = decodeContractDocument(authoredContract({ Verification: `\`\`\`${header}\ntrue\n\`\`\`` }), { requireTimeout: true });
    assert.deepEqual(verification, [{ executor: "bash", script: "true", timeoutMs }]);
  }
});
