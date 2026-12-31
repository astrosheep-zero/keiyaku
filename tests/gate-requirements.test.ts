import assert from "node:assert/strict";
import test from "node:test";
import { decodeJournal, encodeEntry, validateEntry } from "../src/core/facts/codec.js";
import { foldJournal } from "../src/core/facts/fold.js";
import { gateReports } from "../src/core/facts/gate.js";
import {
  changeId,
  contractId,
  documentKey,
  documentSegmentKey,
  gate,
  requirementId,
  snapshotId,
  type AttestationData,
  type ContractState,
  type JournalEntry,
} from "../src/core/facts/types.js";
import { dependencyKeySet } from "../src/core/subject.js";
import {
  compactUnmetRequirements,
  gateCurrentSchema,
  requirementProblemSchema,
  unmetGateProblems,
} from "../src/protocol/result-leaves.js";
import { decidePlacement } from "../src/core/verbs/placement.js";
import { uniqueEntryUlid } from "./support/journal.js";

const id = contractId("kei/requirements");
const selectedGate = gate("checks");
const first = requirementId("first");
const second = requirementId("second");
const candidate = snapshotId("candidate");
const patch = changeId("patch");
const document = documentKey("document");
const subject = dependencyKeySet([{ kind: "snapshot", value: candidate }]);

function entry<Kind extends JournalEntry["kind"]>(
  kind: Kind,
  data: Extract<JournalEntry, { kind: Kind }>["data"],
  index: number,
): Extract<JournalEntry, { kind: Kind }> {
  return {
    v: 1,
    kind,
    contract: id,
    entry: uniqueEntryUlid(index),
    at: `2026-08-07T00:00:${String(index).padStart(2, "0")}Z`,
    data,
  } as Extract<JournalEntry, { kind: Kind }>;
}

function bind() {
  return entry(
    "bind",
    {
      coordinates: { start: snapshotId("start"), workspace: "worktree" },
      terms: {
        document: { bytes: "# Requirements\n", key: document },
        segments: [],
        gates: [selectedGate],
        requirements: { [selectedGate]: [first, second] },
        after: [],
      },
    },
    0,
  );
}

function delivered(...testimony: readonly AttestationData[]): ContractState {
  return foldJournal(id, [
    bind(),
    entry(
      "deliver",
      {
        tenderSnapshot: snapshotId("tender"),
        integration: {
          predecessor: snapshotId("base"),
          snapshot: candidate,
          changeId: patch,
        },
        method: "squash",
        policy: { requireBranchesToBeUpToDate: false },
      },
      1,
    ),
    ...testimony.map((data, index) => entry("attestation", data, index + 2)),
  ]);
}

function attestation(requirement: typeof first, verdict: AttestationData["verdict"] = "satisfied"): AttestationData {
  return { gate: selectedGate, requirement, subject, verdict };
}

test("generic requirements accumulate independently and latest current failure supersedes only its own requirement", () => {
  const partial = delivered(attestation(first));
  const partialReport = gateReports(partial);
  assert.equal(partialReport.satisfied, false);
  assert.deepEqual(
    partialReport.reports[0]!.requirements.map((report) => report.current.kind),
    ["attested", "missing"],
  );
  assert.equal(partialReport.reports[0]!.current.kind, "missing");

  const complete = delivered(attestation(first), attestation(second));
  assert.equal(gateReports(complete).satisfied, true);
  const failed = delivered(attestation(first), attestation(second), attestation(first, "unsatisfied"));
  const failedReport = gateReports(failed);
  assert.deepEqual(
    failedReport.reports[0]!.requirements.map(({ current }) => current.kind === "attested" && current.verdict),
    ["unsatisfied", "satisfied"],
  );
  assert.equal(failedReport.satisfied, false);
  const placement = (state: ContractState) =>
    decidePlacement({
      input: { contractId: id, at: "2026-08-07T00:01:00Z" },
      attempt: { entryUlids: [uniqueEntryUlid(10)] },
      observation: new Map([[id, state]]),
    });
  assert.equal(placement(complete).kind, "offer");
  assert.equal(placement(failed).kind, "refused");

  for (const [requirements, satisfied] of [
    [[second, first], true],
    [[first, requirementId("new")], false],
    [[second], true],
  ] as const) {
    const current = gateReports({
      ...complete,
      terms: { ...complete.terms, requirements: { [selectedGate]: requirements } },
    });
    assert.equal(current.satisfied, satisfied);
    assert.deepEqual(
      current.reports[0]!.requirements.map(({ requirement }) => requirement),
      requirements,
    );
  }
});

test("patch evidence survives clean reintegration; snapshot evidence survives unrelated document edits, not reintegration", () => {
  const patchSubject = dependencyKeySet([
    { kind: "change", value: patch },
    { kind: "document", value: document },
  ]);
  const state = delivered({ ...attestation(first), subject: patchSubject }, attestation(second));
  assert.equal(gateReports(state).satisfied, true);
  const reintegrated = gateReports({
    ...state,
    currentIntegration: { predecessor: snapshotId("new-base"), snapshot: snapshotId("rebased"), changeId: patch },
  }).reports[0]!;
  assert.deepEqual(
    reintegrated.requirements.map(({ current }) => current.kind),
    ["attested", "stale"],
  );
  const amended = gateReports({
    ...state,
    terms: { ...state.terms, document: { bytes: "# Amended intent\n", key: documentKey("amended") } },
  }).reports[0]!;
  assert.deepEqual(
    amended.requirements.map(({ current }) => current.kind),
    ["stale", "attested"],
  );
});

test("historical testimony cannot erase current testimony; stale explanations keep identities and precedence", () => {
  const previousSnapshot = snapshotId("older");
  const old = { ...attestation(first), subject: dependencyKeySet([{ kind: "snapshot", value: previousSnapshot }]) };
  const oldFailure = { ...old, verdict: "unsatisfied" as const };
  const current = (state: ContractState) => gateReports(state).reports[0]!.requirements[0]!.current;
  const prior = attestation(first);
  assert.deepEqual(current(delivered(prior, oldFailure)), {
    kind: "attested",
    verdict: "satisfied",
    at: entry("attestation", prior, 2).at,
  });
  const stale = gateReports(delivered(old));
  assert.equal(stale.satisfied, false);
  const reason = { kind: "snapshot-changed", previousSnapshot, currentSnapshot: candidate };
  const obsolete = { kind: "stale", priorVerdict: "satisfied", reason };
  assert.deepEqual(stale.reports[0]!.requirements, [
    { requirement: first, current: obsolete },
    { requirement: second, current: { kind: "missing" } },
  ]);
  assert.deepEqual(gateCurrentSchema.parse(obsolete), obsolete);

  const previousChange = changeId("old-patch");
  const content = delivered({
    ...old,
    subject: dependencyKeySet([
      { kind: "snapshot", value: previousSnapshot },
      { kind: "change", value: previousChange },
    ]),
  });
  assert.deepEqual(current(content), {
    kind: "stale",
    priorVerdict: "satisfied",
    reason: { kind: "candidate-content-changed", previousChange, currentChange: patch },
  });
  assert.deepEqual(unmetGateProblems(gateReports(content).reports)[0], {
    gate: selectedGate,
    requirement: first,
    state: "stale",
    staleReason: "candidate-content-changed",
  });
  assert.deepEqual(
    current(
      delivered({ ...old, subject: dependencyKeySet([{ kind: "document", value: documentKey("old-document") }]) }),
    ),
    { kind: "stale", priorVerdict: "satisfied" },
  );

  const summary = "Detailed failure evidence for the addressed receipt";
  const { reports } = gateReports(delivered(oldFailure, { ...attestation(second, "unsatisfied"), summary }));
  assert.deepEqual(compactUnmetRequirements(reports[0]!), [
    { requirement: first, state: "stale", priorVerdict: "unsatisfied", staleReason: "snapshot-changed" },
    { requirement: second, state: "unsatisfied" },
  ]);
  const problems = [
    { gate: selectedGate, requirement: first, state: "stale", staleReason: "snapshot-changed" },
    { gate: selectedGate, requirement: second, state: "unsatisfied", summary },
  ];
  assert.deepEqual(unmetGateProblems(reports), problems);
  assert.deepEqual(requirementProblemSchema.array().parse(problems), problems);
});

test("pending applicability neither satisfies a gate nor conceals stronger unmet requirements", () => {
  const checks = (...others: AttestationData[]) =>
    gateReports(
      foldJournal(id, [
        bind(),
        entry("attestation", attestation(first), 1),
        ...others.map((other, index) => entry("attestation", other, index + 2)),
      ]),
    ).reports[0]!;
  const pending = checks(attestation(second));
  assert.equal(pending.satisfied, false);
  assert.deepEqual(pending.current, { kind: "applicability-pending", priorVerdict: "satisfied" });
  assert.equal(checks().current.kind, "missing");
  const segmentMismatch = checks({
    ...attestation(second),
    subject: dependencyKeySet([
      { kind: "snapshot", value: snapshotId("candidate") },
      { kind: "segment", value: documentSegmentKey("old-segment") },
    ]),
  });
  assert.equal(segmentMismatch.requirements[1]!.current.kind, "stale");
  assert.equal(segmentMismatch.current.kind, "stale");
  assert.equal(
    checks({ ...attestation(second, "unsatisfied"), subject: dependencyKeySet([]) }).current.kind,
    "attested",
  );
});

test("durable terms require nonempty declared gate requirements and attestations require an opaque identity", () => {
  const original = bind();
  assert.deepEqual(decodeJournal(encodeEntry(original)), [original]);
  for (const requirements of [{}, { checks: [] }, { checks: [first, first] }]) {
    assert.throws(
      () => validateEntry({ ...original, data: { ...original.data, terms: { ...original.data.terms, requirements } } }),
      /requirements/,
    );
  }
  assert.deepEqual(
    validateEntry({
      ...original,
      data: {
        ...original.data,
        terms: { ...original.data.terms, requirements: { checks: [first, second], extra: null } },
      },
    }),
    original,
  );
  const testimony = entry("attestation", attestation(first), 2);
  assert.deepEqual(decodeJournal(encodeEntry(testimony)), [testimony]);
  const { requirement: omitted, ...incomplete } = testimony.data;
  void omitted;
  assert.throws(() => validateEntry({ ...testimony, data: incomplete }), /missing field 'requirement'/);
});
