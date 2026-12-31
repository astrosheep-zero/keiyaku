import { akumaKillError } from "../src/akuma/akuma-errors.js";
import assert from "node:assert/strict";
import test from "node:test";
import { akumaStatusSchema } from "../src/akuma/akuma.js";
import type { LiveStatusObservation } from "../src/akuma/akuma-observe.js";
import type { ActivityRow } from "../src/akuma/projection.js";
import { compactTimelineItem } from "../src/akuma/timeline-text.js";
import { snapshotText, tellText } from "../src/cli/render/akuma-activity.js";
import { renderForkText, renderKillText } from "../src/cli/render/akuma.js";
import { parseAkumaId } from "../src/akuma/identity.js";
import type { AkumaObservation, AkumaTellResult, AkumaWaitItem } from "../src/akuma/selection-observation.js";
import { summarizeFrontier } from "../src/akuma/status-projection.js";
import { contractId } from "../src/core/facts/types.js";
import { renderVerb } from "../src/cli/render/verbs.js";
import { modelOutputSchemas, projectModelOutput } from "../src/library/model-tools.js";
import {
  answeredOutcome,
  completedTool,
  startedTool,
  turnStarted,
  AKUMA_ACTIVITY_AT,
} from "./support/kanshi-activity.js";

const DEFAULT_CONTEXT = { columns: 100, color: false };
const DIRECT_BIRTH = { origin: { kind: "direct" }, caller: { kind: "unknown" } } as const;

function statusOf(
  id: string,
  life: LiveStatusObservation["status"]["life"],
  rows: readonly ActivityRow[],
  extra: Readonly<Record<string, unknown>> = {},
): LiveStatusObservation["status"] {
  return akumaStatusSchema.parse({
    birth: DIRECT_BIRTH,
    id,
    life,
    kind: "akuma", cwd: "/work/repo", provider: "fixture",
    ...summarizeFrontier(rows, life === "running" ? 1 : undefined),
    ...extra,
  });
}

function observation(status: LiveStatusObservation["status"], contract?: AkumaObservation["contract"]): AkumaObservation {
  const { birth: _birth, ...facts } = status;
  return { ...facts, ...(contract === undefined ? {} : { contract }) };
}

test("paged history groups local minutes by day and puts omissions at the requested edge", () => {
  const evening = new Date(2026, 0, 1, 23, 59).toISOString();
  const nextDay = new Date(2026, 0, 2, 23, 59).toISOString();
  const events = [
    { kind: "note", sequence: 8, turnSequence: 1, at: evening, text: "surveilled caller" },
    { kind: "surveillance", sequence: 9, at: evening, owner: "caller", off: false },
    { kind: "report", sequence: 123456789, bodySequence: 1, turnSequence: 1, at: evening, text: "progress\n  detail" },
    { ...answeredOutcome(123456790, "answer\n  nested"), at: nextDay },
    { ...answeredOutcome(123456792, "", 123456791), at: nextDay },
    { kind: "outcome", sequence: 123456794, turnSequence: 123456793, at: nextDay, outcome: { kind: "failed", diagnostic: "failed\n  cause" } },
    { kind: "outcome", sequence: 123456796, turnSequence: 123456795, at: nextDay, outcome: { kind: "canceled" } },
  ] satisfies ActivityRow[];
  const page = { kind: "akuma" as const, akumaId: SPECIMEN_ID, events: events.map(compactTimelineItem), retentionLost: true as const, omitted: 3 };
  const value = { kind: "returned" as const, value: page };
  const query = { selector: "@worker" };
  const header = `${SPECIMEN_ID} (@worker)`;
  const notice = "       ⋮ 3 omitted\n       earlier history lost to retention";
  const rows = [
    "2026-01-01", "23:59  · #8  note  surveilled caller", "       · #9  surveilled caller", "       ◆ report/123456789", "       │ progress", "       │   detail", "",
    "2026-01-02", "23:59  ✓ turn/1  answer", "       │        nested", "       ✓ turn/123456791",
    "       ! turn/123456793  failed", "       │        cause", "       ○ turn/123456795  canceled",
  ].join("\n");
  const narrow = renderVerb("history", query, value, { columns: 10, color: false });
  assert.equal(narrow, [header, notice, rows].join("\n\n"));
  assert.equal(narrow, renderVerb("history", { ...query, before: 123456797 }, value, DEFAULT_CONTEXT));
  assert.equal(renderVerb("history", { ...query, since: 7 }, value, DEFAULT_CONTEXT), [header, rows, notice].join("\n\n"));
});

test("sleeping with a pending Tell concludes pending, not completed", () => {
  const pending: ActivityRow = {
    kind: "tell",
    sequence: 1,
    at: AKUMA_ACTIVITY_AT,
    tellId: "tell/pending",
    text: "follow up",
    state: "pending",
    deliveries: [],
  };
  const rows = [pending];
  const status = statusOf("aku/worker/abcd1234", "asleep", rows);
  const text = snapshotText(observation(status), DEFAULT_CONTEXT);
  assert.match(text, /pending input 1/u);
  assert.deepEqual(observation(status).pending, [{ id: 1 }]);
  assert.equal(text.split("\n")[1], "⧗ pending tell");
});

test("wait notes a prior settled turn without re-dumping its answer", () => {
  const akuma = parseAkumaId("aku/worker/abcd0111").id;
  const answer = `${"👩‍💻".repeat(175)}\n  detail\nthird\nfourth\n`;
  const member: AkumaWaitItem = { akuma, state: "running", turn: "turn/2",
    last: { state: "done", turn: "turn/1", at: AKUMA_ACTIVITY_AT, answer } };
  const query = { selectors: ["@scout"] };
  const text = renderVerb("wait", query, { kind: "returned", value: { kind: "wait", members: [member] } }, DEFAULT_CONTEXT);
  assert.match(text, /@scout[^\n]*running turn\/2\n  last done turn\/1$/u);
  assert.ok(!text.includes("detail"), "running wait does not replay previous turn answer");
  const failedLast: AkumaWaitItem = { akuma, state: "running", turn: "turn/2",
    last: { state: "failed", turn: "turn/1", at: AKUMA_ACTIVITY_AT, reason: "session creation: 405" } };
  assert.match(renderVerb("wait", query, { kind: "returned", value: { kind: "wait", members: [failedLast] } }, DEFAULT_CONTEXT), /  last failed turn\/1\n    session creation: 405$/u);
  const other = parseAkumaId("aku/worker/abcd0113").id;
  assert.doesNotMatch(renderVerb("wait", { selectors: ["@scout", other] }, { kind: "returned", value: { kind: "wait", members: [member, { akuma: other, state: "idle" }] } }, DEFAULT_CONTEXT), /@scout/u);
  const forkFailed = renderForkText(
    { kind: "failed", parentAkumaId: akuma, errors: ["birth failed"], session: { kind: "file", sessionFile: "/tmp/s.jsonl" } },
    { selector: "@scout" },
  );
  assert.ok(forkFailed.includes("session file /tmp/s.jsonl"), forkFailed);
  assert.doesNotMatch(forkFailed, /\{"/u);
  const forkSession = renderForkText(
    { kind: "failed", parentAkumaId: akuma, errors: ["birth failed"], session: { kind: "session", sessionId: "sess-42" } },
    { selector: "@scout" },
  );
  assert.ok(forkSession.includes("session sess-42"), forkSession);
  assert.doesNotMatch(forkSession, /\{"/u);
});

/**
 * The family specimens below are the readable contract of the hierarchy: an action receipt leads
 * with its verdict and subject, an observation panel separates identity, static context, activity,
 * conclusion, dynamic outputs, and diagnostics.
 */
const SPECIMEN_ID = parseAkumaId("aku/worker/1234abcd").id;

test("Tell and kill keep exact control and plural evidence inside the action hierarchy", () => {
  const subject = { akumaId: SPECIMEN_ID, tellId: "tell/specimen" };
  const told: AkumaTellResult = { ...subject, kind: "told", turn: "turn/17" };
  assert.equal(tellText(told, "@fleet-desk"), `✓ told ${SPECIMEN_ID} (@fleet-desk) · turn/17`);
  assert.equal(tellText({ ...subject, kind: "told" }, "@fleet-desk"), `✓ told ${SPECIMEN_ID} (@fleet-desk)`);
  const undeliveredTell: AkumaTellResult = {
    ...subject,
    kind: "failed",
    undelivered: true,
    errors: ["session closed"],
  };
  assert.equal(
    tellText(undeliveredTell, "@fleet-desk"),
    [`! tell failed ${SPECIMEN_ID} (@fleet-desk)`, "  input undelivered", "  ! session closed"].join("\n"),
  );
  const stoppedTell: AkumaTellResult = { ...subject, kind: "failed", warnings: ["interrupt pending"], errors: ["wake refused"] };
  assert.match(tellText(stoppedTell, undefined), /interrupt pending[\s\S]*wake refused/u);
  assert.equal(
    renderKillText(
      {
        results: [
          { id: parseAkumaId("aku/worker/1234abcd").id, outcome: "killed" },
          { id: parseAkumaId("aku/worker/5678abcd").id, outcome: "already-stopped" },
          { id: parseAkumaId("aku/worker/9999beef").id, outcome: "hung" },
        ],
      },
      undefined
    ),
    [
      "✓ killed aku/worker/1234abcd",
      "✓ already stopped aku/worker/5678abcd",
      "! not killed aku/worker/9999beef",
      "  hung",
    ].join("\n"),
    "plural kill keeps one compact block per member in frozen order",
  );
  const stopped = akumaKillError(new Error("observation canceled"), [
    { id: parseAkumaId("aku/worker/1234abcd").id, outcome: "killed" },
    { id: parseAkumaId("aku/worker/5678abcd").id, outcome: "stop-admitted" },
  ]);
  const context = { columns: 100, color: false };
  assert.equal(renderVerb("kill", { selector: "aku/worker/*" }, { kind: "threw", error: stopped }, context), [
    "× kill failed",
    "✓ killed aku/worker/1234abcd",
    "! stop admitted aku/worker/5678abcd",
    "  reason observation canceled",
  ].join("\n"));
});

test("Tell delivery keeps typed log coordinates and the complete terminal-safe cause", () => {
  const path = `/work/${"long-execution-directory/".repeat(15)}body.log`;
  const detail = `${"👩‍💻".repeat(170)}\nrecovery: inspect the original worktree`;
  const text = tellText({
    akumaId: SPECIMEN_ID, tellId: "tell/specimen", kind: "failed",
    errors: [`wake refused ${detail}; log ${path}`],
  }, undefined);
  assert.ok(text.includes(path));
  assert.ok(text.includes(detail.split("\n")[0]!));
  assert.ok(text.includes("recovery: inspect the original worktree"));
});

test("a narrow panel never truncates a copyable identity", () => {
  const id = "aku/worker/abcd1234";
  const context = { columns: 40, color: false };
  const rows: ActivityRow[] = [
    turnStarted(1),
    { kind: "said", sequence: 2, turnSequence: 1, at: AKUMA_ACTIVITY_AT, text: "👩‍💻".repeat(30) },
  ];
  const cwd = `/work/${"very-deep-directory/".repeat(12)}path`;
  const status = statusOf(id, "running", rows, { cwd });
  const view = observation(status, contractId("kei/narrow-columns"));
  const text = snapshotText(view, context);
  assert.equal(text, snapshotText(view, { ...context, columns: 120 }));
  assert.match(text, /^aku\/worker\/abcd1234 · kei\/narrow-columns/u);
  assert.ok(text.includes(cwd));
  assert.ok(text.includes("👩‍💻"), "whole graphemes survive preview rendering");
});

test("status partitions a chatty Turn around report and narration without replaying an earlier answer", () => {
  const at = new Date(2026, 0, 2, 9, 7).toISOString();
  const note = (sequence: number): ActivityRow => ({ kind: "note", sequence, turnSequence: 3, at, text: "step" });
  const read = (sequence: number) => ({ ...completedTool(sequence, "read", { kind: "read", path: "a.ts" }), turnSequence: 3, at });
  const rows: ActivityRow[] = [
    turnStarted(), answeredOutcome(2, "earlier"), turnStarted(3), note(4),
    { kind: "report", sequence: 5, bodySequence: 1, turnSequence: 3, at, text: "First stage done" },
    { kind: "said", sequence: 6, turnSequence: 3, at, text: "old" }, note(7),
    { kind: "said", sequence: 8, turnSequence: 3, at, text: "Checking results" },
    note(9), note(10), note(11), ...Array.from({ length: 6 }, (_, i) => read(i + 12)),
  ];
  const view = observation(statusOf(SPECIMEN_ID, "running", rows));
  assert.equal(view.outcome?.turn, "turn/1");
  assert.deepEqual(snapshotText(view, DEFAULT_CONTEXT, { alias: "@zone1-wave2" }).split("\n").slice(4), [
    "       ⋮ 1 omitted", "09:07  ◆ report/5", "       │ First stage done",
    "       ⋮ 2 omitted", "09:07  ● #8  Checking results", "       ⋮ 3 omitted",
    "09:07  · #12  read a.ts", "       · #13  read a.ts", "       · #14  read a.ts",
    "       · #15  read a.ts", "       · #16  read a.ts", "       · #17  read a.ts",
  ]);
  const wire = modelOutputSchemas.status.parse(projectModelOutput("status", view));
  assert.ok(wire.kind === "akuma");
  assert.deepEqual([wire.omittedBeforeReport, wire.omittedBeforeSaid, wire.omitted], [1, 2, 3]);
  assert.equal(wire.latestSaid, "#8: ▎ Checking results");
  assert.equal(wire.recent?.length, 6);
  assert.doesNotMatch(wire.detail!, /Checking results/u);
});

test("a silent worker counts only logical omissions and hangs failure details off the rail", () => {
  const rows: ActivityRow[] = [turnStarted(), startedTool(2, "bash", { kind: "run", command: "check" }, "matched")];
  for (let i = 3; i <= 9; i++) rows.push({ kind: "note", sequence: i, turnSequence: 1, at: AKUMA_ACTIVITY_AT, text: "step" });
  rows.push(completedTool(10, "bash", { kind: "run", command: "check" }, { status: "error", exitCode: 1, message: "failed\n\n  cause" }, "matched"));
  const view = observation(statusOf(SPECIMEN_ID, "running", rows));
  const lines = snapshotText(view, DEFAULT_CONTEXT).split("\n");
  assert.equal(lines[4], "       ⋮ 2 omitted");
  assert.deepEqual(lines.slice(-4), ["       ! #10  $ check — exit 1", "       │      failed", "       │", "       │        cause"]);
});

test("settled narration wraps at display boundaries while keeping indivisible coordinates", () => {
  const at = new Date(2026, 0, 2, 9, 7).toISOString();
  const url = `https://example.com/${"long/".repeat(13)}`;
  const path = `/work/目录/${"dir/".repeat(20)}file.ts`;
  const said = (sequence: number, text: string): ActivityRow => ({ kind: "said", sequence, turnSequence: 1, at, text });
  const rows = [turnStarted(), said(2, "Ready"), said(3, "界".repeat(39)), said(4, `See ${url} now`),
    said(5, path), said(6, "first\n  second"), { ...answeredOutcome(7, "done"), at }];
  const view = observation(statusOf(SPECIMEN_ID, "asleep", rows));
  const text = snapshotText(view, DEFAULT_CONTEXT);
  assert.deepEqual(text.split("\n").slice(4), [
    "09:07  ● #2  Ready", "       ● #3", `       │ ${"界".repeat(38)}`, "       │ 界",
    "       ● #4", "       │ See", `       │ ${url}`, "       │ now", "       ● #5", `       │ ${path}`,
    "       ● #6", "       │ first", "       │   second", "       ✓ turn/1  done",
  ]);
  assert.equal(text, snapshotText(view, { ...DEFAULT_CONTEXT, columns: 24 }));
});

test("running status pins a wrapped report above six chronological events without double-printing tools", () => {
  const at = new Date(2026, 0, 2, 9, 7).toISOString();
  const command = { kind: "run", command: "npm test" } as const;
  const status = statusOf(SPECIMEN_ID, "running", [
    turnStarted(),
    { kind: "report", sequence: 2, bodySequence: 1, turnSequence: 1, at, text: "x ".repeat(108) },
    { kind: "thought", sequence: 3, turnSequence: 1, at, text: "**Checking**" },
    { ...startedTool(4, "bash", command, "test"), at },
    { kind: "said", sequence: 5, turnSequence: 1, at, text: "waiting" },
    { ...completedTool(6, "bash", command, { status: "ok" }, "test"), at },
    { kind: "note", sequence: 7, turnSequence: 1, at, text: "next" },
    { kind: "note", sequence: 8, turnSequence: 1, at, text: "next" },
    { ...startedTool(9, "read", { kind: "read", path: "file.ts" }), at },
  ], { surveillants: ["caller"], turnTiming: { startedAt: at, lastActivityAt: at } });
  const view = observation(status, contractId("kei/example"));
  const context = { ...DEFAULT_CONTEXT, owner: "caller", now: Date.parse(at) };
  const text = snapshotText(view, context, { alias: "@solver" });
  const report = "09:07  ◆ report/2";
  assert.deepEqual(text.split("\n"), [
    `${SPECIMEN_ID} (@solver) · kei/example`, "● running turn/1 · just started · last activity now · watching", "/work/repo", "",
    report, ...Array(2).fill(`       │ ${"x ".repeat(37)}x`), `       │ ${"x ".repeat(24)}…`,
    "       ○ #3  think  Checking", "       ● #5  waiting", "       · #6  $ npm test",
    "       · #7  note  next", "       · #8  note  next", "       ? #9  read file.ts",
  ]);
  assert.ok(snapshotText(view, { ...context, columns: 26 }).includes(report));
  assert.match(snapshotText({ ...view, turnTiming: { startedAt: at, lastActivityAt: null } }, context), /no activity yet/u);
  assert.doesNotMatch(snapshotText({ ...view, turnTiming: { startedAt: at } }, context), /last activity|no activity yet/u);
});

test("status uses older speech only as a fallback for an empty timeline tail", () => {
  const at = new Date(2026, 0, 2, 9, 7).toISOString();
  const rows: ActivityRow[] = [
    turnStarted(),
    { kind: "said", sequence: 4136, turnSequence: 1, at: new Date(2026, 0, 2, 8, 7).toISOString(), text: "earlier speech" },
    { kind: "report", sequence: 4993, bodySequence: 1, turnSequence: 1, at, text: "progress" },
  ];
  for (let sequence = 5164; sequence < 5170; sequence++) rows.push({ kind: "note", sequence, turnSequence: 1, at, text: "work" });
  const view = observation(statusOf(SPECIMEN_ID, "running", rows));
  assert.equal(view.activityId, 4136);
  const text = snapshotText(view, DEFAULT_CONTEXT);
  assert.ok(text.includes("       ⋮ 1 omitted\n09:07  ◆ report/4993\n       │ progress\n       · #5164  note  work"));
  assert.ok(!text.includes("earlier speech"));
  const sparse = observation(statusOf(SPECIMEN_ID, "running", rows.slice(0, 2), { recent: [] }));
  assert.ok(snapshotText(sparse, DEFAULT_CONTEXT).endsWith("\n\n       · #4136  earlier speech"));
});

test("status keeps an in-window report and full approval resources once", () => {
  const at = new Date(2026, 0, 2, 9, 7).toISOString();
  const rows: ActivityRow[] = [turnStarted(), startedTool(2, "read", { kind: "read", path: "file.ts" })];
  for (let sequence = 3; sequence < 8; sequence++) rows.push({ kind: "note", sequence, turnSequence: 1, at, text: "work" });
  rows.push({ kind: "report", sequence: 8, bodySequence: 1, turnSequence: 1, at, text: "progress" });
  const render = () => snapshotText(observation(statusOf(SPECIMEN_ID, "running", rows)), DEFAULT_CONTEXT);
  const text = render();
  assert.ok(text.includes("/work/repo\n\n       ⋮ 1 omitted\n09:07  · #3"));
  assert.equal(text.split("progress").length, 2);
  assert.ok(text.endsWith("       ◆ report/8\n       │ progress"));
  const resource = `/work/${"deep/".repeat(60)}file.ts`;
  rows.push({ kind: "permission", sequence: 9, turnSequence: 1, at, requests: [{ id: "grant", action: "read", resources: [resource] }] });
  const approval = render();
  assert.ok(approval.includes(`/work/repo\n! approval #9\n  Awaiting approval: read · ${resource}\n\n`));
  assert.equal(approval.match(/Awaiting approval/gu)?.length, 1);
});

test("status separates a nonempty timeline from its footer, not individual footer facts", () => {
  const view = observation(statusOf(SPECIMEN_ID, "running", [
    turnStarted(3), { kind: "note", sequence: 4, turnSequence: 3, at: AKUMA_ACTIVITY_AT, text: "working" },
  ], {
    pending: [{ id: 5 }], warnings: ["partial"],
    outcome: { state: "failed", turn: "turn/1", at: AKUMA_ACTIVITY_AT, reason: "stopped" },
  }));
  const footer = "pending input 5\nfailed turn/1\n  stopped\n! partial";
  assert.ok(snapshotText(view, DEFAULT_CONTEXT).endsWith(`#4  note  working\n\n${footer}`));
  const speech = { kind: "said" as const, id: 4, at: AKUMA_ACTIVITY_AT, text: "working\n" };
  assert.ok(snapshotText({ ...view, recent: [speech] }, DEFAULT_CONTEXT).endsWith(`│ working\n       │\n\n${footer}`));
  assert.ok(snapshotText({ ...view, recent: [] }, DEFAULT_CONTEXT).endsWith(`/work/repo\n${footer}`));
});

test("non-running status preserves life marks, settlement and the failure diagnostic", () => {
  const at = AKUMA_ACTIVITY_AT;
  for (const [life, label] of [["asleep", "✓ completed"], ["killed", "× killed"], ["stranded", "! stranded"], ["hung", "? hung"]] as const) {
    const view = observation(statusOf(SPECIMEN_ID, life, [turnStarted(), answeredOutcome(2, "done")], { lastActivityAt: at }));
    const text = snapshotText(view, { ...DEFAULT_CONTEXT, now: Date.parse(at) + 60000 });
    assert.equal(text.split("\n")[1], `${label} turn/1 · last activity 1m ago`);
    assert.ok(text.endsWith("  ✓ turn/1  done"));
  }
  const failed = statusOf(SPECIMEN_ID, "stranded", [], { outcome: { state: "failed", at, turn: "turn/1", reason: "bad session" } });
  assert.ok(snapshotText(observation(failed), DEFAULT_CONTEXT).endsWith("failed turn/1\n  bad session"));
});

test("wait timeout is a compact scan line with full identity, preserving its prior evidence", () => {
  const input = { selectors: ["@solver"], duration: "5s" } as const;
  const turn = "turn/3";
  const member = {
    akuma: SPECIMEN_ID, state: "running", turn,
    turnTiming: { startedAt: AKUMA_ACTIVITY_AT, lastActivityAt: AKUMA_ACTIVITY_AT },
    events: [
      { kind: "tool", id: 91, at: new Date(2026, 0, 2, 9, 7).toISOString(), text: "read src/index.ts" },
      { kind: "said", id: 92, at: new Date(2026, 0, 2, 9, 7).toISOString(), text: "checking" },
      { kind: "running", id: 93, at: new Date(2026, 0, 2, 9, 8).toISOString(), text: "$ npm test" },
    ],
  } as const;
  const context = { ...DEFAULT_CONTEXT, now: Date.parse(AKUMA_ACTIVITY_AT) + 8_000 };
  const receipt = { kind: "returned", value: { kind: "wait", members: [member] } } as const;
  const text = renderVerb("wait", input, receipt, context);
  assert.match(text, /^⧗ @solver +turn\/3[^\n]*elapsed[^\n]*last activity[^\n]*aku\/worker\/1234abcd/mu);
  assert.ok(text.endsWith("\n  09:07  · #91  read src/index.ts\n         ● #92  checking\n  09:08  ? #93  $ npm test"));
  const narrow = renderVerb("wait", input, receipt, { ...context, columns: 24 });
  assert.match(narrow, /^⧗ @solver +turn\/3/mu);
  assert.match(narrow, /^ +aku\/worker\/1234abcd$/mu);
});
