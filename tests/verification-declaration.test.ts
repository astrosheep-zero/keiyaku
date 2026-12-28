import assert from "node:assert/strict";
import test from "node:test";
import { prepareAmendDocument } from "../src/document/amend.js";
import { decodeContractDocument } from "../src/document/decode.js";
import { formatDuration } from "../src/duration.js";
import { gate } from "../src/core/facts/types.js";
import { contractTerms, documentDerivation } from "../src/library/input.js";
import { Keis, Repo } from "../src/index.js";
import { singletonRequirement, verificationRequirement, type VerificationDeclaration } from "../src/verification/declaration.js";
import { accepted, repositoryWithMain } from "./support/library-verbs.js";
import { contractMarkdown } from "./support/markdown.js";

const first = { executor: "bash", script: "npm run build && npm test", timeoutMs: 600_000 } as const;
const second = { executor: "bash", script: "npm run test:typecheck", timeoutMs: 300_000 } as const;

function fence(declaration: VerificationDeclaration): string {
  const timeout = declaration.timeoutMs === undefined ? "" : ` timeout=${formatDuration(declaration.timeoutMs)}`;
  return `\`\`\`${declaration.executor}${timeout}\n${declaration.script}\n\`\`\``;
}

function markdown(
  overrides: Readonly<{
    title?: string;
    verification?: readonly VerificationDeclaration[];
    verificationBody?: string;
  }> = {},
): string {
  const checks = overrides.verification ?? [first, second];
  const verification =
    overrides.verificationBody ?? (checks.length === 0 ? undefined : checks.map(fence).join("\n\n"));
  return `${contractMarkdown(overrides.title ?? "Independent checks", {
    Context: "Run independent checks.",
    Objective: "Retain separate evidence.",
    Design: "Derive identities at the document boundary.",
    Region: "src/**",
    Criteria: "### Independent\n\nChecks retain their own evidence.",
    ...(verification === undefined ? {} : { Verification: verification }),
  })}\n`;
}

function document(
  overrides: Readonly<{
    title?: string;
    verification?: readonly VerificationDeclaration[];
    verificationBody?: string;
  }> = {},
) {
  return decodeContractDocument(markdown(overrides));
}

test("declaration identity includes only canonical executor, script, and declared deadline", () => {
  const identity = verificationRequirement(first);
  assert.equal(
    verificationRequirement({ timeoutMs: first.timeoutMs, script: first.script, executor: first.executor }),
    identity,
  );
  assert.notEqual(verificationRequirement({ ...first, executor: "zsh" }), identity);
  assert.notEqual(verificationRequirement({ ...first, script: "npm test" }), identity);
  assert.notEqual(verificationRequirement({ ...first, timeoutMs: 1_000 }), identity);
  assert.notEqual(verificationRequirement({ executor: first.executor, script: first.script }), identity);
});

test("document requirements preserve independent declarations through reorder, amendment, and forked title", () => {
  const selected = [gate("reviewed"), gate("verified"), gate("security")];
  const original = contractTerms(document(), selected, []);
  assert.deepEqual(original.requirements, {
    reviewed: [singletonRequirement(gate("reviewed"))],
    verified: [verificationRequirement(first), verificationRequirement(second)],
    security: [singletonRequirement(gate("security"))],
  });
  const reordered = contractTerms(document({ verification: [second, first] }), selected, []);
  assert.deepEqual(reordered.requirements.verified, [...original.requirements.verified!].reverse());
  assert.deepEqual(
    contractTerms(document({ title: "Fork of independent checks" }), selected, []).requirements,
    original.requirements,
  );
  const amended = prepareAmendDocument([
    { old: "npm run test:typecheck", new: "npm run lint" },
  ])(document());
  const changed = contractTerms(amended.document, selected, []).requirements.verified!;
  assert.equal(changed[0], original.requirements.verified![0]);
  assert.notEqual(changed[1], original.requirements.verified![1]);
  assert.deepEqual(contractTerms(document({ verification: [second] }), selected, []).requirements.verified, [
    verificationRequirement(second),
  ]);
});

test("an unrelated amendment preserves Verification bytes, segment and requirement identities", () => {
  const current = decodeContractDocument(
    markdown().replace("## Verification\n", "## Verification\r\n\r\n\r\n"),
  );
  const result = prepareAmendDocument([
    { old: "Retain separate evidence.", new: "Retain separate evidence.\n\nKeep earlier evidence." },
  ])(current);
  const amended = result.document;
  const verificationStart = current.document.bytes.indexOf("## Verification");
  assert.equal(
    amended.document.bytes.slice(amended.document.bytes.indexOf("## Verification")),
    current.document.bytes.slice(verificationStart),
  );
  assert.notEqual(amended.document.key, current.document.key);
  assert.equal(amended.verificationSegment, current.verificationSegment);
  assert.deepEqual(amended.verification, current.verification);
  assert.deepEqual(
    amended.segments.filter((segment) => current.segments.includes(segment)),
    current.segments.filter((_, index) => index !== 1),
  );
  assert.deepEqual(
    contractTerms(amended, [gate("verified")], []).requirements,
    contractTerms(current, [gate("verified")], []).requirements,
  );
});

test("exact duplicate declarations collapse obligations without losing their invocation indexes", () => {
  const decoded = document({ verification: [first, second, first] });
  assert.deepEqual(contractTerms(decoded, [gate("verified")], []).requirements.verified, [
    verificationRequirement(first),
    verificationRequirement(second),
  ]);
  const prepared = documentDerivation(decoded).verification;
  assert.equal(prepared.kind, "prepared");
  if (prepared.kind === "prepared") assert.equal(prepared.data!.declarations.length, 3);
});

test("reference-only Verification decodes but prepares no executable declaration", () => {
  const referenceOnly = document({ verification: [], verificationBody: "Reference notes only.\n" });
  assert.deepEqual(referenceOnly.verification, []);
  assert.equal(referenceOnly.verificationBody?.trim(), "Reference notes only.");
  assert.equal(documentDerivation(referenceOnly).verification.kind, "refused");
});

test("reference-only Verification binds ungated yet refuses the verified gate and explicit verify", async () => {
  const repository = repositoryWithMain();
  const keis = Keis.of(await Repo.at(repository.path));
  const referenceOnly = markdown({ verification: [], verificationBody: "Reference notes only.\n" });
  const bound = accepted(await keis.bind({ terms: referenceOnly, target: null, gates: [] }));
  const gated = await keis.bind({ terms: referenceOnly, target: null, gates: ["verified"] });
  assert.ok(gated.kind === "refused");
  assert.deepEqual(gated.reason, { kind: "verification-declaration-invalid" });
  const verification = await bound.kei.verify();
  assert.ok(verification.kind === "refused");
  assert.deepEqual(verification.reason, { kind: "verification-declaration-invalid" });
});

test("Verification requirements depend on gate selection while preparation depends only on declarations", () => {
  assert.deepEqual(contractTerms(document(), [gate("reviewed")], []).requirements, {
    reviewed: [singletonRequirement(gate("reviewed"))],
  });
  assert.deepEqual(contractTerms(document(), [], []).requirements, {});
  const prepared = documentDerivation(document()).verification;
  assert.ok(prepared.kind === "prepared");
  assert.deepEqual(prepared.data.declarations, [first, second]);
  const noChecks = document({ verification: [] });
  assert.equal(documentDerivation(noChecks).verification.kind, "refused");
});
