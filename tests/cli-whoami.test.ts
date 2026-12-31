import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Square, harnessOwner } from "@astrosheep/square";
import { Akumas, Keis, Repo, World } from "../src/index.js";
import { HeldAkumaLeash, beginTurn, breakBody, endTurn, type Soul } from "../src/akuma/heart/index.js";
import { LEASH_SCHEMA, HEART_SCHEMA } from "../src/akuma/heart/schema.js";
import { encodeSoulRow } from "../src/akuma/heart/soul.js";
import { allocateAkumaDirectory, type AkumaId } from "../src/akuma/identity.js";
import {
  GIT_REF,
  readGitPaths,
  repositoryAt,
  updateGitTree,
  updateRefsAtomically,
  writeBlob,
  writeStateCommit,
} from "../src/git/repository.js";
import type { GitRepository } from "../src/git/process.js";
import { attributionDbPath, recordAction } from "../src/attribution/index.js";
import { moveAlias } from "../src/alias/index.js";
import { publishDispatch } from "../src/dispatch/index.js";
import { parseAkumaAlias } from "../src/identity/selector.js";
import { scopeForRepo } from "../src/library/repo.js";
import { contractId } from "../src/core/facts/types.js";
import { main } from "../src/cli/main.js";
import type { WhoamiFacts } from "../src/library/keiyaku-identity.js";
import { renderWhoami } from "../src/cli/render/whoami.js";
import { allocatedHeart } from "./support/akuma-fixtures.js";
import { captureOutput, cliJson, runCli } from "./support/cli-fixtures.js";
import { repositoryWithCommit } from "./support/git.js";
import { accepted } from "./support/library-verbs.js";
import { contractMarkdown } from "./support/markdown.js";
import { temporaryDirectory } from "./support/process.js";

const AT = "2026-08-08T00:00:00.000Z";

function writeSignalRecorder(root: string): string {
  const trace = join(root, "signals.txt");
  mkdirSync(join(root, "plugins"));
  writeFileSync(
    join(root, "plugins", "record.mjs"),
    `
    import { appendFileSync } from "node:fs";
    export default {
      manifest: { id: "record", apiVersion: 1 },
      activate(context) { return { signals: {
        "akuma.outcome-observed": () => appendFileSync(context.config.trace, "outcome\\n")
      } }; }
    };
  `,
  );
  writeFileSync(
    join(root, ".keiyaku", "settings.json"),
    JSON.stringify({
      plugins: { record: { package: "./plugins/record.mjs", config: { trace } } },
    }),
  );
  return trace;
}

test("non-Akuma self is explicit and leaves a fresh directory untouched", async (t) => {
  const root = temporaryDirectory(t, "keiyaku-whoami-empty-");
  const square = t.mock.method(Square, "at");
  for (const environment of [{}, { PI_SESSION_ID: "fresh-seat", SQUARE_INDEX: join(root, "index") }]) {
    const result = await cliJson<WhoamiFacts>(["-C", root, "whoami"], { environment });
    assert.equal(result.exit, 0, result.stderr);
    assert.deepEqual(result.value, {
      self: environment.PI_SESSION_ID ? { kind: "external", id: "pi:fresh-seat" } : { kind: "none" },
    });
  }
  const text = await runCli(["whoami"], { cwd: root, environment: {} });
  assert.equal(text.exit, 0, text.stderr);
  assert.match(text.stdout, /^none \(not an akuma\)/mu);

  const refused = await captureOutput(() => main(["-C", root, "whoami", "extra"]));
  assert.equal(refused.exit, 64);
  assert.match(refused.stderr, /usage\s+keiyaku whoami/u);
  const help = await captureOutput(() => main(["-C", root, "whoami", "--help"]));
  assert.equal(help.exit, 0, help.stderr);
  assert.match(help.stdout, /whoami/u);
  assert.equal(square.mock.callCount(), 0);
  assert.deepEqual(readdirSync(root), []);
});

test("whoami does not consult an existing Square seat or publish its index", async (t) => {
  const world = await World.at(temporaryDirectory(t, "keiyaku-whoami-seat-"));
  const path = join(world, ".square", "KEIYAKU.square");
  mkdirSync(join(world, ".square"));
  const square = await Square.build({ path, markdown: "", ledgerLocation: join(world, "delivery.sqlite") });
  try {
    await square.join("Existing", { owner: harnessOwner({ channel: "pi", session: "existing" }) });
  } finally {
    await square.close();
  }
  const opens = [t.mock.method(Square, "at"), t.mock.method(Square, "inMemory")];
  const before = readFileSync(path);
  const result = await cliJson<WhoamiFacts>(["-C", world, "whoami"], {
    environment: { PI_SESSION_ID: "existing", SQUARE_INDEX: join(world, "index.ndjsonl") },
  });
  assert.equal(result.exit, 0, result.stderr);
  assert.deepEqual(result.value.self, { kind: "external", id: "pi:existing" });
  assert.equal(result.value.initiator, undefined);
  assert.ok(opens.every((open) => open.mock.callCount() === 0));
  assert.deepEqual(readFileSync(path), before);
  assert.ok(!readdirSync(world).includes("index.ndjsonl"));
});

test("Akuma self distinguishes open Turn, birth parent, context and dispatch without signals", async (t) => {
  const repository = repositoryWithCommit();
  const repo = await Repo.at(repository.path);
  const bound = accepted(
    await Keis.of(repo).bind({
      terms: contractMarkdown("Whoami fixture", {
        Intent: "Report read-only caller identity.",
        Design: "observe facts",
        Region: "src/**",
      }),
      gates: ["reviewed"],
    }),
  );
  const { worktreePath } = bound;
  assert.ok(worktreePath);
  const world = await World.at(repository.path);
  const trace = writeSignalRecorder(world);
  const allocated = await allocatedHeart(world, "worker", "1234abcd");
  const leash = (await HeldAkumaLeash.try(allocated.paths))!;
  t.after(() => leash.release());
  await leash.birth(allocated.paths, {
    id: allocated.id,
    akumaName: "worker",
    provider: { name: "claude", kind: "claude-agent-sdk" },
    options: { model: "fixture-model" },
    cwd: worktreePath,
    origin: { kind: "direct" },
    createdAt: AT,
  });
  await recordAction(world, { entityId: allocated.id, action: "spawn",
    caller: { kind: "external", integration: "fixture", id: "parent" }, at: AT,
  });
  const environment = {
    KEIYAKU_ACTOR_ID: allocated.id,
    KEIYAKU_ACTOR_WORLD: world,
    KEIYAKU_INITIATOR: "LaterOutgoing",
  };
  const body = await leash.recordBody(allocated.paths, { leashTakenAt: AT });
  const outcome = { kind: "answered", answer: "done", session: { sessionId: "fixture" } } as const;
  const start = (initiator: string) => beginTurn(allocated.paths, {
    bodySequence: body.sequence, startedAt: AT, initiator,
  });
  const finish = (turnSequence: number) => endTurn(allocated.paths, { turnSequence, completedAt: AT, outcome });
  const observe = async (cwd = worktreePath) => {
    const result = await cliJson<WhoamiFacts>(["whoami"], { cwd, environment });
    assert.equal(result.exit, 0, result.stderr);
    return result.value;
  };
  await finish((await start("Previous")).sequence);
  await moveAlias({ world, alias: parseAkumaAlias("@worker"), akumaId: allocated.id });
  const dispatch = await publishDispatch({
    repository: scopeForRepo(repo), akumaId: allocated.id, contractId: bound.contractId,
  });
  assert.equal(dispatch.kind, "dispatched");

  // A status read of the settled turn would emit; identity observation must not.
  await Akumas.of(world).akuma(allocated.id).status();
  const signalsBefore = readFileSync(trace, "utf8");
  assert.match(signalsBefore, /outcome/u);
  assert.equal((await observe()).initiator, undefined);
  const turn = await start("CurrentSeat");
  const observed = await observe();
  assert.deepEqual(observed, {
    self: { kind: "akuma", akumaId: allocated.id, world },
    aliases: ["@worker"],
    initiator: "CurrentSeat",
    contextContract: bound.contractId,
    dispatchContract: bound.contractId,
    birthCaller: { kind: "external", id: "fixture:parent" },
    provider: "claude",
    model: "fixture-model",
    cwd: worktreePath,
  });
  const text = renderWhoami(observed);
  assert.match(text, /initiator\s+CurrentSeat[\s\S]*parent\s+fixture:parent/u);
  assert.equal(text.split(bound.contractId).length, 2, "shared context and Dispatch print once");
  assert.equal(readFileSync(trace, "utf8"), signalsBefore);

  const elsewhere = temporaryDirectory(t, "keiyaku-whoami-other-world-");
  const { contextContract, ...profile } = observed;
  assert.equal(contextContract, bound.contractId);
  assert.deepEqual(await observe(elsewhere), profile);
  await finish(turn.sequence);
  assert.equal((await observe()).initiator, undefined, "an ended Turn leaves no initiator");
  await start("Historical");
  writeFileSync(join(world, ".keiyaku", "akuma", "alias.json"), "corrupt\n");
  const degraded = await observe();
  assert.equal(degraded.aliases, undefined);
  assert.match(degraded.warnings?.join(" ") ?? "", /invalid Alias JSON/u);
  assert.equal(degraded.initiator, "Historical");
  assert.equal(degraded.dispatchContract, bound.contractId);
  await breakBody(allocated.paths, { sequence: body.sequence, end: "put-down", at: AT });
  assert.equal((await observe()).initiator, undefined, "a Turn in an ended Body is not current");
});

test("unreadable Contract authority is unavailable instead of inventing no context", async () => {
  const repository = repositoryWithCommit();
  await World.at(repository.path);
  repository.run(["update-ref", "refs/heads/keiyaku-state", "HEAD"]);
  const result = await cliJson<WhoamiFacts>(["-C", repository.path, "whoami"], { environment: {} });
  assert.equal(result.exit, 0, result.stderr);
  assert.equal(result.value.world, repository.path);
  const context = result.value.contextContract;
  assert.equal(typeof context === "object" ? context.kind : undefined, "unavailable");
  assert.deepEqual(result.value.self, { kind: "none" });
});

function dispatchFactPath(akumaId: AkumaId): string {
  return `dispatch/${createHash("sha256").update(akumaId).digest("hex")}.json`;
}

/** Replace one durable Dispatch fact, leaving every other state-tree entry intact. */
async function corruptDispatchFact(repository: GitRepository, akumaId: AkumaId, bytes: string): Promise<void> {
  const snapshot = await readGitPaths(repository, []);
  const blob = await writeBlob(repository, Buffer.from(bytes));
  const tree = await updateGitTree(repository, snapshot.tree, new Map([[dispatchFactPath(akumaId), { oid: blob }]]));
  const commit = await writeStateCommit({
    repository,
    tree,
    parent: snapshot.commit,
    message: `corrupt ${akumaId}`,
    at: new Date().toISOString(),
  });
  assert.deepEqual(
    await updateRefsAtomically(repository, [{ ref: GIT_REF, newOid: commit, expectedOid: snapshot.commit }]),
    { kind: "published" },
  );
}

test("whoami preserves current WAL and keeps Alias and Heart readable when Dispatch fails", async () => {
  const repository = repositoryWithCommit();
  const world = await World.at(repository.path);
  const repo = await Repo.at(world);
  const { id, paths } = await allocateAkumaDirectory({ worldRoot: world, akumaName: "worker", draw: () => "5678abcd" });
  const soul: Soul = {
    id, akumaName: "worker", provider: { name: "claude", kind: "claude-agent-sdk" },
    options: { model: "current-model" }, cwd: world, origin: { kind: "direct" },
    createdAt: AT,
  };
  await recordAction(world, { entityId: id, action: "spawn",
    caller: { kind: "external", integration: "current", id: "parent" }, at: AT,
  });
  const seed = join(world, "current-heart.db");
  const database = new DatabaseSync(seed);
  try {
    database.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; ${HEART_SCHEMA}
      PRAGMA foreign_keys=ON; BEGIN IMMEDIATE`);
    database.prepare("INSERT INTO soul VALUES (1, ?)").run(...encodeSoulRow(soul));
    database.prepare("INSERT INTO bodies VALUES (1, ?, NULL, NULL, NULL, NULL)").run(AT);
    database.exec("INSERT INTO timeline VALUES (1, 'turn-start')");
    database.prepare("INSERT INTO turns (sequence, body_sequence, started_at, initiator) VALUES (1, 1, ?, 'CurrentSeat')").run(AT);
    database.exec("COMMIT");
    for (const suffix of ["", "-wal", "-shm"]) copyFileSync(seed + suffix, paths.heart + suffix);
  } finally {
    database.close();
  }
  const leash = new DatabaseSync(paths.leash);
  try {
    leash.exec(LEASH_SCHEMA);
  } finally {
    leash.close();
  }
  writeFileSync(paths.log, "current execution log\n");
  const files = [paths.heart, `${paths.heart}-wal`, paths.leash, paths.log];
  const before = files.map((file) => readFileSync(file));
  assert.ok(before[1]!.length > 0, "fixture retains a populated WAL");

  const contract = contractId("kei/dispatch-corrupt-alias");
  await moveAlias({ world, alias: parseAkumaAlias("@kept"), akumaId: id });
  await publishDispatch({ repository: scopeForRepo(repo), akumaId: id, contractId: contract });
  await corruptDispatchFact(await repositoryAt(world), id, '{"akumaId":"aku/worker/00000002","contractId":"kei/x"}\n');

  const environment = { KEIYAKU_ACTOR_ID: id, KEIYAKU_ACTOR_WORLD: world };
  const result = await cliJson<WhoamiFacts>(["-C", world, "whoami"], { environment });
  assert.equal(result.exit, 0, result.stderr);
  assert.deepEqual(result.value.self, { kind: "akuma", akumaId: id, world });
  assert.deepEqual(result.value.aliases, ["@kept"]);
  assert.equal(result.value.dispatchContract, undefined);
  assert.match(result.value.warnings?.join("; ") ?? "", /Dispatch has invalid fields/u);
  assert.equal(result.value.provider, "claude");
  assert.equal(result.value.model, "current-model");
  assert.equal(result.value.cwd, world);
  assert.deepEqual(result.value.birthCaller, { kind: "external", id: "current:parent" });
  assert.equal(result.value.initiator, undefined, "a lost Turn no longer supplies an initiator");
  writeFileSync(attributionDbPath(world), "not SQLite");
  const degraded = await cliJson<WhoamiFacts>(["-C", world, "whoami"], { environment });
  assert.equal(degraded.exit, 0);
  assert.equal(degraded.value.model, "current-model");
  assert.deepEqual(degraded.value.birthCaller, { kind: "unknown" });
  assert.match(degraded.value.warnings?.join("; ") ?? "", /attribution unavailable/u);
  assert.deepEqual(files.map((file) => readFileSync(file)), before);
});
