import assert from "node:assert/strict";
import test from "node:test";
import { prepareAmendDocument } from "../src/document/amend.js";
import { decodeContractDocument } from "../src/document/decode.js";
import { renderContractBody } from "../src/document/render.js";
import type { ContractBody } from "../src/document/types.js";
import { gate } from "../src/core/facts/types.js";
import { contractTerms, documentDerivation } from "../src/library/input.js";
import { Keis, Repo } from "../src/index.js";
import { singletonRequirement, verificationRequirement } from "../src/verification/declaration.js";
import { accepted, repositoryWithMain } from "./support/library-verbs.js";

const first = { executor: "bash", script: "npm run build && npm test", timeoutMs: 600_000 } as const;
const second = { executor: "bash", script: "npm run test:typecheck", timeoutMs: 300_000 } as const;
const body: ContractBody = {
  title: "Independent checks",
  context: "Run independent checks.",
  objective: "Retain separate evidence.",
  design: "Derive identities at the document boundary.",
  region: ["src/**"],
  criteria: "### Independent\n\nChecks retain their own evidence.\n",
  verification: [first, second],
  extensions: [],
};

function document(overrides: Partial<ContractBody> = {}) {
  return decodeContractDocument(renderContractBody({ ...body, ...overrides }));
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
  const amended = prepareAmendDocument(
    "## Replace: Verification\n```bash timeout=10m\nnpm run build && npm test\n```\n```bash timeout=5m\nnpm run lint\n```\n",
  )(document());
  const changed = contractTerms(decodeContractDocument(amended.document), selected, []).requirements.verified!;
  assert.equal(changed[0], original.requirements.verified![0]);
  assert.notEqual(changed[1], original.requirements.verified![1]);
  assert.deepEqual(contractTerms(document({ verification: [second] }), selected, []).requirements.verified, [
    verificationRequirement(second),
  ]);
});

test("an unrelated amendment preserves Verification bytes, segment and requirement identities", () => {
  const current = decodeContractDocument(
    renderContractBody(body).replace("## Verification\n\n", "## Verification\r\n\r\n\r\n"),
  );
  const result = prepareAmendDocument("## Append: Objective\nKeep earlier evidence.\n")(current);
  const amended = decodeContractDocument(result.document);
  const verificationStart = current.document.bytes.indexOf("## Verification");
  assert.equal(
    result.document.slice(result.document.indexOf("## Verification")),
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
  const referenceOnly = renderContractBody({ ...body, verification: [], verificationBody: "Reference notes only.\n" });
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
