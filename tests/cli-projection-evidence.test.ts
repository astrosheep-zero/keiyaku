import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { namedValueLines } from "../src/cli/render/value.js";
import { renderKanshiText } from "../src/cli/render/kanshi.js";
import { placementLines } from "../src/cli/render/receipt.js";
import { renderContractHistory } from "../src/cli/render/contract-history.js";
import { contractId, gate, requirementId, snapshotId } from "../src/core/facts/types.js";
import { contractDetail, cliJson, runCli } from "./support/cli-fixtures.js";
import { temporaryDirectory } from "./support/process.js";

test("spawn distinguishes a malformed definition from absence", async (t) => {
  const root = temporaryDirectory(t, "keiyaku-cli-definition-");
  const home = join(root, "home");
  const definitions = join(home, "akumas");
  mkdirSync(definitions, { recursive: true });
  const broken = join(definitions, "broken.md");
  writeFileSync(broken, "---\nprovider: false\n---\n");
  const runtime = { cwd: root, environment: { KEIYAKU_HOME: home } };
  const missing = await cliJson<{ absent: boolean; searched: string[] }>(["spawn", "missing", "go"], runtime);
  assert.equal(missing.exit, 1);
  assert.equal(missing.value.absent, true);
  assert.ok(missing.value.searched.includes(join(definitions, "missing.md")));
  const invalid = await runCli(["spawn", "broken", "go"], runtime);
  assert.equal(invalid.exit, 1);
  assert.match(invalid.stdout, /reason  is invalid: Akuma provider must be a nonblank string · broken/u);
  assert.ok(invalid.stdout.includes(`searched  ${broken}`));
});

test("opaque fields preserve type and structure and escape unsafe keys and strings reversibly", () => {
  const unsafe = "a\u200db";
  assert.deepEqual(namedValueLines("value", {
    camelCase: "false", camel_case: false, empty: [], rows: [1, "1"], [unsafe]: "a\n\tb",
  }), [
    "value  object (5)",
    '  camelCase  "false"',
    "  camel_case  false",
    "  empty  list (0)",
    "  rows  list (2)",
    '    "0"  1',
    '    "1"  "1"',
    '  "a\\u200db"  "a\\n\\tb"',
  ]);
  for (const value of [unsafe, "a\ufffdb", "\u2028\u2029", "\u007f", "\n\t"]) {
    const [line] = namedValueLines("value", value);
    assert.ok(line);
    assert.equal(JSON.parse(line.slice("value  ".length)), value);
    assert.doesNotMatch(line, /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
  }
});

test("addressed status keeps workspace and check evidence even after termination", () => {
  const at = "2026-08-12T00:00:00.000Z";
  const previousSnapshot = snapshotId("abcdef01" + "1".repeat(32));
  const currentSnapshot = snapshotId("abcdef02" + "2".repeat(32));
  const staleReason = "snapshot-changed";
  const requirement = requirementId("check-stale");
  const report = contractDetail({
    worktree: "/repo/copyable-worktree",
    worktreeState: "unavailable",
    gateDetails: [
      {
        gate: "verified", index: 1, requirement: requirementId("check-fail"),
        current: { kind: "attested", verdict: "unsatisfied", summary: "Build failed", at },
      },
      {
        gate: "verified", index: 2, requirement,
        current: { kind: "stale", priorVerdict: "satisfied", reason: { kind: staleReason, previousSnapshot, currentSnapshot } },
      },
      { gate: "verified", index: 3, requirement: requirementId("check-missing"), current: { kind: "missing" } },
    ],
    blockedBy: [{ contractId: contractId("kei/prerequisite"), state: "abandoned" }],
    warnings: ["checkout unavailable: checkout read failed"],
  });
  const expected = [
    "verification #1 · current · unsatisfied",
    "verification #2 · stale · snapshot changed abcdef01 -> abcdef02",
    "verification #3 · missing",
    "kei/prerequisite · abandoned",
    "worktree  /repo/copyable-worktree",
    "workspace  unavailable",
    "checkout unavailable: checkout read failed",
    "verification #1 summary\n    Build failed",
  ];
  for (const phase of ["bound", "claimed"] as const) {
    const text = renderKanshiText({ ...report, phase });
    let previous = -1;
    for (const fact of expected) {
      const position = text.indexOf(fact);
      assert.ok(position > previous, `${phase} retains ordered fact: ${fact}`);
      previous = position;
    }
  }
  const receipt = placementLines({
    placed: false, reason: "gates-unsatisfied", unmet: [{ gate: "verified", requirement, state: "stale", staleReason }],
  }).join("\n");
  assert.match(receipt, /check-stale stale \(snapshot changed\)/u);
  assert.doesNotMatch(receipt, /abcdef/u);
});

test("history renders known subject kinds safely and keeps unknown kinds literal", () => {
  const unknown = '[["future-kind","opaque identity"]]';
  const text = renderContractHistory({
    kind: "contract",
    contractId: contractId("kei/history"),
    events: ['[["document","opaque\\u0001identity"]]', unknown].map((subject, index) => ({
      kind: "attestation", id: String(index + 1), at: "2026-11-09T13:03:00Z",
      gate: gate("verified"), requirement: requirementId("check-build"), verdict: "satisfied", subject,
    })),
  });
  assert.match(text, /subject document opaque�identity/u);
  assert.ok(text.includes(`subject ${unknown}`));
});
