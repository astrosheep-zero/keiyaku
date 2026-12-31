import assert from "node:assert/strict";
import test from "node:test";
import { ProviderEventSchema, type ProviderEvent } from "@getpaseo/plugin/server/provider";
import { historySchema, type History, type Row } from "../plugins/paseo/plugin/server/keiyaku.js";
import { createMirror } from "../plugins/paseo/plugin/server/mirror.js";

const at = "2026-10-15T00:00:00.000Z";
type ToolRow = Extract<Row, { kind: "tool" }>;
const window = (rows: Row[]): History => historySchema.parse({ rows, omitted: 0, hasEarlier: false, hasLater: false,
  historyLost: false, lowestRetained: rows[0]?.sequence ?? null, highest: Math.max(0, ...rows.map((row) => row.sequence)) });
const turn = (sequence: number): Row => ({ kind: "turn", sequence, bodySequence: sequence, at });
const failed = (sequence: number, turnSequence: number): Row => ({ kind: "outcome", sequence, turnSequence, at,
  outcome: { kind: "failed", diagnostic: "turn failed" } });
const read = { kind: "read", path: "same.ts", offset: 2, limit: 4 } as const;
const tool = (sequence: number, phase: "started" | "completed", toolId: string, turnSequence = 1,
  result?: ToolRow["result"]): Row => ({ kind: "tool", sequence, turnSequence, at, name: "read", call: read, phase, toolId,
    ...(result === undefined ? {} : { result }) });
const completed = (sequence: number, name: string, toolId: string, call: ToolRow["call"],
  result?: ToolRow["result"], truncated?: boolean): ToolRow => ({ kind: "tool", sequence, turnSequence: 1, at, name, toolId,
    call, phase: "completed", ...(result === undefined ? {} : { result }), ...(truncated ? { truncated } : {}) });
function collect(sessionId = "session", cwd?: string) {
  const events: ProviderEvent[] = [];
  const mirror = createMirror(sessionId, (event) => { ProviderEventSchema.parse(event); events.push(event); }, cwd);
  return { events, mirror };
}
const items = (events: ProviderEvent[]) => events.flatMap((event) => event.type === "timeline.item" ? [event.item] : []);
const callsOf = (events: ProviderEvent[]) => items(events).flatMap((item) => item.type === "tool_call" ? [item] : []);

test("surveillance changes are deduplicated notifications, isolated from Turns and skipped on seed", () => {
  const rows: Row[] = [
    { kind: "surveillance", sequence: 1, at, owner: "owner", off: false },
    { kind: "surveillance", sequence: 2, at, owner: "owner", off: true },
    { kind: "surveillance", sequence: 3, at, owner: "", off: false },
  ];
  const seeded = collect(); seeded.mirror.seed(window(rows)); seeded.mirror.publish(window(rows));
  assert.deepEqual(seeded.events, []);
  const { events, mirror } = collect();
  mirror.publish(window(rows));
  mirror.publish(window(rows));
  const notices = (event: ProviderEvent) => event.type === "timeline.item" ? [event.item, event.timestamp] : event;
  assert.deepEqual(events.map(notices), [
    [{ type: "notification", id: "keiyaku:surveillance/1", level: "info", message: "Surveilled: owner" }, at],
    [{ type: "notification", id: "keiyaku:surveillance/2", level: "info", message: "Unsurveilled: owner" }, at],
    [{ type: "notification", id: "keiyaku:surveillance/3", level: "info", message: "Surveilled" }, at],
  ]);
  const malformed = [
    { kind: "surveillance", sequence: 4, at, owner: "secret", off: "false" },
    { kind: "surveillance", sequence: 5, at, owner: 42, off: false },
    { kind: "surveillance", sequence: 6, at, owner: "secret", off: false, extra: "secret" },
  ];
  const decoded = historySchema.parse({ ...window(rows), rows: [...rows, ...malformed], highest: 6 });
  assert.deepEqual(decoded.rows.slice(3), malformed.map(({ sequence }) =>
    ({ kind: "adapter-diagnostic", sequence, at, recordKind: "surveillance" })));
  mirror.publish(decoded);
  assert.equal(events.filter((event) => event.type === "session.turn").length, 0);
  assert.ok(!JSON.stringify(events).includes("secret"));
  assert.equal(items(events).filter((item) => item.type === "notification" && item.level === "warning").length, 3);
  mirror.publish(window([...decoded.rows, turn(7)]));
  assert.ok(events.some((event) => event.type === "session.turn" && event.state === "started"));
});

test("an admitted Tell keeps its unknown sequence until the producer witnesses the row", () => {
  const { events, mirror } = collect();
  mirror.admit({ tellId: "tell/pending", text: "new input" }, "client");
  assert.deepEqual(items(events), [
    { type: "user_message", id: "keiyaku:tell/tell/pending", text: "new input", clientMessageId: "client" },
  ], "the optimistic row carries the caller's own text and no invented timestamp");
  // A bounded window above the unknown admission must not prune it as sequence zero.
  mirror.publish(window([turn(10), failed(11, 10)]));
  mirror.publish(window([turn(20)]));
  assert.equal(items(events).filter((item) => item.type === "user_message").length, 1);
  const witness = { kind: "tell", sequence: 21, at, tellId: "tell/pending", text: "new input", state: "pending", deliveries: [] };
  mirror.publish(window([witness as Row, turn(22)]));
  assert.deepEqual(items(events).filter((item) => item.type === "user_message").map((item) => item.id),
    ["keiyaku:tell/tell/pending"]);
});

test("a bounded window seeds the latest open Turn and never reopens it after terminal evidence", () => {
  const { events, mirror } = collect();
  const activity = tool(12, "started", "live", 10);
  mirror.seed(window([activity]), 1);
  assert.equal(mirror.currentTurnId(), "session:turn/10");

  const finished = { ...window([activity]), lostTurns: [{ turnSequence: 10, reason: "hung" as const }] };
  mirror.publish(finished, false, 1);
  mirror.publish(window([activity]), false, 1);
  assert.equal(mirror.currentTurnId(), undefined);
  assert.deepEqual(events.flatMap((event) => event.type === "session.turn" ? [event.state] : []), ["started", "failed"]);
});

test("Tell correlation requires its own delivery and an open start in the held fresh window", () => {
  const { mirror } = collect();
  const delivered: Extract<Row, { kind: "tell" }> = { kind: "tell", sequence: 2, at, tellId: "exact",
    text: "work", state: "told", deliveries: [{ route: "launch", turnSequence: 3, deliveredAt: at }] };
  mirror.seed(window([turn(1), delivered, turn(3)]));
  assert.equal(mirror.refreshedTurnId("exact"), undefined, "cached history cannot substitute for a fresh read");
  const release = mirror.hold();
  mirror.publish(window([turn(1), { ...delivered, tellId: "other" }, turn(3)]));
  assert.equal(mirror.refreshedTurnId("exact"), undefined, "another Tell's delivery proves nothing");
  mirror.publish(window([turn(1), delivered, turn(3), turn(4)]));
  assert.equal(mirror.refreshedTurnId("exact"), "session:turn/3", "exact delivery wins over the latest open Turn");
  mirror.publish(window([delivered]));
  assert.equal(mirror.refreshedTurnId("exact"), undefined, "delivery without an observed start cannot claim execution");
  mirror.publish(window([turn(1), delivered, turn(3), failed(4, 3), turn(5)]));
  assert.equal(mirror.refreshedTurnId("exact"), undefined, "ended delivery never falls back to another open Turn");
  release();
});

test("actual producer ids keep identical overlapping tool calls distinct across completion order and Turn scope", () => {
  const { events, mirror } = collect();
  mirror.publish(window([turn(1), tool(2, "started", "a"), tool(3, "started", "b")]));
  const done = [turn(1), tool(2, "started", "a"), tool(3, "started", "b"),
    tool(4, "completed", "b", 1, { status: "error", message: "permission denied" })];
  mirror.publish(window(done));
  const final = [...done, tool(5, "completed", "a", 1, { status: "ok", message: "same content" })];
  mirror.publish(window(final));
  mirror.publish(window(final));
  mirror.publish(window([...final, failed(6, 1), turn(7), tool(8, "started", "a", 7)]));
  const calls = callsOf(events);
  assert.deepEqual(calls.map((item) => [item.callId, item.status]), [
    ["tool/1/a", "running"], ["tool/1/b", "running"], ["tool/1/b", "failed"],
    ["tool/1/a", "completed"], ["tool/7/a", "running"],
  ]);
  assert.deepEqual(calls[2]?.error, { status: "error", message: "permission denied" });
  assert.deepEqual(calls[3]?.detail, { type: "read", filePath: "same.ts", offset: 2, limit: 4, content: "same content" });
});

test("generic invocation previews, truncation, exact results and thought output survive the decoder", () => {
  const { events, mirror } = collect();
  const invocation = { kind: "other", input: { json: '{"url":"https://example.com"}', truncated: true } } as const;
  mirror.publish(window([turn(1),
    { kind: "thought", sequence: 2, turnSequence: 1, at, text: "checking source", truncated: true },
    { kind: "tool", sequence: 3, turnSequence: 1, at, name: "fetch", toolId: "fetch", call: invocation,
      phase: "completed", result: { status: "ok", message: "bounded response" }, truncated: true },
    { kind: "note", sequence: 4, turnSequence: 1, at, text: "compacted context" }]));
  const [thought, call, note] = items(events);
  assert.deepEqual(thought, { type: "reasoning", id: "keiyaku:thought/2", text: "checking source" });
  assert.ok(call?.type === "tool_call");
  assert.deepEqual(call.detail, { type: "unknown", input: invocation, output: { status: "ok", message: "bounded response" } });
  assert.equal(call.metadata?.truncated, true);
  assert.deepEqual(call.metadata?.call, invocation);
  assert.deepEqual(note, { type: "notification", id: "keiyaku:note/4", level: "info", message: "compacted context" });
});

test("tool details keep observed output, empty values, and single patches", () => {
  const { events, mirror } = collect();
  const run = { kind: "run", command: "npm test" } as const;
  const patch = "@@ -1,2 +1,2 @@\n-const answer = 1;\n+const answer = 2;\n";
  const marked = "line\n…[truncated]";
  mirror.publish(window([turn(1),
    completed(2, "bash", "a", run, { status: "ok", message: "legacy diagnostic", output: "3 passing\n", exitCode: 0 }),
    completed(3, "bash", "b", run, { status: "ok", message: "legacy diagnostic", exitCode: 0 }),
    completed(4, "read", "c", { kind: "read", path: "src/a.ts" }, { status: "ok", message: "stale diagnostic", output: "" }),
    completed(7, "edit", "f", { kind: "fileChange", changes: [{ op: "update", path: "src/a.ts", diffstat: { added: 1, removed: 1 }, patch }] },
      { status: "ok", output: "edited src/a.ts" }),
    completed(8, "edit", "g", { kind: "fileChange", changes: [{ op: "update", path: "src/b.ts", patch: "" }] },
      { status: "ok", output: "edited src/b.ts" }),
    completed(11, "bash", "j", run, { status: "ok", output: marked }, true),
    completed(12, "edit", "k", { kind: "fileChange", changes: [{ op: "update", path: "src/a.ts", patch: `${patch}…[truncated]` }] },
      { status: "ok", output: marked }, true)]));
  const calls = callsOf(events);
  assert.deepEqual(calls.map((call) => call.detail), [
    { type: "shell", command: "npm test", output: "3 passing\n", exitCode: 0 },
    { type: "shell", command: "npm test", output: "legacy diagnostic", exitCode: 0 },
    { type: "read", filePath: "src/a.ts", content: "" },
    { type: "edit", filePath: "src/a.ts", unifiedDiff: patch },
    { type: "edit", filePath: "src/b.ts", unifiedDiff: "" },
    { type: "shell", command: "npm test", output: marked },
    { type: "edit", filePath: "src/a.ts", unifiedDiff: `${patch}…[truncated]` },
  ]);
  assert.deepEqual(calls.slice(-2).map((call) => call.metadata?.truncated), [true, true]);
});

test("a whole image read adds an encoded preview immediately after its tool, without republishing", () => {
  const { mirror, events } = collect("session", "/worker/worktree");
  const ok = { status: "ok" } as const;
  const png = { kind: "read", path: "/tmp/capture.png" } as const;
  const rows = window([turn(1),
    { ...completed(2, "read", "png", png), phase: "started" },
    completed(3, "read", "png", png, ok),
    completed(4, "read", "webp", { kind: "read", path: "./ref/../\u732b [1](50%).WEBP" }, ok),
    completed(5, "imageView", "svg", { kind: "read", path: "file:///tmp/spaced%20(icon).svg" }, ok),
    completed(6, "read", "failed", png, { status: "error" }),
    completed(7, "read", "offset", { ...png, offset: 0 }, ok),
    completed(8, "read", "limit", { ...png, limit: 1 }, ok),
    completed(9, "read", "source", { kind: "read", path: "icon.svg" }, ok),
    completed(10, "read", "ts", { kind: "read", path: "src/a.ts" }, ok),
    completed(11, "read", "missing-result", png),
  ]);
  mirror.publish(rows);
  mirror.publish(rows);
  const timeline = events.filter((event) => event.type === "timeline.item");
  const previews = timeline.flatMap(({ item, timestamp }, index) => {
    if (item.type !== "assistant_message") return [];
    assert.equal(timeline[index - 1]?.item.id, item.id.replace("tool-image", "tool"));
    assert.equal(timestamp, at);
    return [[item.id, item.text]];
  });
  assert.deepEqual(previews, [
    ["keiyaku:tool-image/1/png", "\n\n![capture.png](file:///tmp/capture.png)\n\n"],
    ["keiyaku:tool-image/1/webp", "\n\n![\u732b \\[1\\](50%).WEBP](file:///worker/worktree/%E7%8C%AB%20%5B1%5D%2850%25%29.WEBP)\n\n"],
    ["keiyaku:tool-image/1/svg", "\n\n![spaced (icon).svg](file:///tmp/spaced%20%28icon%29.svg)\n\n"],
  ]);
  const seeded = collect();
  seeded.mirror.seed(rows);
  seeded.mirror.publish(rows);
  assert.deepEqual(items(seeded.events), []);
});

test("image paths keep their Windows drive or UNC share, including relative Windows reads", () => {
  const { events, mirror } = collect("session", "D:\\work\\nested");
  const cases = [
    ["..\\a (1).jpg", "file:///D:/work/a%20%281%29.jpg"],
    ["C:/b.gif", "file:///C:/b.gif"],
    ["\\\\host\\share\\c #1.jpeg", "file://host/share/c%20%231.jpeg"],
  ] as const;
  mirror.publish(window([turn(1), ...cases.map(([path], i) => completed(i + 2, "read", `${i}`, { kind: "read", path }, { status: "ok" }))]));
  assert.deepEqual(items(events).flatMap((item) => item.type === "assistant_message" ? [item.text.split("](")[1]] : []),
    cases.map(([, uri]) => `${uri})\n\n`));
});

test("native file details require observed content, or a patch for every completed edit in a group", () => {
  const { events, mirror } = collect();
  const add = { op: "add", path: "a.txt" } as const;
  const edit = { op: "update", path: "b.txt" } as const;
  const patch = "--- a/b.txt\n+++ b/b.txt\n@@ -1 +1 @@\n-old\n+new";
  const gitPatch = "diff --git a/c.txt b/c.txt\n--- a/c.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-gone";
  const partial = { kind: "fileChange" as const, changes: [edit, { ...add, content: "new" }] };
  const patchless = { kind: "fileChange" as const, changes: [edit] };
  const error = { status: "error", message: "no patch reported", output: "partial" } as const;
  const result = { status: "ok" } as const;
  const started = (sequence: number, name: string, change: typeof add | typeof edit): Row => ({
    kind: "tool", sequence, turnSequence: 1, at, name, toolId: name, phase: "started",
    call: { kind: "fileChange", changes: [change] },
  });
  mirror.publish(window([turn(1), started(2, "edit", edit), started(3, "write", add),
    completed(4, "write", "write", { kind: "fileChange", changes: [{ ...add, content: "" }] }, result),
    completed(5, "apply_patch", "multi", { kind: "fileChange", changes: [
      { ...add, patch: "@@ -0,0 +1 @@\n+new\r\n" }, { ...edit, patch: `${patch}\n` },
      { op: "delete", path: "c.txt", patch: `${gitPatch}\n` },
    ] }, result),
    completed(6, "edit", "edit", patchless, error),
    completed(7, "apply_patch", "partial", partial, result),
  ]));
  assert.deepEqual(callsOf(events).map(({ status, detail }) => [status, detail]), [
    ["running", { type: "edit", filePath: "b.txt" }],
    ["running", { type: "write", filePath: "a.txt" }],
    ["completed", { type: "write", filePath: "a.txt", content: "" }],
    ["completed", { type: "edit", filePath: "a.txt", unifiedDiff: [
      "diff --git a/a.txt b/a.txt\n--- /dev/null\n+++ b/a.txt\n@@ -0,0 +1 @@\n+new",
      `diff --git a/b.txt b/b.txt\n${patch}`, gitPatch,
    ].join("\n\n") }],
    ["failed", { type: "unknown", input: patchless, output: error }],
    ["completed", { type: "unknown", input: partial, output: result }],
  ]);
});

test("search detail names the observed scope and leaves unknown scope unnamed", () => {
  const { events, mirror } = collect();
  const scopes = ["content", "files", "web", undefined] as const;
  mirror.publish(window([turn(1), ...scopes.map((scope, i) => completed(i + 2, "search", `${i}`,
    { kind: "search", query: "needle", ...(scope === undefined ? {} : { scope }) }, { status: "ok", output: "hit" }))]));
  assert.deepEqual(callsOf(events).map(({ detail }) => detail), ["grep", "glob", "web_search", undefined]
    .map((toolName) => ({ type: "search", query: "needle", content: "hit", ...(toolName ? { toolName } : {}) })));
});

const narration = (text: string, truncated?: true): Row => ({
  kind: "said", sequence: 2, turnSequence: 1, at, text, ...(truncated ? { truncated } : {}),
});
const answered = (answer: string): Row => ({
  kind: "outcome", sequence: 4, turnSequence: 1, at, outcome: { kind: "answered", answer },
});
const speech = (events: ProviderEvent[]) => items(events).flatMap((item) => item.type === "assistant_message" ? [[item.id, item.text]] : []);

test("live, replayed, and seeded history suppress only matching trailing narration", () => {
  const initial = [turn(1), narration("answer")];
  const final = window([...initial, answered("answer")]);
  for (const opening of ["live", "replay", "seed"] as const) {
    const { events, mirror } = collect();
    if (opening === "live") mirror.publish(window(initial));
    if (opening === "seed") mirror.seed(window([...initial].reverse()));
    mirror.publish(final);
    mirror.publish(final);
    assert.deepEqual(speech(events), opening === "seed" ? [] : [["keiyaku:said/2", "answer"]], opening);
    assert.deepEqual(events.flatMap((event) => event.type === "session.turn" ? [event.state] : []), ["started", "completed"]);
  }

  for (const [answer, middle] of [["distinct", []], ["answer", [tool(3, "started", "intervening")]]] as const) {
    const { events, mirror } = collect();
    mirror.publish(window([...initial, ...middle, answered(answer)]));
    assert.deepEqual(speech(events), [["keiyaku:said/2", "answer"], ["keiyaku:turn/1", answer]]);
  }
});

test("a matching clipped narration continues under the same id without duplicating a seeded prefix", () => {
  const opening = window([turn(1), narration("answer", true)]);
  const settled = window([answered("answer is long")]);
  const live = collect();
  live.mirror.publish(opening);
  live.mirror.publish(settled);
  live.mirror.publish(settled);
  assert.deepEqual(speech(live.events), [["keiyaku:said/2", "answer"], ["keiyaku:said/2", "answer is long"]]);
  const reconnect = collect();
  reconnect.mirror.seed(opening);
  reconnect.mirror.publish(settled);
  assert.deepEqual(speech(reconnect.events), [["keiyaku:said/2", " is long"]]);
});

test("permission waits are warning notices and clearance is informational", () => {
  const { events, mirror } = collect();
  const permission: Row = { kind: "permission", at, turnSequence: 1, sequence: 2, requests: [
    { id: "ask/1", action: "write", tool: "edit", resources: ["a.ts", "b.ts"] },
    { id: "ask/2", action: "run tests", resources: [] },
  ] };
  const frame = window([turn(1), permission, { ...permission, sequence: 3, truncated: true },
    { ...permission, sequence: 4, requests: [] }]);
  mirror.publish(frame);
  mirror.publish(frame);
  assert.deepEqual(items(events), [
    { type: "notification", id: "keiyaku:permission/2", level: "warning", message: "Awaiting approval: write \u00b7 edit \u00b7 a.ts \u00b7 b.ts; run tests" },
    { type: "notification", id: "keiyaku:permission/3", level: "warning", message: "Awaiting approval: write \u00b7 edit \u00b7 a.ts \u00b7 b.ts; run tests (clipped)" },
    { type: "notification", id: "keiyaku:permission/4", level: "info", message: "Approval wait cleared" },
  ]);
});
