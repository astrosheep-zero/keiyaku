import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import fs, { existsSync, renameSync, unlinkSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { DatabaseSync } from "node:sqlite";
import timers from "node:timers";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import {
  activitySlice, appendActivity, beginTurn, createTimelineReader, HeartAbsentError, HeldAkumaLeash, insertActivityFact, insertTellFact,
  initializeHeart, readTurn, recordTellDeliveries,
} from "../src/akuma/heart/index.js";
import { createHeartReader, withHeartTransaction } from "../src/akuma/heart/storage.js";
import { timelineDataVersion } from "../src/akuma/heart/timeline.js";
import type { AgentEvent } from "../src/akuma/provider.js";
import { compactTimelineItem } from "../src/akuma/timeline-text.js";
import { Akumas, type AkumaStreamSnapshot } from "../src/index.js";
import { runProcess } from "../src/runtime/proc/run.js";
import { World } from "../src/world.js";
import { bornBody, bornLineageAkuma, recordTell } from "./support/akuma-fixtures.js";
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

test("stream reads only on pull, follows commits and lost custody, and keeps exact rows", BOUNDED, async (t) => {
  await follow(t, async ({ paths, turn, holder, handle }, stream) => {
    const initial = await pull(stream, "the initial window");
    assert.deepEqual(initial.rows.map(({ kind }) => kind), ["turn"]);
    assert.equal(initial.highest, turn.sequence);
    assert.equal(initial.hasEarlier, false);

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
      const suspended = snapshot.rows.at(-1);
      assert.ok(suspended?.kind === "tell");
      assert.equal(suspended.tellId, "while-suspended");
    } finally {
      probe.mock.restore();
    }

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

    const edit = {
      type: "tool", id: "edit-1", name: "edit", phase: "completed",
      call: { kind: "fileChange", changes: [{ op: "update", path: "src/edit.ts", patch: "@@ -1 +1 @@\n-old\n+new" }] },
      result: { status: "ok", output: "edited src/edit.ts" },
    } as const;
    const started = await appendActivity(paths, {
      turnSequence: turn.sequence, event: { ...edit, phase: "started", result: undefined }, at: AT,
    });
    const active = (await pull(stream, "the started tool")).rows.at(-1);
    assert.ok(active?.kind === "tool");
    assert.equal(active.sequence, started);
    assert.equal(active.phase, "started");
    assert.equal(active.result, undefined);

    const events = [edit, {
      type: "tool", phase: "completed", id: "read-1", name: "read",
      call: { kind: "read", path: "src/read.ts" }, result: { status: "ok" },
    }, {
      type: "tool", phase: "completed", id: "write-1", name: "write",
      call: { kind: "fileChange", changes: [{ op: "add", path: "src/write.ts", content: "written file body" }] },
      result: { status: "ok" },
    }] satisfies readonly AgentEvent[];
    const sequences = [started];
    for (const event of events) sequences.push(await appendActivity(paths, { turnSequence: turn.sequence, event, at: AT }));
    const latest = await pull(stream, "the completed tools");
    const tools = latest.rows.filter((row) => row.kind === "tool");
    assert.deepEqual(tools.map(({ sequence, phase, toolId }) => [sequence, phase, toolId]), [
      [started, "started", edit.id], ...events.map(({ id }, index) => [sequences[index + 1], "completed", id]),
    ]);
    assert.deepEqual(tools.slice(1).map(({ call, result }) => ({ call, result })), events.map(({ call, result }) => ({ call, result })));
    const retained = (await activitySlice(paths)).rows.filter((row) => row.kind === "activity");
    assert.deepEqual(retained.slice(1).map(({ event }) => event), events);
    assert.equal(compactTimelineItem(tools[3]!).text, "write src/write.ts");

    await withHeartTransaction(paths, (db) => {
      for (let index = 0; index < 510; index++) {
        insertActivityFact(db, { turnSequence: turn.sequence, event: { type: "assistant", text: `row ${index}` }, at: AT });
      }
    });
    const window = await pull(stream, "the bounded window");
    assert.equal(window.rows.length, 500);
    assert.equal(window.omitted, latest.rows.length + 10);
    assert.equal(window.hasEarlier, true);
    assert.equal(window.hasLater, false);
    assert.equal(window.historyLost, false);
    assert.equal(window.lowestRetained, turn.sequence);
    assert.equal(window.highest, sequences.at(-1)! + 510);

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

test("a settled stream backs off but observes a Heart write without advancing the fallback clock", BOUNDED, async (t) => {
  const world = await World.at(temporaryDirectory(t, "keiyaku-akuma-stream-idle-"));
  const { paths, id } = await bornLineageAkuma({ root: world, akumaName: "claude", draw: "c0000012", createdAt: AT });
  const handle = Akumas.of(world).akuma(id);
  assert.equal((await handle.status()).life, "asleep");
  const stream = handle.stream({ signal: t.signal })[Symbol.asyncIterator]();
  try {
    await pull(stream, "the initial settled window");
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const scheduled = new EventEmitter();
    const setTimeout = timers.setTimeout;
    const probe = t.mock.method(timers, "setTimeout", (...args: Parameters<typeof setTimeout>) => {
      const timer = setTimeout(...args);
      scheduled.emit("fallback", args[1]);
      return timer;
    });
    syncBuiltinESMExports();
    try {
      const fallback = () => once(scheduled, "fallback", { signal: t.signal });
      let next = fallback();
      const following = pull(stream, "the first Tell while asleep");
      void following.catch(() => undefined);
      let [milliseconds] = await next;
      for (let tick = 0; milliseconds <= 500 && tick < 8; tick++) {
        next = fallback();
        t.mock.timers.tick(milliseconds);
        [milliseconds] = await next;
      }
      assert.ok(milliseconds > 500, "an unchanged settled stream should reach an idle fallback");

      // A real WAL write must wake the pull with no time elapsed on its fallback clock.
      await recordTell(paths, { id: "idle-write", body: "wake the observer", recordedAt: AT });
      const latest = (await following).rows.at(-1);
      assert.ok(latest?.kind === "tell");
      assert.equal(latest.tellId, "idle-write");
    } finally {
      probe.mock.restore();
      t.mock.timers.reset();
      syncBuiltinESMExports();
    }
  } finally {
    await stream.return?.();
  }
});

test("retained readers fence commits inside snapshots and replaced Hearts", async (t) => {
  const { paths, holder } = await streamFixture(t);
  t.after(() => holder.release());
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
    assert.ok(await reader.read(heart => timelineDataVersion(heart)) > sampled);
  } finally {
    reader.clear();
  }
  const timeline = createTimelineReader(paths);
  try {
    assert.equal((await timeline.read()).changed, true);
    assert.equal((await timeline.read()).changed, false);
    const staged = { ...paths, heart: `${paths.heart}.replacement`, leash: `${paths.leash}.replacement` };
    await initializeHeart(staged);
    for (const suffix of ["", "-wal", "-shm"]) {
      const previous = paths.heart + suffix;
      if (existsSync(previous)) renameSync(previous, staged.heart + ".old" + suffix);
    }
    renameSync(staged.heart, paths.heart);
    assert.equal((await timeline.read()).changed, true);
  } finally {
    timeline.clear();
  }
});

test("abort and return synchronously close the watcher and release the Heart reader", BOUNDED, async (t) => {
  for (const stop of ["abort", "return"] as const) {
    await t.test(stop, async (t) => {
      const watch = t.mock.method(fs, "watch");
      syncBuiltinESMExports();
      try {
        await follow(t, async (_fixture, stream, abort) => {
          await pull(stream, "the initial window");
          assert.equal(watch.mock.callCount(), 1);
          const watched = watch.mock.calls[0]!;
          assert.deepEqual(watched.arguments[1], { persistent: false });
          assert.ok(watched.result);
          const closeWatch = t.mock.method(watched.result, "close");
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
          if (stop === "abort") {
            abort(reason);
            assert.equal(closeWatch.mock.callCount(), 1);
          }
          const returning = stream.return?.();
          assert.equal(closeWatch.mock.callCount(), 1);
          assert.equal((await returning)?.done, true);
          if (interrupted !== undefined) await interrupted;
          else assert.equal((await pending).done, true);
          assert.equal((await stream.next()).done, true);
          assert.equal(closes, 1);
        });
      } finally {
        watch.mock.restore();
        syncBuiltinESMExports();
      }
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
