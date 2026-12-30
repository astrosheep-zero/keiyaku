import { akumaKillError } from "../src/akuma/akuma-errors.js";
import assert from "node:assert/strict";
import test from "node:test";
import { akumaStatusSchema } from "../src/akuma/akuma.js";
import type { LiveStatusObservation } from "../src/akuma/akuma-observe.js";
import type { ActivityRow } from "../src/akuma/projection.js";
import { compactTimelineItem } from "../src/akuma/timeline-text.js";
import {
  DEFAULT_CONTEXT,
  snapshotText,
  tellText,
  waitText,
} from "../src/cli/render/akuma-activity.js";
import { renderForkText, renderKillText } from "../src/cli/render/akuma.js";
import { parseAkumaId } from "../src/akuma/identity.js";
import type { AkumaObservation, AkumaTellResult, AkumaWaitItem } from "../src/akuma/selection-observation.js";
import { summarizeFrontier } from "../src/akuma/status-projection.js";
import { contractId } from "../src/core/facts/types.js";
import { renderVerb } from "../src/cli/render/verbs.js";
import {
  answeredOutcome,
  turnStarted,
  AKUMA_ACTIVITY_AT,
} from "./support/kanshi-activity.js";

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

test("paged history exposes copyable report and Turn coordinates with indented payloads", () => {
  const events: readonly ActivityRow[] = [
    { kind: "report", sequence: 123456789, bodySequence: 1, turnSequence: 1, at: AKUMA_ACTIVITY_AT, text: "progress\n  detail" },
    { ...answeredOutcome(10, "answer\n  nested"), turnSequence: 123456789 },
    { ...answeredOutcome(11, ""), turnSequence: 2 },
    { kind: "outcome", sequence: 12, turnSequence: 3, at: AKUMA_ACTIVITY_AT, outcome: { kind: "failed", diagnostic: "failed\n  cause" } },
    { kind: "outcome", sequence: 13, turnSequence: 4, at: AKUMA_ACTIVITY_AT, outcome: { kind: "canceled" } },
  ];
  const page = { kind: "akuma" as const, akumaId: SPECIMEN_ID, events: events.map(compactTimelineItem), retentionLost: true as const };
  const value = { kind: "returned" as const, value: page };
  const query = { selector: SPECIMEN_ID };
  const narrow = renderVerb("history", query, value, { columns: 10, color: false });
  assert.equal(narrow, renderVerb("history", query, value, { columns: 120, color: false }));
  assert.match(narrow, /history lost to retention/u);
  assert.ok(narrow.includes("  report/123456789\n  progress\n    detail"));
  assert.ok(narrow.includes("✓ turn/123456789\n  answer\n    nested"));
  assert.ok(narrow.includes("✓ turn/2\n! turn/3\n  failed\n    cause\n○ turn/4 · canceled"));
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
  assert.match(text, /⧗ pending tell$/u);
});

test("wait notes a prior settled turn without re-dumping its answer", () => {
  const akuma = parseAkumaId("aku/worker/abcd0111").id;
  const answer = `${"👩‍💻".repeat(175)}\n  detail\nthird\nfourth\n`;
  const member: AkumaWaitItem = { akuma, state: "running", turn: "turn/2",
    last: { state: "done", turn: "turn/1", at: AKUMA_ACTIVITY_AT, answer } };
  const text = waitText({ kind: "akuma", reason: "deadline", results: [member] }, { alias: "@scout" });
  assert.match(text, /@scout[^\n]*running turn\/2\n  last done turn\/1$/u);
  assert.ok(!text.includes("detail"), "running wait does not replay previous turn answer");
  const failedLast: AkumaWaitItem = { akuma, state: "running", turn: "turn/2",
    last: { state: "failed", turn: "turn/1", at: AKUMA_ACTIVITY_AT, reason: "session creation: 405" } };
  assert.match(waitText({ kind: "akuma", reason: "deadline", results: [failedLast] }, { alias: "@scout" }), /  last failed turn\/1\n    session creation: 405$/u);
  const other = parseAkumaId("aku/worker/abcd0113").id;
  assert.doesNotMatch(waitText({ kind: "akuma", reason: "deadline", results: [member, { akuma: other, state: "idle" }] }, { alias: "@scout" }), /@scout/u);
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

test("snapshotText renders non-empty recent activity rows beneath the current action", () => {
  const id = "aku/worker/abcd1234";
  const status = statusOf(id, "running", [turnStarted(1)], {
    surveillants: [],
    activity: "current action",
    activityId: 9,
    recent: [
      { id: 2, text: "? run 2\n  $ npm test" },
      { id: 3, text: "" },
      { id: 4, text: "! run 4\n  detail  exit 1" },
    ],
  });
  const lines = snapshotText(observation(status), { ...DEFAULT_CONTEXT, owner: "caller" }).split("\n");
  const action = lines.findIndex(line => line.trim() === "9 current action");
  assert.ok(action >= 0);
  assert.ok(lines.findIndex(line => line.includes("running turn/1")) < action);
  assert.deepEqual(lines.slice(action + 1), [
    "  /work/repo", "  not watching", "  ? run 2", "    $ npm test", "  ! run 4", "    detail  exit 1",
  ]);
});

test("running status keeps report and worker clocks distinct and deduplicates only event identities", () => {
  const at = AKUMA_ACTIVITY_AT;
  const reportId = "report/123456789";
  const preview = "Geometry integrated; checking two collisions and continuing with the remaining regression checks.";
  const status = statusOf(SPECIMEN_ID, "running", [turnStarted()], {
    activity: "Read src/simulation/solver.ts", activityId: 91,
    turnTiming: { startedAt: at, lastActivityAt: at },
    latestReport: { id: reportId, at, text: preview },
    recent: [{ id: 91, text: "Repeated work" }, { id: 92, text: "Repeated work" }, { id: 123456789, text: "Repeated report" }],
  });
  const view = observation(status);
  const context = { ...DEFAULT_CONTEXT, now: Date.parse(at) };
  const text = snapshotText(view, context, { alias: "@solver" });
  assert.match(text, /running turn\/1[^\n]*just started[^\n]*last activity now/u);
  assert.doesNotMatch(text, /now ago|Repeated report/u);
  assert.equal(text.match(/Repeated work/gu)?.length, 1, "only the repeated activity coordinate is hidden");
  assert.ok(text.indexOf(reportId) < text.indexOf(view.cwd));
  assert.match(text, /report\/123456789[^\n]*now[^\n]*Geometry integrated; checking/u);
  const narrow = snapshotText(view, { ...context, columns: 26 });
  assert.match(narrow, /report\/123456789[^\n]*now\n +Geometry[^\n]*…/u);
  assert.ok(narrow.includes(view.id));
  assert.match(snapshotText({ ...view, turnTiming: { startedAt: at, lastActivityAt: null } }, context), /no activity yet/u);
  assert.doesNotMatch(snapshotText({ ...view, turnTiming: { startedAt: at } }, context), /last activity|no activity yet/u);
});

test("wait timeout is a compact scan line with full identity, preserving its prior evidence", () => {
  const input = { selectors: ["@solver"], duration: "5s" } as const;
  const turn = "turn/3";
  const member = {
    akuma: SPECIMEN_ID, state: "running", turn,
    turnTiming: { startedAt: AKUMA_ACTIVITY_AT, lastActivityAt: AKUMA_ACTIVITY_AT },
    events: [{ id: 91, text: "  read 91\n  path  src/index.ts" }],
  } as const;
  const context = { ...DEFAULT_CONTEXT, now: Date.parse(AKUMA_ACTIVITY_AT) + 8_000 };
  const receipt = { kind: "returned", value: { kind: "wait", members: [member] } } as const;
  const text = renderVerb("wait", input, receipt, context);
  assert.match(text, /^⧗ @solver +turn\/3[^\n]*elapsed[^\n]*last activity[^\n]*aku\/worker\/1234abcd/mu);
  assert.ok(text.endsWith("\n    read 91\n    path  src/index.ts"));
  const narrow = renderVerb("wait", input, receipt, { ...context, columns: 24 });
  assert.match(narrow, /^⧗ @solver +turn\/3/mu);
  assert.match(narrow, /^ +aku\/worker\/1234abcd$/mu);
});
