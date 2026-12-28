import assert from "node:assert/strict";
import test from "node:test";
import { ProviderEventSchema, type ProviderEvent } from "@getpaseo/plugin/server/provider";
import { historySchema, type History, type Row } from "../plugins/paseo/plugin/server/keiyaku.js";
import { buildKeiyakuToolCard } from "../plugins/paseo/plugin/shared/timeline-tool.js";
import { createMirror } from "../plugins/paseo/plugin/server/mirror.js";

const at = "2026-10-15T00:00:00.000Z";
/**
 * One complete bounded window, exactly as the stream reports each frame. The
 * mirror's input is the producer's own row shape, so these fixtures hand the
 * mirror the identity fields the installed projection reports of its vintage.
 */
function window(rows: Row[]): History {
  return historySchema.parse({ rows, omitted: 0, hasEarlier: false, hasLater: false, historyLost: false,
    lowestRetained: rows[0]?.sequence ?? null, highest: Math.max(0, ...rows.map((row) => row.sequence)) });
}
const turn = (sequence: number): Row => ({ kind: "turn", sequence, bodySequence: sequence, at });
const failed = (sequence: number, turnSequence: number): Row => ({ kind: "outcome", sequence, turnSequence, at,
  outcome: { kind: "failed", diagnostic: "turn failed" } });
const read = { kind: "read", path: "same.ts", offset: 2, limit: 4 } as const;
const tool = (sequence: number, phase: "started" | "completed", toolId: string, turnSequence = 1,
  result?: Extract<Row, { kind: "tool" }>["result"]): Row =>
  ({ kind: "tool", sequence, turnSequence, at, name: "read", call: read, phase, toolId,
    ...(result === undefined ? {} : { result }) });

function collect(): Readonly<{ events: ProviderEvent[]; mirror: ReturnType<typeof createMirror> }> {
  const events: ProviderEvent[] = [];
  const mirror = createMirror("session", (event) => { ProviderEventSchema.parse(event); events.push(event); });
  return { events, mirror };
}
const items = (events: ProviderEvent[]) => events.flatMap((event) => event.type === "timeline.item" ? [event.item] : []);

test("surveillance changes are deduplicated notifications, isolated from Turns and skipped on seed", () => {
  const rows: Row[] = [
    { kind: "surveillance", sequence: 1, at, owner: "owner", off: false },
    { kind: "surveillance", sequence: 2, at, owner: "owner", off: true },
    { kind: "surveillance", sequence: 3, at, owner: "", off: false },
  ];
  const seeded = collect();
  seeded.mirror.seed(window(rows));
  seeded.mirror.publish(window(rows));
  assert.deepEqual(seeded.events, []);
  const { events, mirror } = collect();
  mirror.publish(window(rows));
  mirror.publish(window(rows));
  assert.deepEqual(events.map((event) => event.type === "timeline.item" ? [event.item, event.timestamp] : event), [
    [{ type: "notification", id: "keiyaku:surveillance/1", level: "info", message: "Surveilled: owner" }, at],
    [{ type: "notification", id: "keiyaku:surveillance/2", level: "info", message: "Unsurveilled: owner" }, at],
    [{ type: "notification", id: "keiyaku:surveillance/3", level: "info", message: "Surveilled" }, at],
  ]);
  assert.equal(mirror.currentTurnId(), undefined);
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
});

test("an admitted Tell keeps its unknown sequence until the producer witnesses the row", () => {
  const { events, mirror } = collect();
  mirror.admit({ tellId: "tell/pending", text: "new input" }, "client");
  assert.deepEqual(items(events), [
    { type: "user_message", id: "keiyaku:tell/tell/pending", text: "new input", clientMessageId: "client" },
  ], "the optimistic row carries the caller's own text and no invented timestamp");
  // A bounded window whose lowest sequence is above the (unknown) admission
  // must not prune it by pretending its sequence is zero.
  mirror.publish(window([turn(10), failed(11, 10)]));
  mirror.publish(window([turn(20)]));
  assert.equal(items(events).filter((item) => item.type === "user_message").length, 1);
  // The producer's own row is the witness that resolves identity: it dedupes
  // instead of repeating the optimistic message.
  mirror.publish(window([{ kind: "tell", sequence: 21, at, tellId: "tell/pending", text: "new input", state: "pending", deliveries: [] },
    turn(22)]));
  assert.deepEqual(items(events).filter((item) => item.type === "user_message").map((item) => item.id),
    ["keiyaku:tell/tell/pending"]);
  assert.equal(items(events).filter((item) => item.type === "user_message").length, 1);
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
  const completed = [turn(1), tool(2, "started", "a"), tool(3, "started", "b"),
    tool(4, "completed", "b", 1, { status: "error", message: "permission denied" })];
  mirror.publish(window(completed));
  const final = [...completed, tool(5, "completed", "a", 1, { status: "ok", message: "same content" })];
  mirror.publish(window(final));
  mirror.publish(window(final));
  mirror.publish(window([...final, failed(6, 1), turn(7), tool(8, "started", "a", 7)]));
  const calls = items(events).flatMap((item) => item.type === "tool_call" ? [item] : []);
  assert.deepEqual(calls.map((item) => [item.callId, item.status]), [
    ["tool/1/a", "running"], ["tool/1/b", "running"], ["tool/1/b", "failed"],
    ["tool/1/a", "completed"], ["tool/7/a", "running"],
  ]);
  assert.deepEqual(calls[2]?.error, { status: "error", message: "permission denied" });
  assert.deepEqual(calls[3]?.detail, { type: "read", filePath: "same.ts", offset: 2, limit: 4, content: "same content" });
});

test("mirror cards recover complete arguments without guessing from truncated previews", () => {
  const { events, mirror } = collect();
  const action = (sequence: number, verb: string, args: object, truncated = false): Row => ({
    kind: "tool", sequence, turnSequence: 1, at, name: "keiyaku_" + verb, toolId: String(sequence), phase: "completed",
    call: { kind: "other", input: { json: JSON.stringify(args), ...(truncated ? { truncated: true } : {}) } },
    result: { status: "ok", output: "receipt" },
  });
  const selector = "aku/worker/1234abcd";
  mirror.publish(window([turn(1), action(2, "surveil", { selector, off: true }),
    action(3, "deliver", { selector: "kei/example", dryRun: true }),
    action(4, "tell", { selector, prompt: "Check it", interrupt: true }),
    action(5, "surveil", { selector }, true)]));
  const [watch, preview, tell, partial] = items(events).flatMap(item =>
    item.type === "tool_call" ? [buildKeiyakuToolCard(item, "complete")] : []);
  assert.equal(watch?.title, "unsurveil");
  assert.equal(watch?.archetype, "observe");
  assert.equal(watch?.copyId, selector);
  assert.equal(preview?.title, "deliver --dry-run");
  assert.equal(preview?.target, "kei/example");
  assert.equal(tell?.prompt, "Check it");
  assert.equal(tell?.subtitle, "interrupt");
  assert.equal(partial?.target, null);
  assert.equal(partial?.subtitle, null);
  assert.ok(partial?.badges.some(b => b.label === "input truncated"));
});

test("generic invocation previews, truncation, exact results and thought output survive the decoder", () => {
  const { events, mirror } = collect();
  const invocation = { kind: "other", input: { json: '{"url":"https://example.com"}', truncated: true } } as const;
  mirror.publish(window([turn(1),
    { kind: "thought", sequence: 2, turnSequence: 1, at, text: "checking source", truncated: true },
    { kind: "tool", sequence: 3, turnSequence: 1, at, name: "fetch", toolId: "fetch", call: invocation,
      phase: "completed", result: { status: "ok", message: "bounded response" }, truncated: true },
    { kind: "note", sequence: 4, turnSequence: 1, at, text: "compacted context" },
  ]));
  const observed = items(events);
  assert.deepEqual(observed[0], { type: "reasoning", id: "keiyaku:thought/2", text: "checking source" });
  const call = observed[1];
  assert.ok(call?.type === "tool_call");
  assert.deepEqual(call.detail, { type: "unknown", input: invocation, output: { status: "ok", message: "bounded response" } });
  assert.equal(call.metadata?.truncated, true);
  assert.deepEqual(call.metadata?.call, invocation);
  assert.deepEqual(observed[2], { type: "notification", id: "keiyaku:note/4", level: "info", message: "compacted context" });
});

const run = { kind: "run", command: "npm test" } as const;
const patch = "@@ -1,2 +1,2 @@\n-const answer = 1;\n+const answer = 2;\n";
const callsOf = (events: ProviderEvent[]) =>
  items(events).flatMap((item) => item.type === "tool_call" ? [item] : []);

test("a result's own output is displayed and an honestly empty one is never replaced by its diagnostic", () => {
  const { events, mirror } = collect();
  mirror.publish(window([turn(1),
    { kind: "tool", sequence: 2, turnSequence: 1, at, name: "bash", toolId: "a", call: run,
      phase: "completed", result: { status: "ok", message: "legacy diagnostic", output: "3 passing\n", exitCode: 0 } },
    { kind: "tool", sequence: 3, turnSequence: 1, at, name: "bash", toolId: "b", call: run,
      phase: "completed", result: { status: "ok", message: "legacy diagnostic", exitCode: 0 } },
    { kind: "tool", sequence: 4, turnSequence: 1, at, name: "read", toolId: "c",
      call: { kind: "read", path: "src/a.ts" }, phase: "completed", result: { status: "ok", message: "stale diagnostic", output: "" } },
    { kind: "tool", sequence: 5, turnSequence: 1, at, name: "grep", toolId: "d",
      call: { kind: "search", query: "needle" }, phase: "completed", result: { status: "ok", output: "src/a.ts:1:needle" } },
    { kind: "tool", sequence: 6, turnSequence: 1, at, name: "bash", toolId: "e", call: run,
      phase: "completed", result: { status: "ok" } },
  ]));
  assert.deepEqual(callsOf(events).map((call) => call.detail), [
    { type: "shell", command: "npm test", output: "3 passing\n", exitCode: 0 },
    { type: "shell", command: "npm test", output: "legacy diagnostic", exitCode: 0 },
    { type: "read", filePath: "src/a.ts", content: "" },
    { type: "search", query: "needle", content: "src/a.ts:1:needle" },
    { type: "shell", command: "npm test" },
  ], "a record written before the output field still falls back to its diagnostic");
});

test("one observed file patch is a native edit detail", () => {
  const { events, mirror } = collect();
  mirror.publish(window([turn(1),
    { kind: "tool", sequence: 2, turnSequence: 1, at, name: "edit", toolId: "a",
      call: { kind: "fileChange", changes: [{ op: "update", path: "src/a.ts", diffstat: { added: 1, removed: 1 }, patch }] },
      phase: "completed", result: { status: "ok", output: "edited src/a.ts" } },
    // An empty patch is present, not absent, so it stays a diff rather than
    // collapsing into the diagnostic fallback the producer never wrote.
    { kind: "tool", sequence: 3, turnSequence: 1, at, name: "edit", toolId: "b",
      call: { kind: "fileChange", changes: [{ op: "update", path: "src/b.ts", patch: "" }] },
      phase: "completed", result: { status: "ok", output: "edited src/b.ts" } },
  ]));
  assert.deepEqual(callsOf(events).map((call) => call.detail), [
    { type: "edit", filePath: "src/a.ts", unifiedDiff: patch },
    { type: "edit", filePath: "src/b.ts", unifiedDiff: "" },
  ]);
  assert.deepEqual(callsOf(events).map((call) => call.status), ["completed", "completed"]);
});

test("multi-file changes and a missing patch keep every file in the fallback detail", () => {
  const { events, mirror } = collect();
  const changes = [
    { op: "update" as const, path: "src/a.ts", patch },
    { op: "add" as const, path: "src/b.ts", patch: "@@ -0,0 +1 @@\n+export {};\n" },
  ];
  mirror.publish(window([turn(1),
    { kind: "tool", sequence: 2, turnSequence: 1, at, name: "apply_patch", toolId: "a",
      call: { kind: "fileChange", changes }, phase: "completed", result: { status: "ok", output: "applied 2 files" } },
    { kind: "tool", sequence: 3, turnSequence: 1, at, name: "edit", toolId: "b",
      call: { kind: "fileChange", changes: [{ op: "update", path: "src/c.ts" }] },
      phase: "completed", result: { status: "error", message: "no patch reported", output: "partial" } },
  ]));
  assert.deepEqual(callsOf(events).map((call) => call.detail), [
    { type: "unknown", input: { kind: "fileChange", changes }, output: { status: "ok", output: "applied 2 files" } },
    { type: "unknown", input: { kind: "fileChange", changes: [{ op: "update", path: "src/c.ts" }] },
      output: { status: "error", message: "no patch reported", output: "partial" } },
  ], "no single file stands in for the whole operation");
  assert.deepEqual(callsOf(events).map((call) => call.status), ["completed", "failed"]);
});

test("a producer's own truncation marker stays in the displayed text, not only in metadata", () => {
  const { events, mirror } = collect();
  const marked = "line\n…[truncated]";
  mirror.publish(window([turn(1),
    { kind: "tool", sequence: 2, turnSequence: 1, at, name: "bash", toolId: "a", call: run,
      phase: "completed", result: { status: "ok", output: marked }, truncated: true },
    { kind: "tool", sequence: 3, turnSequence: 1, at, name: "edit", toolId: "b",
      call: { kind: "fileChange", changes: [{ op: "update", path: "src/a.ts", patch: `${patch}…[truncated]` }] },
      phase: "completed", result: { status: "ok", output: marked }, truncated: true },
  ]));
  assert.deepEqual(callsOf(events).map((call) => call.detail), [
    { type: "shell", command: "npm test", output: marked },
    { type: "edit", filePath: "src/a.ts", unifiedDiff: `${patch}…[truncated]` },
  ], "the marker travels with the text it truncates");
  assert.deepEqual(callsOf(events).map((call) => call.metadata?.truncated), [true, true]);
});

test("distinct mirror sessions scope turnIds separately and recover active Turns scrolled out of the bounded window", () => {
  const firstEvents: ProviderEvent[] = [];
  const secondEvents: ProviderEvent[] = [];
  const first = createMirror("sess-1", (event) => { ProviderEventSchema.parse(event); firstEvents.push(event); });
  const second = createMirror("sess-2", (event) => { ProviderEventSchema.parse(event); secondEvents.push(event); });

  const scrolled = window([tool(38471, "started", "a", 11085)]);
  first.publish(scrolled, false, 11085);
  first.publish(scrolled, true, 11085);
  first.cancel("Provider connection closed");

  second.publish(scrolled, false, 11085);
  second.publish(scrolled, true, 11085);
  second.publish(window([tool(38471, "completed", "a", 11085, { status: "ok", output: "ok" }),
    { kind: "outcome", sequence: 38472, turnSequence: 11085, at, outcome: { kind: "answered", answer: "done" } }]), false, 11085);

  const turnEvents = (list: ProviderEvent[]) => list.flatMap((event) =>
    event.type === "session.turn" ? [[event.turnId, event.state]] : []);
  assert.deepEqual(turnEvents(firstEvents), [
    ["sess-1:turn/11085", "started"],
    ["sess-1:turn/11085", "started"],
    ["sess-1:turn/11085", "canceled"],
  ]);
  assert.deepEqual(turnEvents(secondEvents), [
    ["sess-2:turn/11085", "started"],
    ["sess-2:turn/11085", "started"],
    ["sess-2:turn/11085", "completed"],
  ]);
  assert.equal(second.currentTurnId(), undefined, "the completed scrolled-out Turn stays closed on later frames");
});
