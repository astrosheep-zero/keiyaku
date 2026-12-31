import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import {
  activitySlice, appendActivity, beginTurn, bindTellsToTurn, cancelBodyTurns, endTurn, HeldAkumaLeash,
  readHeart, readSurveillants, readTurn, recordSurveillance, recordTell, requestStop,
} from "../src/akuma/heart/index.js";
import { withHeartTransaction, withReadOnlyHeart } from "../src/akuma/heart/storage.js";
import { projectFact } from "../src/akuma/projection.js";
import type { AgentEvent } from "../src/akuma/provider.js";
import { compactTimelineItem } from "../src/akuma/timeline-text.js";
import { bornBody, heartFixture } from "./support/akuma-fixtures.js";
import { temporaryDirectory } from "./support/process.js";

const AT = "2026-08-08T00:00:00.000Z";
const ANSWER = { kind: "answered", answer: "won", session: { sessionId: "native" } } as const;

async function runningFixture(t: TestContext) {
  const root = temporaryDirectory(t, "keiyaku-heart-admission-");
  const { allocated: { paths, id }, body, holder } = await bornBody(root, "ca1ce101", AT);
  return {
    paths, id, holder,
    start: (initiator?: string) => beginTurn(paths, {
      bodySequence: body.sequence, startedAt: AT, ...(initiator === undefined ? {} : { initiator }),
    }),
    cancel: () => cancelBodyTurns(paths, { bodySequence: body.sequence, at: AT }),
  };
}

test("controlled put-down and all exact-Body cancellations commit together or not at all", async (t) => {
  const { paths, holder, start, cancel } = await runningFixture(t);
  try {
    const unbound = await start("opening");
    const bound = await start();
    const answered = await start();
    await recordTell(paths, { kind: "tell", id: "pending", body: "retain", recordedAt: AT });
    await bindTellsToTurn(paths, { turnSequence: bound.sequence, tellIds: ["pending"], boundAt: AT });
    await endTurn(paths, { turnSequence: answered.sequence, outcome: ANSWER, completedAt: AT });
    const before = await activitySlice(paths);
    await withHeartTransaction(paths, (db) => db.exec(`
      CREATE TRIGGER refuse_second_cancel BEFORE UPDATE OF outcome ON turns
      WHEN NEW.sequence = ${bound.sequence} AND NEW.outcome = 'canceled'
      BEGIN SELECT RAISE(ABORT, 'cancellation write failed'); END
    `));
    await assert.rejects(cancel(), /cancellation write failed/u);
    assert.equal((await readHeart(paths)).latestBody?.end, undefined);
    assert.deepEqual(await activitySlice(paths), before);
    await withHeartTransaction(paths, (db) => db.exec("DROP TRIGGER refuse_second_cancel"));

    const canceled = await cancel();
    const ends = await Promise.all([unbound, bound].map(async ({ sequence }) => (await readTurn(paths, sequence))?.end));
    assert.deepEqual(canceled.map(({ turnSequence }) => turnSequence), [unbound.sequence, bound.sequence]);
    assert.deepEqual(ends.map((end) => end?.outcome), [{ kind: "canceled" }, { kind: "canceled" }]);
    assert.deepEqual((await readTurn(paths, answered.sequence))?.end?.outcome, ANSWER);
    const { latestBody, pending } = await readHeart(paths);
    assert.equal(latestBody?.end, "put-down");
    assert.deepEqual(pending.map(({ id }) => id), ["pending"]);
    assert.deepEqual(await cancel(), [], "retry invents no second terminal");

    holder.release();
    const successor = await HeldAkumaLeash.try(paths);
    assert.ok(successor);
    try {
      const next = await successor.recordBody(paths, { leashTakenAt: AT });
      const turn = await beginTurn(paths, { bodySequence: next.sequence, startedAt: AT });
      await assert.rejects(cancel(), /cannot settle/u);
      assert.equal((await readTurn(paths, turn.sequence))?.end, undefined);
    } finally {
      successor.release();
    }
  } finally {
    holder.release();
  }
});

test("controlled cancellation omits its attributed Owner without changing standing", async (t) => {
  for (const control of ["interrupt", "kill"] as const) {
    await t.test(control, async (t) => {
      const { paths, id, holder, start, cancel } = await runningFixture(t);
      try {
        await start("opening-owner");
        await recordSurveillance(paths, id, "alice", false);
        await recordSurveillance(paths, id, "bob", false);
        if (control === "interrupt") {
          const tell = await recordTell(paths, {
            kind: "tell", id: "yield", body: "yield", recordedAt: AT, initiator: "alice",
          }, { interrupt: true });
          assert.ok(tell.kind === "recorded" && tell.barrier);
        } else {
          assert.equal((await requestStop(paths, AT, undefined, "alice")).kind, "requested");
        }
        const canceled = await cancel();
        assert.deepEqual(canceled.map(({ audience }) => audience), [{ kind: "known", owners: ["bob"] }]);
        assert.deepEqual(await readSurveillants(paths, id), { kind: "known", owners: ["alice", "bob"] });
      } finally {
        holder.release();
      }
    });
  }
});

test("Heart read admission yields through an exclusive SQLite lock and executes once", async (t) => {
  const { allocated: { paths }, close } = await heartFixture("keiyaku-heart-read-lock-");
  t.after(close);
  const blocker = new DatabaseSync(paths.heart);
  try {
    blocker.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE");
    const expected = blocker.prepare("SELECT version FROM akuma_schema").get();
    let calls = 0;
    const read = withReadOnlyHeart(paths, (db) => {
      calls++;
      return db.prepare("SELECT version FROM akuma_schema").get();
    });
    const premature = await Promise.race([read, delay(20, "waiting")]);
    assert.equal(premature, "waiting");
    assert.equal(calls, 0);
    blocker.close();
    assert.deepEqual(await read, expected);
    assert.equal(calls, 1);
  } finally {
    if (blocker.isOpen) blocker.close();
  }
});

test("Heart read failures after snapshot admission never replay the callback", async (t) => {
  const { allocated: { paths }, close } = await heartFixture("keiyaku-heart-read-failure-");
  t.after(close);
  const busy = Object.assign(new Error("post-admission busy"), { errcode: 5 });
  const exec = DatabaseSync.prototype.exec;
  let failCommit = false;
  let calls = 0;
  const injected = t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
    if (sql === "COMMIT" && failCommit) throw busy;
    return exec.call(this, sql);
  });
  const read = () => withReadOnlyHeart(paths, () => {
    calls++;
    if (!failCommit) throw busy;
  });
  await assert.rejects(read(), (error) => error === busy);
  assert.equal(calls, 1);
  failCommit = true;
  await assert.rejects(read(), (error) => error === busy);
  assert.equal(calls, 2);
  injected.mock.restore();
  assert.ok(await withReadOnlyHeart(paths, (db) => db.prepare("SELECT version FROM akuma_schema").get()));
});

test("Tell projection shows submission, not private attribution, binding or native routing", () => {
  const projected = projectFact({
    kind: "tell", sequence: 4, id: "input", body: "work", initiator: "private-owner", recordedAt: AT,
    state: "pending", binding: { turnSequence: 7, boundAt: AT },
    deliveries: [{ turnSequence: 7, route: "live", receipt: "required", deliveredAt: AT }],
  });
  assert.deepEqual(projected, {
    kind: "tell", sequence: 4, at: AT, tellId: "input", text: "work", state: "pending",
    deliveries: [{ turnSequence: 7, route: "live", deliveredAt: AT }],
  });
});

test("retained tool output, patches and write content survive beside older rows", async (t) => {
  const { paths, holder, start } = await runningFixture(t);
  try {
    const turn = await start();
    const legacy: AgentEvent = {
      type: "tool", phase: "completed", id: "read-1", name: "read",
      call: { kind: "read", path: "src/read.ts" }, result: { status: "ok" },
    };
    const observed: AgentEvent = {
      type: "tool", phase: "completed", id: "edit-1", name: "edit",
      call: { kind: "fileChange", changes: [{ op: "update", path: "src/edit.ts", patch: "@@ -1 +1 @@\n-old\n+new" }] },
      result: { status: "ok", output: "edited src/edit.ts" },
    };
    const write: AgentEvent = {
      type: "tool", phase: "completed", id: "write-1", name: "write",
      call: { kind: "fileChange", changes: [{ op: "add", path: "src/write.ts", content: "written file body" }] },
      result: { status: "ok" },
    };
    const events = [legacy, observed, write];
    for (const event of events) {
      await appendActivity(paths, { turnSequence: turn.sequence, at: AT, event });
    }
    const rows = (await activitySlice(paths)).rows.filter((row) => row.kind === "activity");
    assert.deepEqual(rows.map(({ event }) => event), events);
    const tools = rows.map(projectFact).filter((row) => row.kind === "tool");
    assert.deepEqual(
      tools.map(({ call, result }) => ({ call, result })),
      events.map(({ call, result }) => ({ call, result })),
    );
    assert.equal(compactTimelineItem(tools[2]!).text, "write src/write.ts");
  } finally {
    holder.release();
  }
});
