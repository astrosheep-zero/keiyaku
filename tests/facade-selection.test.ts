import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { appendActivity, beginTurn, endTurn, finishBodyIfIdle, HeldAkumaLeash, readTell } from "../src/akuma/heart/index.js";
import { executeWaitAkuma } from "../src/akuma/akuma-wait.js";
import { akumaId } from "../src/akuma/identity.js";
import { moveAlias } from "../src/alias/index.js";
import { contractId } from "../src/core/facts/types.js";
import { serializeDebtDocument } from "../src/debt/document.js";
import { publishDispatch } from "../src/dispatch/index.js";
import { repositoryAt } from "../src/git/repository.js";
import { parseAkumaAlias } from "../src/identity/selector.js";
import { Akumas, Debts, Repo, World, type WorldRoot } from "../src/index.js";
import { resolveAkumaAlias } from "../src/library/address.js";
import { akumasWithLauncher } from "../src/library/akumas.js";
import { bornDirectAkuma, bornLineageAkuma, recordTell } from "./support/akuma-fixtures.js";
import { answering, fixtureLauncher, settleFixtureBodies } from "./support/akuma-tell.js";
import { debtAuthorityFile } from "./support/debt.js";
import { makeGitRepository } from "./support/git.js";
import { temporaryDirectory } from "./support/process.js";
import { isolateUserHome } from "./support/user-home.js";

isolateUserHome();

const AT = "2026-08-11T00:00:00.000Z";

async function selectionWorld(t: TestContext) {
  return World.at(temporaryDirectory(t, "keiyaku-selection-"));
}

function asleep(world: WorldRoot, draw: string, akumaName = "worker") {
  return bornLineageAkuma({ root: world, draw, akumaName, createdAt: AT });
}

async function running(t: TestContext, world: WorldRoot, draw: string) {
  const member = await bornDirectAkuma({ root: world, draw, akumaName: "worker", createdAt: AT });
  t.after(() => member.leash.release());
  const body = await member.leash.recordBody(member.paths, { leashTakenAt: AT });
  const turn = await beginTurn(member.paths, { bodySequence: body.sequence, startedAt: AT, call: "work" });
  return { ...member, body, turn };
}

function scopeTrace(world: WorldRoot) {
  const output = join(world, "scope.jsonl");
  writeFileSync(join(world, "scope.mjs"), `
    import { appendFileSync } from "node:fs";
    export default {
      manifest: { id: "scope", apiVersion: 1 },
      activate() {
        const record = row => appendFileSync(${JSON.stringify(output)}, JSON.stringify(row) + "\\n");
        return {
          waitDeferral({ akumaIds }) {
            record(["acquire", akumaIds]);
            return { close() { record(["close"]); } };
          },
          signals: { "akuma.outcome-observed": signal => record(["observe", signal.akumaId, signal.historyId]) }
        };
      }
    };
  `);
  writeFileSync(join(world, ".keiyaku", "settings.json"), JSON.stringify({
    plugins: {
      square: { enabled: false },
      scope: { package: "./scope.mjs" },
    },
  }));
  return () => readFileSync(output, "utf8").trim().split("\n").map(line => JSON.parse(line));
}

test("Tell resolves an alias and owns its requester scope through exact answer observation", { timeout: 15_000 }, async (t) => {
  const world = await selectionWorld(t);
  const { id, paths } = await asleep(world, "0def0004");
  await moveAlias({ world, alias: parseAkumaAlias("@worker"), akumaId: id });
  const trace = scopeTrace(world);
  const acquired = [["acquire", [id]]];
  const bodies: Promise<unknown>[] = [];
  t.after(() => settleFixtureBodies(bodies));
  const launch = fixtureLauncher(bodies, new Map([[paths.directory, { adapter: answering("done"), now: AT }]]));
  const api = akumasWithLauncher(world, async input => {
    assert.deepEqual(trace(), acquired);
    return launch(input);
  });
  const result = await api.tell({ akuma: "@worker", prompt: "work", wait: true, signal: t.signal });
  assert.ok(result.kind === "told" && result.outcome?.state === "done");
  assert.equal(result.akumaId, id);
  assert.equal(result.outcome.answer, "done");
  const admitted = await readTell(paths, result.tellId);
  assert.equal(admitted?.body, "work");
  assert.deepEqual(trace(), [...acquired, ["observe", id, `turn/${admitted?.binding?.turnSequence}`], ["close"]]);
});

test("plural Wait owns one scope through its final observations", async (t) => {
  const world = await selectionWorld(t);
  const member = await running(t, world, "0def0001");
  const trace = scopeTrace(world);
  await endTurn(member.paths, {
    turnSequence: member.turn.sequence,
    completedAt: AT,
    outcome: { kind: "answered", answer: "done", session: { sessionId: "fixture" } },
  });
  await finishBodyIfIdle(member.paths, { sequence: member.body.sequence, at: AT });
  member.leash.release();
  const peer = await asleep(world, "0def0002");
  const ids = [member.id, peer.id];
  const waited = await Akumas.of(world).wait({ akuma: ids, completion: "all", timeoutMs: 0 });
  assert.equal(waited.reason, "completed");
  assert.deepEqual(trace(), [["acquire", ids], ["observe", member.id, `turn/${member.turn.sequence}`], ["close"]]);
});

test("facade resolves Alias and glob once, deduplicates Wait, and expands one Kill selector", async (t) => {
  const world = await selectionWorld(t);
  const worker = await asleep(world, "00000002");
  const reviewer = await asleep(world, "00000001", "reviewer");
  const alias = parseAkumaAlias("@review");
  await moveAlias({ world, alias, akumaId: reviewer.id });
  const api = Akumas.of(world);
  assert.equal((await api.status({ akuma: alias })).id, reviewer.id);
  const waited = await api.wait({ akuma: [alias, "aku/*/*", worker.id], completion: "all", timeoutMs: 0 });
  assert.deepEqual(waited.results.map(({ akuma }) => akuma), [reviewer.id, worker.id]);
  await moveAlias({ world, alias, akumaId: worker.id });
  assert.deepEqual((await api.kill({ akuma: alias })).results, [{ id: worker.id, outcome: "already-stopped" }]);
  const killed = await api.kill({ akuma: "aku/*/*" });
  assert.deepEqual(new Set(killed.results.map(({ id }) => id)), new Set([worker.id, reviewer.id]));
});

test("Wait uses actual life, not retained activity, and distinguishes any from all", async (t) => {
  const world = await selectionWorld(t);
  const live = await running(t, world, "00000011");
  const done = await asleep(world, "00000012");
  await appendActivity(live.paths, {
    turnSequence: live.turn.sequence,
    at: AT,
    event: { type: "thought", text: "will become unreadable" },
  });
  const db = new DatabaseSync(live.paths.heart);
  try {
    db.exec("UPDATE activity SET event_json = '{}'");
  } finally {
    db.close();
  }
  const api = Akumas.of(world);
  const akuma = [live.id, done.id];
  const any = await api.wait({ akuma, timeoutMs: 0 });
  assert.equal(any.reason, "completed");
  assert.deepEqual(any.results.map(item => item.state), ["running", "idle"]);
  const all = await api.wait({ akuma, completion: "all", timeoutMs: 0 });
  assert.equal(all.reason, "deadline");
  assert.deepEqual(all.results, any.results);
  await recordTell(done.paths, { id: "pending", body: "later", recordedAt: AT });
  const pending = await api.wait({ akuma, timeoutMs: 0 });
  assert.equal(pending.reason, "deadline");
  assert.equal(pending.results[1]?.state, "waiting");
});

test("plural Wait isolates a broken peer and retries a transient failure in the same wait", async (t) => {
  const world = await selectionWorld(t);
  const broken = await asleep(world, "00000041");
  const peer = await asleep(world, "00000042");
  const api = Akumas.of(world);
  const akuma = [broken.id, peer.id];
  const bytes = readFileSync(broken.paths.heart);
  writeFileSync(broken.paths.heart, "not a Heart database\n");
  const any = await executeWaitAkuma({ path: world, ids: akuma, timeoutMs: 0, completion: "any" });
  assert.equal(any.reason, "completed");
  const [unavailable, done] = any.results;
  assert.ok(unavailable?.state === "unavailable");
  assert.equal(unavailable.akuma, broken.id);
  assert.match(unavailable.reason ?? "", /not a database/u);
  assert.equal(done?.akuma, peer.id);
  assert.equal(done.state, "idle");
  writeFileSync(broken.paths.heart, bytes);

  const prepare = DatabaseSync.prototype.prepare;
  let reads = 0;
  t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    if (sql.startsWith("SELECT 1 FROM tells WHERE") && ++reads === 1) throw new Error("transient read failure");
    return prepare.call(this, sql);
  });
  const recovered = await api.wait({ akuma, completion: "all", signal: t.signal, timeoutMs: 5_000 });
  assert.equal(recovered.reason, "completed");
  assert.deepEqual(recovered.results.map(item => [item.akuma, item.state]), [[broken.id, "idle"], [peer.id, "idle"]]);
});

test("cancellation stops a plural probe before reading its next identity", async (t) => {
  const world = await selectionWorld(t);
  const first = await running(t, world, "00000051");
  const second = await running(t, world, "00000052");
  const controller = new AbortController();
  const reason = new Error("cancel plural wait");
  const prepare = DatabaseSync.prototype.prepare;
  let reads = 0;
  t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    if (sql.startsWith("SELECT 1 FROM tells WHERE") && ++reads === 1) controller.abort(reason);
    return prepare.call(this, sql);
  });
  await assert.rejects(
    Akumas.of(world).wait({ akuma: [first.id, second.id], completion: "all", signal: controller.signal }),
    (error: unknown) => error === reason,
  );
  assert.equal(reads, 1);
});

test("Wait stays lifecycle-only when a Dispatch is published during its probe", async (t) => {
  const repository = makeGitRepository();
  t.after(() => rmSync(repository.path, { recursive: true, force: true }));
  repository.run(["commit", "--allow-empty", "--quiet", "-m", "initial"]);
  const world = await World.at(repository.path);
  const first = await asleep(world, "dddddd01");
  const peer = await asleep(world, "dddddd02");
  const git = await repositoryAt(world);
  const contract = contractId("kei/published-during-wait");
  const originalTry = HeldAkumaLeash.try;
  let published = false;
  const hook = t.mock.method(HeldAkumaLeash, "try", async (paths: typeof first.paths) => {
    if (!published && paths.heart === first.paths.heart) {
      published = true;
      const dispatch = await publishDispatch({ repository: git, akumaId: first.id, contractId: contract });
      assert.equal(dispatch.kind, "dispatched");
    }
    return originalTry(paths);
  });
  const api = Akumas.of(world);
  const result = await api.wait({ akuma: [first.id, peer.id], completion: "all", signal: t.signal });
  hook.mock.restore();
  assert.ok(published);
  assert.equal(result.reason, "completed");
  assert.ok(result.results.every(item => !("contract" in item)));
  assert.equal((await api.status({ akuma: first.id, repo: await Repo.at(world) })).contract, contract);
});

test("retained aliases can target unlisted Akumas; corrupt Alias authority only degrades the catalogue", async (t) => {
  const world = await selectionWorld(t);
  const id = akumaId({ akumaName: "worker", suffix: "deadbeef" });
  await moveAlias({ world, alias: parseAkumaAlias("@outside"), akumaId: id });
  assert.equal((await Akumas.of(world).list()).rows, undefined);
  assert.equal(await resolveAkumaAlias(world, "@outside"), id);
  const source = await asleep(world, "00000003");
  writeFileSync(join(world, ".keiyaku", "akuma", "alias.json"), "not json\n");
  const catalogue = await Akumas.of(world).list({ selection: "all" });
  assert.match(catalogue.warnings?.[0] ?? "", /invalid Alias JSON/u);
  assert.deepEqual(catalogue.rows?.map(row => row.id), [source.id]);
  assert.equal(catalogue.rows?.[0]?.aliases, undefined);
});

test("Akuma selection refuses Contract selectors and Kill rejects an array before World proof", async (t) => {
  const root = temporaryDirectory(t, "keiyaku-selector-refusal-");
  await assert.rejects(Akumas.of(root as WorldRoot).kill({ akuma: ["aku/worker/00000001"] } as never), /akuma must be a nonblank string/u);
  assert.equal(existsSync(join(root, ".keiyaku")), false);
  const api = Akumas.of(await World.at(root));
  const refusal = { category: "invalid-input", message: "invalid Akuma: kei/foreign" };
  await assert.rejects(api.wait({ akuma: ["kei/foreign"], timeoutMs: 0 }), refusal);
  await assert.rejects(api.kill({ akuma: "kei/foreign" }), refusal);
});

test("a bounded Debt catalogue still refuses older malformed authority", async (t) => {
  const world = await selectionWorld(t);
  mkdirSync(join(world, ".keiyaku", "debts"), { recursive: true });
  const older = debtAuthorityFile(world, "debt/older-malformed");
  writeFileSync(older, "not a debt document\n");
  const old = new Date("2000-01-01T00:00:00.000Z");
  utimesSync(older, old, old);
  const id = "debt/newer-valid";
  writeFileSync(debtAuthorityFile(world, id), serializeDebtDocument({
    id, title: "Newer", body: "", note: "", state: "open", priority: 2, needs: [], createdAt: AT, updatedAt: AT,
  }));
  await assert.rejects(Debts.of(world).list({ selection: "all", limit: 1 }), /front matter/u);
});
