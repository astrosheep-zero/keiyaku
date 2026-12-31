import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Akumas } from "../src/library/akumas.js";
import { akumaObservationSchema } from "../src/akuma/selection-observation.js";
import { World } from "../src/world.js";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { recordTell, soulFixture } from "./support/akuma-fixtures.js";
import { bornStatus } from "../src/akuma/akuma-observe.js";
import { executeWaitAkuma } from "../src/akuma/akuma-wait.js";
import { projectFact } from "../src/akuma/projection.js";
import {
  HeldAkumaLeash,
  activitySlice,
  appendActivity,
  beginTurn,
  bindTellsToTurn,
  breakBody,
  finishBodyIfIdle,
  endTurn,
  recordCurrentModel,
  recordTellDeliveries,
  readStatusFacts,
  readTell,
} from "../src/akuma/heart/index.js";
import { insertTellFact } from "../src/akuma/heart/tells.js";
import { pruneActivityFacts } from "../src/akuma/heart/timeline.js";
async function fixture() {
  return await soulFixture("keiyaku-akuma-observation-");
}

test("chatty status keeps latest intent, observed activity age, current tools and retained outcome", async () => {
  const value = await fixture();
  const { paths, id } = value.allocated;
  const leash = (await HeldAkumaLeash.try(paths))!;
  try {
    await leash.birth(paths, value.soul);
    const api = Akumas.of(await World.at(value.root));
    const empty = await api.status({ akuma: id });
    assert.equal(empty.lastActivityAt, undefined);
    const body = await leash.recordBody(paths, { leashTakenAt: value.soul.createdAt });
    const turn = await beginTurn(paths, { bodySequence: body.sequence, startedAt: value.soul.createdAt });
    assert.equal((await api.status({ akuma: id })).lastActivityAt, undefined, "a Turn opening alone is not activity");
    assert.equal((await api.list()).rows?.find(row => row.id === id)?.lastActivityAt, undefined);
    const at = "2026-08-08T00:00:01.000Z";
    const append = (event: Parameters<typeof appendActivity>[1]["event"]) =>
      appendActivity(paths, { turnSequence: turn.sequence, at, event });
    await append({ type: "tool", phase: "started", id: "active", name: "Bash",
      call: { kind: "run", command: "watch current work" } });
    for (let index = 0; index < 32; index += 1) {
      await append({ type: "assistant", text: `intent ${index}` });
      await append({ type: "tool", phase: "completed", id: `tool-${index}`, name: "Bash",
        call: { kind: "run", command: `step ${index}` }, result: { status: "ok" } });
    }
    const inside = Array.from({ length: 6 }, (_, index) => join(value.root, `source-${index}.ts`));
    const outside = Array.from({ length: 3 }, (_, index) => join(tmpdir(), `scratch-${index}.ts`));
    await append({ type: "tool", phase: "completed", id: "changes", name: "Edit",
      call: { kind: "fileChange", changes: [...inside, ...outside].map(path => ({ op: "update", path })) },
      result: { status: "ok" } });
    for (const path of ["recent-one.ts", "recent-two.ts", "recent-three.ts"])
      await append({ type: "tool", phase: "completed", id: path, name: "Read",
        call: { kind: "read", path }, result: { status: "ok" } });
    const view = await api.status({ akuma: id });
    const json = akumaObservationSchema.parse(JSON.parse(JSON.stringify(view)));
    assert.equal(json.lastActivityAt, at);
    assert.equal(json.turn, `turn/${turn.sequence}`);
    assert.equal(json.outcome, undefined);
    const frontier = (await readStatusFacts(paths)).map(projectFact);
    assert.deepEqual(
      json.recent?.map(row => row.id),
      frontier.slice(-6).map(row => row.sequence),
      "status carries exactly the latest Turn's six newest logical events",
    );
    assert.equal(json.activity, "run $ watch current work");
    const settledAt = "2026-08-08T00:00:02.000Z";
    await endTurn(paths, { turnSequence: turn.sequence, completedAt: settledAt,
      outcome: { kind: "answered", answer: "done", session: { sessionId: "status-trunk" } } });
    await finishBodyIfIdle(paths, { sequence: body.sequence, at: settledAt });
    leash.release();
    const asleep = await api.status({ akuma: id });
    assert.equal(asleep.life, "asleep");
    assert.equal(asleep.lastActivityAt, at, "Turn ending does not advance activity");
    const listed = (await api.list({ selection: "settled" })).rows?.find(row => row.id === id);
    assert.equal(listed?.lastActivityAt, asleep.lastActivityAt);
    assert.equal(listed?.lifeAt, settledAt, "Body settlement advances life time independently");
  } finally {
    leash.release();
    value.close();
  }
});

test("status reports the one current model and follows confirmed native changes", async () => {
  const value = await fixture();
  const { paths } = value.allocated;
  const status = async () => await bornStatus(paths, value.soul.id);
  const modelRows = async (): Promise<number> => {
    const database = new DatabaseSync(paths.heart);
    try {
      const row = database
        .prepare("SELECT COUNT(*) AS count FROM activity WHERE json_extract(event_json, '$.type') = 'model'")
        .get() as { count: number };
      return row.count;
    } finally {
      database.close();
    }
  };
  const claim = (await HeldAkumaLeash.try(paths))!;
  try {
    await claim.birth(paths, value.soul);
    assert.equal(value.soul.options.model, "claude-sonnet-4-5");
    assert.equal((await status()).provider, "claude", "status names the execution adapter");
    assert.equal((await status()).model, "claude-sonnet-4-5", "a fresh birth seeds the one current model");

    const body = await claim.recordBody(paths, { leashTakenAt: value.soul.createdAt });
    assert.equal(await recordCurrentModel(paths, { bodySequence: body.sequence, model: "claude-native" }), "recorded");
    assert.equal((await status()).model, "claude-native", "status follows confirmed native evidence");

    const turn = await beginTurn(paths, { bodySequence: body.sequence, startedAt: value.soul.createdAt });
    for (let index = 0; index < 12; index += 1) {
      await appendActivity(paths, {
        turnSequence: turn.sequence,
        event: { type: "note", text: `filler ${index}` },
        at: "2026-08-08T00:00:01.000Z",
      });
    }
    await endTurn(paths, {
      turnSequence: turn.sequence,
      outcome: { kind: "failed", diagnostic: "fixture turn" },
      completedAt: "2026-08-08T00:00:02.000Z",
    });
    const database = new DatabaseSync(paths.heart);
    try {
      database.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
      pruneActivityFacts(database, 1, true);
      database.exec("COMMIT");
    } finally {
      database.close();
    }
    assert.equal((await status()).model, "claude-native", "compaction cannot reach a model that is not activity");
    assert.equal(await modelRows(), 0, "no model is ever retained as activity");

    assert.equal(await recordCurrentModel(paths, { bodySequence: body.sequence, model: undefined }), "recorded");
    const unknown = await status();
    assert.equal(unknown.model, undefined, "an unnamed replacement reports unknown, never a guess");
    assert.equal(unknown.provider, "claude");
    claim.release();
  } finally {
    value.close();
  }
});

test("timeline decoding batches Tell witnesses and rejects missing retained facts", async (context) => {
  const value = await fixture();
  const { paths } = value.allocated;
  const leash = (await HeldAkumaLeash.try(paths))!;
  try {
    await leash.birth(paths, value.soul);
    const body = await leash.recordBody(paths, { leashTakenAt: value.soul.createdAt });
    const turn = await beginTurn(paths, { bodySequence: body.sequence, startedAt: value.soul.createdAt });
    const at = value.soul.createdAt;
    const tellIds = Array.from({ length: 100 }, (_, index) => `tell-${index}`);
    for (const id of tellIds) await recordTell(paths, { id, body: id, recordedAt: at });
    await bindTellsToTurn(paths, { tellIds, turnSequence: turn.sequence, boundAt: at });
    await recordTellDeliveries(paths, tellIds.map((tellId) => ({
      tellId, turnSequence: turn.sequence, route: "launch", fence: tellId, deliveredAt: at,
    })));
    const prepare = DatabaseSync.prototype.prepare;
    let queries = 0;
    context.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
      queries += 1;
      return prepare.call(this, sql);
    });
    const slice = await activitySlice(paths);
    assert.ok(queries < 15, `N+1 decoding executed ${queries} queries`);
    const tells = slice.rows.filter((row) => row.kind === "tell");
    assert.equal(tells.length, 100);
    assert.ok(
      tells.every(
        (tell) => tell.state === "told" && tell.binding?.turnSequence === turn.sequence && tell.deliveries.length === 1,
      ),
    );
    const corrupt = new DatabaseSync(paths.heart);
    try {
      corrupt.prepare("INSERT INTO timeline(kind) VALUES ('activity')").run();
    } finally {
      corrupt.close();
    }
    await assert.rejects(activitySlice(paths), /missing activity/u);
  } finally {
    leash.release();
    value.close();
  }
});

test("wait refreshes its Heart read under free-seat custody when a Tell arrives", async (context) => {
  const value = await fixture();
  const { paths, id } = value.allocated;
  const leash = (await HeldAkumaLeash.try(paths))!;
  try {
    await leash.birth(paths, value.soul);
    const body = await leash.recordBody(paths, { leashTakenAt: value.soul.createdAt });
    await finishBodyIfIdle(paths, { sequence: body.sequence, at: value.soul.createdAt });
    leash.release();
    const timeoutMs = 250;
    let now = 0;
    context.mock.method(performance, "now", () => now);
    const prepare = DatabaseSync.prototype.prepare;
    let probes = 0;
    context.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
      const statement = prepare.call(this, sql);
      if (sql.startsWith("SELECT 1 FROM tells WHERE")) {
        const get = statement.get.bind(statement);
        statement.get = (...args) => {
          const result = Reflect.apply(get, statement, args);
          probes += 1;
          if (probes === 1) {
            const writer = new DatabaseSync(paths.heart);
            try {
              insertTellFact(writer, {
                kind: "tell",
                id: "new-pending",
                body: "new work",
                recordedAt: value.soul.createdAt,
              });
            } finally {
              writer.close();
            }
          } else if (probes === 2) {
            // Expire after the protected check was issued, not while the host schedules it.
            now = timeoutMs;
          }
          return result;
        };
      }
      return statement;
    });
    const result = await executeWaitAkuma({ path: value.root, ids: [id], completion: "all", timeoutMs });
    assert.equal(result.reason, "deadline", "new pending work invalidates the completed probe");
    assert.equal(probes, 2, "the protected read finishes without another probe at expiry");
    const item = result.results[0]!;
    assert.deepEqual(item, { akuma: id, state: "waiting", pending: true });
    assert.equal((await readTell(paths, "new-pending"))?.state, "pending");
    const status = await bornStatus(paths, id);
    assert.equal(status.turn, undefined);
    assert.equal(status.pending?.[0]?.id, (await readTell(paths, "new-pending"))?.sequence);
  } finally {
    leash.release();
    value.close();
  }
});

test("wait returns stranded failure without consuming pending input", async () => {
  const value = await fixture();
  const { paths, id } = value.allocated;
  const leash = (await HeldAkumaLeash.try(paths))!;
  try {
    await leash.birth(paths, value.soul);
    const body = await leash.recordBody(paths, { leashTakenAt: value.soul.createdAt });
    await recordTell(paths, { id: "undelivered", body: "OK", recordedAt: value.soul.createdAt });
    const running = await executeWaitAkuma({ path: value.root, ids: [id], completion: "all", timeoutMs: 0 });
    assert.equal(running.reason, "deadline");
    const turn = await beginTurn(paths, { bodySequence: body.sequence, startedAt: value.soul.createdAt });
    await endTurn(paths, {
      turnSequence: turn.sequence,
      outcome: { kind: "failed", diagnostic: "session creation: 405" },
      completedAt: value.soul.createdAt,
    });
    await breakBody(paths, { sequence: body.sequence, end: "put-down", at: value.soul.createdAt });
    leash.release();
    const result = await executeWaitAkuma({
      path: value.root, ids: [id], completion: "all", signal: AbortSignal.timeout(2000),
    });
    assert.equal(result.reason, "completed");
    const item = result.results[0]!;
    assert.ok(item.state === "failed" && "last" in item);
    assert.equal(item.reason, "stranded");
    assert.equal("life" in item && item.life, "stranded");
    assert.equal(item.pending, true);
    assert.equal((await readTell(paths, "undelivered"))?.state, "pending");
    assert.deepEqual(item.last, { turn: `turn/${turn.sequence}`, state: "failed", at: value.soul.createdAt, reason: "session creation: 405" });
    const status = await bornStatus(paths, id);
    assert.equal(status.life, "stranded");
    assert.equal(status.turn, undefined);
    assert.deepEqual(status.outcome, item.last);
    assert.equal(status.pending?.[0]?.id, (await readTell(paths, "undelivered"))?.sequence);
    assert.equal(status.recent?.at(-1)?.address, item.last.turn);
    assert.equal(status.recent?.at(-1)?.kind, "failed");
    assert.equal(status.recent?.at(-1)?.text, "session creation: 405");
  } finally {
    leash.release();
    value.close();
  }
});

test("status reads retain delivered frontier Tells without a global told substitution", async () => {
  const value = await fixture();
  const { paths, id } = value.allocated;
  const leash = (await HeldAkumaLeash.try(paths))!;
  const at = "2026-08-08T00:00:00.000Z";
  try {
    await leash.birth(paths, value.soul);
    const body = await leash.recordBody(paths, { leashTakenAt: at });
    const earlier = await beginTurn(paths, { bodySequence: body.sequence, startedAt: at, call: "earlier work" });
    await endTurn(paths, {
      turnSequence: earlier.sequence,
      outcome: { kind: "failed", diagnostic: "earlier finished" },
      completedAt: at,
    });
    const opening = await recordTell(paths, { id: "opening", body: "wake frontier", recordedAt: at });
    assert.ok(opening.kind === "recorded");
    const frontier = await beginTurn(paths, { bodySequence: body.sequence, startedAt: at });
    await recordTellDeliveries(paths, [
      {
        tellId: opening.tell.id,
        route: "launch",
        turnSequence: frontier.sequence,
        fence: "opening-launch",
        deliveredAt: at,
      },
    ]);
    const live = await recordTell(paths, { id: "live", body: "steer frontier", recordedAt: at });
    assert.ok(live.kind === "recorded");
    await recordTellDeliveries(paths, [
      {
        tellId: live.tell.id,
        route: "live",
        receipt: "unavailable",
        turnSequence: frontier.sequence,
        fence: "frontier-live",
        deliveredAt: at,
      },
    ]);
    const unrelated = await recordTell(paths, { id: "unrelated", body: "old work", recordedAt: at });
    assert.ok(unrelated.kind === "recorded");
    await recordTellDeliveries(paths, [
      {
        tellId: unrelated.tell.id,
        route: "launch",
        turnSequence: earlier.sequence,
        fence: "earlier-launch",
        deliveredAt: at,
      },
    ]);

    const facts = await readStatusFacts(paths);
    assert.deepEqual(
      facts.filter((fact) => fact.kind === "tell").map((fact) => fact.id),
      [opening.tell.id, live.tell.id],
    );
    const status = await bornStatus(paths, id);
    assert.equal(status.turn, `turn/${frontier.sequence}`);
    assert.deepEqual(status.outcome, { turn: `turn/${earlier.sequence}`, state: "failed", at, reason: "earlier finished" });
    assert.deepEqual(status.recent?.map(row => row.id), [opening.tell.sequence, live.tell.sequence]);
    assert.equal(status.activityId, undefined, "delivered Tell is history, not a worker preview");
    assert.equal(status.lastActivityAt, undefined, "neither historical Calls nor Tells are worker activity");
    assert.equal(status.turnTiming?.lastActivityAt, null);
  } finally {
    leash.release();
    value.close();
  }
});
