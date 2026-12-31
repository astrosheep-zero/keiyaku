import assert from "node:assert/strict";
import test from "node:test";
import { contractState } from "../src/core/facts/observation.js";
import { decideBind } from "../src/core/verbs/bind.js";
import { decideAmend } from "../src/core/verbs/amend.js";
import { decidePlacement } from "../src/core/verbs/placement.js";
import { foldJournal } from "../src/core/facts/fold.js";
import {
  changeId, contractId, documentKey, entryUlid, journalEntry, snapshotId,
  type ContractId, type ContractState, type JournalEntry,
} from "../src/core/facts/types.js";

const id = contractId("kei/observation-test");
const dependency = contractId("kei/observation-dependency");
const coordinates = { start: snapshotId("start"), workspace: "worktree" } as const;
const at = "2026-08-07T00:00:00Z";
const attempt = { entryUlids: [entryUlid("01ARZ3NDEKTSV4RRFFQ69G5FAZ")] };

function terms(after: readonly ContractId[] = []) {
  return { document: { bytes: "# Observation\n", key: documentKey("observation") }, segments: [], gates: [], requirements: {}, after };
}

function state(contractId: ContractId, phase: "bound" | "delivered" | "claimed" | "abandoned", after: readonly ContractId[] = []) {
  const input = { contractId, at };
  const entries: JournalEntry[] = [journalEntry("bind", input, entryUlid("01ARZ3NDEKTSV4RRFFQ69G5FAV"), { coordinates, terms: terms(after) })];
  if (phase !== "bound") {
    const delivery = journalEntry("deliver", input, entryUlid("01ARZ3NDEKTSV4RRFFQ69G5FAX"), {
      tenderSnapshot: snapshotId("tender"),
      integration: { predecessor: snapshotId("predecessor"), snapshot: snapshotId("snapshot"), changeId: changeId("change") },
      method: "squash",
      policy: { requireBranchesToBeUpToDate: false },
    });
    entries.push(delivery);
    const terminal = entryUlid("01ARZ3NDEKTSV4RRFFQ69G5FAY");
    if (phase === "claimed") entries.push(journalEntry(phase, input, terminal, { delivery: delivery.entry }));
    if (phase === "abandoned") entries.push(journalEntry(phase, input, terminal, {}));
  }
  return foldJournal(contractId, entries);
}

function amend(current: ContractState, observation: ReadonlyMap<ContractId, ContractState | null>, after: readonly ContractId[] = []) {
  return decideAmend({
    input: { contractId: current.id, at, edit: { source: current.terms, preparation: { kind: "prepared", data: terms(after) } } },
    attempt,
    observation,
  });
}

test("decision observation rejects absent keys and mismatched identities, not explicit absence", () => {
  const current = state(id, "bound");
  const undeclared = new Map([[dependency, null]]);
  const missingKey = (error: unknown) => error instanceof Error && !(error instanceof TypeError) && /missing contract decision observation/u.test(error.message);
  assert.throws(() => contractState(undeclared, id), missingKey);
  assert.throws(() => amend(current, undeclared), missingKey);
  assert.throws(() => contractState(new Map([[id, state(dependency, "bound")]]), id),
    (error: unknown) => error instanceof Error && !(error instanceof TypeError) && /disagrees with decision map/u.test(error.message));

  const observation = new Map([[id, null], [dependency, null]]);
  assert.deepEqual(amend(current, observation), { kind: "refused", refusal: { kind: "contract-missing" } });
  assert.deepEqual(decideBind({
    input: { contractId: id, at, preparation: { kind: "prepared", data: { coordinates, terms: terms([dependency]) } } },
    attempt,
    observation,
  }), { kind: "refused", refusal: { kind: "unknown-prerequisite" } });
});

test("placement projects every non-claimed prerequisite from its one observation", () => {
  const active = contractId("kei/active-prerequisite");
  const abandoned = contractId("kei/abandoned-prerequisite");
  const claimed = contractId("kei/claimed-prerequisite");
  const missing = contractId("kei/missing-prerequisite");
  const decision = decidePlacement({
    input: { contractId: id, at },
    attempt,
    observation: new Map<ContractId, ContractState | null>([
      [id, state(id, "delivered", [active, abandoned, claimed, missing])],
      [active, state(active, "bound")],
      [abandoned, state(abandoned, "abandoned")],
      [claimed, state(claimed, "claimed")],
      [missing, null],
    ]),
  });
  assert.deepEqual(decision, {
    kind: "refused",
    refusal: {
      kind: "prerequisites-unsatisfied",
      unmet: [
        { contractId: active, state: "active" },
        { contractId: abandoned, state: "abandoned" },
        { contractId: missing, state: "missing" },
      ],
    },
  });
});

test("amend refuses direct and transitive prerequisite cycles", () => {
  const a = contractId("kei/cycle-a");
  const b = contractId("kei/cycle-b");
  const c = contractId("kei/cycle-c");
  const current = state(a, "bound", [c]);
  const observation = new Map([[a, current], [b, state(b, "bound", [a])], [c, state(c, "bound")]]);
  const refusal = { kind: "refused", refusal: { kind: "cyclic-prerequisite" } };
  assert.deepEqual(amend(current, observation, [a]), refusal);
  assert.deepEqual(amend(current, observation, [b]), refusal);
});
