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
  result?: ToolRow["result"], truncated?: boolean): Row => ({ kind: "tool", sequence, turnSequence: 1, at, name, toolId,
    call, phase: "completed", ...(result === undefined ? {} : { result }), ...(truncated ? { truncated } : {}) });
function collect(sessionId = "session") {
  const events: ProviderEvent[] = [];
  const mirror = createMirror(sessionId, (event) => { ProviderEventSchema.parse(event); events.push(event); });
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

test("tool details keep observed output, empty values, single patches and multi-file fallbacks", () => {
  const { events, mirror } = collect();
  const run = { kind: "run", command: "npm test" } as const;
  const patch = "@@ -1,2 +1,2 @@\n-const answer = 1;\n+const answer = 2;\n";
  const marked = "line\n…[truncated]";
  const changes = [
    { op: "update" as const, path: "src/a.ts", patch },
    { op: "add" as const, path: "src/b.ts", patch: "@@ -0,0 +1 @@\n+export {};\n" },
  ];
  mirror.publish(window([turn(1),
    completed(2, "bash", "a", run, { status: "ok", message: "legacy diagnostic", output: "3 passing\n", exitCode: 0 }),
    completed(3, "bash", "b", run, { status: "ok", message: "legacy diagnostic", exitCode: 0 }),
    completed(4, "read", "c", { kind: "read", path: "src/a.ts" }, { status: "ok", message: "stale diagnostic", output: "" }),
    completed(7, "edit", "f", { kind: "fileChange", changes: [{ op: "update", path: "src/a.ts", diffstat: { added: 1, removed: 1 }, patch }] },
      { status: "ok", output: "edited src/a.ts" }),
    completed(8, "edit", "g", { kind: "fileChange", changes: [{ op: "update", path: "src/b.ts", patch: "" }] },
      { status: "ok", output: "edited src/b.ts" }),
    completed(9, "apply_patch", "h", { kind: "fileChange", changes }, { status: "ok", output: "applied 2 files" }),
    completed(10, "edit", "i", { kind: "fileChange", changes: [{ op: "update", path: "src/c.ts" }] },
      { status: "error", message: "no patch reported", output: "partial" }),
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
    { type: "unknown", input: { kind: "fileChange", changes }, output: { status: "ok", output: "applied 2 files" } },
    { type: "unknown", input: { kind: "fileChange", changes: [{ op: "update", path: "src/c.ts" }] },
      output: { status: "error", message: "no patch reported", output: "partial" } },
    { type: "shell", command: "npm test", output: marked },
    { type: "edit", filePath: "src/a.ts", unifiedDiff: `${patch}…[truncated]` },
  ], "observed output, honest empties, single patches, and fallbacks stay distinct");
  assert.deepEqual(calls.slice(5, 7).map((call) => call.status), ["completed", "failed"]);
  assert.deepEqual(calls.slice(-2).map((call) => call.metadata?.truncated), [true, true]);
});
