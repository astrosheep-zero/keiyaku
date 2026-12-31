import { Akumas } from "../src/index.js";
import test from "node:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import * as root from "../src/index.js";
import { akumaStatusSchema } from "../src/akuma/akuma.js";
import { appendActivity, beginTurn, endTurn } from "../src/akuma/heart/index.js";
import { AkumaOwner } from "../src/akuma/akuma-owner.js";
import { bornBody } from "./support/akuma-fixtures.js";
import { temporaryDirectory } from "./support/process.js";
import { assertWireRoundTrip } from "./support/schema-parity.js";
import { isolateUserHome } from "./support/user-home.js";

isolateUserHome();

test("compact pages and running waits collapse tools by Turn before selecting the window", async (t) => {
  const directory = temporaryDirectory(t, "akuma-compact-pages-");
  const world = await root.World.at(directory);
  writeFileSync(join(world, ".keiyaku", "settings.json"), JSON.stringify({ plugins: {} }));
  const at = "2026-10-30T00:00:00.000Z";
  const { allocated: { paths, id }, body, holder } = await bornBody(directory, "feed0021", at);
  t.after(() => holder.release());
  const aku = Akumas.of(world).akuma(id);
  const first = await beginTurn(paths, { bodySequence: body.sequence, startedAt: at });
  const tool = { type: "tool", name: "bash", id: "same", call: { kind: "run", command: "set -e\nnpm test" } } as const;
  const start = await appendActivity(paths, { turnSequence: first.sequence, at, event: { ...tool, phase: "started" } });
  const thought = await appendActivity(paths, { turnSequence: first.sequence, at, event: { type: "thought", text: "**A**\n\n**B**" } });
  const finished = "2026-10-30T00:01:00.000Z";
  const finish = await appendActivity(paths, { turnSequence: first.sequence, at: finished,
    event: { ...tool, phase: "completed", result: { status: "ok", exitCode: 0, output: "passed" } } });
  const page = await aku.history({ since: first.sequence, limit: 1 });
  assert.deepEqual(page.events, [{ id: thought, at, kind: "thought", text: "A / B" }]);
  assert.equal(page.retentionLost, undefined);
  assert.equal(page.omitted, 1);
  assert.deepEqual((await aku.history({ before: finish })).events, page.events, "older pages cannot revive the start");
  assert.deepEqual((await aku.history({ since: thought })).events, [{ id: finish, at: finished, kind: "tool", text: "$ npm test" }]);
  const exact = await aku.history({ id: String(start) });
  assert.ok(exact.kind === "akuma-activity" && exact.row.kind === "tool");
  assert.deepEqual(exact.row.call, tool.call);
  const stream = aku.stream()[Symbol.asyncIterator]();
  try {
    const window = await stream.next();
    assert.ok(!window.done);
    assert.deepEqual(window.value.rows.map(row => row.kind), ["turn", "tool", "thought", "tool"]);
    assert.deepEqual(window.value.rows[1], exact.row);
    const completion = window.value.rows.at(-1);
    assert.ok(completion?.kind === "tool" && completion.phase === "completed");
    assert.equal(completion.result?.output, "passed");
  } finally { await stream.return?.(); }

  await endTurn(paths, { turnSequence: first.sequence, completedAt: finished, outcome: { kind: "canceled" } });
  const turn = await beginTurn(paths, { bodySequence: body.sequence, startedAt: finished });
  const append = (event: Parameters<typeof appendActivity>[1]["event"]) =>
    appendActivity(paths, { turnSequence: turn.sequence, at: finished, event });
  const said = await append({ type: "assistant", text: "checking" });
  const active = await append({ ...tool, phase: "started" });
  for (let i = 0; i < 5; i++) {
    const call = { ...tool, id: String(i), call: { kind: "run" as const, command: `check ${i}` } };
    await append({ ...call, phase: "started" });
    await append({ ...call, phase: "completed", result: i === 4 ? { status: "error", exitCode: 2, message: "failed" } : { status: "ok" } });
  }
  const status = await aku.status();
  assert.equal(status.activityId, active);
  assert.equal(status.activity, "run $ npm test");
  assertWireRoundTrip(akumaStatusSchema, status);
  assert.deepEqual(status.latestSaid, { id: said, at: finished, kind: "said", text: "checking" });
  assert.equal(status.omittedBeforeSaid, undefined);
  assert.equal(status.omitted, undefined, "paired starts are not omitted items");
  assert.deepEqual(status.recent?.map(row => row.kind), ["running", "tool", "tool", "tool", "tool", "failed"]);
  assert.deepEqual(status.recent?.map(row => row.text), ["$ npm test", "$ check 0", "$ check 1", "$ check 2", "$ check 3", "$ check 4 — exit 2\nfailed"]);
  assert.deepEqual((await aku.history({ limit: 6 })).events, status.recent);
  const invocation = root.Keiyaku.for({ cwd: world, environment: {}, home: join(directory, "home") });
  const [member] = (await invocation.wait({ selectors: [id], duration: "0ms" })).members;
  assert.ok(member?.state === "running");
  assert.deepEqual(member.events, status.recent);
});

test("standalone public status shares one direct current-work observation and keeps only the latest six logical events", async (context) => {
  const directory = temporaryDirectory(context, "akuma-standalone-compact-");
  const world = await root.World.at(directory);
  writeFileSync(join(world, ".keiyaku", "settings.json"), JSON.stringify({ plugins: {} }));
  const born = await bornBody(directory, "feed0020", "2026-10-30T00:00:00.000Z");
  const aku = Akumas.of(world).akuma(born.allocated.id);
  const owner = new AkumaOwner(born.allocated.id, world);
  try {
    const turn = await beginTurn(born.allocated.paths, { bodySequence: born.body.sequence, startedAt: "2026-10-30T00:00:01.000Z" });
    const activeId = await appendActivity(born.allocated.paths, {
      turnSequence: turn.sequence, at: "2026-10-30T00:00:02.000Z",
      event: { type: "tool", phase: "started", id: "native-long-tool", name: "bash", call: { kind: "run", command: `npm test ${"🙂".repeat(400)}` } },
    });
    for (let index = 0; index < 12; index += 1)
      await appendActivity(born.allocated.paths, { turnSequence: turn.sequence, at: "2026-10-30T00:00:03.000Z", event: { type: "note", text: `detail ${index} ${"🙂".repeat(400)}` } });
    const native = await owner.status();
    const active = await aku.status();
    assert.deepEqual(active, native, "the standalone face serves the owner's one native observation");
    assertWireRoundTrip(akumaStatusSchema, active);
    assert.deepEqual(active.recent, (await aku.history({ limit: 6 })).events);
    assert.equal(active.omitted, 7);
    assert.ok(active.activityId === activeId);
    assert.match(active.activity!, /^run \$ npm test 🙂+…$/u);
    assert.equal(Array.from(active.activity!).length, 120);
    const exact = await root.Akumas.of(world).history({ akuma: aku.id, id: String(activeId) });
    assert.ok(exact.kind === "akuma-activity" && exact.row.kind === "tool");
    assert.equal(exact.row.toolId, "native-long-tool");
    const running = await aku.wait({ timeoutMs: 0 });
    assert.equal(running.reason, "deadline");
    assert.equal(running.status.state, "running");
    assert.ok(running.status.state === "running");
    assert.equal(running.status.turn, `turn/${turn.sequence}`);

    const resource = `/outside/${"nested/".repeat(28)}target.txt`;
    const request = { id: "per_read", action: "external_directory", tool: "read", resources: [resource] };
    const approval = await appendActivity(born.allocated.paths, {
      turnSequence: turn.sequence, at: "2026-10-30T00:00:03.000Z", event: { type: "permission", requests: [request] },
    });
    const pending = await aku.status();
    assert.deepEqual(pending.awaiting?.requests, [request]);
    const preview = pending.recent?.at(-1);
    assert.ok(preview?.id === approval);
    assert.equal(preview.kind, "pending");
    assert.match(preview.text, /Awaiting approval:.*external_directory.*read.*…$/u);
    assert.ok(!preview.text.includes(resource));
    const exactApproval = await root.Akumas.of(world).history({ akuma: aku.id, id: String(approval) });
    assert.ok(exactApproval.kind === "akuma-activity" && exactApproval.row.kind === "permission");
    assert.deepEqual(exactApproval.row.requests, [request]);
    const answer = `answer ${"🙂".repeat(600)}`;
    await endTurn(born.allocated.paths, { turnSequence: turn.sequence, completedAt: "2026-10-30T00:00:04.000Z", outcome: { kind: "answered", answer, session: { sessionId: "compact-status" } } });
    const idle = await aku.status();
    assertWireRoundTrip(akumaStatusSchema, idle);
    assert.equal(idle.turn, undefined);
    const outcome = { state: "done", turn: `turn/${turn.sequence}`, at: "2026-10-30T00:00:04.000Z", answer };
    assert.deepEqual(idle.outcome, outcome);
    const waited = await aku.wait({ timeoutMs: 0 });
    const betweenTurns = waited.status;
    assert.ok(betweenTurns.state === "running");
    assert.equal(betweenTurns.akuma, born.allocated.id);
    assert.equal(betweenTurns.turn, undefined);
    assert.deepEqual(betweenTurns.last, outcome);
    const stream = aku.stream()[Symbol.asyncIterator]();
    try {
      const next = await stream.next();
      if (next.done !== false) throw new Error("stream ended before its first window");
      const window = next.value;
      assert.ok(window.rows.some(row => row.kind === "tool" && row.toolId === "native-long-tool"));
      assert.ok(window.rows.some(row => row.kind === "outcome" && row.outcome.kind === "answered" && row.outcome.answer === answer));
    } finally { await stream.return?.(); }
  } finally { born.holder.release(); }
});
