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
    { selector: "aku/*/*" },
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

test("running status pins report and narration, counts the gaps and keeps the rail readable", () => {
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
  ];
  const view = observation("running", rows, 1);
  const renderContext = { ...context, now: Date.parse(at) + 2_000 };
  const text = snapshotText(view, renderContext);
  assert.match(text, /\u22ee 1 omitted[\s\S]*report\/5[\s\S]*First stage done[\s\S]*\u22ee 2 omitted[\s\S]*#8  Checking results[\s\S]*\u22ee 2 omitted/u);
  assert.match(text, /! #17\s+\$ npm test \u2014 exit 1\n.*\u2502\s+failed\n.*\u2502\s+cause/u);
  assert.ok(text.includes(`\u2502 ${url}\n`), "indivisible coordinates stay copyable");
  assert.doesNotMatch(text, /done turn\/1|#6\s|#9\s/u);
  assert.equal(snapshotText(view, { ...renderContext, columns: 24 }), text);
  const wire = modelOutputSchemas.status.parse(projectModelOutput("status", view));
  assert.ok(wire.kind === "akuma");
  assert.deepEqual([wire.omittedBeforeReport, wire.omittedBeforeSaid, wire.omitted], [1, 2, 2]);
  assert.equal(wire.latestSaid, "#8: \u258e Checking results");
  assert.equal(wire.recent?.length, 6);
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
  assert.ok(text.includes(`! approval #3\n  Awaiting approval: read \u00b7 ${resource}`));
  assert.doesNotMatch(text, /omitted/u);
});

test("settlement stays distinct from non-running life and pending input", () => {
  const answered = [turnStarted(), answeredOutcome(2, "done")];
  const lives = [["asleep", "\u2713", "completed"], ["killed", "\u00d7", "killed"], ["stranded", "!", "stranded"], ["hung", "?", "hung"]] as const;
  for (const [life, mark, verb] of lives) {
    const view = { ...observation(life, answered), lastActivityAt: AKUMA_ACTIVITY_AT };
    const text = snapshotText(view, { ...context, now: Date.parse(AKUMA_ACTIVITY_AT) });
    assert.deepEqual(text.split("\n").slice(0, 3), [`${mark} ${id}  ${verb} turn/1 \u00b7 active now`, "  /work/repo", ""]);
    assert.ok(text.endsWith("  \u2713 turn/1  done"));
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
    events: [compactTimelineItem(startedTool(93, "bash", { kind: "run", command: "npm test" }))],
  };
  const text = renderVerb(
    "wait",
    { selectors: ["@solver"], duration: "5s" },
    { kind: "returned", value: { kind: "wait", members: [member] } },
    { ...context, now: Date.parse(AKUMA_ACTIVITY_AT) + 8_000 },
  );
  assert.match(text, /^\u29d7 @solver +turn\/3[^\n]*elapsed[^\n]*last activity[^\n]*aku\/worker\/1234abcd/mu);
  assert.match(text, /\? #93\s+\$ npm test/u);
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
