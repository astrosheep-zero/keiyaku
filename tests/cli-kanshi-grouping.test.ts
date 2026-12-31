import assert from "node:assert/strict";
import test from "node:test";
import { contractId, gate, requirementId } from "../src/core/facts/types.js";
import { parseAkumaId } from "../src/akuma/identity.js";
import { parseAkumaAlias } from "../src/identity/selector.js";
import { renderKanshiText } from "../src/cli/render/kanshi.js";
import type { AkumaKanshiRow, KanshiReport } from "../src/kanshi/report.js";
import { contractSummary } from "./support/cli-fixtures.js";
import { AKUMA_ACTIVITY_AT, startedTool, turnStarted, activityAkumaRow } from "./support/kanshi-activity.js";

const observedAt = "2026-01-01T10:00:05.000Z";
const first = contractSummary({ id: contractId("kei/first"), title: "First" });
const second = contractSummary({ id: contractId("kei/second"), title: "Second" });
const counts = {
  delivered: 0, undelivered: 0, awaitingReview: 0, awaitingVerification: 0,
  negativeEvidence: 0, blockedOnPrerequisites: 0,
};
const context = { columns: 120, color: false, owner: "lead" };

function render(report: Partial<KanshiReport> = {}): string {
  return renderKanshiText({
    kind: "world", observedAt, contracts: { counts }, akumas: {}, debts: {}, ...report,
  }, context);
}

test("World preserves section and owner order, links, live work and bounded totals", () => {
  const alias = parseAkumaAlias("@delivery");
  const running = activityAkumaRow("aku/worker/00000001", "running", [
    turnStarted(), startedTool(5, "bash", { kind: "run", command: "npm test" }),
  ]);
  assert.ok(running.work?.kind === "open");
  const child = {
    ...running,
    aliases: [alias],
    contract: second.id,
    surveillants: ["lead"],
    work: {
      ...running.work,
      turnTiming: { startedAt: AKUMA_ACTIVITY_AT, lastActivityAt: AKUMA_ACTIVITY_AT },
      outcome: { verdict: "canceled", historyId: "turn/3" },
    },
  } as const;
  const peer: AkumaKanshiRow = {
    id: parseAkumaId("aku/worker/00000002").id, life: "unborn", contract: contractId("kei/outside-page"),
  };
  const text = render({
    contracts: {
      counts: { ...counts, delivered: 1, undelivered: 1, blockedOnPrerequisites: 1 },
      rows: [
        { ...first, delivered: true, deliveredAt: "2026-01-01T09:32:05.000Z" },
        {
          ...second,
          debt: "debt/held",
          akumas: [{ id: child.id, aliases: [alias] }],
          prerequisites: [{ contractId: contractId("kei/prerequisite"), state: "active" }],
        },
      ],
    },
    akumas: { rows: [peer, child], total: 12, more: true },
    debts: { rows: [{ id: "debt/free", title: "Independent", priority: 2, disposition: "ready" }] },
  });
  const order = ["CONTRACTS", first.id, second.id, "AKUMA", peer.id, child.id, "DEBTS", "debt/free"];
  let prior = -1;
  for (const label of order) {
    const next = text.indexOf(label);
    assert.ok(next > prior, `${label} is in owner order`);
    prior = next;
  }
  assert.match(text, /\[x\] deliver \(28m ago\)/u);
  assert.match(text, /kei\/second · @delivery · needs prerequisite/u);
  assert.match(text, /^AKUMA +12$/mu);
  assert.match(text, /^ +● +@delivery +turn\/1 · 5s · active 5s ago$/mu);
  assert.match(text, /\$ npm test/u);
  assert.match(text, /aku\/worker\/00000001 · kei\/second · watching/u);
  assert.match(text, /kei\/outside-page[\s\S]*… 10 more/u);
  assert.doesNotMatch(text, /debt\/held|canceled turn\/3|^ +5 /mu);
});

test("unavailable sections and row diagnostics leave readable peers intact", () => {
  const text = render({
    contracts: { kind: "failed", diagnostic: "Repo unreadable" },
    debts: { kind: "failed", coordinate: "/work/debts", diagnostic: "Ledger unreadable" },
    akumas: {
      warnings: ["Alias read failed"],
      rows: [
        { id: parseAkumaId("aku/worker/00000001").id, life: "unborn", contract: first.id },
        {
          id: parseAkumaId("aku/worker/00000002").id,
          life: "unborn",
          work: { kind: "unavailable", diagnostic: "Heart read failed" },
        },
      ],
    },
  });
  assert.match(text, /CONTRACTS \/\/ unavailable[\s\S]*Repo unreadable[\s\S]*AKUMA/u);
  assert.match(text, /aku\/worker\/00000001 +unborn\n +kei\/first/u);
  assert.match(text, /aku\/worker\/00000002 +unborn\n +! work unavailable · Heart read failed/u);
  assert.equal(text.split("Alias read failed").length, 2);
  assert.match(text, /DEBTS \/\/ unavailable\n! \/work\/debts · Ledger unreadable/u);
  assert.equal(render(), "○ world empty");
  assert.match(render({ akumas: { warnings: ["Alias read failed"] } }), /AKUMA\n! Alias read failed$/u);
});

test("the Contract checklist keeps declaration order and each gate's evidence", () => {
  const text = render({
    contracts: {
      counts: { ...counts, delivered: 2, negativeEvidence: 2 },
      rows: [
        {
          ...first,
          delivered: true,
          gates: [
            { gate: gate("verified"), requirementCount: 2, unmet: [
              { requirement: requirementId("check-two"), index: 2, state: "missing" },
            ] },
            { gate: gate("reviewed"), requirementCount: 1, unmet: [
              { requirement: requirementId("gate:reviewed"), state: "unsatisfied" },
            ] },
            { gate: gate("qa"), requirementCount: 1 },
          ],
        },
        {
          ...second,
          delivered: true,
          gates: [
            { gate: gate("verified"), requirementCount: 2, unmet: [
              {
                requirement: requirementId("check-one"), index: 1, state: "stale",
                staleReason: "snapshot-changed", priorVerdict: "satisfied",
              },
              { requirement: requirementId("check-two"), index: 2, state: "unsatisfied" },
            ] },
            { gate: gate("audit"), requirementCount: 1, unmet: [
              { requirement: requirementId("gate:audit"), state: "applicability-pending", priorVerdict: "satisfied" },
            ] },
          ],
        },
      ],
    },
  });
  assert.match(text, /✗ +First\n +\[x\] deliver +\[ \] verify \(1\/2; #2 missing\) +\[!\] review \(rejected\) +\[x\] qa/u);
  assert.match(text, /\[!\] verify \(#2 failed; #1 stale: snapshot changed\) +\[\?\] audit \(pending: satisfied\)/u);
});

test("undelivered rows distinguish observed fault, hung, idle, and structural waiting", () => {
  const states = [["stranded", "!"], ["hung", "?"], ["asleep", "○"]] as const;
  const workers = states.map(([life], i) => ({
    id: parseAkumaId(`aku/worker/0000000${i + 1}`).id,
    life,
    aliases: [parseAkumaAlias(`@${life}`)],
    contract: contractId(`kei/${life}`),
  }));
  const text = render({
    akumas: { rows: workers },
    contracts: {
      counts: { ...counts, undelivered: 4, blockedOnPrerequisites: 1 },
      rows: [
        ...workers.map((worker) => ({
          ...contractSummary({ id: worker.contract, title: `${worker.life} worker` }),
          akumas: [worker],
        })),
        { ...first, prerequisites: [{ contractId: second.id, state: "active" }] },
      ],
    },
  });
  for (const [life, mark] of states) {
    assert.ok(text.includes(`${mark}  ${life} worker`), `${life} mark`);
  }
  assert.match(text, /kei\/stranded · @stranded \(stranded\)/u);
  assert.match(text, /‖ +First[\s\S]*kei\/first · needs second/u);
});
