import { driveWithTell } from "./support/akuma-fixtures.js";
import { deferred as promiseBarrier } from "./support/process.js";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { nuke, World } from "../src/index.js";
import type { BodyLaunch } from "../src/akuma/body-launch.js";
import { HeldAkumaLeash, initializeHeart, readHeart, type Soul } from "../src/akuma/heart/index.js";
import { allocateAkumaDirectory } from "../src/akuma/identity.js";
import { createProviderAttempt, type ProviderAdapter } from "../src/akuma/provider.js";
import { moveAlias } from "../src/alias/index.js";
import { parseAkumaAlias } from "../src/identity/selector.js";
import { main } from "../src/cli/main.js";
import { renderNukeText } from "../src/cli/render/nuke.js";
import { classifyVerb } from "../src/library/keiyaku-verbs.js";
import { nukeGit } from "../src/git/nuke.js";
import { privateStatePublicationSeatPath } from "../src/git/private-state-seat.js";
import { acquireSqliteTransactionLock } from "../src/coordination/sqlite-transaction-lock.js";
import { commonGitDirectory, repositoryAt } from "../src/git/repository.js";
import { worktreePath } from "../src/git/workspace.js";
import { appointManagedWorktrees, placeRegisterPath, readPlaceRegister } from "../src/workspace-place.js";
import { contractId } from "../src/core/facts/types.js";
import { Debts } from "../src/debt/index.js";
import { makeGitRepository, withGitShim } from "./support/git.js";
import { settlementProbe, waitForCondition } from "./support/process.js";
import { captureOutput } from "./support/cli-fixtures.js";
import { isolateUserHome } from "./support/user-home.js";

isolateUserHome();

const CLAUDE_EXECUTION = { name: "claude", kind: "claude-agent-sdk" } as const;

async function testWorld() {
  return await World.at(mkdtempSync(join(tmpdir(), "keiyaku-v4-nuke-")));
}

function refPresent(raw: ReturnType<typeof makeGitRepository>, ref: string): boolean {
  try {
    raw.run(["show-ref", "--verify", "--quiet", ref]);
    return true;
  } catch {
    return false;
  }
}

function placeLockPath(repository: Awaited<ReturnType<typeof repositoryAt>>): string {
  return join(commonGitDirectory(repository), "keiyaku", "locks", "places.sqlite");
}

function gitNukeShim(extra = ""): string {
  return ['printf "%s\\n" "$*" >> "$KEIYAKU_CALLS"', extra, 'exec "$KEIYAKU_REAL_GIT" "$@"'].join("\n");
}

async function gitNukeFixture(options: Readonly<{ foreign?: boolean; branch?: boolean }> = {}) {
  const raw = makeGitRepository();
  raw.run(["commit", "--allow-empty", "--quiet", "-m", "initial"]);
  const world = await World.at(raw.path);
  const repository = await repositoryAt(world);
  const managed = contractId("kei/nuke-managed");
  await appointManagedWorktrees(repository, [managed]);
  const place = (await readPlaceRegister(repository)).get(managed)!;
  const managedPath = worktreePath(repository, place);
  raw.run(["worktree", "add", "--detach", managedPath, "HEAD"]);
  if (options.branch !== false) raw.run(["branch", "business-branch"]);
  raw.run(["update-ref", "refs/keiyaku/delivery/nuke-managed", "HEAD"]);
  raw.run(["update-ref", "refs/keiyaku/candidate/nuke-managed", "HEAD"]);
  raw.run(["update-ref", "refs/heads/keiyaku-state", "HEAD"]);
  const foreign = options.foreign === true ? `${raw.path}-foreign` : undefined;
  if (foreign !== undefined) raw.run(["worktree", "add", "--detach", foreign, "HEAD"]);
  return {
    raw,
    world,
    managedPath,
    foreign,
  };
}

async function runningAkuma(world: Awaited<ReturnType<typeof testWorld>>) {
  const allocated = await allocateAkumaDirectory({ worldRoot: world, akumaName: "claude", draw: () => "3456cdef" });
  await initializeHeart(allocated.paths);
  let aborted = false;
  const { promise: completion, resolve: settle } = promiseBarrier<{ kind: "failed"; diagnostic: string }>();
  const provider: ProviderAdapter = {
    admitOptions(options) {
      return { kind: "admitted", options };
    },
    start(input) {
      return createProviderAttempt(input.signal, async (custody) => {
        const stop = async () => {
          aborted = true;
          settle({ kind: "failed", diagnostic: "stopped" });
        };
        const session = {
          admission: { fence: "nuke-fixture-turn" },
          events: {
            async *[Symbol.asyncIterator]() {
              while (!aborted) {
                yield { type: "note" as const, text: "working" };
                await new Promise((resolve) => setTimeout(resolve, 10));
              }
            },
          },
          completion,
          abort: stop,
          forceDispose: stop,
        };
        custody.own({
          closed: completion.then(() => undefined),
          abort: stop,
          forceDispose: stop,
        });
        return session;
      });
    },
  };
  const launch: BodyLaunch = {
    paths: allocated.paths,
    seed: {
      id: allocated.id,
      akumaName: "claude",
      provider: CLAUDE_EXECUTION,
      options: {},
      origin: { kind: "direct" },
      cwd: world,
    },
  };
  const body = driveWithTell(launch, "keep working", provider, { now: () => "2026-08-19T00:00:00.000Z" });
  await waitForCondition(
    "the wake Body recorded in Heart",
    async () => (await readHeart(allocated.paths)).latestBody?.sequence === 2,
    { terminalState: settlementProbe(body, () => "the driving Body pump settled without a recorded Body") },
  );
  return { allocated, body };
}

test("failed reset renders every error without claiming success", () => {
  for (const retryable of [true, false]) {
    const result = { kind: "failed" as const, errors: ["git: stopped", "debt: stopped"] as const, ...(retryable ? { retryable: true as const } : {}) };
    const text = renderNukeText(result);
    assert.doesNotMatch(text, /✓ nuke/u);
    assert.match(text, /git: stopped/u);
    assert.match(text, /debt: stopped/u);
    assert.equal(classifyVerb("nuke", {}, { kind: "returned", value: result }), retryable ? "retryable" : "failed");
  }
});

test("confirmed nuke stops live writers and removes owned state while preserving boundaries", async () => {
  const fixture = await gitNukeFixture({ foreign: true });
  const foreign = fixture.foreign!;
  try {
    const { raw, world, managedPath } = fixture;
    const debts = Debts.of(world);
    assert.equal((await debts.add({ title: "Remove me" })).kind, "accepted");
    const namespace = join(world, ".keiyaku", "namespace", "current");
    mkdirSync(join(world, ".keiyaku", "namespace"), { recursive: true });
    writeFileSync(namespace, "retained\n");
    const running = await runningAkuma(world);
    await moveAlias({ world, alias: parseAkumaAlias("@running"), akumaId: running.allocated.id });
    const settings = join(world, ".keiyaku", "settings.json");
    const unknown = join(world, ".keiyaku", "unknown.bin");
    const unknownRun = join(world, ".keiyaku", "akuma", "run", "foreign-12345678");
    const orphanRun = join(world, ".keiyaku", "akuma", "run", "foreign-87654321");
    const foreignByte = join(foreign, "foreign.txt");
    const recognizedUnknown = join(running.allocated.paths.directory, "unknown.bin");
    const recognizedDir = join(running.allocated.paths.directory, "unknown-dir");
    const recognizedLink = join(running.allocated.paths.directory, "unknown-link");
    writeFileSync(recognizedUnknown, "preserve recognized unknown\n");
    mkdirSync(recognizedDir);
    writeFileSync(join(recognizedDir, "inside.bin"), "inside\n");
    symlinkSync(recognizedUnknown, recognizedLink);
    writeFileSync(settings, '{"project":true}\n');
    writeFileSync(unknown, "unknown\n");
    mkdirSync(unknownRun, { recursive: true });
    writeFileSync(join(unknownRun, "bytes.bin"), "foreign runtime\n");
    mkdirSync(orphanRun, { recursive: true });
    writeFileSync(join(orphanRun, "leash.db"), "orphan leash\n");
    writeFileSync(foreignByte, "retain\n");

    assert.deepEqual(await nuke({ world, confirm: world }), {
      kind: "reset", refs: 3, worktrees: 1, debts: 1, akumas: 1,
    });
    await running.body;
    assert.equal(existsSync(running.allocated.paths.heart), false);
    assert.equal(existsSync(running.allocated.paths.leash), false);
    assert.equal(existsSync(recognizedUnknown), true);
    assert.equal(readFileSync(recognizedUnknown, "utf8"), "preserve recognized unknown\n");
    assert.equal(readFileSync(join(recognizedDir, "inside.bin"), "utf8"), "inside\n");
    assert.equal(readFileSync(recognizedLink, "utf8"), "preserve recognized unknown\n");
    assert.equal(existsSync(join(world, ".keiyaku", "akuma", "alias.json")), false);
    assert.equal(existsSync(join(world, ".keiyaku", "locks", "akuma-alias.sqlite")), true);
    assert.equal(existsSync(join(world, ".keiyaku", "debts", "remove-me.md")), false);
    assert.equal(existsSync(managedPath), false);
    assert.throws(() => raw.run(["show-ref", "--verify", "--quiet", "refs/heads/keiyaku-state"]));
    assert.equal(raw.run(["show-ref", "--verify", "--quiet", "refs/heads/business-branch"]), "");
    assert.equal(existsSync(placeLockPath(await repositoryAt(world))), true);
    assert.equal(readFileSync(settings, "utf8"), '{"project":true}\n');
    assert.equal(readFileSync(namespace, "utf8"), "retained\n");
    assert.equal(readFileSync(unknown, "utf8"), "unknown\n");
    assert.equal(readFileSync(join(unknownRun, "bytes.bin"), "utf8"), "foreign runtime\n");
    assert.equal(readFileSync(join(orphanRun, "leash.db"), "utf8"), "orphan leash\n");
    assert.equal(readFileSync(foreignByte, "utf8"), "retain\n");
    assert.deepEqual(await nuke({ world, confirm: world }), { kind: "reset" });
  } finally {
    rmSync(fixture.raw.path, { recursive: true, force: true });
    rmSync(foreign, { recursive: true, force: true });
  }
});

test("confirmed nuke removes known stopped-entry artifacts and empty run roots", async () => {
  const world = await testWorld();
  try {
    const allocated = await allocateAkumaDirectory({ worldRoot: world, akumaName: "claude", draw: () => "abcd1234" });
    await initializeHeart(allocated.paths);
    writeFileSync(allocated.paths.log, "stdio\n");
    writeFileSync(`${allocated.paths.heart}-wal`, "wal\n");
    writeFileSync(`${allocated.paths.heart}-shm`, "shm\n");
    const lineageCache = join(world, ".keiyaku", "akuma", "run", "lineage-cache.sqlite");
    writeFileSync(lineageCache, "disposable\n");
    writeFileSync(`${lineageCache}-wal`, "wal\n");
    assert.deepEqual(await nuke({ world, confirm: world }), { kind: "reset", akumas: 1 });
    assert.equal(existsSync(allocated.paths.heart), false);
    assert.equal(existsSync(allocated.paths.leash), false);
    assert.equal(existsSync(allocated.paths.log), false);
    assert.equal(existsSync(`${allocated.paths.heart}-wal`), false);
    assert.equal(existsSync(`${allocated.paths.heart}-shm`), false);
    assert.equal(existsSync(allocated.paths.directory), false);
    assert.equal(existsSync(lineageCache), false);
    assert.equal(existsSync(`${lineageCache}-wal`), false);
    assert.equal(existsSync(join(world, ".keiyaku", "akuma", "run")), false);
    assert.deepEqual(await nuke({ world, confirm: world }), { kind: "reset" });
  } finally {
    rmSync(world, { recursive: true, force: true });
  }
});

test("confirmed nuke cleans a legacy Heart schema", async () => {
  const world = await testWorld();
  try {
    const allocated = await allocateAkumaDirectory({ worldRoot: world, akumaName: "claude", draw: () => "14000000" });
    const heart = new DatabaseSync(allocated.paths.heart);
    heart.exec(readFileSync("tests/fixtures/heart-v29.sql", "utf8"));
    heart.close();
    const leash = new DatabaseSync(allocated.paths.leash);
    leash.exec(
      "CREATE TABLE leash_schema(singleton INTEGER PRIMARY KEY, version INTEGER NOT NULL); INSERT INTO leash_schema VALUES (1, 2)",
    );
    leash.close();
    await assert.rejects(readHeart(allocated.paths), /heart schema version must be 33; found 29/u);
    await assert.rejects(HeldAkumaLeash.try(allocated.paths), /leash schema version must be 4/u);
    writeFileSync(allocated.paths.log, "stdio\n");
    writeFileSync(`${allocated.paths.heart}-wal`, "wal\n");
    const legacyRequest = join(allocated.paths.directory, "requests", "1", "41111111-1111-4111-8111-111111111111.request.json");
    mkdirSync(join(allocated.paths.directory, "requests", "1"), { recursive: true });
    writeFileSync(legacyRequest, "{}\n");
    const recognizedUnknown = join(allocated.paths.directory, "unknown.bin");
    writeFileSync(recognizedUnknown, "preserve recognized unknown\n");
    assert.deepEqual(await nuke({ world, confirm: world }), { kind: "reset", akumas: 1 });
    assert.equal(existsSync(allocated.paths.heart), false);
    assert.equal(existsSync(allocated.paths.leash), false);
    assert.equal(existsSync(allocated.paths.log), false);
    assert.equal(existsSync(`${allocated.paths.heart}-wal`), false);
    assert.equal(readFileSync(legacyRequest, "utf8"), "{}\n");
    assert.equal(readFileSync(recognizedUnknown, "utf8"), "preserve recognized unknown\n");
  } finally {
    rmSync(world, { recursive: true, force: true });
  }
});

test("confirmed nuke preserves recognized entries when stop cannot take custody", async () => {
  const fixture = await gitNukeFixture({ foreign: false, branch: false });
  const { world, raw } = fixture;
  try {
    const debt = await Debts.of(world).add({ title: "Keep debt while writer lives" });
    assert.ok(debt.kind === "accepted");
    const allocated = await allocateAkumaDirectory({ worldRoot: world, akumaName: "claude", draw: () => "deadbeef" });
    await initializeHeart(allocated.paths);
    const soul: Soul = {
      id: allocated.id,
      akumaName: "claude",
      provider: CLAUDE_EXECUTION,
      options: {},
      cwd: world,
      origin: { kind: "direct" },
      createdAt: "2026-08-19T00:00:00.000Z",
    };
    const leash = (await HeldAkumaLeash.try(allocated.paths))!;
    try {
      await leash.birth(allocated.paths, soul);
      await leash.recordBody(allocated.paths, { leashTakenAt: "2026-08-19T00:00:00.000Z" });
      writeFileSync(allocated.paths.log, "stdio\n");
      const unknown = join(allocated.paths.directory, "unknown.bin");
      writeFileSync(unknown, "retain\n");
      const result = await nuke({ world, confirm: world });
      assert.ok(result.kind === "failed");
      assert.equal(result.refs, undefined, "no deletion owner ran before live-writer stop failed");
      assert.equal(result.worktrees, undefined);
      assert.equal(result.debts, undefined);
      assert.deepEqual(result.errors, [`akuma: Akuma ${allocated.id} could not be stopped: unavailable`]);
      assert.equal(classifyVerb("nuke", {}, { kind: "returned", value: result }), "retryable");
      assert.equal(refPresent(raw, "refs/heads/keiyaku-state"), true);
      assert.equal(refPresent(raw, "refs/keiyaku/delivery/nuke-managed"), true);
      assert.equal(existsSync(fixture.managedPath), true);
      assert.equal((await Debts.of(world).debt(debt.id).read()).kind, "present");
      assert.equal(existsSync(allocated.paths.heart), true);
      assert.equal(existsSync(allocated.paths.leash), true);
      assert.equal(existsSync(allocated.paths.log), true);
      assert.equal(readFileSync(unknown, "utf8"), "retain\n");
    } finally {
      leash.release();
    }
  } finally {
    rmSync(world, { recursive: true, force: true });
  }
});

test("native reset returns a required partial stop after confirmed deletion and awaits independent owners", async () => {
  const fixture = await gitNukeFixture({ foreign: false });
  const { raw, world, managedPath } = fixture;
  try {
    const debt = await Debts.of(world).add({ title: "Independent owner despite Git stop" });
    assert.ok(debt.kind === "accepted");
    raw.run(["worktree", "remove", "--force", managedPath]);
    mkdirSync(managedPath, { recursive: true });
    writeFileSync(join(managedPath, "foreign.txt"), "not owned by Git cleanup\n");
    const result = await nuke({ world, confirm: world });
    assert.ok(result.kind === "failed");
    assert.equal(result.refs, 1);
    assert.equal(result.worktrees, 0);
    assert.equal(result.debts, 1);
    assert.equal(classifyVerb("nuke", {}, { kind: "returned", value: result }), "retryable");
    assert.deepEqual(result.errors, [`git: managed Place path has foreign custody: ${managedPath}`]);
    assert.deepEqual(await Debts.of(world).debt(debt.id).read(), { kind: "missing", id: debt.id });
    assert.equal(refPresent(raw, "refs/heads/keiyaku-state"), false);
    assert.equal(refPresent(raw, "refs/keiyaku/delivery/nuke-managed"), true);
    assert.equal(readFileSync(join(managedPath, "foreign.txt"), "utf8"), "not owned by Git cleanup\n");
  } finally {
    rmSync(world, { recursive: true, force: true });
  }
});

test("Git nuke refuses a changed state OID and exact-read-backs the unknown retry before topology cleanup", async () => {
  const fixture = await gitNukeFixture({ foreign: false, branch: false });
  const calls = join(mkdtempSync(join(tmpdir(), "keiyaku-v4-nuke-state-race-")), "calls");
  const raced = join(calls, "..", "raced");
  fixture.raw.run(["commit", "--allow-empty", "--quiet", "-m", "moved-state"]);
  const moved = fixture.raw.run(["rev-parse", "HEAD"]).trim();
  try {
    await assert.rejects(() =>
      withGitShim(
        gitNukeShim(
          [
            'if [ "$1" = "update-ref" ] && [ "$2" = "--no-deref" ] && [ "$3" = "-d" ] && [ "$4" = "refs/heads/keiyaku-state" ] && [ ! -f "$KEIYAKU_RACE_DONE" ]; then',
            ': > "$KEIYAKU_RACE_DONE"',
            '"$KEIYAKU_REAL_GIT" update-ref refs/heads/keiyaku-state "$KEIYAKU_RACE_STATE"',
            "fi",
          ].join("\n"),
        ),
        { KEIYAKU_CALLS: calls, KEIYAKU_RACE_DONE: raced, KEIYAKU_RACE_STATE: moved },
        (gitPath) => nukeGit(fixture.world, gitPath),
      ),
    );
    assert.equal(existsSync(fixture.managedPath), true);
    assert.equal(refPresent(fixture.raw, "refs/heads/keiyaku-state"), true);
    assert.equal(refPresent(fixture.raw, "refs/keiyaku/delivery/nuke-managed"), true);
    assert.equal(refPresent(fixture.raw, "refs/keiyaku/candidate/nuke-managed"), true);
    assert.equal(readFileSync(calls, "utf8").includes("worktree remove --force "), false);

    // The retry deletes the state ref and is killed mid-flight; the next attempt
    // must exact-read-back that unknown deletion before removing topology.
    const marker = join(mkdtempSync(join(tmpdir(), "keiyaku-v4-nuke-unknown-state-")), "done");
    const capability = await repositoryAt(fixture.world);
    const held = await acquireSqliteTransactionLock({
      path: privateStatePublicationSeatPath(capability),
      mode: "immediate",
    });
    const { promise: arrival, resolve: resolveArrival } = promiseBarrier<void>();
    const pending = withGitShim(
      gitNukeShim(
        [
          'if [ "$1" = "update-ref" ] && [ "$2" = "--no-deref" ] && [ "$3" = "-d" ] && [ "$4" = "refs/heads/keiyaku-state" ] && [ ! -e "$KEIYAKU_UNKNOWN_DONE" ]; then',
          '  : > "$KEIYAKU_UNKNOWN_DONE"',
          '  "$KEIYAKU_REAL_GIT" "$@" || exit $?',
          "  kill -TERM $$",
          "fi",
        ].join("\n"),
      ),
      { KEIYAKU_UNKNOWN_DONE: marker },
      (gitPath) => nukeGit(fixture.world, gitPath, { onPrivateStateSeatContention: resolveArrival }),
    );
    await arrival;
    assert.equal(refPresent(fixture.raw, "refs/heads/keiyaku-state"), true);
    assert.equal(existsSync(fixture.managedPath), true);
    held.close();
    await pending;
    assert.equal(refPresent(fixture.raw, "refs/heads/keiyaku-state"), false);
    assert.equal(existsSync(fixture.managedPath), false);
    assert.equal(refPresent(fixture.raw, "refs/keiyaku/delivery/nuke-managed"), false);
  } finally {
    rmSync(fixture.raw.path, { recursive: true, force: true });
  }
});

test("Git nuke retains a leaf whose expected OID changed and retries later", async () => {
  const raw = makeGitRepository();
  raw.run(["commit", "--allow-empty", "--quiet", "-m", "initial"]);
  const world = await World.at(raw.path);
  const racedRef = "refs/keiyaku/delivery/legacy";
  const ownedRefs = [
    racedRef,
    `refs/keiyaku/verification/kei-legacy/${raw.run(["rev-parse", "HEAD"]).trim()}`,
    "refs/keiyaku/candidate/legacy",
    "refs/keiyaku/delivery/current",
    "refs/keiyaku/candidate/current",
  ];
  for (const ref of [...ownedRefs, "refs/heads/business-branch", "refs/heads/keiyaku-state"])
    raw.run(["update-ref", ref, "HEAD"]);
  raw.run(["commit", "--allow-empty", "--quiet", "-m", "moved-leaf"]);
  const moved = raw.run(["rev-parse", "HEAD"]).trim();
  const calls = join(mkdtempSync(join(tmpdir(), "keiyaku-v4-nuke-leaf-race-")), "calls");
  const raced = join(calls, "..", "raced");
  try {
    await assert.rejects(() =>
      withGitShim(
        gitNukeShim(
          [
            'if [ "$1" = "update-ref" ] && [ "$2" = "--no-deref" ] && [ "$3" = "-d" ] && [ "$4" = "$KEIYAKU_RACE_REF" ] && [ ! -f "$KEIYAKU_RACE_DONE" ]; then',
            ': > "$KEIYAKU_RACE_DONE"',
            '"$KEIYAKU_REAL_GIT" update-ref "$KEIYAKU_RACE_REF" "$KEIYAKU_RACE_OID"',
            "fi",
          ].join("\n"),
        ),
        { KEIYAKU_CALLS: calls, KEIYAKU_RACE_DONE: raced, KEIYAKU_RACE_REF: racedRef, KEIYAKU_RACE_OID: moved },
        (gitPath) => nukeGit(world, gitPath),
      ),
    );
    assert.equal(refPresent(raw, "refs/heads/keiyaku-state"), false);
    assert.equal(refPresent(raw, racedRef), true);
    assert.equal(refPresent(raw, "refs/heads/business-branch"), true);
    await nukeGit(world);
    for (const ref of ownedRefs) assert.equal(refPresent(raw, ref), false, ref);
    assert.equal(refPresent(raw, "refs/heads/business-branch"), true);
  } finally {
    rmSync(raw.path, { recursive: true, force: true });
  }
});

test("Git nuke retains an unregistered appointed path whose admin is foreign", async () => {
  const raw = makeGitRepository();
  raw.run(["commit", "--allow-empty", "--quiet", "-m", "initial"]);
  const world = await World.at(raw.path);
  const repository = await repositoryAt(world);
  const contract = contractId("kei/nuke-foreign-admin");
  const register = await appointManagedWorktrees(repository, [contract]);
  const path = worktreePath(repository, register.get(contract)!);
  const foreign = makeGitRepository();
  foreign.run(["commit", "--allow-empty", "--quiet", "-m", "foreign"]);
  foreign.run(["worktree", "add", "--quiet", "--detach", path, "HEAD"]);
  writeFileSync(join(path, "keep.txt"), "foreign\n");
  raw.run(["update-ref", "refs/heads/keiyaku-state", "HEAD"]);
  try {
    await assert.rejects(() => nukeGit(world), /managed Place path has foreign custody/u);
    assert.equal(existsSync(path), true);
    assert.equal(readFileSync(join(path, "keep.txt"), "utf8"), "foreign\n");
    assert.equal(existsSync(placeRegisterPath(repository)), true);
    assert.equal(refPresent(raw, "refs/heads/keiyaku-state"), false);
  } finally {
    foreign.run(["worktree", "remove", "--force", path]);
    rmSync(foreign.path, { recursive: true, force: true });
    rmSync(raw.path, { recursive: true, force: true });
  }
});

test("CLI nuke confirmation refusal is stdout exit 1 with labeled recovery facts", async () => {
  const world = await testWorld();
  const { exit, stdout, stderr } = await captureOutput(async () => {
    try {
      return await main(["-C", world, "nuke"]);
    } finally {
      rmSync(world, { recursive: true, force: true });
    }
  });
  assert.equal(exit, 1);
  assert.match(stdout, /^× nuke refused$/mu);
  assert.match(stdout, /^  reason  confirmation required$/mu);
  assert.match(stdout, /^  world  /mu);
  assert.match(stdout, /^  option  keiyaku nuke --confirm /mu);
  assert.equal(stderr, "");
});

test("native reset awaits independent removals and keeps their counts on an exceptional owner retirement", async () => {
  const { nukeWithGit } = await import("../src/library/nuke.js");
  const { KeiyakuError } = await import("../src/index.js");
  const fixture = await gitNukeFixture({ foreign: false });
  const { raw, world } = fixture;
  const original = new TypeError("reset owner retirement bug");
  try {
    raw.run(["update-ref", "-d", "refs/heads/keiyaku-state"]);
    const debt = await Debts.of(world).add({ title: "Independent reset owner" });
    assert.ok(debt.kind === "accepted");
    await assert.rejects(
      nukeWithGit(
        { world, confirm: world },
        {
          onPrivateStateSeatClose: () => {
            throw original;
          },
        },
      ),
      (error: unknown) => {
        assert.ok(error instanceof KeiyakuError);
        assert.equal(error.category, "internal");
        assert.equal(error.cause, original);
        assert.ok(error.reset?.kind === "failed");
        assert.equal(error.reset.refs, 2);
        assert.equal(error.reset.worktrees, 1);
        assert.equal(error.reset.debts, 1);
        return true;
      },
    );
    assert.deepEqual(await Debts.of(world).debt(debt.id).read(), { kind: "missing", id: debt.id });
    assert.equal(existsSync(fixture.managedPath), false);
    assert.equal(refPresent(raw, "refs/keiyaku/delivery/nuke-managed"), false);
    assert.equal(refPresent(raw, "refs/heads/business-branch"), true);
  } finally {
    rmSync(world, { recursive: true, force: true });
  }
});
