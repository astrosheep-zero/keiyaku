import assert from "node:assert/strict";
import test from "node:test";
import { ProviderEventSchema, type ProviderEvent } from "@getpaseo/plugin/server/provider";
import { historySchema, type History, type Row } from "../plugins/paseo/plugin/server/keiyaku.js";
import { createMirror } from "../plugins/paseo/plugin/server/mirror.js";
import { decodeActivityRow } from "../src/akuma/heart/facts.js";
import { projectFact } from "../src/akuma/projection.js";
import { encodeAgentEvent, type AgentEvent } from "../src/akuma/provider.js";

const at = "2026-10-15T00:00:00.000Z";
type ToolRow = Extract<Row, { kind: "tool" }>;
const window = <T extends { sequence: number }>(rows: readonly T[]): History =>
  historySchema.parse({ rows, omitted: 0, hasEarlier: false, hasLater: false, historyLost: false,
    lowestRetained: rows[0]?.sequence ?? null, highest: Math.max(0, ...rows.map((row) => row.sequence)) });
const turn = (sequence: number): Row => ({ kind: "turn", sequence, bodySequence: sequence, at });
const failed = (sequence: number, turnSequence: number): Row => ({ kind: "outcome", sequence, turnSequence, at,
  outcome: { kind: "failed", diagnostic: "turn failed" } });
const read = { kind: "read", path: "same.ts", offset: 2, limit: 4 } as const;
const ok = { status: "ok" } as const;
const tool = (sequence: number, name: string, call: ToolRow["call"],
  evidence: Partial<Pick<ToolRow, "phase" | "toolId" | "result" | "truncated" | "turnSequence">> = {}): ToolRow =>
  ({ kind: "tool", sequence, turnSequence: 1, at, name, toolId: name, call, phase: "completed", ...evidence });
const readImage = (sequence: number, toolId: string, path: string, evidence: Parameters<typeof tool>[3] = { result: ok }) =>
  tool(sequence, "read", { kind: "read", path }, { toolId, ...evidence });
function collect(cwd?: string) {
  const events: ProviderEvent[] = [];
  const mirror = createMirror("session", (event) => events.push(ProviderEventSchema.parse(event)), cwd);
  return { events, mirror };
}
const items = (events: ProviderEvent[]) => events.flatMap((event) => event.type === "timeline.item" ? [event.item] : []);
const callsOf = (events: ProviderEvent[]) => items(events).filter((item) => item.type === "tool_call");
function retainedTool(sequence: number, event: unknown) {
  const row = projectFact(decodeActivityRow({ sequence, turn_sequence: 1, at, event_json: JSON.stringify(event) }));
  assert.ok(row.kind === "tool");
  return row;
}
const turnStates = (events: ProviderEvent[]) => events.flatMap((event) => event.type === "session.turn" ? [event.state] : []);
const notice = (id: string, message: string, level: "info" | "warning" = "info") => ({ type: "notification", id: `keiyaku:${id}`, level, message });

test("surveillance changes are deduplicated notifications, isolated from Turns and skipped on seed", () => {
  const rows: Row[] = [
    { kind: "surveillance", sequence: 1, at, owner: "owner", off: false },
    { kind: "surveillance", sequence: 2, at, owner: "owner", off: true },
    { kind: "surveillance", sequence: 3, at, owner: "", off: false },
  ];
  const frame = window(rows);
  const seeded = collect();
  seeded.mirror.seed(frame);
  seeded.mirror.publish(frame);
  assert.deepEqual(seeded.events, []);
  const { events, mirror } = collect();
  mirror.publish(frame);
  mirror.publish(frame);
  assert.deepEqual(events.map((event) => event.type === "timeline.item" ? [event.item, event.timestamp] : event), [
    [notice("surveillance/1", "Surveilled: owner"), at],
    [notice("surveillance/2", "Unsurveilled: owner"), at],
    [notice("surveillance/3", "Surveilled"), at],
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
  const input = { tellId: "tell/pending", text: "new input" };
  mirror.admit(input, "client");
  const expected = [{ type: "user_message", id: "keiyaku:tell/tell/pending", text: input.text, clientMessageId: "client" }];
  assert.deepEqual(items(events), expected, "optimistic input has no invented timestamp");
  // Scrolling past an unknown sequence cannot drop the optimistic input.
  mirror.publish(window([turn(10), failed(11, 10)]));
  mirror.publish(window([turn(20)]));
  mirror.publish(window([{ kind: "tell", sequence: 21, at, ...input, state: "pending", deliveries: [] }, turn(22)]));
  assert.deepEqual(items(events).filter((item) => item.type === "user_message"), expected);
});

test("a bounded window seeds the latest open Turn and never reopens it after terminal evidence", () => {
  const { events, mirror } = collect();
  const activity = window([tool(12, "read", read, { turnSequence: 10, phase: "started" })]);
  mirror.seed(activity, 1);
  assert.equal(mirror.currentTurnId(), "session:turn/10");
  mirror.publish({ ...activity, lostTurns: [{ turnSequence: 10, reason: "hung" }] }, false, 1);
  mirror.publish(activity, false, 1);
  assert.equal(mirror.currentTurnId(), undefined);
  assert.deepEqual(turnStates(events), ["started", "failed"]);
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
  const running = (sequence: number, toolId: string, turnSequence = 1) => tool(sequence, "read", read, { toolId, turnSequence, phase: "started" });
  const rows = [turn(1), running(2, "a"), running(3, "b")];
  mirror.publish(window(rows));
  rows.push(tool(4, "read", read, { toolId: "b", result: { status: "error", message: "permission denied" } }));
  mirror.publish(window(rows));
  rows.push(tool(5, "read", read, { toolId: "a", result: { ...ok, message: "same content" } }));
  mirror.publish(window(rows));
  mirror.publish(window(rows));
  mirror.publish(window([...rows, failed(6, 1), turn(7), running(8, "a", 7)]));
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
  const input = { url: "https://example.com" };
  const result = { ...ok, output: "bounded response" };
  const legacy = { type: "tool", id: "lookup", name: "lookup", phase: "completed", result,
    call: { kind: "other", display: "lookup", input: { json: JSON.stringify(input), truncated: true } } };
  const row = retainedTool(3, legacy);
  const invocation = { kind: "other", input };
  assert.deepEqual(row.call, invocation);
  assert.equal(row.truncated, true);
  const prefix = '{"url":"https://exam';
  assert.deepEqual(retainedTool(3, { ...legacy, call: { ...legacy.call, input: { json: prefix, truncated: true } } }).call,
    { kind: "other", input: prefix });
  mirror.publish(window([turn(1),
    { kind: "thought", sequence: 2, turnSequence: 1, at, text: "checking source", truncated: true },
    row, { kind: "note", sequence: 4, turnSequence: 1, at, text: "compacted context" }]));
  const [thought, call, note] = items(events);
  assert.deepEqual(thought, { type: "reasoning", id: "keiyaku:thought/2", text: "checking source" });
  assert.ok(call?.type === "tool_call");
  assert.deepEqual(call.detail, { type: "unknown", input, output: "bounded response" });
  assert.equal(call.metadata?.truncated, true);
  assert.deepEqual(call.metadata?.call, invocation);
  assert.deepEqual(call.metadata?.result, result);
  assert.deepEqual(note, notice("note/4", "compacted context"));
});

test("Heart and the mirror preserve witnessed MCP identity alongside an unchanged older tool", () => {
  const { events, mirror } = collect();
  const name = "docs/lookup";
  const mcp = { server: "docs", tool: "lookup" };
  const call = { kind: "other" } as const;
  const event = { type: "tool", phase: "completed", id: "older", name, call, result: ok } satisfies AgentEvent;
  const legacy = { ...event, call: { ...call, display: name } };
  const started = encodeAgentEvent({ type: "tool", phase: "started", id: "mcp", name, call, mcp });
  const completed = encodeAgentEvent({ ...event, id: "mcp", mcp });
  const rows = [retainedTool(2, legacy), retainedTool(3, started), retainedTool(4, completed)];
  assert.deepEqual(rows[0]?.call, call);
  assert.deepEqual(rows.map((row) => row.mcp), [undefined, mcp, mcp]);
  mirror.publish(window([turn(1), ...rows]));
  const calls = callsOf(events);
  assert.deepEqual(calls.map((item) => [item.callId, item.status, item.mcp]), [
    ["tool/1/older", "completed", undefined], ["tool/1/mcp", "running", mcp], ["tool/1/mcp", "completed", mcp],
  ]);
  assert.ok(!Object.hasOwn(calls[0]!, "mcp"));
});

test("tool details keep observed output, empty values, and single patches", () => {
  const { events, mirror } = collect();
  const run = { kind: "run", command: "npm test" } as const;
  const patch = "@@ -1,2 +1,2 @@\n-const answer = 1;\n+const answer = 2;\n";
  const clipped = "\u2026[truncated]";
  const marked = `line\n${clipped}`;
  const edit = (sequence: number, path: string, patch: string, truncated?: true) =>
    tool(sequence, "edit", { kind: "fileChange", changes: [{ op: "update", path, patch }] },
      { result: ok, ...(truncated ? { truncated } : {}) });
  mirror.publish(window([turn(1),
    tool(2, "bash", run, { result: { ...ok, message: "legacy diagnostic", output: "3 passing\n", exitCode: 0 } }),
    tool(3, "bash", run, { toolId: "legacy", result: { ...ok, message: "legacy diagnostic", exitCode: 0 } }),
    tool(4, "read", { kind: "read", path: "src/a.ts" }, { result: { ...ok, message: "stale diagnostic", output: "" } }),
    edit(8, "src/b.ts", ""),
    tool(11, "bash", run, { toolId: "clipped", result: { ...ok, output: marked }, truncated: true }),
    edit(12, "src/a.ts", patch + clipped, true),
    tool(13, "WebFetch", { kind: "fetch", url: "https://example.com", prompt: "Extract links" }, { result: { ...ok, output: "" } })]));
  const calls = callsOf(events);
  assert.deepEqual(calls.map((call) => call.detail), [
    { type: "shell", command: "npm test", output: "3 passing\n", exitCode: 0 },
    { type: "shell", command: "npm test", output: "legacy diagnostic", exitCode: 0 },
    { type: "read", filePath: "src/a.ts", content: "" },
    { type: "edit", filePath: "src/b.ts", unifiedDiff: "" },
    { type: "shell", command: "npm test", output: marked },
    { type: "edit", filePath: "src/a.ts", unifiedDiff: patch + clipped },
    { type: "fetch", url: "https://example.com", prompt: "Extract links", result: "" },
  ]);
  assert.deepEqual(calls.slice(-3, -1).map((call) => call.metadata?.truncated), [true, true]);
});

test("a whole image read adds an encoded preview immediately after its tool, without republishing", () => {
  const { mirror, events } = collect("/worker/worktree");
  const png = { kind: "read", path: "/tmp/capture.png" } as const;
  const rows = window([turn(1),
    readImage(2, "png", png.path, { phase: "started" }),
    readImage(3, "png", png.path),
    readImage(4, "webp", "./ref/../\u732b [1](50%).WEBP"),
    tool(5, "imageView", { kind: "read", path: "file:///tmp/spaced%20(icon).svg" }, { toolId: "svg", result: ok }),
    readImage(6, "failed", png.path, { result: { status: "error" } }),
    tool(7, "read", { ...png, offset: 0 }, { toolId: "offset", result: ok }),
    tool(8, "read", { ...png, limit: 1 }, { toolId: "limit", result: ok }),
    readImage(9, "source", "icon.svg"),
    readImage(10, "ts", "src/a.ts"),
    readImage(11, "missing-result", png.path, {}),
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
  const { events, mirror } = collect("D:\\work\\nested");
  const cases = [
    ["..\\a (1).jpg", "file:///D:/work/a%20%281%29.jpg"],
    ["C:/b.gif", "file:///C:/b.gif"],
    ["\\\\host\\share\\c #1.jpeg", "file://host/share/c%20%231.jpeg"],
  ] as const;
  mirror.publish(window([turn(1), ...cases.map(([path], i) => readImage(i + 2, String(i), path))]));
  assert.deepEqual(items(events).flatMap((item) => item.type === "assistant_message" ? [item.text.split("](")[1]] : []),
    cases.map(([, uri]) => `${uri})\n\n`));
});

test("single-file changes keep their native cards while multi-file diffs require all patches", () => {
  const { events, mirror } = collect();
  const add = { op: "add", path: "a.txt" } as const;
  const edit = { op: "update", path: "b.txt" } as const;
  const patch = "--- a/b.txt\n+++ b/b.txt\n@@ -1 +1 @@\n-old\n+new";
  const gitPatch = "diff --git a/c.txt b/c.txt\n--- a/c.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-gone";
  const change = (...changes: Extract<ToolRow["call"], { kind: "fileChange" }>["changes"]) => ({ kind: "fileChange" as const, changes });
  const partial = change(edit, { ...add, content: "new" });
  const patchless = change(edit);
  const error = { status: "error", message: "no patch reported", output: "partial" } as const;
  mirror.publish(window([turn(1),
    tool(2, "edit", patchless, { phase: "started" }),
    tool(3, "write", change(add), { phase: "started" }),
    tool(4, "write", change({ ...add, content: "" }), { result: ok }),
    tool(5, "apply_patch", change({ ...add, patch: "@@ -0,0 +1 @@\n+new\r\n" }, { ...edit, patch: patch + "\n" },
      { op: "delete", path: "c.txt", patch: gitPatch + "\n" }), { result: ok }),
    tool(6, "edit", patchless, { result: error }),
    tool(7, "apply_patch", partial, { toolId: "partial", result: { ...ok, output: "partial" } }),
    tool(8, "edit", change({ ...edit, oldText: "old", newText: "" }), { result: ok }),
    tool(9, "write", change(add), { result: ok }),
  ]));
  assert.deepEqual(callsOf(events).map(({ status, detail }) => [status, detail]), [
    ["running", { type: "edit", filePath: "b.txt" }],
    ["running", { type: "write", filePath: "a.txt" }],
    ["completed", { type: "write", filePath: "a.txt", content: "" }],
    ["completed", { type: "edit", filePath: "a.txt", unifiedDiff: [
      "diff --git a/a.txt b/a.txt\n--- /dev/null\n+++ b/a.txt\n@@ -0,0 +1 @@\n+new",
      `diff --git a/b.txt b/b.txt\n${patch}`, gitPatch,
    ].join("\n\n") }],
    ["failed", { type: "edit", filePath: "b.txt" }],
    ["completed", { type: "unknown", input: partial, output: "partial" }],
    ["completed", { type: "edit", filePath: "b.txt", oldString: "old", newString: "" }],
    ["completed", { type: "write", filePath: "a.txt" }],
  ]);
});

test("search detail names the observed scope and leaves unknown scope unnamed", () => {
  const { events, mirror } = collect();
  const scopes = ["content", "files", "web", undefined] as const;
  mirror.publish(window([turn(1), ...scopes.map((scope, i) => tool(i + 2, "search",
    { kind: "search", query: "needle", ...(scope === undefined ? {} : { scope }) },
    { toolId: String(i), result: { ...ok, output: "hit" } }))]));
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

test("only trailing final narration deduplicates; clipped speech continues under its existing ID", () => {
  const say = (text: string) => ["keiyaku:said/2", text];
  for (const mode of ["live", "replay", "seed"] as const) {
    const { events, mirror } = collect();
    const open = [turn(1), narration("answer")];
    const final = window([...open, answered("answer")]);
    if (mode === "live") mirror.publish(window(open));
    if (mode === "seed") mirror.seed(window([...open].reverse()));
    mirror.publish(final);
    mirror.publish(final);
    assert.deepEqual(speech(events), mode === "seed" ? [] : [say("answer")], mode);
    assert.deepEqual(turnStates(events), ["started", "completed"]);
  }
  const interrupted = tool(3, "read", read, { phase: "started" });
  for (const [answer, intervening] of [["distinct", []], ["answer", [interrupted]]] as const) {
    const { events, mirror } = collect();
    mirror.publish(window([turn(1), narration("answer"), ...intervening, answered(answer)]));
    assert.deepEqual(speech(events), [say("answer"), ["keiyaku:turn/1", answer]]);
  }
  for (const seeded of [false, true]) {
    const { events, mirror } = collect();
    const open = window([turn(1), narration("answer", true)]);
    if (seeded) mirror.seed(open); else mirror.publish(open);
    const settled = window([answered("answer is long")]);
    mirror.publish(settled);
    mirror.publish(settled);
    assert.deepEqual(speech(events), seeded ? [say(" is long")] : [say("answer"), say("answer is long")]);
  }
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
  const message = "Awaiting approval: write \u00b7 edit \u00b7 a.ts \u00b7 b.ts; run tests";
  assert.deepEqual(items(events), [
    notice("permission/2", message, "warning"),
    notice("permission/3", `${message} (clipped)`, "warning"),
    notice("permission/4", "Approval wait cleared"),
  ]);
});
