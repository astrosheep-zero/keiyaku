import assert from "node:assert/strict";
import test from "node:test";
import { contractId, changeId, gate, requirementId, snapshotId } from "../src/core/facts/types.js";
import { Keis, KeiyakuError, Repo } from "../src/index.js";
import { classifyVerb, type VerbOutput } from "../src/library/keiyaku-verbs.js";
import { InvocationAccumulator } from "../src/library/invocation.js";
import { modelToolOutput } from "../src/library/model-tools.js";
import { failureReceipt, finishInvocation } from "../src/library/outcome.js";
import { renderVerb } from "../src/cli/render/verbs.js";
import type { RegionOverlap } from "../src/library/region.js";
import { acceptedReceipt } from "./support/cli-fixtures.js";
import { repositoryWithMain } from "./support/library-verbs.js";

const id = contractId("kei/compact-cli");
const context = { columns: 120, color: false };

test("Contract wait renders change, acceptance, waiting, unavailable and missing distinctly", () => {
  for (const state of ["changed", "accepted", "waiting", "unavailable", "missing"] as const) {
    const text = renderVerb("wait", { selectors: [id] }, { kind: "returned", value: {
      kind: "wait", members: [{ contract: id, state }],
    } }, context);
    assert.ok(text.includes(id));
    assert.ok(text.endsWith(state));
  }
});

test("bind and reconcile expose completed create hooks in receipts", async () => {
  const kei = Keis.of(await Repo.at(repositoryWithMain().path)).kei(id);
  const path = "/tmp/worktree";
  const hooks = ["prepare", "finish"];
  const bind = { kind: "returned", value: acceptedReceipt("bind", {
    contractId: id, kei, worktreePath: path, createHooks: hooks,
  }) } as const;
  assert.ok(renderVerb("bind", { terms: "" }, bind, context).includes(
    `  worktree  ${path}\n  create hooks  prepare, finish`,
  ));

  const reconcile = { kind: "returned", value: {
    kind: "contract", contractId: id, effects: [{ kind: "worktree-hooks", phase: "create", path, hooks }],
  } } as const;
  assert.match(renderVerb("reconcile", { selector: id, retryHooks: true }, reconcile, context), /\n  create hooks  prepare, finish/u);
});

test("failed delivery keeps independent admitted work, placed movement and dependent stop", () => {
  const value: VerbOutput<"deliver"> = {
    kind: "accepted", contractId: id,
    candidate: snapshotId("a".repeat(40)), integration: snapshotId("b".repeat(40)), contentId: changeId("c".repeat(40)),
    placement: { placed: true, after: snapshotId("b".repeat(40)), target: "refs/heads/main", before: snapshotId("d".repeat(40)) },
    continuation: { stopped: [{ contractId: contractId("kei/dependent"), reason: "failed", diagnostic: "dependent Git failed" }] },
    warnings: ["target-checkout-retained: /tmp/target: refs/heads/main: checkout cannot follow"],
  };
  const result = finishInvocation(new InvocationAccumulator().snapshot(), value);
  const text = renderVerb("deliver", { selector: id }, { kind: "returned", value: result }, context);
  assert.equal(text.split("\n")[0], `× deliver failed  ${id}`);
  assert.ok(text.includes("  admitted  deliver"));
  assert.ok(text.includes("  placed -> main (ddddddd..bbbbbbb)"));
  assert.match(text, /dependent  kei\/dependent\n  not placed · failed\n  diagnostic\n  dependent Git failed/u);
  assert.equal(text.split("dependent Git failed").length, 2);
  assert.ok(text.includes("checkout cannot follow"));
  const json = JSON.parse(JSON.stringify(result));
  assert.equal(json.placement.placed, true);
  assert.deepEqual(json.errors, ["kei/dependent: failed: dependent Git failed"]);
});

test("exceptional receipts keep native refusal and movement evidence together", () => {
  const child = contractId("kei/placed-child");
  const blocked = contractId("kei/blocked-child");
  const after = snapshotId("b".repeat(40));
  const accumulator = new InvocationAccumulator();
  accumulator.recordCompletion(child, { after });
  accumulator.recordCandidate(blocked, {
    placed: false, reason: "gates-unsatisfied",
    unmet: [{ gate: gate("reviewed"), requirement: requirementId("gate:reviewed"), state: "missing" }],
  });
  let caught: KeiyakuError | undefined;
  assert.throws(() => finishInvocation(accumulator.snapshot(), {
    contract: id,
    error: new KeiyakuError("internal", "downstream observation stopped", {
      cause: new Error("native cause"),
      outcome: { kind: "contract", contractId: id, admitted: [{ kind: "claimed", contractId: child }] },
    }),
  }), (error: unknown) => {
    assert.ok(error instanceof KeiyakuError);
    caught = error;
    return true;
  });
  assert.ok(caught);
  const failure = failureReceipt(caught, "deliver");
  assert.equal(failure.disposition, "failed");
  assert.ok(failure.outcome?.kind === "contract");
  assert.equal(failure.outcome.continuation?.stopped?.[0]?.reason, "gates-unsatisfied");
  const text = renderVerb("deliver", { selector: id }, { kind: "threw", error: caught }, context);
  assert.match(text, /downstream observation stopped[\s\S]*native cause/u);
  assert.ok(text.includes(`Automatically placed\n    ✓ ${child}\n      placed (bbbbbbb)`));
  assert.ok(text.includes(`Unblocked\n    ⧗ ${blocked} · awaiting review`));
});

test("stop-only verification preserves the distinction between retry and failure", () => {
  for (const [reason, disposition] of [["retry", "retryable"], ["execution-stopped", "failed"]] as const) {
    const value = {
      kind: "accepted", contractId: id, snapshot: snapshotId("a".repeat(40)), verdict: "unsatisfied",
      checks: [{ index: 1, requirement: "check", status: "unsatisfied", admission: "admitted", summary: "check failed" }],
      continuation: { stopped: [{ contractId: contractId("kei/child"), reason, diagnostic: "dependent stopped" }] },
    } as const satisfies VerbOutput<"verify">;
    const result = finishInvocation<VerbOutput<"verify">>(new InvocationAccumulator().snapshot(), value);
    assert.ok(result.kind === "accepted");
    const completion = { kind: "returned", value: result } as const;
    assert.equal(classifyVerb("verify", completion), disposition);
    assert.deepEqual(modelToolOutput("verify", completion, disposition), { isError: true });
    assert.equal(result.retryable, reason === "retry" ? true : undefined);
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
