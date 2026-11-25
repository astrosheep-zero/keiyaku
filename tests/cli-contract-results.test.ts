import assert from "node:assert/strict";
import test from "node:test";
import { contractId, changeId, gate, requirementId, snapshotId } from "../src/core/facts/types.js";
import { KeiyakuError } from "../src/index.js";
import { classifyVerb, type VerbOutput } from "../src/library/keiyaku-verbs.js";
import { renderContractHistory } from "../src/cli/render/contract-history.js";
import { contractWaitMemberText } from "../src/cli/render/contract-wait.js";
import { placementLines, effectLines } from "../src/cli/render/receipt.js";
import { renderVerb } from "../src/cli/render/verbs.js";

const id = contractId("kei/compact-cli");
const context = { columns: 120, color: false };

test("Contract wait renders change, acceptance, waiting, unavailable and missing distinctly", () => {
  for (const state of ["changed", "accepted", "waiting", "unavailable", "missing"] as const) {
    const text = contractWaitMemberText({ contract: id, state });
    assert.ok(text.includes(id));
    assert.ok(text.endsWith(state));
  }
});

test("subject display keeps terminal-safe parts and literal unknown representations", () => {
  const unknown = '[["future-kind","opaque identity"]]';
  const text = renderContractHistory({
    kind: "contract",
    contractId: id,
    events: [
      {
        kind: "attestation",
        id: "1",
        at: "2026-11-09T13:03:00Z",
        gate: gate("verified"),
        requirement: requirementId("check-build"),
        verdict: "satisfied",
        subject: '[["document","opaque\\u0001identity"]]',
      },
      {
        kind: "attestation",
        id: "2",
        at: "2026-11-09T13:04:00Z",
        gate: gate("verified"),
        requirement: requirementId("check-build"),
        verdict: "satisfied",
        subject: unknown,
      },
    ],
  });
  assert.match(
    text,
    /subject document opaque�identity/u,
    "a recorded identity is laid out as a terminal-safe labeled fact",
  );
  assert.ok(
    text.includes(`subject ${unknown}`),
    "an unknown subject kind stays literal evidence instead of gaining a guessed reading",
  );
});


test("normal and exceptional Contract receipts retain the same optional diagnostic evidence", () => {
  const diagnostic = "/tmp/check-scene: requirement check-a: removal failed";
  const candidate = snapshotId("a".repeat(40));
  const integration = snapshotId("b".repeat(40));
  const contentId = changeId("c".repeat(40));
  const delivery = Object.freeze({
    kind: "accepted" as const, contractId: id, candidate, integration, contentId,
    warnings: Object.freeze([diagnostic]),
  });
  const ordinary = renderVerb("deliver", { contract: id }, { kind: "returned", value: delivery }, context);
  const preview = renderVerb("deliver", { contract: id, dryRun: true }, {
    kind: "returned", value: { kind: "ready", contractId: id, candidate, integration, contentId, scope: {}, warnings: [diagnostic] },
  }, context);
  const terminal = renderVerb("abandon", { contract: id }, {
    kind: "returned", value: { kind: "accepted", contractId: id, warnings: [diagnostic] },
  }, context);
  const failure = new KeiyakuError("aborted", "cancelled after delivery", {
    cause: new Error("native cancellation"),
    outcome: {
      kind: "contract", contractId: id, warnings: [diagnostic],
      admitted: [{ kind: "deliver", candidate, integration, contentId }],
    },
  });
  const completion = { kind: "threw" as const, error: failure };
  const exceptional = renderVerb("deliver", { contract: id }, completion, context);
  const evidence = `  warning\n  ${diagnostic}`;
  for (const text of [ordinary, preview, terminal, exceptional]) assert.ok(text.includes(evidence), text);
  assert.equal(ordinary.split("\n")[0], `✓ delivered  ${id} (${candidate.slice(0, 7)} -> ${integration.slice(0, 7)})`);
  assert.equal(preview.split("\n")[0], `deliver --dry-run accepted  ${id}`);
  assert.equal(
    exceptional.split("\n")[0],
    `× deliver ${classifyVerb("deliver", { contract: id }, completion)}  ${id}`,
  );
  assert.ok(
    exceptional.includes(`  admitted deliver  ${candidate.slice(0, 7)} -> ${integration.slice(0, 7)}`),
  );
  assert.ok(exceptional.includes("native cancellation"));
});

test("reconciliation and exceptional receipts share ordered repeated native movement", () => {
  const effect = Object.freeze({ kind: "ref" as const, name: "refs/heads/main", before: "a".repeat(40), after: "b".repeat(40) });
  const reconciliation = renderVerb("reconcile", { contract: id }, {
    kind: "returned", value: { kind: "contract", contractId: id, effects: [effect, effect] },
  }, { columns: 15, color: false });
  const failed = renderVerb("reconcile", { contract: id }, {
    kind: "threw", error: new KeiyakuError("internal", "after movement", {
      outcome: { kind: "contract", contractId: id, effects: [effect, effect] },
    }),
  }, { columns: 15, color: false });
  const rows = ["  ref main  aaaaaaa..bbbbbbb"];
  assert.deepEqual(reconciliation.split("\n").slice(1), [...rows, ...rows]);
  assert.deepEqual(failed.split("\n").slice(-2), [...rows, ...rows]);
});

test("failed delivery keeps independent admitted work, placed movement and dependent stop", () => {
  const value: VerbOutput<"deliver"> = {
    kind: "accepted", contractId: id,
    candidate: snapshotId("a".repeat(40)), integration: snapshotId("b".repeat(40)), contentId: changeId("c".repeat(40)),
    placement: { placed: true, after: snapshotId("b".repeat(40)), target: "refs/heads/main", before: snapshotId("d".repeat(40)) },
    continuation: { stopped: [{ contractId: contractId("kei/dependent"), reason: "failed", diagnostic: "dependent Git failed" }] },
    errors: ["target-checkout-retained: /tmp/target: refs/heads/main: checkout cannot follow"],
  };
  const text = renderVerb("deliver", { contract: id }, { kind: "returned", value }, context);
  assert.equal(text.split("\n")[0], `× deliver failed  ${id}`);
  assert.ok(text.includes("  admitted  deliver"));
  assert.ok(text.includes("  placed -> main (ddddddd..bbbbbbb)"));
  assert.match(text, /dependent  kei\/dependent\n  not placed · failed\n  diagnostic\n  dependent Git failed/u);
  assert.ok(text.includes("checkout cannot follow"));
  assert.equal(JSON.parse(JSON.stringify(value)).placement.placed, true);
});

test("recovery snapshots remain copyable and abandon refusal does not print the note", () => {
  const snapshot = snapshotId("e".repeat(40));
  const peer = contractId("kei/peer");
  const text = renderVerb("abandon", { contract: id }, { kind: "returned", value: {
    kind: "accepted", contractId: id, recoverySnapshots: [{ snapshot }, { snapshot, contractId: peer }],
  } }, context);
  assert.ok(text.includes(`recovery snapshot  ${snapshot}`));
  assert.ok(text.includes(`${peer} · recovery snapshot  ${snapshot}`));
  const refused = renderVerb("abandon", { contract: id, note: "not admitted" }, { kind: "returned", value: {
    kind: "refused", contractId: id, reason: { kind: "terminal" },
  } }, context);
  assert.doesNotMatch(refused, /not admitted|note/u);
});

test("placement stat renders beneath its movement without empty blocks or repeated effect scope", () => {
  const base = { placed: true as const, after: snapshotId("a".repeat(40)) };
  const diff = " file.txt | 1 +\n 1 file changed, 1 insertion(+)";
  assert.deepEqual(placementLines({ ...base, diff }), [
    "  placed (aaaaaaa)",
    "     file.txt | 1 +",
    "     1 file changed, 1 insertion(+)",
  ]);
  assert.deepEqual(placementLines({ ...base, diff: "" }), placementLines(base));
  assert.deepEqual(effectLines({ ...base, contractId: id, diff }), [
    "  kei/compact-cli · placed (aaaaaaa)",
    "     file.txt | 1 +",
    "     1 file changed, 1 insertion(+)",
  ]);
});
