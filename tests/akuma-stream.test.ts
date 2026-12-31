import assert from "node:assert/strict";
import { renameSync, unlinkSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import {
  appendActivity, beginTurn, createTimelineReader, HeartAbsentError, HeldAkumaLeash,
  initializeHeart, readTurn, recordTellDeliveries,
} from "../src/akuma/heart/index.js";
import { insertActivityFact } from "../src/akuma/heart/rows.js";
import { createHeartReader, withHeartTransaction } from "../src/akuma/heart/storage.js";
import { insertTellFact } from "../src/akuma/heart/tells.js";
import { timelineDataVersion } from "../src/akuma/heart/timeline.js";
import { Akumas, type AkumaStreamSnapshot } from "../src/index.js";
import { runProcess } from "../src/runtime/proc/run.js";
import { World } from "../src/world.js";
import { bornBody, recordTell } from "./support/akuma-fixtures.js";
import { temporaryDirectory } from "./support/process.js";

const AT = "2026-10-15T00:00:00.000Z";
const BOUNDED = { timeout: 15_000 };

async function streamFixture(t: TestContext) {
  const world = await World.at(temporaryDirectory(t, "keiyaku-akuma-stream-"));
  const { allocated: { id, paths }, body, holder } = await bornBody(world, "c0000011", AT);
  const turn = await beginTurn(paths, { bodySequence: body.sequence, startedAt: AT });
  return { id, paths, holder, turn, handle: Akumas.of(world).akuma(id) };
}

type StreamFixture = Awaited<ReturnType<typeof streamFixture>>;

async function follow(t: TestContext, run: (
  fixture: StreamFixture,
  stream: AsyncIterator<AkumaStreamSnapshot>,
  abort: (reason: Error) => void,
) => Promise<void>) {
  const fixture = await streamFixture(t);
  const controller = new AbortController();
  const signal = AbortSignal.any([t.signal, controller.signal]);
  const stream = fixture.handle.stream({ signal })[Symbol.asyncIterator]();
  try {
    await run(fixture, stream, (reason) => controller.abort(reason));
  } finally {
    try {
      await stream.return?.();
    } finally {
      fixture.holder.release();
    }
  }
}

async function pull(stream: AsyncIterator<AkumaStreamSnapshot>, expected: string) {
  const step = await stream.next();
  assert.ok(!step.done, `stream closed before ${expected}`);
  return step.value;
}

async function writeFromAnotherProcess(paths: StreamFixture["paths"]) {
  const heart = JSON.stringify(new URL("../src/akuma/heart/index.js", import.meta.url).href);
  const result = await runProcess({
    argv: [
      process.execPath,
      ...(import.meta.url.endsWith(".ts") ? ["--import", import.meta.resolve("tsx")] : []),
      "--input-type=module", "-e", `
        import { recordTell } from ${heart};
        const result = await recordTell(${JSON.stringify(paths)}, {
          kind: "tell", id: "other-process", body: "written elsewhere", recordedAt: ${JSON.stringify(AT)},
        });
        if (result.kind !== "recorded") throw new Error("the other process could not record its Tell");
      `,
    ],
    cwd: process.cwd(),
    timeoutMs: 10_000,
  });
  assert.ok(result.kind === "terminal", JSON.stringify(result));
  assert.equal(result.code, 0, result.stderr);
}

test("stream follows another process and observes delivery without moving the Tell cursor", BOUNDED, async (t) => {
  await follow(t, async ({ paths, turn }, stream) => {
    const initial = await pull(stream, "the initial window");
    assert.deepEqual(initial.rows.map(({ kind }) => kind), ["turn"]);
    assert.equal(initial.highest, turn.sequence);
    assert.equal(initial.hasEarlier, false);

    const following = pull(stream, "the other process's Tell");
    await Promise.all([following, writeFromAnotherProcess(paths)]);
    const pending = await following;
    const tell = pending.rows.at(-1);
    assert.ok(tell?.kind === "tell");
    assert.equal(tell.tellId, "other-process");
    assert.equal(tell.state, "pending");
    assert.ok(pending.highest !== null && pending.highest > turn.sequence);

    await recordTellDeliveries(paths, [{
      tellId: tell.tellId, turnSequence: turn.sequence, fence: "delivery", route: "launch", deliveredAt: AT,
    }]);
    const delivered = await pull(stream, "delivery");
    const told = delivered.rows.at(-1);
    assert.ok(told?.kind === "tell");
    assert.equal(told.state, "told");
    assert.equal(told.sequence, tell.sequence);
    assert.equal(delivered.highest, pending.highest);
    assert.equal(delivered.rows.length, pending.rows.length);
  });
});

test("a bounded window keeps its extent and sees custody loss outside its rows", BOUNDED, async (t) => {
  await follow(t, async ({ paths, turn, holder, handle }, stream) => {
    await withHeartTransaction(paths, (db) => {
      for (let index = 0; index < 510; index++) {
        insertActivityFact(db, {
          turnSequence: turn.sequence, event: { type: "assistant", text: `row ${index}` }, at: AT,
        });
      }
    });
    const window = await pull(stream, "the bounded window");
    assert.equal(window.rows.length, 500);
    assert.equal(window.omitted, 11);
    assert.equal(window.hasEarlier, true);
    assert.equal(window.hasLater, false);
    assert.equal(window.historyLost, false);
    assert.equal(window.lowestRetained, turn.sequence);
    assert.equal(window.highest, turn.sequence + 510);

    holder.release();
    const lost = await pull(stream, "free custody, without a Heart commit");
    assert.deepEqual(lost.rows, window.rows);
    assert.deepEqual(lost.lostTurns, [{ turnSequence: turn.sequence, reason: "untidy" }]);
    const status = await handle.status();
    assert.equal(status.life, "untidy");
    assert.equal(status.turn, undefined);
    assert.equal((await readTurn(paths, turn.sequence))?.end, undefined);
    const successor = await HeldAkumaLeash.try(paths);
    assert.ok(successor);
    try {
      const body = await successor.recordBody(paths, { leashTakenAt: AT });
      const fresh = await beginTurn(paths, { bodySequence: body.sequence, startedAt: AT });
      const resumed = await pull(stream, "the successor Turn");
      assert.equal(resumed.highest, fresh.sequence);
      assert.deepEqual(resumed.lostTurns, lost.lostTurns);
    } finally {
      successor.release();
    }
  });
});

test("a suspended stream does not read until its caller pulls again", BOUNDED, async (t) => {
  await follow(t, async ({ paths }, stream) => {
    await pull(stream, "the initial window");
    const prepare = DatabaseSync.prototype.prepare;
    let reads = 0;
    const probe = t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
      if (sql === "PRAGMA data_version") reads++;
      return prepare.call(this, sql);
    });
    try {
      await recordTell(paths, { id: "while-suspended", body: "latest", recordedAt: AT });
      await delay(300);
      assert.equal(reads, 0);
      const snapshot = await pull(stream, "the commit made while suspended");
      const tell = snapshot.rows.at(-1);
      assert.ok(tell?.kind === "tell");
      assert.equal(tell.tellId, "while-suspended");
    } finally {
      probe.mock.restore();
    }
  });
});

test("abort and return finish an idle pull and release its Heart reader once", BOUNDED, async (t) => {
  for (const stop of ["abort", "return"] as const) {
    await t.test(stop, async (t) => {
      await follow(t, async (_fixture, stream, abort) => {
        await pull(stream, "the initial window");
        const close = DatabaseSync.prototype.close;
        let closes = 0;
        t.mock.method(DatabaseSync.prototype, "close", function (this: DatabaseSync) {
          if (this.location()?.endsWith("heart.db")) closes++;
          close.call(this);
        });
        const pending = stream.next();
        const reason = new Error("caller stopped waiting");
        const interrupted = stop === "abort" ? assert.rejects(pending, (error) => error === reason) : undefined;
        await delay(30);
        if (stop === "abort") abort(reason);
        const returned = await stream.return?.();
        assert.equal(returned?.done, true);
        if (interrupted !== undefined) await interrupted;
        else assert.equal((await pending).done, true);
        assert.equal((await stream.next()).done, true);
        assert.equal(closes, 1);
      });
    });
  }
});

test("a hard Heart read failure closes the stream with the original error", BOUNDED, async (t) => {
  await follow(t, async ({ paths }, stream) => {
    await pull(stream, "the initial window");
    unlinkSync(paths.heart);
    await assert.rejects(stream.next(), HeartAbsentError);
    assert.equal((await stream.next()).done, true);
  });
});

test("tool start and completion keep distinct rows and a shared native identity", BOUNDED, async (t) => {
  await follow(t, async ({ paths, turn }, stream) => {
    await pull(stream, "the initial window");
    const tool = { type: "tool", id: "command-1", name: "Bash", call: { kind: "run", command: "npm test" } } as const;
    const started = await appendActivity(paths, {
      turnSequence: turn.sequence, event: { ...tool, phase: "started" }, at: AT,
    });
    const active = (await pull(stream, "the started tool")).rows.at(-1);
    assert.ok(active?.kind === "tool");
    assert.equal(active.sequence, started);
    assert.equal(active.phase, "started");
    assert.equal(active.result, undefined);
    const completed = await appendActivity(paths, {
      turnSequence: turn.sequence, event: { ...tool, phase: "completed", result: { status: "ok" } }, at: AT,
    });
    const tools = (await pull(stream, "the completed tool")).rows.filter(({ kind }) => kind === "tool");
    assert.deepEqual(tools.map(({ sequence, phase, toolId }) => ({ sequence, phase, toolId })), [
      { sequence: started, phase: "started", toolId: tool.id },
      { sequence: completed, phase: "completed", toolId: tool.id },
    ]);
    assert.deepEqual(tools[1]?.result, { status: "ok" });
  });
});

test("a retained reader never skips a commit made inside an observed snapshot", async (t) => {
  const { paths, holder } = await streamFixture(t);
  const reader = createHeartReader(paths);
  try {
    const sampled = await reader.read((heart) => {
      const before = timelineDataVersion(heart);
      using writer = new DatabaseSync(paths.heart);
      writer.exec("BEGIN IMMEDIATE");
      insertTellFact(writer, { kind: "tell", id: "concurrent", body: "during the read", recordedAt: AT });
      writer.exec("COMMIT");
      assert.equal(timelineDataVersion(heart), before);
      return before;
    });
    assert.ok(await reader.read((heart) => timelineDataVersion(heart)) > sampled);
  } finally {
    reader.clear();
    holder.release();
  }
});

test("replacing Heart invalidates the retained reader's change gate", async (t) => {
  const { paths, holder } = await streamFixture(t);
  const reader = createTimelineReader(paths);
  try {
    assert.equal((await reader.read()).changed, true);
    assert.equal((await reader.read()).changed, false);
    const staged = { ...paths, heart: `${paths.heart}.replacement`, leash: `${paths.leash}.replacement` };
    await initializeHeart(staged);
    renameSync(staged.heart, paths.heart);
    assert.equal((await reader.read()).changed, true);
  } finally {
    reader.clear();
    holder.release();
  }
});
