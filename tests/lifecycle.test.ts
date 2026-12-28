import assert from "node:assert/strict";
import test from "node:test";
import { decodeJournal, encodeEntry } from "../src/core/facts/codec.js";
import { foldJournal } from "../src/core/facts/fold.js";
import { gateReportSchema } from "../src/protocol/result-leaves.js";
import {
  changeId,
  contractId,
  documentKey,
  gate,
  snapshotId,
  type ContractId,
  type JournalEntry,
} from "../src/core/facts/types.js";
import { singletonRequirement } from "../src/verification/declaration.js";
import { uniqueEntryUlid } from "./support/journal.js";
import { prepareAmendDocument } from "../src/document/amend.js";
import { decodeContractDocument } from "../src/document/decode.js";
import { KeiyakuError } from "../src/errors.js";
import { contractMarkdown } from "./support/markdown.js";

const id = contractId("kei/lifecycle-cycle");

function terms(after: readonly ContractId[] = [], gates: readonly ReturnType<typeof gate>[] = []) {
  return {
    document: { bytes: "# Lifecycle cycle\n", key: documentKey("lifecycle-cycle") },
    segments: [],
    gates,
    requirements: Object.fromEntries(gates.map((declaredGate) => [declaredGate, [singletonRequirement(declaredGate)]])),
    after,
  };
}

function entry<K extends JournalEntry["kind"]>(
  kind: K,
  data: Extract<JournalEntry, { kind: K }>["data"],
  index: number,
  contract: ContractId = id,
): Extract<JournalEntry, { kind: K }> {
  return {
    v: 1,
    kind,
    contract,
    entry: uniqueEntryUlid(index),
    at: "2026-08-07T00:00:00Z",
    data,
  } as Extract<JournalEntry, { kind: K }>;
}

function bindEntry(index: number, contract: ContractId = id, after: readonly ContractId[] = []) {
  return entry(
    "bind",
    {
      coordinates: { start: snapshotId("start"), workspace: "worktree" },
      terms: terms(after, [gate("reviewed")]),
    },
    index,
    contract,
  );
}

function deliveryData(snapshot: string) {
  return {
    tenderSnapshot: snapshotId(`tender-${snapshot}`),
    integration: {
      predecessor: snapshotId("predecessor"),
      snapshot: snapshotId(snapshot),
      changeId: changeId(`change-${snapshot}`),
    },
    method: "squash" as const,
    policy: { requireBranchesToBeUpToDate: false },
  };
}

test("delivery notes round-trip without changing older note-free facts", () => {
  const original = entry("deliver", deliveryData("candidate"), 2);
  const originalBytes = encodeEntry(original);
  assert.deepEqual(decodeJournal(originalBytes), [original]);
  assert.equal(encodeEntry(decodeJournal(originalBytes)[0]!), originalBytes);
  const noted = { ...original, data: { ...original.data, note: "  exact caller note\nsecond line  " } };
  assert.deepEqual(decodeJournal(encodeEntry(noted)), [noted]);
  assert.throws(() => encodeEntry({ ...noted, data: { ...noted.data, note: " " } }), /data\.deliver\.note/u);
});

test("malformed journals and folds refuse without inventing status", () => {
  const bind = bindEntry(0);
  const deliver = entry("deliver", deliveryData("candidate"), 2);
  const claimed = entry("claimed", { delivery: deliver.entry }, 3);
  const abandoned = entry("abandoned", {}, 4);

  assert.throws(() => foldJournal(id, [bind, claimed]), /claimed requires a deliver/);
  assert.throws(
    () => decodeJournal(encodeEntry(bind).replace('"kind":"bind"', '"kind":"bound"')),
    /unknown journal entry kind: bound/,
  );
  assert.throws(() => foldJournal(id, [bind, abandoned, deliver]), /terminal contract cannot accept deliver/);
  assert.throws(() => decodeJournal("not a journal\n"), /journal entry is not valid JSON/);
  assert.throws(
    () => decodeJournal(encodeEntry(deliver).replace('"snapshot":"candidate"', '"snapshot":""')),
    /data\.deliver\.integration\.snapshot/,
  );

  assert.throws(() =>
    gateReportSchema.parse({
      gate: "reviewed",
      current: "passed",
    }),
  );
});

function currentAmendmentDocument() {
  return decodeContractDocument(
    contractMarkdown("Heading cycle", {
      Context: "before",
      Objective: "objective",
      Design: "design",
      Region: "src/**",
      Criteria: "kept",
      Verification: "```bash timeout=5m\ntrue\n```",
    }),
  );
}

test("an amendment still refuses structural document violations after replacement", () => {
  const refusals: ReadonlyArray<readonly [{ old: string; new: string }, string]> = [
    [{ old: "## Objective\nobjective", new: "## Objective\nchanged\n\n# Late heading" }, "contract document requires exactly one H1 title"],
    [{ old: "# Heading cycle", new: "# One\n\n# Two" }, "contract document requires exactly one H1 title"],
    [{ old: "# Heading cycle", new: "stray prose\n# Heading cycle" }, "contract document contains content outside an H1 or H2 section"],
    [{ old: "# Heading cycle", new: "# Heading cycle\nstray prose" }, "contract title may not contain content before the first H2 section"],
  ];

  for (const [edit, diagnostic] of refusals) {
    assert.throws(
      () => prepareAmendDocument([edit])(currentAmendmentDocument()),
      (error: unknown) =>
        error instanceof KeiyakuError && error.category === "invalid-input" && error.message === diagnostic,
      edit.new,
    );
  }
});

test("a bind document still requires exactly one H1 title", () => {
  assert.throws(
    () => decodeContractDocument("## Context\nfacts\n"),
    (error: unknown) =>
      error instanceof KeiyakuError &&
      error.category === "invalid-input" &&
      error.message === "contract document requires exactly one H1 title",
  );
});
