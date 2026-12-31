import assert from "node:assert/strict";
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { KeiyakuError, nuke, World } from "../src/index.js";
import { main } from "../src/cli/main.js";
import { Debts } from "../src/debt/index.js";
import { contractId } from "../src/core/facts/types.js";
import { nukeGit } from "../src/git/nuke.js";
import { repositoryAt } from "../src/git/repository.js";
import { worktreePath } from "../src/git/workspace.js";
import { createProviderAttempt } from "../src/akuma/provider.js";
import { attributionDbPath, recordAction } from "../src/attribution/index.js";
import { classifyVerb } from "../src/library/keiyaku-verbs.js";
import { nukeWithGit } from "../src/library/nuke.js";
import { appointManagedWorktrees } from "../src/workspace-place.js";
import { makeGitRepository, withGitShim } from "./support/git.js";
import { bornBody, bornDirectAkuma, driveWithTell } from "./support/akuma-fixtures.js";
import { bornWorld, fixtureAdapter } from "./support/akuma-tell.js";
import { deferred, temporaryDirectory } from "./support/process.js";
import { captureOutput } from "./support/cli-fixtures.js";
import { isolateUserHome } from "./support/user-home.js";

isolateUserHome();

const STATE = "refs/heads/keiyaku-state";
const DELIVERY = "refs/keiyaku/delivery/nuke-managed";
const AT = "2026-08-19T00:00:00.000Z";

async function resetFixture() {
  const raw = makeGitRepository();
  raw.run(["commit", "--allow-empty", "--quiet", "-m", "initial"]);
  const world = await World.at(raw.path);
  const repository = await repositoryAt(world);
  const managed = contractId("kei/nuke-managed");
  const places = await appointManagedWorktrees(repository, [managed]);
  const managedPath = worktreePath(repository, places.get(managed)!);
  raw.run(["worktree", "add", "--detach", managedPath, "HEAD"]);
  raw.run(["branch", "business"]);
  for (const ref of [STATE, DELIVERY]) raw.run(["update-ref", ref, "HEAD"]);
  const debt = await Debts.of(world).add({ title: "Reset fixture debt" });
  assert.ok(debt.kind === "accepted");
  return { raw, world, managedPath, debt: Debts.of(world).debt(debt.id) };
}

function refPresent(raw: ReturnType<typeof makeGitRepository>, ref: string): boolean {
  return raw.run(["for-each-ref", "--format=%(refname)", ref]).trim() === ref;
}

async function runningAkuma(t: TestContext, world: string) {
  const target = await bornWorld(world, "3456cdef");
  const ready = deferred();
  const stopped = deferred();
  const stop = async () => stopped.resolve();
  const provider = fixtureAdapter((input) => createProviderAttempt(input.signal, async (custody) => {
    custody.own({ closed: stopped.promise, abort: stop, forceDispose: stop });
    return {
      admission: { fence: "reset-writer" },
      events: {
        async *[Symbol.asyncIterator]() {
          ready.resolve();
          await stopped.promise;
        },
      },
      completion: stopped.promise.then(() => ({ kind: "failed" as const, diagnostic: "stopped" })),
    };
  }));
  const body = driveWithTell({ paths: target.allocated.paths }, "keep working", provider, { now: () => AT });
  const release = () => stopped.resolve();
  t.signal.addEventListener("abort", release, { once: true });
  t.after(async () => {
    release();
    await body;
  });
  await Promise.race([ready.promise, body.then(() => assert.fail("Body stopped before reset"))]);
  return { paths: target.allocated.paths, body };
}

test("nuke refuses missing and mismatched confirmation before any owner effect", async () => {
  const { raw, world, managedPath, debt } = await resetFixture();
  const { exit, stdout, stderr } = await captureOutput(() => main(["-C", world, "nuke"]));
  assert.equal(exit, 1);
  assert.match(stdout, /confirmation required/u);
  assert.match(stdout, /option  keiyaku nuke --confirm /u);
  assert.equal(stderr, "");
  assert.equal((await nuke({ world, confirm: join(world, "other") })).kind, "refused");
  assert.ok(refPresent(raw, STATE));
  assert.ok(existsSync(managedPath));
  assert.equal((await debt.read()).kind, "present");
});

test("confirmed reset stops live writers and removes only owned state", { timeout: 15_000 }, async (t) => {
  const { raw, world, managedPath, debt } = await resetFixture();
  const foreign = join(temporaryDirectory(t, "foreign-checkout-"), "checkout");
  raw.run(["worktree", "add", "--detach", foreign, "HEAD"]);
  const { paths, body } = await runningAkuma(t, world);
  const idle = await bornDirectAkuma({ root: world, akumaName: "worker", draw: "10000001", createdAt: AT });
  idle.leash.release();
  const settings = join(world, ".keiyaku", "settings.json");
  const unmanaged = [join(paths.directory, "unknown.bin"), join(foreign, "keep.txt")];
  writeFileSync(settings, '{"project":true}\n');
  for (const path of unmanaged) writeFileSync(path, "retained\n");
  const attribution = attributionDbPath(world);
  await recordAction(world, { entityId: "kei/nuke-managed", action: "bind", at: AT });
  const companions = [`${attribution}-wal`, `${attribution}-shm`];
  for (const path of companions) writeFileSync(path, "retained SQLite companion");

  assert.deepEqual(await nuke({ world, confirm: world }), {
    kind: "reset", refs: 2, worktrees: 1, debts: 1, akumas: 2,
  });
  await body;
  for (const path of [paths.heart, paths.leash, idle.paths.directory, managedPath, attribution, ...companions]) {
    assert.equal(existsSync(path), false, path);
  }
  assert.equal((await debt.read()).kind, "missing");
  assert.ok(!refPresent(raw, STATE) && !refPresent(raw, DELIVERY));
  assert.ok(refPresent(raw, "refs/heads/business"));
  assert.equal(readFileSync(settings, "utf8"), '{"project":true}\n');
  for (const path of unmanaged) assert.equal(readFileSync(path, "utf8"), "retained\n");
  assert.deepEqual(await nuke({ world, confirm: world }), { kind: "reset" });
});

test("reset removes attribution in a World without Git or other product facts", async (t) => {
  const world = await World.at(temporaryDirectory(t, "attribution-reset-"));
  await recordAction(world, { entityId: "debt/example", action: "debt.add", at: AT });
  assert.deepEqual(await nuke({ world, confirm: world }), { kind: "reset" });
  assert.equal(existsSync(attributionDbPath(world)), false);
});

test("failure to stop a live writer leaves all owners' state untouched", async (t) => {
  const { raw, world, managedPath, debt } = await resetFixture();
  const { allocated, holder } = await bornBody(world, "deadbeef", AT);
  t.after(() => holder.release());
  const attribution = attributionDbPath(world);
  await recordAction(world, { entityId: "kei/nuke-managed", action: "bind", at: AT });
  const result = await nuke({ world, confirm: world });
  assert.ok(result.kind === "failed");
  assert.match(result.errors.join("\n"), /could not be stopped/u);
  assert.equal(classifyVerb("nuke", { kind: "returned", value: result }), "retryable");
  assert.equal(result.refs, undefined);
  assert.equal(result.worktrees, undefined);
  assert.equal(result.debts, undefined);
  assert.ok(refPresent(raw, STATE));
  assert.ok(existsSync(managedPath));
  assert.ok(existsSync(allocated.paths.heart));
  assert.ok(existsSync(attribution));
  assert.equal((await debt.read()).kind, "present");
});

test("reset with missing Akuma leash refuses before deleting any prepared custody", async () => {
  const { world, debt } = await resetFixture();
  const first = await bornDirectAkuma({ root: world, akumaName: "worker", draw: "10000001", createdAt: AT });
  first.leash.release();
  const second = await bornDirectAkuma({ root: world, akumaName: "worker", draw: "10000002", createdAt: AT });
  second.leash.release();
  const moved = `${second.paths.leash}.old`;
  renameSync(second.paths.leash, moved);
  const failed = await nuke({ world, confirm: world });
  assert.ok(failed.kind === "failed");
  assert.match(failed.errors[0], /has no leash/u);
  assert.ok(existsSync(first.paths.heart) && existsSync(second.paths.heart));
  assert.equal((await debt.read()).kind, "present");
  renameSync(moved, second.paths.leash);
  const retried = await nuke({ world, confirm: world });
  assert.ok(retried.kind === "reset");
  assert.equal(retried.akumas, 2, "the refusal must release earlier leashes");
});

test("reset needs the remaining leash even when the Heart is absent", async (t) => {
  const world = await World.at(temporaryDirectory(t, "missing-heart-reset-"));
  const { paths, leash } = await bornDirectAkuma({ root: world, akumaName: "worker", draw: "10000001", createdAt: AT });
  try {
    unlinkSync(paths.heart);
    const failed = await nuke({ world, confirm: world });
    assert.ok(failed.kind === "failed");
    assert.match(failed.errors[0], /could not be verified stopped/u);
    assert.ok(existsSync(paths.leash));
  } finally {
    leash.release();
  }
  assert.deepEqual(await nuke({ world, confirm: world }), { kind: "reset", akumas: 1 });
  assert.equal(existsSync(paths.directory), false);
});

test("reset retains foreign custody at an appointed path and reports independent removals", async () => {
  const { raw, world, managedPath, debt } = await resetFixture();
  raw.run(["worktree", "remove", "--force", managedPath]);
  const foreign = makeGitRepository();
  foreign.run(["commit", "--allow-empty", "--quiet", "-m", "foreign"]);
  foreign.run(["worktree", "add", "--detach", managedPath, "HEAD"]);
  const byte = join(managedPath, "keep.txt");
  writeFileSync(byte, "foreign\n");
  const result = await nuke({ world, confirm: world });
  assert.ok(result.kind === "failed");
  assert.deepEqual(result.errors, [`git: managed Place path has foreign custody: ${managedPath}`]);
  assert.equal(result.refs, 1);
  assert.equal(result.worktrees, 0);
  assert.equal(result.debts, 1);
  assert.equal(classifyVerb("nuke", { kind: "returned", value: result }), "retryable");
  assert.equal((await debt.read()).kind, "missing");
  assert.ok(!refPresent(raw, STATE) && refPresent(raw, DELIVERY));
  assert.equal(readFileSync(byte, "utf8"), "foreign\n");
  foreign.run(["worktree", "remove", "--force", managedPath]);
});

test("Git reset preserves concurrently moved references and can retry", async (t) => {
  for (const ref of [STATE, DELIVERY]) {
    const { raw, world, managedPath } = await resetFixture();
    const raced = join(temporaryDirectory(t, "nuke-ref-race-"), "raced");
    raw.run(["commit", "--allow-empty", "--quiet", "-m", "moved-ref"]);
    const moved = raw.run(["rev-parse", "HEAD"]).trim();
    await assert.rejects(() => withGitShim(
      `
      if [ "$1" = update-ref ] && [ "$2" = --no-deref ] && [ "$3" = -d ] &&
         [ "$4" = "$KEIYAKU_RACE_REF" ] && [ ! -f "$KEIYAKU_RACE_DONE" ]; then
        : > "$KEIYAKU_RACE_DONE"
        "$KEIYAKU_REAL_GIT" update-ref "$KEIYAKU_RACE_REF" "$KEIYAKU_RACE_OID"
      fi
      exec "$KEIYAKU_REAL_GIT" "$@"
      `,
      { KEIYAKU_RACE_REF: ref, KEIYAKU_RACE_DONE: raced, KEIYAKU_RACE_OID: moved },
      (gitPath) => nukeGit(world, gitPath),
    ));
    assert.equal(raw.run(["rev-parse", ref]).trim(), moved);
    assert.ok(refPresent(raw, DELIVERY));
    assert.equal(existsSync(managedPath), ref === STATE, "state CAS must win before topology can move");
    assert.equal(refPresent(raw, STATE), ref === STATE);
    await nukeGit(world);
    assert.ok(!existsSync(managedPath) && !refPresent(raw, ref));
    assert.ok(refPresent(raw, "refs/heads/business"));
  }
});

test("native reset awaits independent removals and keeps their counts on an exceptional owner retirement", async () => {
  const { raw, world, managedPath, debt } = await resetFixture();
  const original = new TypeError("reset owner retirement bug");
  raw.run(["update-ref", "-d", STATE]);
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
      assert.equal(error.reset.refs, 1);
      assert.equal(error.reset.worktrees, 1);
      assert.equal(error.reset.debts, 1);
      return true;
    },
  );
  assert.equal((await debt.read()).kind, "missing");
  assert.equal(existsSync(managedPath), false);
  assert.equal(refPresent(raw, DELIVERY), false);
  assert.equal(refPresent(raw, "refs/heads/business"), true);
});
