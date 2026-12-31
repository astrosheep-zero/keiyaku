import assert from "node:assert/strict";
import test from "node:test";
import { contractId, contractIdFromSegment, contractSegment } from "../src/core/facts/types.js";
import { identityCoordinate, identitySegments } from "../src/identity/coordinates.js";
import { mintIdentitySegment } from "../src/identity/mint.js";
import { fitIdentityStem, fitIdentityStemWords, normalizeIdentityStem } from "../src/identity/normalize.js";

test("Contract identities round-trip canonical and persisted long segments without accepting traversal or foreign families", () => {
  for (const segment of ["example", "legacy-contract-name-that-predates-the-current-generated-id-budget-0123456789"]) {
    const id = contractIdFromSegment(segment);
    assert.equal(id, `kei/${segment}`);
    assert.equal(contractId(id), id);
    assert.equal(contractSegment(id), segment);
  }
  for (const invalid of ["example", "debt/example", "kei/one/two", "kei/.", "kei/.."]) {
    assert.throws(() => contractId(invalid), /kei\/<contract-segment>/u, invalid);
  }
  const id = identityCoordinate({ family: "aku", segments: ["worker", "1234abcd"] });
  assert.equal(id, "aku/worker/1234abcd");
  assert.deepEqual(identitySegments({ family: "aku", value: id }), ["worker", "1234abcd"]);
  assert.throws(() => identitySegments({ family: "kei", value: id }), /identity must use kei\//u);
  for (const segment of ["", ".", ".."]) {
    assert.throws(() => contractIdFromSegment(segment), /nonempty segments/u);
    assert.throws(() => identityCoordinate({ family: "aku", segments: [segment] }), /nonempty segments/u);
    assert.throws(() => identitySegments({ family: "aku", value: `aku/${segment}` }), /invalid segment/u);
  }
});

const repair = "\u4fee\u590d";
const evidence = "\u8bc1\u636e";
const coder = "\u{1f469}\u200d\u{1f4bb}";
const flag = "\u{1f1e8}\u{1f1f3}";

test("identity normalization folds spelling while preserving sticky inner dots and whole graphemes", () => {
  const spellings = [
    ["foo.bar", "foo.bar"],
    ["foo..bar", "foo.bar"],
    ["foo. -bar", "foo-bar"],
    ["foo-.-bar", "foo-bar"],
    [".foo.bar.", "foo.bar"],
    ["\uff46\uff4f\uff4f\uff0e\uff42\uff41\uff52", "foo.bar"],
    ["Fix the .NET runtime", "fix-the-net-runtime"],
    [`${repair}.review.${evidence}`, `${repair}.review.${evidence}`],
    [`${coder}.${flag}`, `${coder}.${flag}`],
    [`  ${repair} REVIEW ${coder} / ${flag} ${evidence}  `, `${repair}-review-${coder}-${flag}-${evidence}`],
    ["...", ""],
  ] as const;
  for (const [source, expected] of spellings) {
    const normalized = normalizeIdentityStem({ source });
    assert.equal(normalized, expected, source);
    assert.equal(normalizeIdentityStem({ source: normalized }), expected);
  }
});

test("identity fitting respects the portable byte budget and whole graphemes at separator boundaries", () => {
  assert.equal(fitIdentityStem({ stem: "foo.bar", maxBytes: 4 }), "foo");
  assert.equal(fitIdentityStem({ stem: "foo.bar", maxBytes: 5 }), "foo.b");
  assert.equal(fitIdentityStem({ stem: `${repair}${coder}${evidence}`, maxBytes: 10, suffix: "abc" }), `${repair}-abc`);
  assert.equal(fitIdentityStemWords({ stem: "foo.bar-baz", maxCodePoints: 4 }), "foo");
  // The wide grapheme leaves budget for the next word after the dangling dot is removed.
  assert.equal(fitIdentityStemWords({ stem: "ab.\u{1f468}\u200d\u{1f469}\u200d\u{1f467}x-cd", maxCodePoints: 6 }), "ab-cd");
  assert.equal(fitIdentityStemWords({ stem: "abcdefghijklmnopqrstuvwxyz".repeat(2), maxCodePoints: 32 }), "abcdefghijklmnopqrstuvwxyzabcdef");
  assert.throws(() => fitIdentityStemWords({ stem: repair, maxCodePoints: 0 }), /positive safe integer/u);
});

test("identity minting redraws a fresh suffix after collisions and stops at the attempt budget", async () => {
  for (const winningIndex of [2, -1]) {
    const draws = ["0000", "0001", "0002"];
    const attempted: string[] = [];
    const result = await mintIdentitySegment({
      stem: "example",
      attempts: draws.length,
      drawSuffix: () => draws[attempted.length]!,
      attempt: async (segment) => {
        attempted.push(segment);
        return { segment, collision: attempted.length - 1 !== winningIndex };
      },
      collision: (value) => value.collision,
    });
    assert.deepEqual(attempted, draws.map((suffix) => `example-${suffix}`));
    assert.deepEqual(result, { segment: "example-0002", collision: winningIndex === -1 });
  }
  await assert.rejects(mintIdentitySegment({
    stem: "example",
    attempts: 1,
    drawSuffix: () => "ABCDE",
    attempt: async (segment) => segment,
    collision: () => false,
  }), /four lowercase hexadecimal digits/u);
});
