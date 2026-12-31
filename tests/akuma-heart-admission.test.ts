import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  activitySlice, beginTurn, bindTellsToTurn, cancelBodyTurns, endTurn, HeldAkumaLeash,
  readHeart, readSurveillants, readTurn, recordSurveillance, recordTell, requestStop,
} from "../src/akuma/heart/index.js";
import { withHeartTransaction } from "../src/akuma/heart/storage.js";
import { projectFact } from "../src/akuma/projection.js";
import { bornBody } from "./support/akuma-fixtures.js";
import { temporaryDirectory } from "./support/process.js";

const AT = "2026-08-08T00:00:00.000Z";
const ANSWER = { kind: "answered", answer: "won", session: { sessionId: "native" } } as const;

async function runningFixture(t: TestContext) {
  const root = temporaryDirectory(t, "keiyaku-heart-admission-");
  const { allocated: { paths, id }, body, holder } = await bornBody(root, "ca1ce101", AT);
  t.after(() => holder.release());
  return {
    paths, id, holder, body,
    start: (initiator?: string) => beginTurn(paths, {
      bodySequence: body.sequence, startedAt: AT, ...(initiator === undefined ? {} : { initiator }),
    }),
    cancel: () => cancelBodyTurns(paths, { bodySequence: body.sequence, at: AT }),
  };
}

test("controlled put-down and all exact-Body cancellations commit together or not at all", async (t) => {
  const { paths, holder, start, cancel } = await runningFixture(t);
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
});

test("controlled cancellation omits its attributed Owner without changing standing", async (t) => {
  for (const control of ["interrupt", "kill"] as const) {
    await t.test(control, async (t) => {
      const { paths, id, start, cancel } = await runningFixture(t);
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
    });
  }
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
