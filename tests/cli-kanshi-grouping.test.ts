import assert from "node:assert/strict";
import test from "node:test";
import { contractId, gate, requirementId } from "../src/core/facts/types.js";
import { parseAkumaId } from "../src/akuma/identity.js";
import { parseAkumaAlias } from "../src/identity/selector.js";
import { renderKanshiText } from "../src/cli/render/kanshi.js";
import type { AkumaKanshiRow, KanshiReport } from "../src/kanshi/report.js";
import { contractDetail, contractSummary } from "./support/cli-fixtures.js";
import { AKUMA_ACTIVITY_AT, startedTool, turnStarted, activityAkumaRow } from "./support/kanshi-activity.js";

const observedAt = "2026-01-01T10:00:05.000Z";
const first = contractSummary({ id: contractId("kei/first"), title: "First" });
const second = contractSummary({ id: contractId("kei/second"), title: "Second" });
const counts = { delivered: 0, undelivered: 0, awaitingReview: 0, awaitingVerification: 0, negativeEvidence: 0, blockedOnPrerequisites: 0 };
const context = { columns: 120, color: false, owner: "lead" };
function render(report: Partial<KanshiReport> = {}): string {
  return renderKanshiText({ kind: "world", observedAt, contracts: { counts }, akumas: {}, debts: {}, ...report }, context);
}

test("World preserves section and owner order, links, live work and bounded totals", () => {
  const alias = parseAkumaAlias("@delivery");
  const running = activityAkumaRow("aku/worker/00000001", "running", [
    turnStarted(),
    startedTool(5, "bash", { kind: "run", command: "npm test" }),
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
    id: parseAkumaId("aku/worker/00000002").id,
    life: "unborn",
    contract: contractId("kei/outside-page"),
  };
  const text = render({
    contracts: {
      counts: { ...counts, delivered: 1, undelivered: 1, blockedOnPrerequisites: 1 },
      rows: [
        { ...first, delivered: true, deliveredAt: "2026-01-01T09:32:05.000Z" },
        {
          ...second,
          debt: "debt/held",
          akumas: [{ id: child.id, aliases: [alias], life: "running" }],
          prerequisites: [{ contractId: contractId("kei/prerequisite"), state: "active" }],
        },
      ],
    },
    akumas: { rows: [peer, child], total: 12, more: true },
    debts: { rows: [{ id: "debt/free", title: "Independent", priority: 2, disposition: "ready" }] },
  });
  let prior = -1;
  for (const label of ["CONTRACTS", first.id, second.id, "AKUMA", peer.id, child.id, "DEBTS", "debt/free"]) {
    const next = text.indexOf(label);
    assert.ok(next > prior, `${label} is in owner order`);
    prior = next;
  }
  assert.match(text, /\[x\] deliver \(28m ago\)/u);
  assert.match(text, /kei\/second \u00b7 @delivery \u00b7 needs prerequisite/u);
  assert.match(text, /^AKUMA +12$/mu);
  assert.match(text, /^ +\u25cf +@delivery +turn\/1 \u00b7 5s \u00b7 active 5s ago$/mu);
  assert.match(text, /\$ npm test/u);
  assert.match(text, /aku\/worker\/00000001 \u00b7 kei\/second \u00b7 watching/u);
  assert.match(text, /^  \u2026 10 more$/mu);
  assert.match(text, /DEBTS +1\n\n  \u25cb/u);
  assert.doesNotMatch(text, /debt\/held|canceled turn\/3|^ +5 /mu);
});

test("World packs consecutive clean settled Akumas without losing faults, warnings, or pending input", () => {
  const parent = parseAkumaId("aku/worker/00000009").id;
  const rows = (["asleep", "killed", "stillborn", "hung", "asleep"] as const).map((life, i): AkumaKanshiRow => ({
    id: parseAkumaId(`aku/worker/0000000${i + 1}`).id,
    life,
    ...(life === "stillborn" ? {} : { aliases: [parseAkumaAlias(`@worker-${i + 1}`), parseAkumaAlias("@backup")] }),
    contract: first.id,
    surveillants: ["lead"],
    parentAkumaId: parent,
    ...(i === 0
      ? {
          lifeAt: "2026-01-01T09:58:05.000Z",
          work: { kind: "idle", outcome: { verdict: "answered", historyId: "turn/3" } },
        }
      : {}),
    ...(i === 4 ? { pending: 1, warnings: ["partial observation"] } : {}),
  }));
  assert.deepEqual(render({ akumas: { rows } }).split("\n"), [
    "AKUMA  5",
    "",
    "  \u25cb  @worker-1  asleep \u00b7 2m ago \u00b7 answered turn/3",
    "  \u00d7  @worker-2  killed",
    "  !  aku/worker/00000003  stillborn",
    "",
    "  ?  @worker-4  hung",
    `     aku/worker/00000004 \u00b7 @backup \u00b7 ${first.id} \u00b7 watching \u00b7 by ${parent}`,
    "",
    "  \u25cb  @worker-5  asleep \u00b7 1 pending",
    "     ! partial observation",
  ]);
});

test("unavailable sections and row diagnostics leave readable peers intact", () => {
  const text = render({
    contracts: { kind: "failed", diagnostic: "Repo unreadable" },
    debts: { kind: "failed", coordinate: "/work/debts", diagnostic: "Ledger unreadable" },
    akumas: {
      warnings: ["Alias read failed"],
      rows: [
        { id: parseAkumaId("aku/worker/00000001").id, life: "unborn", contract: first.id },
        { id: parseAkumaId("aku/worker/00000002").id, life: "unborn", work: { kind: "unavailable", diagnostic: "Heart read failed" } },
      ],
    },
  });
  assert.match(text, /CONTRACTS \/\/ unavailable[\s\S]*Repo unreadable[\s\S]*AKUMA/u);
  assert.match(text, /aku\/worker\/00000001 +unborn\n +kei\/first/u);
  assert.match(text, /aku\/worker\/00000002 +unborn\n +! work unavailable \u00b7 Heart read failed/u);
  assert.equal(text.split("Alias read failed").length, 2);
  assert.match(text, /DEBTS \/\/ unavailable\n  ! \/work\/debts \u00b7 Ledger unreadable/u);
  assert.equal(render(), "\u25cb world empty");
  assert.match(render({ akumas: { warnings: ["Alias read failed"] } }), /AKUMA\n  ! Alias read failed$/u);
});

test("the Contract checklist keeps declaration order and each gate's evidence", () => {
  const text = render({
    contracts: {
      counts: { ...counts, delivered: 2, negativeEvidence: 2 },
      rows: [
        { ...first, delivered: true, gates: [
          { gate: gate("verified"), requirementCount: 2, unmet: [{ requirement: requirementId("check-two"), index: 2, state: "missing" }] },
          { gate: gate("reviewed"), requirementCount: 1, unmet: [{ requirement: requirementId("gate:reviewed"), state: "unsatisfied" }] },
          { gate: gate("qa"), requirementCount: 1 },
        ] },
        { ...second, delivered: true, gates: [
          { gate: gate("verified"), requirementCount: 2, unmet: [
            { requirement: requirementId("check-one"), index: 1, state: "stale", staleReason: "snapshot-changed", priorVerdict: "satisfied" },
            { requirement: requirementId("check-two"), index: 2, state: "unsatisfied" },
          ] },
          { gate: gate("audit"), requirementCount: 1, unmet: [{ requirement: requirementId("gate:audit"), state: "applicability-pending", priorVerdict: "satisfied" }] },
        ] },
      ],
    },
  });
  assert.match(text, /\u2717 +First\n +\[x\] deliver +\[ \] verify \(1\/2; #2 missing\) +\[!\] review \(rejected\) +\[x\] qa/u);
  assert.match(text, /\[!\] verify \(#2 failed; #1 stale: snapshot changed\) +\[\?\] audit \(pending: satisfied\)/u);
});

test("undelivered rows distinguish observed fault, hung, idle, and structural waiting", () => {
  const states = [
    ["stranded", "!"],
    ["hung", "?"],
    ["asleep", "\u25cb"],
  ] as const;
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
  for (const [life, mark] of states) assert.ok(text.includes(`${mark}  ${life} worker`), `${life} mark`);
  assert.match(text, /kei\/stranded \u00b7 @stranded \(stranded\)/u);
  assert.match(text, /\u2016 +First[\s\S]*kei\/first \u00b7 needs second/u);
  assert.match(text, /kei\/stranded\n\n  \? +@hung/u);
});

test("Contract liveness is carried by its links, even off-page during partial coverage", () => {
  const active = { id: parseAkumaId("aku/worker/00000001").id, aliases: [parseAkumaAlias("@off-page")] };
  const peer: AkumaKanshiRow = { id: parseAkumaId("aku/worker/00000002").id, life: "running" };
  const text = render({
    akumas: { rows: [peer], total: 3, more: true, skipped: 1 },
    contracts: { counts: { ...counts, undelivered: 2 }, rows: [
      { ...first, akumas: [{ ...active, life: "running" }] },
      { ...second, akumas: [{ id: peer.id }] },
    ] },
  });
  assert.match(text, /^  \u25cf  First$/mu);
  assert.match(text, /kei\/first \u00b7 @off-page/u);
  assert.match(text, /^  \?  Second$/mu);
});

test("World open-Turn clocks render nearby activity and skew as immediate", () => {
  const running = activityAkumaRow("aku/worker/00000001", "running", [turnStarted()]);
  assert.ok(running.work?.kind === "open");
  for (const at of ["2026-01-01T10:00:04.999Z", "2026-01-01T10:00:05.001Z"]) {
    const text = render({ akumas: { rows: [{ ...running, work: { ...running.work, turnTiming: { startedAt: at, lastActivityAt: at } } }], skipped: 1 } });
    assert.match(text, /turn\/1 \u00b7 just started \u00b7 active now$/mu);
    assert.match(text, /^  ! 1 unreadable heart skipped$/mu);
  }
  assert.match(render({ akumas: { skipped: 2 } }), /^  ! 2 unreadable hearts skipped$/mu);
});

test("Contract detail folds long settled history without treating missing life as settled", () => {
  const alias = parseAkumaAlias("@worker");
  const lives = ["asleep", "killed", "stillborn", "asleep", "hung", undefined] as const;
  const akumas = lives.map((life, i) => ({ id: parseAkumaId(`aku/worker/0000000${i + 1}`).id, aliases: [alias], ...(life === undefined ? {} : { life }) }));
  assert.deepEqual(renderKanshiText(contractDetail({ akumas }), context).split("\n").filter((line) => line.startsWith("  akuma  ")), [
    "  akuma  ? aku/worker/00000005 (@worker) \u00b7 hung",
    "  akuma  aku/worker/00000006 (@worker)",
    "  akuma  4 settled",
  ]);
});
