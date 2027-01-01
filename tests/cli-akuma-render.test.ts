import assert from "node:assert/strict";
import test from "node:test";
import { akumaKillError } from "../src/akuma/akuma-errors.js";
import { akumaStatusSchema } from "../src/akuma/akuma.js";
import type { ActivityRow } from "../src/akuma/projection.js";
import { compactTimelineItem } from "../src/akuma/timeline-text.js";
import { snapshotText, tellText } from "../src/cli/render/akuma-activity.js";
import { parseAkumaId } from "../src/akuma/identity.js";
import type { AkumaObservation, AkumaWaitItem } from "../src/akuma/selection-observation.js";
import { summarizeFrontier } from "../src/akuma/status-projection.js";
import { renderVerb } from "../src/cli/render/verbs.js";
import { parseAkumaAlias } from "../src/identity/selector.js";
import { modelOutputSchemas, projectModelOutput } from "../src/library/model-tools.js";
import { answeredOutcome, completedTool, startedTool, turnStarted, AKUMA_ACTIVITY_AT } from "./support/kanshi-activity.js";

const context = { columns: 100, color: false };
const id = parseAkumaId("aku/worker/1234abcd").id;
const at = new Date(2026, 0, 1, 23, 59).toISOString();

function observation(life: AkumaObservation["life"], rows: readonly ActivityRow[], driving?: number): AkumaObservation {
  const { birth: _birth, ...facts } = akumaStatusSchema.parse({
    birth: { origin: { kind: "direct" }, caller: { kind: "unknown" } },
    id, life, kind: "akuma", cwd: "/work/repo", provider: "fixture", ...summarizeFrontier(rows, driving),
  });
  return facts;
}

function report(sequence: number, text: string, turnSequence = 1): Extract<ActivityRow, { kind: "report" }> {
  return { kind: "report", sequence, turnSequence, at, bodySequence: 1, text };
}

test("standalone Akuma catalogue foregrounds aliases and shows only caller watching state", () => {
  const other = parseAkumaId("aku/worker/5678abcd").id;
  const parent = parseAkumaId("aku/worker/abcd5678").id;
  const observedAt = "2026-01-02T00:10:00.000Z";
  const text = renderVerb(
    "ls",
    { selector: "aku/" },
    {
      kind: "returned",
      value: {
        kind: "akuma-catalogue",
        observedAt,
        rows: [
          {
            id,
            life: "running",
            lifeAt: "2026-01-02T00:00:00.000Z",
            lastActivityAt: "2026-01-02T00:08:00.000Z",
            pending: 2,
            aliases: [parseAkumaAlias("@lead"), parseAkumaAlias("@backup")],
            surveillants: ["watcher"],
            parentAkumaId: parent,
            warnings: ["partial observation"],
          },
          { id: other, life: "asleep", lifeAt: observedAt, surveillants: ["someone else"] },
        ],
        more: true,
      },
    },
    { ...context, owner: "watcher" },
  );
  assert.match(text, /^ +\u25cf +@lead +running \u00b7 10m ago \u00b7 active 2m ago \u00b7 2 pending$/mu);
  assert.ok(text.includes(`${id} \u00b7 @backup \u00b7 watching \u00b7 by ${parent}`));
  assert.ok(text.includes("! partial observation"));
  assert.ok(text.includes(`${other}  asleep \u00b7 now`));
  assert.equal(text.match(/watching/gu)?.length, 1);
  assert.ok(text.trimEnd().endsWith("\u2026"));
});

test("paged history groups local minutes by day, with omissions at the requested edge", () => {
  const nextDay = new Date(2026, 0, 2, 23, 59).toISOString();
  const events = [
    { kind: "note", sequence: 8, turnSequence: 1, at, text: "worker note" },
    report(9, "progress\n  detail"),
    { ...answeredOutcome(10, "answer\n  nested"), at: nextDay },
    { kind: "outcome", sequence: 13, turnSequence: 12, at: nextDay, outcome: { kind: "canceled" } },
  ] satisfies Exclude<ActivityRow, { kind: "turn" }>[];
  const value = { kind: "returned", value: { kind: "akuma", akumaId: id, events: events.map(compactTimelineItem), retentionLost: true, omitted: 3 } } as const;
  const query = { selector: "@worker" };
  const backwards = renderVerb("history", query, value, context);
  assert.match(backwards, /\u22ee 3 omitted[\s\S]*2026-01-01[\s\S]*report\/9[\s\S]*2026-01-02[\s\S]*turn\/12  canceled/u);
  assert.match(backwards, /earlier history lost to retention/u);
  assert.equal(backwards.match(/23:59/gu)?.length, 2);
  assert.match(renderVerb("history", { ...query, since: 7 }, value, context), /2026-01-02[\s\S]*\u22ee 3 omitted/u);
});

test("an adjacent answer echo appears once on the Turn rail without removing structured events", () => {
  const answer = "A long answer\n  with details\n\nconclusion\nmore";
  const talk = (sequence: number, turnSequence: number, text: string) =>
    compactTimelineItem({ kind: "said", sequence, turnSequence, at, text });
  const outcome = compactTimelineItem({ ...answeredOutcome(6, answer, 4), at });
  const events = [
    talk(2, 1, "Distinct narration"),
    compactTimelineItem({ ...answeredOutcome(3, "Different answer"), at }),
    talk(5, 4, answer),
    outcome,
  ];
  const value = { kind: "akuma", akumaId: id, events } as const;
  const text = renderVerb("history", { selector: id }, { kind: "returned", value }, context);
  assert.match(text, /\u25cf 2  Distinct narration\n[^\n]*\u2713 turn\/1  Different answer/u);
  assert.match(text, /\u2713 turn\/4\n +\u2502 A long answer\n +\u2502   with details/u);
  assert.equal(text.match(/A long answer/gu)?.length, 1);
  assert.deepEqual(events.slice(-2).map(({ kind, text }) => [kind, text]), [
    ["said", outcome.text],
    ["done", outcome.text],
  ]);
});

test("running status pins the latest report in sequence and keeps the signal rail readable", () => {
  const turnSequence = 3;
  const note = (sequence: number): ActivityRow => ({ kind: "note", sequence, turnSequence, at, text: "step" });
  const said = (sequence: number, text: string): ActivityRow => ({ kind: "said", sequence, turnSequence, at, text });
  const command = { kind: "run", command: "npm test" } as const;
  const tool = completedTool(17, "bash", command, { status: "error", exitCode: 1, message: "failed\n  cause" }, "paired");
  const url = `https://example.com/${"long/".repeat(24)}`;
  const rows: ActivityRow[] = [
    turnStarted(), answeredOutcome(2, "earlier"), turnStarted(turnSequence), note(4), report(5, "First stage done", turnSequence),
    said(6, "old"), note(7), said(8, "Checking results"), { ...startedTool(9, "bash", command, "paired"), turnSequence, at },
    note(10), note(11), note(12), note(13), note(14), note(15), said(16, `See ${url} now`), { ...tool, turnSequence, at },
    { ...completedTool(18, "bash", command), turnSequence, at },
  ];
  const view = observation("running", rows, 1);
  const renderContext = { ...context, now: Date.parse(at) + 2_000 };
  const text = snapshotText(view, renderContext);
  assert.match(
    text,
    /\u22ee 1 omitted[\s\S]*report\/5[\s\S]*First stage done[\s\S]*\u22ee 3 omitted[\s\S]*\u00b7 10  note/u,
  );
  assert.ok(text.endsWith("\u22ee 1 omitted"));
  assert.match(text, /! 17\s+\$ npm test \u2014 exit 1\n.*\u2502\s+failed\n.*\u2502\s+cause/u);
  assert.ok(text.includes(`\u2502 ${url}\n`), "indivisible coordinates stay copyable");
  assert.doesNotMatch(text, /done turn\/1|[\u25cf?\u00b7] (?:6|8|9|18)\s/u);
  assert.equal(snapshotText(view, { ...renderContext, columns: 24 }), text);
  const wire = modelOutputSchemas.status.parse(projectModelOutput("status", view));
  assert.ok(wire.kind === "akuma");
  assert.deepEqual(wire.recent?.slice(0, 3), ["\u22ee 1 omitted", "report/5: First stage done", "\u22ee 3 omitted"]);
  assert.equal(wire.recent?.at(-1), "\u22ee 1 omitted");
});

test("all prose roles keep the same first four lines or 360 whole graphemes", () => {
  const lines = "**Plan**\n\n  details\nconclusion";
  const grapheme = "\u{1f469}\u200d\u{1f4bb}";
  for (const [text, expected] of [
    [`${lines}\nclipped`, `${lines}\u2026`],
    [grapheme.repeat(361), `${grapheme.repeat(360)}\u2026`],
  ] as const) {
    const row = report(2, text);
    for (const kind of ["said", "thought", "report"] as const)
      assert.equal(compactTimelineItem({ ...row, kind }).text, expected, kind);
    assert.equal(compactTimelineItem(answeredOutcome(3, text)).text, expected);
  }
});

test("reasoning stays inline when short and wraps on the prose rail otherwise", () => {
  const long = "alpha ".repeat(12).trimEnd();
  const rows: ActivityRow[] = [
    turnStarted(),
    ...["brief thought", "A plan\n  with details", `${long} continued`].map((text, i) => ({
      kind: "thought" as const, sequence: i + 2, turnSequence: 1, at, text,
    })),
  ];
  const lines = snapshotText(observation("running", rows, 1), context).split("\n");
  assert.deepEqual(lines.slice(-7).map((line) => line.slice(7)), [
    "\u25cb 2  think  brief thought",
    "\u25cb 3  think",
    "\u2502 A plan",
    "\u2502   with details",
    "\u25cb 4  think",
    `\u2502 ${long}`,
    "\u2502 continued",
  ]);
});

test("in-window reports and pending approval have one visible home", () => {
  const resource = `/work/${"deep/".repeat(25)}file.ts`;
  const rows: ActivityRow[] = [
    turnStarted(), report(2, "progress"),
    { kind: "permission", sequence: 3, turnSequence: 1, at, requests: [{ id: "grant", action: "read", resources: [resource] }] },
  ];
  const text = snapshotText(observation("running", rows, 1), context);
  assert.equal(text.split("progress").length, 2);
  assert.equal(text.split("Awaiting approval").length, 2);
  assert.ok(text.includes(`! approval 3\n  Awaiting approval: read \u00b7 ${resource}`));
  assert.doesNotMatch(text, /omitted/u);
});

test("settlement stays distinct from non-running life and pending input", () => {
  const answered = [turnStarted(), answeredOutcome(2, "done")];
  const lives = [["asleep", "\u2713", "completed"], ["killed", "\u00d7", "killed"], ["stranded", "!", "stranded"], ["hung", "?", "hung"]] as const;
  for (const [life, mark, verb] of lives) {
    const view = { ...observation(life, answered), lastActivityAt: AKUMA_ACTIVITY_AT };
    const text = snapshotText(view, { ...context, now: Date.parse(AKUMA_ACTIVITY_AT) });
    assert.deepEqual(text.split("\n"), [`${mark} ${id}  ${verb} turn/1 \u00b7 active now`, "  /work/repo", "done turn/1"]);
    assert.equal(view.recent, undefined);
  }
  const pending: ActivityRow = { kind: "tell", sequence: 3, at, tellId: "tell/pending", state: "pending", text: "follow up", deliveries: [] };
  const waiting = snapshotText(observation("asleep", [...answered, pending]), context);
  assert.equal(waiting.split("\n")[0], `\u29d7 ${id}  pending tell`);
  assert.match(waiting, /pending input 3/u);
});

test("wait timeout names the live turn and keeps past settlement without replaying the answer", () => {
  const member: AkumaWaitItem = {
    akuma: id,
    state: "running",
    turn: "turn/3",
    last: { state: "done", turn: "turn/1", at, answer: "previous answer body" },
    turnTiming: { startedAt: AKUMA_ACTIVITY_AT, lastActivityAt: AKUMA_ACTIVITY_AT },
    quiet: true,
    events: [compactTimelineItem(startedTool(93, "bash", { kind: "run", command: "npm test" }))],
  };
  const text = renderVerb(
    "wait",
    { selectors: ["@solver"], duration: "5s" },
    { kind: "returned", value: { kind: "wait", members: [member] } },
    { ...context, now: Date.parse(AKUMA_ACTIVITY_AT) + 8_000 },
  );
  assert.match(text, /^\u29d7 @solver +turn\/3[^\n]*elapsed[^\n]*last activity[^\n]*aku\/worker\/1234abcd/mu);
  assert.match(text, /no new activity[\s\S]*\? 93\s+\$ npm test/u);
  assert.match(text, /last done turn\/1/u);
  assert.doesNotMatch(text, /previous answer body/u);
});

test("control receipts separate admission from failed wake and keep plural stop evidence", () => {
  const subject = { akumaId: id, tellId: "tell/specimen" };
  assert.equal(tellText({ ...subject, kind: "told" }, "@worker"), `\u2713 told ${id} (@worker)`);
  const path = `/work/${"long-execution-directory/".repeat(15)}body.log`;
  const failed = tellText(
    { ...subject, kind: "failed", undelivered: true, errors: [`wake refused; log ${path}`] },
    "@worker",
  );
  assert.match(failed, /! tell failed[\s\S]*input undelivered[\s\S]*wake refused/u);
  assert.ok(failed.includes(path));
  const other = parseAkumaId("aku/worker/5678abcd").id;
  const error = akumaKillError(new Error("observation canceled"), [
    { id, outcome: "killed" },
    { id: other, outcome: "stop-admitted" },
  ]);
  assert.equal(
    renderVerb("kill", { selector: "aku/worker/*" }, { kind: "threw", error }, context),
    ["\u00d7 kill failed", `\u2713 killed ${id}`, `! stop admitted ${other}`, "  reason observation canceled"].join(
      "\n",
    ),
  );
});
