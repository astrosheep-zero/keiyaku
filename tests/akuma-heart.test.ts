import assert from "node:assert/strict";
import { mkdirSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { AkumaOwner } from "../src/akuma/akuma-owner.js";
import { executeKillAkuma, executeTellAkuma } from "../src/akuma/akuma-selection-execution.js";
import { driveAkumaBody } from "../src/akuma/body.js";
import { spawnAkumaBody } from "../src/akuma/detached-body.js";
import {
  activitySlice, appendActivity, beginTurn, bindTellsToTurn, BodyControlledError, breakBody, cancelBodyTurns,
  endTurn, finishBodyIfIdle, HeartAbsentError, HeldAkumaLeash, insertActivityFact, probeLeash, readForkPoint, readLaunchTells,
  readHeart, readLatestTurnForBody, readSoul, readSurveillants, readTell, readTellAction, readTurn, recordCurrentModel,
  recordSession, recordSurveillance, recordTell, recordTellDeliveries, recordTellReceipt, requestStop,
} from "../src/akuma/heart/index.js";
import { isKeiyakuError } from "../src/errors.js";
import { withHeartTransaction, withReadOnlyHeart } from "../src/akuma/heart/storage.js";
import { pruneActivityFacts } from "../src/akuma/heart/timeline.js";
import { insertLegacyPauseControl, noBodyLaunch, soulFixture } from "./support/akuma-fixtures.js";
import { answering } from "./support/akuma-tell.js";
import { isolateUserHome } from "./support/user-home.js";

isolateUserHome();

async function fixture(t: TestContext) {
  const { allocated: { id, paths }, root, soul, close } = await soulFixture("keiyaku-akuma-heart-");
  const at = soul.createdAt;
  const leashes: HeldAkumaLeash[] = [];
  t.after(() => {
    for (const leash of leashes) leash.release();
    close();
  });
  const takeLeash = async () => {
    const leash = await HeldAkumaLeash.try(paths);
    assert.ok(leash);
    leashes.push(leash);
    return leash;
  };
  return { id, paths, root, soul, at, takeLeash, owner: new AkumaOwner(id, root) };
}

async function running(t: TestContext, standing?: string) {
  const value = await fixture(t);
  const { paths, soul, at } = value;
  const leash = await value.takeLeash();
  assert.equal(await leash.birth(paths, soul, undefined, standing), "born");
  const body = await leash.recordBody(paths, { leashTakenAt: at });
  const openTurn = (initiator?: string) => beginTurn(paths, {
    bodySequence: body.sequence, startedAt: at, ...(initiator === undefined ? {} : { initiator }),
  });
  return { ...value, leash, body, openTurn };
}

test("Soul distinguishes unborn, absent, and unreadable Heart custody", async (t) => {
  const { paths } = await fixture(t);
  assert.equal(await readSoul(paths, undefined, { allowAbsent: false }), null);
  unlinkSync(paths.heart);
  assert.equal(await readSoul(paths), null);
  await assert.rejects(readSoul(paths, undefined, { allowAbsent: false }), HeartAbsentError);
  mkdirSync(paths.heart);
  await assert.rejects(readSoul(paths), (error: unknown) => error instanceof Error && !(error instanceof HeartAbsentError));
  await assert.rejects(readHeart(paths), (error: unknown) => {
    assert.ok(error instanceof Error && !(error instanceof HeartAbsentError));
    assert.equal(typeof (error as { errcode?: unknown }).errcode, "number");
    return true;
  });
});

test("birth and seal exclude concurrent leash holders and a sealed Heart cannot be born", async (t) => {
  const { paths, soul, at, takeLeash } = await fixture(t);
  const sealer = await takeLeash();
  assert.equal(await HeldAkumaLeash.try(paths), null);
  assert.equal(await HeldAkumaLeash.try(paths, "observe"), null);
  assert.equal(await sealer.sealIfUnborn(paths, { evidence: "call-timeout", at }), "sealed");
  const lateBody = await takeLeash();
  assert.equal(await lateBody.birth(paths, soul), "sealed");
  assert.equal((await readHeart(paths)).soul, null);
});

test("failed Heart refresh releases the free leash taken for observation", async (t) => {
  const { paths, leash, owner } = await running(t);
  leash.release();
  const tryLeash = HeldAkumaLeash.try;
  const fault = t.mock.method(HeldAkumaLeash, "try", async (observed: typeof paths) => {
    const claim = await tryLeash(observed);
    if (claim !== null) writeFileSync(observed.heart, "not a database");
    return claim;
  });
  try {
    await assert.rejects(owner.status(), /not a database|database disk image is malformed/u);
  } finally {
    fault.mock.restore();
  }
  assert.equal(await probeLeash(paths), "free");
});

test("birth standing commits with Soul and cannot be changed by replay", async (t) => {
  const { paths, id, soul, takeLeash } = await fixture(t);
  const leash = await takeLeash();
  await withHeartTransaction(paths, (db) => db.exec(`
    CREATE TRIGGER refuse_standing BEFORE INSERT ON surveillance
    BEGIN SELECT RAISE(ABORT, 'standing denied'); END
  `));
  await assert.rejects(leash.birth(paths, soul, undefined, "birth-owner"), /standing denied/u);
  assert.equal((await readHeart(paths)).soul, null);
  assert.deepEqual((await activitySlice(paths)).rows, []);
  await withHeartTransaction(paths, (db) => db.exec("DROP TRIGGER refuse_standing"));
  assert.equal(await leash.birth(paths, soul, undefined, "birth-owner"), "born");
  assert.equal(await leash.birth(paths, soul, undefined, "other-owner"), "already-born");
  assert.deepEqual(await readSurveillants(paths, id), { kind: "known", owners: ["birth-owner"] });
});

test("Tell identity preserves attribution and a replay cannot restore withdrawn standing", async (t) => {
  const { paths, id, at, openTurn } = await running(t, "birth-owner");
  const tell = { kind: "tell", id: "opening", body: "work", initiator: "Alice", recordedAt: at } as const;
  const admitted = await recordTell(paths, tell);
  assert.ok(admitted.kind === "recorded");
  assert.equal(admitted.tell.initiator, "Alice");
  assert.deepEqual(await readSurveillants(paths, id), { kind: "known", owners: ["Alice", "birth-owner"] });
  await assert.rejects(recordTell(paths, { ...tell, initiator: "Bob" }), /reused different input/u);

  assert.equal(await recordSurveillance(paths, id, "Alice", true), "recorded");
  assert.deepEqual(await recordTell(paths, tell), admitted);
  const turn = await openTurn("Alice");
  await bindTellsToTurn(paths, { turnSequence: turn.sequence, tellIds: [tell.id], boundAt: at });
  await withHeartTransaction(paths, (db) => pruneActivityFacts(db, 1, true));
  assert.deepEqual(await readSurveillants(paths, id), { kind: "known", owners: ["birth-owner"] });
  assert.equal((await readTurn(paths, turn.sequence))?.initiator, "Alice");
  assert.equal((await readTell(paths, tell.id))?.initiator, "Alice");
  await recordTell(paths, { ...tell, id: "fresh" });
  assert.deepEqual(await readSurveillants(paths, id), { kind: "known", owners: ["Alice", "birth-owner"] });
});

test("Turn and abnormal Body outcomes capture standing at each admission", async (t) => {
  const { paths, id, at, body, openTurn } = await running(t, "standing");
  const turn = await openTurn("historical");
  const terminal = await endTurn(paths, { turnSequence: turn.sequence, completedAt: at, outcome: { kind: "canceled" } });
  assert.equal(await recordSurveillance(paths, id, "standing", true), "recorded");
  const end = await breakBody(paths, { sequence: body.sequence, end: "broke-off", at });
  assert.deepEqual(terminal.audience, { kind: "known", owners: ["standing"] });
  assert.deepEqual(end?.audience, { kind: "known", owners: [] });
});

test("canceled control admission leaves no stop, while cancelling after stop admission keeps the exact stop", async (t) => {
  const { id, paths, root, body, owner } = await running(t);
  using blocker = new DatabaseSync(paths.heart);
  blocker.exec("BEGIN IMMEDIATE");
  const controller = new AbortController();
  const reason = new Error("caller stopped waiting");
  const { signal } = controller;
  const waiting = Promise.allSettled([owner.admitTell("not admitted", { interrupt: true, signal }), owner.kill({ signal })]);
  const timer = setTimeout(() => controller.abort(reason), 20);
  try {
    assert.deepEqual(await waiting, [{ status: "rejected", reason }, { status: "rejected", reason }]);
  } finally {
    clearTimeout(timer);
    blocker.exec("ROLLBACK");
  }
  {
    const { stop, pause, pending } = await readHeart(paths);
    assert.equal(stop, null);
    assert.equal(pause, null);
    assert.deepEqual(pending, []);
  }

  const stopped = new AbortController();
  const stoppedReason = new Error("caller stopped after admission");
  const exec = DatabaseSync.prototype.exec;
  const commit = t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
    exec.call(this, sql);
    if (sql === "COMMIT") stopped.abort(stoppedReason);
  });
  try {
    await assert.rejects(executeKillAkuma({ path: root, ids: [id], signal: stopped.signal }), (error) => {
      assert.ok(isKeiyakuError(error, "akuma-kill"));
      assert.equal(error.cause, stoppedReason);
      assert.deepEqual(error.kill, [{ id, outcome: "stop-admitted" }]);
      return true;
    });
  } finally {
    commit.mock.restore();
  }
  const heart = await readHeart(paths);
  assert.equal(heart.stop?.bodySequence, body.sequence);
  assert.equal(heart.latestBody?.end, undefined);
  assert.equal(heart.latestKill, null);
});

test("a failed commit rolls back without replay, and Tell admission and answered Turns keep exact timeline mapping", async (t) => {
  const { paths, at, owner, openTurn } = await running(t);
  const turn = await openTurn();
  const append = (text: string) => appendActivity(paths, { turnSequence: turn.sequence, event: { type: "note", text }, at });
  const before = await activitySlice(paths);
  const failure = Object.assign(new Error("commit busy"), { errcode: 5 });
  const exec = DatabaseSync.prototype.exec;
  let commits = 0;
  const injected = t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
    if (sql === "COMMIT") {
      commits++;
      throw failure;
    }
    return exec.call(this, sql);
  });
  try {
    await assert.rejects(append("rollback"), (error) => error === failure);
    assert.equal(commits, 1);
  } finally {
    injected.mock.restore();
  }
  assert.deepEqual(await activitySlice(paths), before);
  const recovered = await append("next call");
  assert.equal(recovered, turn.sequence + 1);

  const admitted = await recordTell(paths, { kind: "tell", id: "one", body: "work", recordedAt: at });
  assert.ok(admitted.kind === "recorded");
  const later = await append("after");
  assert.deepEqual([admitted.tell.sequence, later], [recovered + 1, recovered + 2]);
  const delivery = {
    tellId: admitted.tell.id, route: "launch" as const, turnSequence: turn.sequence,
    fence: "launch", deliveredAt: at,
  };
  await recordTellDeliveries(paths, [delivery]);
  await recordTellDeliveries(paths, [delivery]);
  const { rows } = await activitySlice(paths);
  assert.deepEqual(rows.slice(-3).map(({ kind }) => kind), ["activity", "tell", "activity"]);
  const told = rows[rows.length - 2];
  assert.ok(told?.kind === "tell");
  assert.equal(told.sequence, admitted.tell.sequence);
  assert.equal(told.state, "told");
  assert.equal(told.deliveries.length, 1);
  assert.deepEqual((await readHeart(paths)).pending, []);

  const outcome = { kind: "answered", answer: "done", session: { sessionId: "native" } } as const;
  const ids = ["submitted", "only-bound"];
  for (const id of ids) await recordTell(paths, { kind: "tell", id, body: id, recordedAt: at });
  await bindTellsToTurn(paths, { turnSequence: turn.sequence, tellIds: ids, boundAt: at });
  await recordTellDeliveries(paths, [{
    tellId: "submitted", turnSequence: turn.sequence, route: "launch", fence: "native", deliveredAt: at,
  }]);
  await endTurn(paths, { turnSequence: turn.sequence, completedAt: at, outcome });
  assert.deepEqual((await owner.tellOutcome("submitted", { timeoutMs: 0 })).end?.outcome, outcome);
  assert.equal((await owner.tellOutcome("only-bound", { timeoutMs: 0 })).end, undefined);
  assert.equal((await readTell(paths, "only-bound"))?.state, "pending");
});

test("terminal receipts fold only their exact delivery mapping and keep the first admission", async (t) => {
  const { paths, at, openTurn } = await running(t);
  const turn = await openTurn();
  const pending = async () => (await readHeart(paths)).pending.map(({ id }) => id);
  const ids = ["required", "also-mapped", "unrelated"];
  for (const id of ids) await recordTell(paths, { kind: "tell", id, body: id, recordedAt: at });
  await bindTellsToTurn(paths, { turnSequence: turn.sequence, tellIds: ids, boundAt: at });
  assert.deepEqual(await pending(), ids);
  const receivedAt = "2026-08-08T00:00:01.000Z";
  const receipt = {
    evidence: "fence" as const, turnSequence: turn.sequence, fence: "native", kind: "accepted", receivedAt,
  };
  await assert.rejects(recordTellReceipt(paths, receipt), /no delivery mapping/u);
  const delivery = {
    tellId: "required", route: "live" as const, turnSequence: turn.sequence,
    receipt: "required" as const, fence: "native", deliveredAt: at,
  };
  await recordTellDeliveries(paths, [delivery, { ...delivery, tellId: "also-mapped" }]);
  assert.deepEqual(await pending(), ids, "submission is not terminal when a native receipt is required");
  await assert.rejects(recordTellDeliveries(paths, [
    { ...delivery, tellId: "unrelated" }, { ...delivery, receipt: "unavailable" },
  ]), /conflicting evidence/u);
  assert.deepEqual((await readTell(paths, "unrelated"))?.deliveries, []);

  await recordTellReceipt(paths, receipt);
  await recordTellReceipt(paths, { ...receipt, receivedAt: "2026-08-08T00:00:02.000Z" });
  assert.deepEqual(await pending(), ["unrelated"]);
  const witnesses = await withReadOnlyHeart(paths, (db) => db.prepare(`
    SELECT tell_id, received_at FROM tell_terminal_receipts WHERE kind = 'accepted' ORDER BY tell_id
  `).all());
  assert.deepEqual(witnesses.map(({ tell_id, received_at }) => [tell_id, received_at]), [
    ["also-mapped", receivedAt], ["required", receivedAt],
  ]);
  await recordTellReceipt(paths, { evidence: "exact", tellId: "unrelated", kind: "undelivered", receivedAt });
  assert.deepEqual(await readTellAction(paths, "unrelated"), { kind: "undelivered" });
  assert.deepEqual(await pending(), []);
});

test("a missing frozen directory refuses new input but not an exact Tell replay", async (t) => {
  const { paths, root, at, owner, soul, takeLeash } = await fixture(t);
  const cwd = join(root, "retired-worktree");
  mkdirSync(cwd);
  const leash = await takeLeash();
  await leash.birth(paths, { ...soul, cwd });
  leash.release();
  const prior = await owner.admitTell("retain me", { tellId: "original", recordedAt: at });
  assert.ok(prior.kind === "recorded");
  rmdirSync(cwd);
  await assert.rejects(owner.admitTell("new", { tellId: "never-admitted" }), /frozen execution directory/u);
  const replay = await executeTellAkuma({
    id: owner.id, path: root, body: "retain me", tellId: "original", recordedAt: at, spawn: noBodyLaunch,
  });
  assert.equal(replay.tellId, "original");
  assert.deepEqual((await readHeart(paths)).pending, [prior.tell]);
  assert.equal(await readTell(paths, "never-admitted"), null);
});

test("a directory lost at launch terminalizes only the exact undelivered Tell", async (t) => {
  const { paths, id, root, soul, at, takeLeash } = await fixture(t);
  const cwd = join(root, "vanished-at-launch");
  mkdirSync(cwd);
  const leash = await takeLeash();
  await leash.birth(paths, { ...soul, cwd });
  const body = await leash.recordBody(paths, { leashTakenAt: at });
  assert.equal((await finishBodyIfIdle(paths, { sequence: body.sequence, at })).kind, "finished");
  leash.release();
  const tellId = "lost-at-launch";
  const result = await executeTellAkuma({
    id, path: root, tellId, body: "continue",
    spawn: async (launch) => {
      assert.equal((await readTell(paths, tellId))?.state, "pending");
      rmdirSync(cwd);
      return await spawnAkumaBody(launch);
    },
  });
  assert.ok(result.kind === "failed" && result.tellId === tellId);
  assert.match(result.errors[0], /frozen execution directory/u);
  assert.equal(result.undelivered, true);
  assert.deepEqual(await readTellAction(paths, tellId), { kind: "undelivered" });
  assert.equal((await readHeart(paths)).latestBody?.sequence, body.sequence);
  assert.equal((await activitySlice(paths)).rows.some(({ kind }) => kind === "turn-start"), false);
});

test("ordinary Tell recovers binding-before-delivery loss without fabricating predecessor terminality", async (t) => {
  const { paths, at, leash, body, owner, openTurn } = await running(t);
  await recordTell(paths, { kind: "tell", id: "recover", body: "resume after loss", recordedAt: at });
  const first = await openTurn();
  await bindTellsToTurn(paths, { turnSequence: first.sequence, tellIds: ["recover"], boundAt: at });
  leash.release();

  const control = await readHeart(paths);
  assert.deepEqual(control.pending.map(({ id }) => id), ["recover"]);
  assert.deepEqual(await readLaunchTells(paths, body.sequence, control), []);
  assert.equal((await owner.status()).life, "untidy");
  let driving: ReturnType<typeof driveAkumaBody> | undefined;
  try {
    const admitted = await owner.admitTell("new input", { tellId: "new", recordedAt: at });
    assert.ok(admitted.kind === "recorded");
    await owner.settleTell(admitted, {
      async spawn(wakePaths) {
        const successor = driveAkumaBody({ paths: wakePaths, refuseIfHeld: true }, answering("recovered"));
        driving = successor;
        return {
          completed: successor.then(() => ({ diagnostic: "wake ended" })),
          async cancel() {},
          release() {},
        };
      },
    });
  } finally {
    await driving;
  }
  const recovered = await readTell(paths, "recover");
  assert.ok(recovered?.state === "told" && recovered.binding);
  const sequence = recovered.binding.turnSequence;
  assert.ok(sequence > first.sequence);
  assert.deepEqual(await readTellAction(paths, "recover"), { kind: "launch", turnSequence: sequence });
  assert.equal((await readTell(paths, "new"))?.binding?.turnSequence, sequence);
  assert.equal((await readTurn(paths, first.sequence))?.end, undefined);
  const settled = await readHeart(paths);
  assert.equal(settled.latestBody?.sequence, body.sequence + 1);
  assert.equal(settled.latestKill, null);
  assert.deepEqual(settled.pending, []);
});

test("interrupts share one stable frontier and free custody alone cannot consume it", async (t) => {
  const { paths, at, leash, body, takeLeash, openTurn } = await running(t);
  const submit = (id: string) => recordTell(paths, { kind: "tell", id, body: id, recordedAt: at });
  const interrupt = (id: string) => recordTell(paths, { kind: "tell", id, body: id, recordedAt: at }, { interrupt: true });
  await submit("earlier");
  const turn = await openTurn();
  const [first, second] = await Promise.all([interrupt("one"), interrupt("two")]);
  assert.ok(first.kind === "recorded" && first.barrier && second.kind === "recorded");
  const barrier = first.barrier;
  assert.equal(barrier.bodySequence, body.sequence);
  assert.deepEqual(second.barrier, barrier);
  assert.deepEqual(await interrupt(first.tell.id), first);
  await submit("later");
  const control = await readHeart(paths);
  assert.deepEqual(control.pause, barrier);
  assert.deepEqual((await readLaunchTells(paths, body.sequence, control)).map(({ id }) => id), ["earlier"]);
  await assert.rejects(bindTellsToTurn(paths, {
    turnSequence: turn.sequence, tellIds: [barrier.frontierTellId!], boundAt: at,
  }), BodyControlledError);

  leash.release();
  const next = await takeLeash();
  assert.equal((await next.completeInterruptBarrier(paths, barrier)).kind, "unavailable");
  await assert.rejects(next.recordBody(paths, { leashTakenAt: at }), BodyControlledError);
  assert.deepEqual((await readHeart(paths)).pause, barrier);
  await cancelBodyTurns(paths, { bodySequence: body.sequence, at });
  assert.equal((await next.completeInterruptBarrier(paths, barrier)).kind, "completed");
  const successor = await next.recordBody(paths, { leashTakenAt: at });
  const newer = await interrupt("successor-interrupt");
  assert.ok(newer.kind === "recorded" && newer.barrier?.bodySequence === successor.sequence);
  assert.deepEqual(await next.completeInterruptBarrier(paths, barrier), { kind: "completed" });
  assert.deepEqual((await readHeart(paths)).pause, newer.barrier);
});

test("a frontier-less pause needs settlement while a malformed present frontier is corruption", async (t) => {
  const { paths, body, leash, at } = await running(t);
  await insertLegacyPauseControl(paths, body.sequence, at);
  const pause = (await readHeart(paths)).pause;
  assert.ok(pause && pause.frontierTellId === undefined);
  assert.equal((await leash.completeInterruptBarrier(paths, pause)).kind, "unavailable");
  await cancelBodyTurns(paths, { bodySequence: body.sequence, at });
  assert.equal((await leash.completeInterruptBarrier(paths, pause)).kind, "completed");
  const heart = await readHeart(paths);
  assert.equal(heart.pause, null);
  assert.deepEqual(heart.pending, []);
  await withHeartTransaction(paths, (db) => {
    db.prepare("INSERT INTO control VALUES ('pause', ?, ?)")
      .run(JSON.stringify({ bodySequence: body.sequence, frontierTellId: "lost-frontier" }), at);
  });
  await assert.rejects(readHeart(paths), (error) => isKeiyakuError(error, "heart-authority-corruption"));
});

test("kill of a free put-down Body witnesses the stop left by its prior caller", async (t) => {
  const { paths, body, leash, at } = await running(t);
  assert.equal((await requestStop(paths, at)).kind, "requested");
  await cancelBodyTurns(paths, { bodySequence: body.sequence, at });
  leash.release();
  assert.equal((await requestStop(paths, at)).kind, "witnessed");
  const heart = await readHeart(paths);
  assert.equal(heart.stop, null);
  assert.equal(heart.latestKill?.bodySequence, body.sequence);
});

test("successor admission settles a predecessor stop or rolls back both changes", async (t) => {
  const { paths, body, leash, at, takeLeash } = await running(t);
  assert.equal((await requestStop(paths, at)).kind, "requested");
  await cancelBodyTurns(paths, { bodySequence: body.sequence, at });
  leash.release();

  const successor = await takeLeash();
  await withHeartTransaction(paths, (db) => db.exec(`
    CREATE TRIGGER refuse_body BEFORE INSERT ON bodies
    BEGIN SELECT RAISE(ABORT, 'successor denied'); END
  `));
  await assert.rejects(successor.recordBody(paths, { leashTakenAt: at }), /successor denied/u);
  let heart = await readHeart(paths);
  assert.equal(heart.stop?.bodySequence, body.sequence);
  assert.equal(heart.latestKill, null);
  assert.equal(heart.latestBody?.sequence, body.sequence);

  await withHeartTransaction(paths, (db) => db.exec("DROP TRIGGER refuse_body"));
  const next = await successor.recordBody(paths, { leashTakenAt: at });
  heart = await readHeart(paths);
  assert.equal(heart.stop, null);
  assert.equal(heart.latestKill?.bodySequence, body.sequence);
  assert.equal(heart.latestBody?.sequence, next.sequence);
});

test("kill of a stranded dead Body is idempotent and projects killed life", async (t) => {
  const { paths, at, body, leash, owner } = await running(t);
  await breakBody(paths, { sequence: body.sequence, end: "broke-off", at });
  leash.release();
  assert.equal((await owner.status()).life, "stranded");
  assert.equal(await owner.kill(), "killed");
  const witness = (await readHeart(paths)).latestKill;
  assert.equal(witness?.bodySequence, body.sequence);
  assert.equal(await owner.kill(), "already-killed");
  assert.equal((await owner.status()).life, "killed");
  assert.deepEqual((await readHeart(paths)).latestKill, witness);
});

test("only released hung custody can close locally, without authorizing succession", async (t) => {
  const { paths, at, owner, body, leash, takeLeash } = await running(t);
  await leash.recordBodyHung(paths, { sequence: body.sequence, diagnostic: "foreign custody", at });
  await breakBody(paths, { sequence: body.sequence, end: "broke-off", at });
  assert.equal(await HeldAkumaLeash.try(paths), null);
  assert.equal((await readHeart(paths)).latestKill, null);
  leash.release();
  assert.equal(await owner.kill(), "closed-hung");
  assert.equal((await owner.status()).life, "killed");
  assert.equal((await readHeart(paths)).latestBody?.hung?.diagnostic, "foreign custody");
  const successor = await takeLeash();
  await assert.rejects(successor.recordBody(paths, { leashTakenAt: at }), /hung custody/u);
});

test("latest Turn attribution is scoped to its Body and does not bleed into later work", async (t) => {
  const { paths, at, body, leash, openTurn, takeLeash } = await running(t, "birth-owner");
  const attributed = await openTurn("opening-owner");
  const latest = () => readLatestTurnForBody(paths, body.sequence);
  assert.equal((await latest())?.sequence, attributed.sequence);
  assert.equal((await latest())?.initiator, "opening-owner");
  await endTurn(paths, { turnSequence: attributed.sequence, completedAt: at, outcome: { kind: "canceled" } });
  const unattributed = await openTurn();
  assert.equal((await latest())?.sequence, unattributed.sequence);
  assert.equal((await latest())?.initiator, undefined);
  await cancelBodyTurns(paths, { bodySequence: body.sequence, at });
  leash.release();

  const nextLeash = await takeLeash();
  const next = await nextLeash.recordBody(paths, { leashTakenAt: at });
  assert.equal(await readLatestTurnForBody(paths, next.sequence), null);
  const fresh = await beginTurn(paths, { bodySequence: next.sequence, startedAt: at, initiator: "next-owner" });
  assert.equal((await latest())?.sequence, unattributed.sequence);
  const nextTurn = await readLatestTurnForBody(paths, next.sequence);
  assert.equal(nextTurn?.sequence, fresh.sequence);
  assert.equal(nextTurn?.initiator, "next-owner");
});

test("runtime model moves only in Soul and only for the exact running Body", async (t) => {
  const { paths, soul, at, body } = await running(t);
  const stored = async () => (await readHeart(paths)).soul;
  assert.deepEqual(await stored(), soul);
  const update = (model: string | undefined, bodySequence = body.sequence) =>
    recordCurrentModel(paths, { bodySequence, model });
  assert.equal(await update("claude-native", body.sequence + 1), "not-current-body");
  assert.equal(await update("claude-native"), "recorded");
  assert.deepEqual(await stored(), { ...soul, options: { ...soul.options, model: "claude-native" } });
  assert.equal(await update(undefined), "recorded");
  assert.equal((await stored())?.options.model, undefined);
  await breakBody(paths, { sequence: body.sequence, end: "broke-off", at });
  assert.equal(await update("claude-late"), "not-current-body");
  assert.equal((await stored())?.options.model, undefined);
});

test("legacy Soul caller data is ignored without rewriting Heart", async (t) => {
  const { paths, soul } = await running(t);
  const read = () => withReadOnlyHeart(paths, (db) => db.prepare("SELECT soul_json FROM soul").get()?.soul_json);
  const fresh = await read();
  assert.equal(typeof fresh, "string");
  assert.equal(Object.hasOwn(JSON.parse(fresh as string), "caller"), false);
  const legacy = JSON.stringify({ ...soul, caller: { retiredEncoding: true } });
  await withHeartTransaction(paths, (db) => {
    db.prepare("UPDATE soul SET soul_json = ?").run(legacy);
  });
  assert.deepEqual((await readHeart(paths)).soul, soul);
  assert.equal(await read(), legacy);
});

test("runtime model replacement preserves unmodeled Soul members", async (t) => {
  const { paths, soul, body } = await running(t);
  const raw = { ...soul, options: { ...soul.options, legacyOption: true }, legacyMember: [1, 2] };
  await withHeartTransaction(paths, (db) => {
    db.prepare("UPDATE soul SET soul_json = ?").run(JSON.stringify(raw));
  });
  assert.equal(await recordCurrentModel(paths, { bodySequence: body.sequence, model: "claude-native" }), "recorded");
  const saved = await withReadOnlyHeart(paths, (db) => db.prepare("SELECT soul_json FROM soul").get());
  assert.ok(typeof saved?.soul_json === "string");
  assert.deepEqual(JSON.parse(saved.soul_json), { ...raw, options: { ...raw.options, model: "claude-native" } });
});

test("fork birth admits its session atomically, and an obsolete session model cannot override Soul's current model", async (t) => {
  const { paths, soul, root, at, takeLeash } = await fixture(t);
  const leash = await takeLeash();
  const session = {
    provider: "claude" as const, coordinate: { sessionId: "fork-child" },
    cwd: root, options: soul.options, admittedAt: at,
  };
  await withHeartTransaction(paths, (db) => db.exec(`
    CREATE TRIGGER refuse_session BEFORE INSERT ON sessions
    BEGIN SELECT RAISE(ABORT, 'session denied'); END
  `));
  await assert.rejects(leash.birth(paths, soul, session), /session denied/u);
  assert.equal((await readHeart(paths)).soul, null);
  await withHeartTransaction(paths, (db) => db.exec("DROP TRIGGER refuse_session"));
  assert.equal(await leash.birth(paths, soul, session), "born");
  assert.deepEqual((await readHeart(paths)).latestSession, {
    ...session, sequence: 1, options: { systemPrompt: "Be precise." },
  }, "the session keeps its coordinate, not a second copy of the Soul model");

  const body = await leash.recordBody(paths, { leashTakenAt: at });
  const coordinate = { sessionId: "retained-native" };
  await recordSession(paths, { provider: "claude", coordinate, cwd: root, options: soul.options, admittedAt: at });
  await withHeartTransaction(paths, (db) => {
    db.prepare("UPDATE sessions SET options_json = ?").run(JSON.stringify({
      systemPrompt: "Be precise.", model: "claude-obsolete",
    }));
  });
  assert.equal((await readHeart(paths)).latestSession?.options.model, undefined);
  await recordCurrentModel(paths, { bodySequence: body.sequence, model: "claude-native" });
  const turn = await beginTurn(paths, { bodySequence: body.sequence, startedAt: at });
  await endTurn(paths, {
    turnSequence: turn.sequence, completedAt: at,
    outcome: { kind: "answered", answer: "done", historyId: "native-answer", session: coordinate },
  });
  assert.deepEqual(await readForkPoint(paths, `turn/${turn.sequence}`), {
    historyId: "native-answer", session: coordinate, provider: "claude", cwd: root,
    options: { systemPrompt: "Be precise.", model: "claude-native" },
  });
});

test("Body idle settlement atomically checks queued work and control", async (t) => {
  const { paths, body, at } = await running(t);
  const finish = () => finishBodyIfIdle(paths, { sequence: body.sequence, at });
  await recordTell(paths, { kind: "tell", id: "queued", body: "work", recordedAt: at });
  assert.deepEqual(await finish(), { kind: "pending", tells: ["queued"] });
  await recordTell(paths, { kind: "tell", id: "interrupt", body: "yield", recordedAt: at }, { interrupt: true });
  assert.deepEqual(await finish(), { kind: "controlled" });
  assert.equal((await readHeart(paths)).latestBody?.end, undefined, "control alone does not prove closure");
  await cancelBodyTurns(paths, { bodySequence: body.sequence, at });
  assert.equal((await readHeart(paths)).latestBody?.end, "put-down");
});

test("pruning retains the evidence for Tells referenced by historical facts", async (t) => {
  const { paths, body, at, openTurn } = await running(t);
  for (const id of ["referenced", "unreferenced"]) {
    await recordTell(paths, { kind: "tell", id, body: id, recordedAt: at });
    const turn = await openTurn();
    await recordTellDeliveries(paths, [{
      tellId: id, route: "launch", turnSequence: turn.sequence, fence: id, deliveredAt: at,
    }]);
    await endTurn(paths, { turnSequence: turn.sequence, completedAt: at, outcome: { kind: "canceled" } });
  }
  await withHeartTransaction(paths, (db) => {
    db.prepare("INSERT INTO tell_dispositions VALUES (?, ?, ?)").run(body.sequence, at, at);
    db.prepare("INSERT INTO tell_disposition_members VALUES (?, 'referenced')").run(body.sequence);
    pruneActivityFacts(db, 1, true);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  });
  assert.equal(await readTell(paths, "unreferenced"), null);
  assert.equal((await readTell(paths, "referenced"))?.state, "told");
  assert.deepEqual((await readHeart(paths)).pending, []);
});

test("pruning reclaims a bounded number of pages in a new Heart", async (t) => {
  const { paths, at, openTurn } = await running(t);
  const turn = await openTurn();
  const event = { type: "note" as const, text: "x".repeat(8_000) };
  await withHeartTransaction(paths, (db) => {
    assert.equal(db.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum, 2);
    for (let i = 0; i < 128; i++) insertActivityFact(db, { turnSequence: turn.sequence, event, at });
  });
  await endTurn(paths, { turnSequence: turn.sequence, completedAt: at, outcome: { kind: "canceled" } });
  await openTurn();
  await withHeartTransaction(paths, (db) => {
    const pages = () => Number(db.prepare("PRAGMA page_count").get()?.page_count);
    const before = pages();
    pruneActivityFacts(db, 1, true);
    assert.ok(before > pages(), "the Heart actually reclaimed pages");
    assert.ok(before - pages() <= 64, "one pruning pass has bounded reclamation");
    assert.ok(Number(db.prepare("PRAGMA freelist_count").get()?.freelist_count) > 0);
  });
});

test("protected backlog amortizes sweeps and releasing a Tell triggers reclamation", async (t) => {
  const { paths, at, openTurn } = await running(t);
  const turn = await openTurn();
  await withHeartTransaction(paths, (db) => {
    const slot = db.prepare("INSERT INTO timeline(kind) VALUES ('tell')");
    const tell = db.prepare("INSERT INTO tells(id, sequence, body, recorded_at) VALUES (?, ?, 'pending', ?)");
    for (let index = 0; index < 5501; index++) {
      tell.run(`pending-${index}`, slot.run().lastInsertRowid, at);
    }
  });
  let sweeps = 0;
  const prepare = DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    if (sql.includes("DELETE FROM timeline")) sweeps++;
    return prepare.call(this, sql);
  });
  for (let index = 0; index < 20; index++) {
    await appendActivity(paths, { turnSequence: turn.sequence, event: { type: "note", text: `update-${index}` }, at });
  }
  assert.equal(sweeps, 1, "the protected backlog is not swept on each new write");
  await recordTellReceipt(paths, { evidence: "exact", tellId: "pending-0", kind: "consumed", receivedAt: at });
  assert.equal(sweeps, 2, "releasing protection need not wait for another interval of writes");
  assert.equal(await readTell(paths, "pending-0"), null);
  assert.equal((await readHeart(paths)).pending.length, 5500);
});
