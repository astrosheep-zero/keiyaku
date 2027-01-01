import assert from "node:assert/strict";
import test from "node:test";
import { prepareAmendDocument } from "../src/document/amend.js";
import { decodeContractDocument } from "../src/document/decode.js";
import { gate } from "../src/core/facts/types.js";
import { contractTerms, documentDerivation } from "../src/library/input.js";
import { Keis, Repo } from "../src/index.js";
import { singletonRequirement, verificationRequirement } from "../src/verification/declaration.js";
import { accepted, assertRefused, document, repositoryWithMain } from "./support/library-verbs.js";

const first = { executor: "bash", script: "npm test", timeoutMs: 60_000 } as const;
const second = { ...first, script: "npm run test:typecheck" } as const;
const fence = (script: string) => `\`\`\`bash timeout=1m\n${script}\n\`\`\``;
const withVerification = (body: string) => `${document()}\n## Verification\n\n${body}\n`;
const originalBytes = withVerification([first.script, second.script].map(fence).join("\n\n"));
const selected = [gate("reviewed"), gate("verified"), gate("security")];
const requirements = (bytes: string) => contractTerms(decodeContractDocument(bytes), selected, []).requirements;

test("requirement identity includes canonical executor, script and deadline only", () => {
  const identity = verificationRequirement(first);
  assert.equal(
    verificationRequirement({ script: first.script, timeoutMs: first.timeoutMs, executor: first.executor }),
    identity,
  );
  for (const changed of [
    second,
    { ...first, executor: "zsh" as const },
    { ...first, timeoutMs: 1_000 },
    { executor: first.executor, script: first.script },
  ]) {
    assert.notEqual(verificationRequirement(changed), identity);
  }
  assert.deepEqual(requirements(originalBytes), {
    reviewed: [singletonRequirement(gate("reviewed"))],
    verified: [identity, verificationRequirement(second)],
    security: [singletonRequirement(gate("security"))],
  });
  assert.deepEqual(
    requirements(originalBytes.replace("# Library verbs", "# Forked title")),
    requirements(originalBytes),
  );
});

test("duplicates share obligations, not invocation positions; gate selection does not suppress preparation", () => {
  const decoded = decodeContractDocument(
    withVerification([first.script, second.script, first.script].map(fence).join("\n\n")),
  );
  assert.deepEqual(contractTerms(decoded, selected, []).requirements, requirements(originalBytes));
  assert.deepEqual(contractTerms(decoded, [gate("reviewed")], []).requirements, {
    reviewed: [singletonRequirement(gate("reviewed"))],
  });
  assert.deepEqual(contractTerms(decoded, [], []).requirements, {});
  const prepared = documentDerivation(decoded).verification;
  assert.ok(prepared.kind === "prepared");
  assert.deepEqual(prepared.data.declarations, [first, second, first]);
});

test("an unrelated amendment preserves exact Verification bytes, segment and obligations", () => {
  const bytes = originalBytes.replace("## Verification\n", "## Verification\r\n\r\n\r\n");
  const current = decodeContractDocument(bytes);
  const { document: amended } = prepareAmendDocument([
    { oldText: "Exercise the public domain objects.", newText: "Retain earlier evidence." },
  ])(current);
  const verification = (markdown: string) => markdown.slice(markdown.indexOf("## Verification"));
  assert.equal(verification(amended.document.bytes), verification(bytes));
  assert.notEqual(amended.document.key, current.document.key);
  assert.equal(amended.verificationSegment, current.verificationSegment);
  assert.deepEqual(amended.verification, current.verification);
  assert.deepEqual(
    amended.segments.filter((segment) => current.segments.includes(segment)),
    current.segments.slice(1),
  );
  assert.deepEqual(requirements(amended.document.bytes), requirements(bytes));
});

test("reference-only Verification binds ungated but is not executable or a verified obligation", async () => {
  const terms = withVerification("Reference notes only.");
  const decoded = decodeContractDocument(terms);
  assert.deepEqual(decoded.verification, []);
  assert.equal(decoded.verificationBody?.trim(), "Reference notes only.");
  assert.equal(documentDerivation(decoded).verification.kind, "refused");
  assert.equal(documentDerivation(decodeContractDocument(document())).verification.kind, "refused");
  const keis = Keis.of(await Repo.at(repositoryWithMain().path));
  const bound = accepted(await keis.bind({ terms, target: null, gates: [] }));
  const reason = { kind: "verification-declaration-invalid" } as const;
  await assertRefused(() => keis.bind({ terms, target: null, gates: ["verified"] }), reason);
  await assertRefused(() => bound.kei.verify(), reason);
});
