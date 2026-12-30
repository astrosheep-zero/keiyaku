import assert from "node:assert/strict";
import test from "node:test";
import { contractId, gate, requirementId } from "../src/core/facts/types.js";
import { parseAkumaId } from "../src/akuma/identity.js";
import { parseAkumaAlias } from "../src/identity/selector.js";
import { renderKanshiText } from "../src/cli/render/kanshi.js";
import type { AkumaKanshiRow, KanshiReport } from "../src/kanshi/report.js";
import { contractSummary } from "./support/cli-fixtures.js";
import { AKUMA_ACTIVITY_AT, startedTool, turnStarted, activityAkumaRow } from "./support/kanshi-activity.js";

const at = "2026-01-01T10:00:05.000Z";
const first = contractSummary({ id: contractId("kei/first"), title: "First" });
const second = contractSummary({ id: contractId("kei/second"), title: "Second" });
const emptyCounts = {
  delivered: 0, undelivered: 0, awaitingReview: 0, awaitingVerification: 0, negativeEvidence: 0, blockedOnPrerequisites: 0,
};
function worker(suffix: string, contract?: AkumaKanshiRow["contract"]): AkumaKanshiRow {
  return {
    id: parseAkumaId(`aku/worker/${suffix}`).id,
    life: "unborn",
    ...(contract === undefined ? {} : { contract }),
  };
}
function associated(id: string): NonNullable<AkumaKanshiRow["contract"]> {
  return contractId(id);
}
function report(rows: readonly AkumaKanshiRow[]): KanshiReport {
  return {
    kind: "world",
    observedAt: at,
    contracts: { rows: [first, second], counts: { ...emptyCounts, undelivered: 2 } },
    akumas: { rows },
    debts: {},
  };
}
function once(text: string, identity: string): void {
  assert.equal(text.split(identity).length - 1, 1, `${identity} appears once`);
}

test("World keeps independent owner-ordered sections with complete links and native work", () => {
  const child = {
    ...activityAkumaRow(
      "aku/worker/00000001",
      "running",
      [turnStarted(), startedTool(5, "bash", { kind: "run", command: "npm test" })],
    ),
    aliases: [parseAkumaAlias("@delivery")],
    contract: associated(first.id),
  };
  const peer = worker("00000002", associated(second.id));
  const free = worker("00000003");
  const outside = worker("00000004", associated("kei/outside-page"));
  const unknown = { ...worker("00000005"), warnings: ["contract association unavailable"] };
  const input: KanshiReport = {
    ...report([peer, child, free, outside, unknown]),
    contracts: {
      rows: [
        {
          ...first,
          diffStat: { insertions: 42, deletions: 7 },
          lastActivityAt: "2026-01-01T09:59:55.000Z",
          akumas: [
            { id: child.id, aliases: [parseAkumaAlias("@delivery")] },
            { id: parseAkumaId("aku/worker/99999999").id },
          ],
          debt: "debt/held",
        },
        second,
      ],
      counts: { ...emptyCounts, undelivered: 2 },
    },
    akumas: { rows: [peer, child, free, outside, unknown], total: 12, more: true },
    debts: { rows: [{ id: "debt/free", title: "Independent", priority: 2, disposition: "ready" }], total: 14, more: true },
  };
  const text = renderKanshiText(input, { columns: 120, color: false });
  for (const row of [child, peer, free, outside, unknown]) once(text, row.id);
  assert.ok(text.indexOf("CONTRACTS") < text.indexOf(first.id));
  assert.ok(text.indexOf(first.id) < text.indexOf(second.id));
  assert.ok(text.indexOf(second.id) < text.indexOf("AKUMA"));
  assert.ok(text.indexOf("AKUMA") < text.indexOf(peer.id));
  assert.ok(text.indexOf(peer.id) < text.indexOf(child.id));
  assert.ok(text.indexOf(child.id) < text.indexOf(free.id));
  assert.ok(text.indexOf(free.id) < text.indexOf(outside.id));
  assert.ok(text.indexOf(outside.id) < text.indexOf(unknown.id));
  assert.ok(text.indexOf(unknown.id) < text.indexOf("DEBTS"));
  assert.match(text, /^AKUMA  12$/mu);
  assert.match(text, /^DEBTS  14$/mu);
  assert.match(text, /^  ●  First$/mu);
  assert.match(text, /^  ○  Second$/mu);
  assert.match(text, /^  ○  aku\/worker\/00000002  unborn\n {5}kei\/second$/mu);
  assert.match(text, /^  ●  @delivery  turn\/1/mu);
  assert.match(text, /^ {5}aku\/worker\/00000001 · kei\/first$/mu);
  assert.ok(text.includes("$ npm test"));
  assert.ok(text.includes("kei/outside-page"));
  assert.ok(text.includes("contract association unavailable"));
  assert.ok(!text.includes("debt/held"));
  assert.ok(!text.includes("Undelivered"));
  assert.ok(!text.includes("Delivered"));
  assert.match(text, /^ {5}\[ \] deliver {4}\+42 -7 {2}10s ago\n {5}kei\/first · @delivery, aku\/worker\/99999999$/mu);
  assert.ok(text.includes("debt/free"));
  assert.ok(text.includes("… 7 more"));
  assert.ok(text.includes("… 13 more"));
  const sections = text.split(/\n\n(?=AKUMA|DEBTS)/u);
  assert.ok(sections[1]!.endsWith("… 7 more"));
  assert.ok(sections[2]!.endsWith("… 13 more"));
});

test("unavailable Contract authority leaves every selected Akuma visible and preserves failure evidence", () => {
  const child = worker("00000001", associated(first.id));
  const unknown = { ...worker("00000002"), warnings: ["contract association unavailable"] };
  const input: KanshiReport = {
    ...report([child, unknown]),
    contracts: { kind: "failed", diagnostic: "Repo unreadable" },
  };
  const text = renderKanshiText(input, { columns: 120, color: false });
  once(text, child.id);
  once(text, unknown.id);
  assert.match(text, /CONTRACTS \/\/ unavailable/u);
  assert.match(text, /Repo unreadable/u);
  assert.match(text, /kei\/first/u);
  assert.match(text, /contract association unavailable/u);
});

test("empty Alias failure and unavailable current work stay beside readable peers", () => {
  const empty = renderKanshiText({
    ...report([]),
    contracts: { counts: emptyCounts },
    akumas: { warnings: ["aliases unavailable: Alias read failed"] },
  });
  assert.equal(empty, "AKUMA\n! aliases unavailable: Alias read failed");
  const peer = worker("00000001");
  const unavailable = { ...worker("00000002"), work: { kind: "unavailable", diagnostic: "Heart read failed" } } as const;
  const text = renderKanshiText(report([peer, unavailable]));
  assert.match(text, /^  ○  aku\/worker\/00000001  unborn$/mu);
  assert.match(text, /^  ○  aku\/worker\/00000002  unborn\n {5}! work unavailable · Heart read failed$/mu);
});

test("a denied review and an unknown endpoint do not imply the same delivery condition", () => {
  const text = renderKanshiText({
    ...report([]),
    contracts: {
      counts: { ...emptyCounts, delivered: 2, negativeEvidence: 1 },
      rows: [
        {
          ...first,
          delivered: true,
          gates: [{ gate: gate("reviewed"), requirementCount: 1, unmet: [
            { requirement: requirementId("gate:reviewed"), state: "unsatisfied" },
          ] }],
        },
        {
          ...second,
          delivered: true,
          prerequisites: [{ contractId: contractId("kei/unknown"), state: "unknown" }],
        },
      ],
    },
  });
  assert.match(text, /^  ✗  First\n {5}\[x\] deliver  \[!\] review \(rejected\)\n {5}kei\/first$/mu);
  assert.match(text, /^  ○  Second\n {5}\[x\] deliver\n {5}kei\/second · needs unknown \(unknown\)$/mu);
  assert.ok(!text.includes("Delivered"));
  assert.ok(!text.includes("Undelivered"));
});

test("World board renders deliver, review, verify and custom gates as one checklist across states", () => {
  const digest = requirementId(`verification:sha256:${"a".repeat(64)}`);
  const third = contractSummary({ id: contractId("kei/third"), title: "Singleton" });
  const fourth = contractSummary({ id: contractId("kei/fourth"), title: "Fallback" });
  const fifth = contractSummary({ id: contractId("kei/fifth"), title: "Undelivered pipeline" });
  const text = renderKanshiText({
    ...report([]),
    contracts: {
      counts: { ...emptyCounts, delivered: 4, undelivered: 1, negativeEvidence: 2 },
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
              { requirement: requirementId("check-one"), index: 1, state: "stale", staleReason: "snapshot-changed", priorVerdict: "satisfied" },
              { requirement: requirementId("check-two"), index: 2, state: "unsatisfied" },
            ] },
            { gate: gate("audit"), requirementCount: 1, unmet: [
              { requirement: requirementId("gate:audit"), state: "applicability-pending", priorVerdict: "satisfied" },
            ] },
          ],
        },
        {
          ...third,
          delivered: true,
          gates: [{ gate: gate("verified"), requirementCount: 1, unmet: [
            { requirement: digest, index: 1, state: "missing" },
          ] }],
        },
        {
          ...fourth,
          delivered: true,
          gates: [{ gate: gate("verified"), requirementCount: 1, unmet: [
            { requirement: digest, state: "missing" },
          ] }],
        },
        {
          ...fifth,
          gates: [
            { gate: gate("reviewed"), requirementCount: 1, unmet: [{ requirement: requirementId("gate:reviewed"), state: "missing" }] },
            { gate: gate("verified"), requirementCount: 3, unmet: [
              { requirement: requirementId("c1"), index: 1, state: "missing" },
              { requirement: requirementId("c2"), index: 2, state: "missing" },
              { requirement: requirementId("c3"), index: 3, state: "missing" },
            ] },
            { gate: gate("security"), requirementCount: 1, unmet: [{ requirement: requirementId("gate:security"), state: "missing" }] },
          ],
        },
      ],
    },
  });
  assert.ok(text.includes("[x] deliver  [ ] verify (1/2; #2 missing)  [!] review (rejected)  [x] qa"));
  assert.ok(text.includes(
    "[x] deliver  [!] verify (#2 failed; #1 stale: snapshot changed)  [?] audit (pending: satisfied)",
  ));
  assert.match(text, /^  ⧗  Singleton\n {5}\[x\] deliver  \[ \] verify\n {5}kei\/third$/mu);
  assert.match(text, /^  ⧗  Fallback\n {5}\[x\] deliver  \[ \] verify \(sha256:aaaaaaa\)\n {5}kei\/fourth$/mu);
  assert.match(text, /^  ○  Undelivered pipeline\n {5}\[ \] deliver  \[ \] review  \[ \] verify \(0\/3\)  \[ \] security\n {5}kei\/fifth$/mu);
});

test("World renders delivery age on deliver item, flat native order, honest undelivered marks, and Akuma links", () => {
  const observedAt = "2026-01-01T12:00:00.000Z";
  const delivered = (slug: string, title: string, deliveredAt: string) => ({
    ...contractSummary({ id: contractId(`kei/${slug}`), title, delivered: true }),
    deliveredAt,
  });
  const activeId = parseAkumaId("aku/worker/00000001").id;
  const input: KanshiReport = {
    ...report([{ ...worker("00000001", contractId("kei/undelivered")), life: "running", aliases: [parseAkumaAlias("@rm-perch")] }]),
    observedAt,
    contracts: {
      counts: { ...emptyCounts, delivered: 3, undelivered: 2 },
      dispatchPartial: 1,
      warnings: ["Dispatch partial: 1 damaged leaf"],
      rows: [
        { ...delivered("minutes", "Minutes elapsed", "2026-01-01T11:32:00.000Z"),
          akumas: [{ id: activeId, aliases: [parseAkumaAlias("@rm-perch")] }] },
        { ...contractSummary({ id: contractId("kei/undelivered"), title: "Awaiting delivery" }),
          akumas: [{ id: activeId, aliases: [parseAkumaAlias("@rm-perch")] }] },
        delivered("wide", "Wide age", "2022-01-01T12:00:00.000Z"),
        delivered("future", "Future source", "2026-01-01T12:00:30.000Z"),
        contractSummary({ id: contractId("kei/unknown"), title: "Unknown association" }),
      ],
    },
  };
  const text = renderKanshiText(input, { columns: 120, color: false });
  assert.ok(!text.includes("Delivered"));
  assert.ok(!text.includes("Undelivered"));
  assert.ok(text.includes("CONTRACTS  5 · Dispatch partial"));
  assert.ok(text.indexOf("kei/minutes") < text.indexOf("kei/undelivered"));
  assert.ok(text.indexOf("kei/undelivered") < text.indexOf("kei/wide"), "flat list preserves native order");
  assert.match(text, /^  ○  Minutes elapsed\n {5}\[x\] deliver \(28m ago\)\n {5}kei\/minutes · @rm-perch$/mu);
  assert.match(text, /^  ○  Wide age\n {5}\[x\] deliver \(1461d ago\)$/mu);
  assert.match(text, /^  ○  Future source\n {5}\[x\] deliver \(now\)$/mu);
  assert.ok(!text.includes("now ago"));
  assert.match(text, /^  ●  Awaiting delivery\n {5}\[ \] deliver\n {5}kei\/undelivered · @rm-perch$/mu);
  assert.match(text, /^  \?  Unknown association\n {5}\[ \] deliver\n {5}kei\/unknown$/mu);
  assert.ok(text.includes("! Dispatch partial: 1 damaged leaf"));
  const lines = text.split("\n");
  for (const [title, id] of [["Minutes elapsed", "kei/minutes"], ["Awaiting delivery", "kei/undelivered"]] as const) {
    const titleLine = lines.find((line) => line.includes(title));
    assert.ok(titleLine, `title line for ${title}`);
    const checkLine = lines[lines.indexOf(titleLine) + 1];
    const idLine = lines[lines.indexOf(titleLine) + 2];
    assert.ok(checkLine && idLine, `checklist and id below ${title}`);
    assert.equal(checkLine.indexOf("["), titleLine.indexOf(title), "checklist aligns under title");
    assert.equal(idLine.indexOf(id), titleLine.indexOf(title), "full id aligns under title");
  }
  const undeliveredCheck = lines[lines.findIndex((line) => line.includes("Awaiting delivery")) + 1];
  assert.equal(undeliveredCheck, "     [ ] deliver");

  const asleepId = parseAkumaId("aku/worker/00000002").id;
  const hungId = parseAkumaId("aku/worker/00000003").id;
  const strandedId = parseAkumaId("aku/worker/00000004").id;
  const idleBoard = renderKanshiText({
    kind: "world",
    observedAt,
    contracts: {
      counts: { ...emptyCounts, undelivered: 4, blockedOnPrerequisites: 1 },
      rows: [
        { ...contractSummary({ id: contractId("kei/asleep"), title: "Asleep worker" }), akumas: [{ id: asleepId, aliases: [parseAkumaAlias("@idle")] }] },
        { ...contractSummary({ id: contractId("kei/hung"), title: "Hung worker" }), akumas: [{ id: hungId, aliases: [parseAkumaAlias("@stuck")] }] },
        { ...contractSummary({ id: contractId("kei/stranded"), title: "Stranded worker" }), akumas: [{ id: strandedId, aliases: [parseAkumaAlias("@crashed")] }] },
        { ...contractSummary({ id: contractId("kei/blocked"), title: "Blocked idle" }), prerequisites: [{ contractId: contractId("kei/pre"), state: "active" }] },
      ],
    },
    akumas: {
      rows: [
        { ...worker("00000003", contractId("kei/hung")), life: "hung", aliases: [parseAkumaAlias("@stuck")] },
        { ...worker("00000004", contractId("kei/stranded")), life: "stranded", aliases: [parseAkumaAlias("@crashed")] },
      ],
    },
    debts: {},
  });
  assert.match(idleBoard, /^  ○  Asleep worker\n {5}\[ \] deliver\n {5}kei\/asleep$/mu);
  assert.match(idleBoard, /^  \?  Hung worker\n {5}\[ \] deliver\n {5}kei\/hung · @stuck \(hung\)$/mu);
  assert.match(idleBoard, /^  !  Stranded worker\n {5}\[ \] deliver\n {5}kei\/stranded · @crashed \(stranded\)$/mu);
  assert.match(idleBoard, /^  ‖  Blocked idle\n {5}\[ \] deliver\n {5}kei\/blocked · needs pre$/mu);

  const boundedBoard = renderKanshiText({
    kind: "world",
    observedAt,
    contracts: {
      counts: { ...emptyCounts, undelivered: 2 },
      rows: [
        { ...contractSummary({ id: contractId("kei/asleep"), title: "Unobserved worker" }), akumas: [{ id: asleepId, aliases: [parseAkumaAlias("@idle")] }] },
        { ...contractSummary({ id: contractId("kei/hung"), title: "Observed hung" }), akumas: [{ id: hungId, aliases: [parseAkumaAlias("@stuck")] }] },
      ],
    },
    akumas: { rows: [{ ...worker("00000003", contractId("kei/hung")), life: "hung", aliases: [parseAkumaAlias("@stuck")] }], more: true },
    debts: {},
  });
  assert.match(boundedBoard, /^  \?  Unobserved worker$/mu);
  assert.match(boundedBoard, /^  \?  Observed hung$/mu);
});

test("board scans running names before clocks and keeps independent roster context", () => {
  const sample = activityAkumaRow("aku/worker/00000009", "running", [
    turnStarted(), startedTool(91, "read", { kind: "read", path: "src/simulation/solver.ts" }),
  ]);
  assert.ok(sample.work?.kind === "open");
  const work = {
    ...sample.work,
    turnTiming: { startedAt: AKUMA_ACTIVITY_AT, lastActivityAt: AKUMA_ACTIVITY_AT },
    outcome: { verdict: "canceled" as const, historyId: "turn/3" as const },
  };
  const solver = {
    ...sample, work, aliases: [parseAkumaAlias("@solver"), parseAkumaAlias("@geometry")],
    contract: first.id, surveillants: ["lead"], parentAkumaId: worker("00000008").id,
    parentAlias: parseAkumaAlias("@chief"),
  };
  const noAlias = { ...sample, id: worker("00000007").id, work, surveillants: [] };
  const stranded: AkumaKanshiRow = {
    id: worker("00000006").id,
    aliases: [parseAkumaAlias("@deliverer")],
    life: "stranded",
    lifeAt: "2026-01-01T09:50:05.000Z",
    contract: second.id,
    surveillants: ["other"],
    work: {
      kind: "idle",
      outcome: { verdict: "failed", historyId: "turn/4" },
      summary: { id: 239, text: "Stale narration from ended turn" },
    },
  };
  const quiet: AkumaKanshiRow = {
    id: worker("00000005").id,
    life: "asleep",
    lifeAt: "2026-01-01T09:58:05.000Z",
    surveillants: [],
    work: { kind: "idle", outcome: { verdict: "answered", historyId: "turn/2" } },
  };
  const context = { columns: 100, color: false, owner: "lead" };
  const text = renderKanshiText(report([solver, noAlias, stranded, quiet]), context);
  assert.match(text, /^AKUMA  4$/mu);
  assert.match(text, /^  ●  @solver  turn\/1 · 5s · active 5s ago$/mu);
  assert.match(text, /^  ●  aku\/worker\/00000007  turn\/1/mu);
  assert.match(text, /^ {5}read .*src\/simulation\/solver\.ts/mu);
  assert.doesNotMatch(text, /^ {5}91 /mu);
  assert.match(text, /^ {5}aku\/worker\/00000009 · @geometry · kei\/first · watching · by @chief$/mu);
  assert.match(text, /^  !  @deliverer  stranded · 10m ago · failed turn\/4\n {5}aku\/worker\/00000006 · kei\/second$/mu);
  assert.match(text, /^  ○  aku\/worker\/00000005  asleep · 2m ago · answered turn\/2$/mu);
  assert.doesNotMatch(text, /canceled turn\/3|Stale narration/u);
  assert.doesNotMatch(text, /not watching/u);
  once(text, noAlias.id);
  once(text, stranded.id);
  assert.equal(renderKanshiText(report([{ ...solver, lifeAt: at, lastActivityAt: at }, noAlias, stranded, quiet]), context), text,
    "stale roster timestamps are not Turn clocks");
  const narrow = renderKanshiText(report([solver]), { ...context, columns: 25 });
  assert.equal(narrow, renderKanshiText(report([solver]), context), "World board leaves wrapping to the terminal");
  once(narrow, solver.id);
});
