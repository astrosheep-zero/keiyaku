import assert from "node:assert/strict";
import test from "node:test";
import { contractId, changeId, gate, requirementId, snapshotId } from "../src/core/facts/types.js";
import { Keis, KeiyakuError, Repo } from "../src/index.js";
import { classifyVerb, type VerbOutput } from "../src/library/keiyaku-verbs.js";
import { InvocationAccumulator } from "../src/library/invocation.js";
import { modelToolOutput } from "../src/library/model-tools.js";
import { failureReceipt, project, withOutcomeReceipt } from "../src/library/outcome.js";
import { renderContractHistory } from "../src/cli/render/contract-history.js";
import { contractWaitMemberText } from "../src/cli/render/contract-wait.js";
import { placementLines, effectLines } from "../src/cli/render/receipt.js";
import { renderVerb } from "../src/cli/render/verbs.js";
import type { RegionOverlap } from "../src/library/region.js";
import { acceptedReceipt } from "./support/cli-fixtures.js";
import { repositoryWithMain } from "./support/library-verbs.js";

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
  const ordinary = renderVerb("deliver", { selector: id }, { kind: "returned", value: delivery }, context);
  const preview = renderVerb("deliver", { selector: id, dryRun: true }, {
    kind: "returned", value: { kind: "ready", contractId: id, candidate, integration, contentId, scope: {}, warnings: [diagnostic] },
  }, context);
  const terminal = renderVerb("abandon", { selector: id }, {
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
  const exceptional = renderVerb("deliver", { selector: id }, completion, context);
  const evidence = `  warning\n  ${diagnostic}`;
  for (const text of [ordinary, preview, terminal, exceptional]) assert.ok(text.includes(evidence), text);
  assert.equal(ordinary.split("\n")[0], `✓ delivered  ${id} (${candidate.slice(0, 7)} -> ${integration.slice(0, 7)})`);
  assert.equal(preview.split("\n")[0], `deliver (dry-run) accepted  ${id}`);
  assert.equal(
    exceptional.split("\n")[0],
    `× deliver ${classifyVerb("deliver", completion)}  ${id}`,
  );
  assert.ok(
    exceptional.includes(`  admitted deliver  ${candidate.slice(0, 7)} -> ${integration.slice(0, 7)}`),
  );
  assert.ok(exceptional.includes("  category  aborted\n  reason  cancelled after delivery"));
  assert.ok(exceptional.includes("  cause  Error\n  cause diagnostic\n  native cancellation"));
});

test("reconciliation and exceptional receipts share ordered repeated native movement", () => {
  const effect = Object.freeze({ kind: "ref" as const, name: "refs/heads/main", before: "a".repeat(40), after: "b".repeat(40) });
  const reconciliation = renderVerb("reconcile", { selector: id }, {
    kind: "returned", value: { kind: "contract", contractId: id, effects: [effect, effect] },
  }, { columns: 15, color: false });
  const failed = renderVerb("reconcile", { selector: id }, {
    kind: "threw", error: new KeiyakuError("internal", "after movement\nref unavailable", {
      outcome: { kind: "contract", contractId: id, effects: [effect, effect] },
    }),
  }, { columns: 15, color: false });
  const rows = ["  ref main  aaaaaaa..bbbbbbb"];
  assert.deepEqual(reconciliation.split("\n").slice(1), [...rows, ...rows]);
  assert.ok(failed.includes("  category  internal\n  diagnostic\n  after movement\n  ref unavailable"));
  assert.deepEqual(failed.split("\n").slice(-2), [...rows, ...rows]);
});

test("failed delivery keeps independent admitted work, placed movement and dependent stop", () => {
  const value: VerbOutput<"deliver"> = {
    kind: "accepted", contractId: id,
    candidate: snapshotId("a".repeat(40)), integration: snapshotId("b".repeat(40)), contentId: changeId("c".repeat(40)),
    placement: { placed: true, after: snapshotId("b".repeat(40)), target: "refs/heads/main", before: snapshotId("d".repeat(40)) },
    continuation: { stopped: [{ contractId: contractId("kei/dependent"), reason: "failed", diagnostic: "dependent Git failed" }] },
    warnings: ["target-checkout-retained: /tmp/target: refs/heads/main: checkout cannot follow"],
  };
  const result = project(new InvocationAccumulator().snapshot(), value);
  assert.ok(result.kind === "returned");
  const text = renderVerb("deliver", { selector: id }, { kind: "returned", value: result.outcome }, context);
  assert.equal(text.split("\n")[0], `× deliver failed  ${id}`);
  assert.ok(text.includes("  admitted  deliver"));
  assert.ok(text.includes("  placed -> main (ddddddd..bbbbbbb)"));
  assert.match(text, /dependent  kei\/dependent\n  not placed · failed\n  diagnostic\n  dependent Git failed/u);
  assert.equal(text.split("dependent Git failed").length, 2);
  assert.ok(text.includes("checkout cannot follow"));
  const json = JSON.parse(JSON.stringify(result.outcome));
  assert.equal(json.placement.placed, true);
  assert.deepEqual(json.errors, ["kei/dependent: failed: dependent Git failed"]);
});

test("an exceptional receipt retains confirmed dependent movement and both native refusal variants", () => {
  const child = contractId("kei/placed-child");
  const gated = contractId("kei/gated-child");
  const blocked = contractId("kei/blocked-child");
  const need = contractId("kei/added-prerequisite");
  const after = snapshotId("b".repeat(40));
  const accumulator = new InvocationAccumulator();
  accumulator.recordCompletion(child, { after });
  const unmet = [{ gate: gate("reviewed"), requirement: requirementId("gate:reviewed"), state: "missing" as const }];
  accumulator.recordCandidate(gated, { placed: false, reason: "gates-unsatisfied", unmet });
  const blockedBy = [{ contractId: need, state: "active" as const }];
  const failed = new KeiyakuError("internal", "downstream observation stopped", {
    outcome: { kind: "contract", contractId: id, admitted: [{ kind: "claimed", contractId: child }] },
  });
  const error = withOutcomeReceipt(failed, {
    kind: "contract", contractId: blocked,
    placement: { placed: false, reason: "prerequisites-unsatisfied", blockedBy, diagnostic: "prerequisites changed" },
  });
  const result = project(accumulator.snapshot(), { kind: "failed", contract: id, error });
  assert.ok(result.kind === "failed");
  const { outcome } = failureReceipt(result.error, "deliver");
  assert.deepEqual(JSON.parse(JSON.stringify(outcome)).continuation, { stopped: [
    { contractId: blocked, reason: "prerequisites-unsatisfied", blockedBy, diagnostic: "prerequisites changed" },
    { contractId: gated, reason: "gates-unsatisfied", unmet },
  ] });
  const text = renderVerb("deliver", { selector: id }, { kind: "threw", error: result.error }, context);
  assert.match(text, /deliver failed.*\n[\s\S]*downstream observation stopped/u);
  assert.ok(text.includes(`dependent  ${blocked}\n  not placed · blocked by ${need} (active)\n  diagnostic\n  prerequisites changed`));
  assert.ok(text.includes(`Automatically placed\n    ✓ ${child}\n      placed (bbbbbbb)`));
  assert.ok(text.includes(`Unblocked\n    ⧗ ${gated} · awaiting review`));
  for (const dependent of [child, gated, blocked]) assert.equal(text.split(dependent).length, 2);
});

test("stop-only verification failures and retries keep native and transport dispositions", () => {
  const child = contractId("kei/child");
  const snapshot = snapshotId("a".repeat(40));
  const diagnostic = "dependent publication stopped";
  for (const [reason, disposition] of [["retry", "retryable"], ["execution-stopped", "failed"]] as const) {
    const stop = { contractId: child, reason, diagnostic };
    const value = {
      kind: "accepted", contractId: id, snapshot, verdict: "unsatisfied",
      checks: [{ index: 1, requirement: "check", status: "unsatisfied", admission: "admitted", summary: "check failed" }],
      continuation: { stopped: [stop] },
    } as const satisfies VerbOutput<"verify">;
    assert.equal(classifyVerb("verify", { kind: "returned", value }), disposition);
    const accumulator = new InvocationAccumulator();
    const result = project(accumulator.snapshot(), value);
    assert.ok(result.kind === "returned");
    const json = JSON.parse(JSON.stringify(result.outcome));
    assert.deepEqual(json.errors, [`${child}: ${reason}: ${diagnostic}`]);
    assert.equal(json.retryable, reason === "retry" ? true : undefined);
    assert.equal(classifyVerb("verify", { kind: "returned", value: result.outcome }), disposition);
    assert.deepEqual(modelToolOutput("verify", { kind: "returned", value: result.outcome }, disposition), { isError: true });

    accumulator.recordCandidate(child, { placed: false, reason, diagnostic });
    const failed = project(accumulator.snapshot(), { kind: "failed", contract: id, error: new Error("observation failed") });
    assert.ok(failed.kind === "failed");
    const completion = { kind: "threw", error: failed.error } as const;
    const failure = failureReceipt(failed.error, "verify");
    assert.equal(failure.disposition, "failed");
    assert.ok(failure.outcome?.kind === "contract");
    assert.deepEqual(failure.outcome.errors, json.errors);
    assert.equal(failure.outcome.retryable, json.retryable);
    assert.deepEqual(failure.outcome.continuation, { stopped: [stop] });
    assert.deepEqual(modelToolOutput("verify", completion, failure.disposition), { isError: true });
    const text = renderVerb("verify", { selector: id }, completion, context);
    assert.equal(text.split(diagnostic).length, 2);
  }
});

test("recovery snapshots remain copyable and abandon refusal does not print the note", () => {
  const snapshot = snapshotId("e".repeat(40));
  const peer = contractId("kei/peer");
  const text = renderVerb("abandon", { selector: id }, { kind: "returned", value: {
    kind: "accepted", contractId: id, recoverySnapshots: [{ snapshot }, { snapshot, contractId: peer }],
  } }, context);
  assert.ok(text.includes(`recovery snapshot  ${snapshot}`));
  assert.ok(text.includes(`${peer} · recovery snapshot  ${snapshot}`));
  const refused = renderVerb("abandon", { selector: id, note: "not admitted" }, { kind: "returned", value: {
    kind: "refused", contractId: id, reason: { kind: "terminal" },
  } }, context);
  assert.doesNotMatch(refused, /not admitted|note/u);
});

const overlapContext = { ...context, columns: 100 };

async function renderOverlaps(overlaps: readonly RegionOverlap[]): Promise<string> {
  const kei = Keis.of(await Repo.at(repositoryWithMain().path)).kei(id);
  return renderVerb("bind", { terms: "" }, {
    kind: "returned",
    value: acceptedReceipt("bind", {
      contractId: id, kei, target: "refs/heads/main", ...(overlaps.length === 0 ? {} : { overlaps }),
    }),
  }, overlapContext);
}

test("overlap receipt deduplicates identical declarations in native Contract order", async () => {
  const related = contractId("kei/overlap-render-peer-31ce");
  assert.equal(await renderOverlaps([
    { contractId: related, patterns: [
      { mine: "src/cli/parse.ts", theirs: "src/cli/parse.ts" },
      { mine: "src/cli/parse.ts", theirs: "src/cli/parse.ts" },
      { mine: "src/cli/usage.ts", theirs: "src/cli/usage.ts" },
    ] },
    { contractId: contractId("kei/overlap-render-second"), patterns: [{ mine: "tests/**", theirs: "tests/**" }] },
  ]), [
    `✓ bound  ${id} -> main`,
    `  overlap  ${related} · src/cli/parse.ts`,
    `  overlap  ${related} · src/cli/usage.ts`,
    "  overlap  kei/overlap-render-second · tests/**",
  ].join("\n"));
});

test("overlap receipt distinguishes known absence from unavailable observation", async () => {
  assert.doesNotMatch(await renderOverlaps([]), /\n  overlap  /u);
  const unavailable = renderVerb("amend", { selector: id }, { kind: "returned", value: acceptedReceipt("amend", {
    contractId: id, warnings: ["Region overlap unavailable: region observation failed"],
  }) }, overlapContext);
  assert.match(unavailable, /warning\n  Region overlap unavailable: region observation failed/u);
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
