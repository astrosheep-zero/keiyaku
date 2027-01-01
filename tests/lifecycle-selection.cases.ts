import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Akumas, Keis, Keiyaku, Repo, World, type AkumaList } from "../src/index.js";
import { HeldAkumaLeash } from "../src/akuma/heart/index.js";
import { allocatedHeart, bornDirectAkuma, bornLineageAkuma } from "./support/akuma-fixtures.js";
import { cliJson } from "./support/cli-fixtures.js";
import { withGitShim } from "./support/git.js";
import { accepted, document, repositoryWithMain } from "./support/library-verbs.js";
import { temporaryDirectory } from "./support/process.js";
import { isolateUserHome } from "./support/user-home.js";

isolateUserHome();

test("Contract catalogues filter settled lifecycle before the bound", async () => {
  const repository = repositoryWithMain();
  const contracts = Keis.of(await Repo.at(repository.path));
  const bind = async () => accepted(await contracts.bind({ terms: document(), target: null, gates: [] })).kei;
  const claimed = await bind();
  accepted(await claimed.deliver());
  const abandoned = await bind();
  accepted(await abandoned.abandon());
  const active = await bind();
  assert.deepEqual((await contracts.list()).rows?.map(row => row.id), [active.id]);

  const trace = join(repository.path, ".git", "catalogue-selection-trace");
  await withGitShim(
    'printf "%s\\n" "$*" >> "$KEIYAKU_SELECTION_TRACE"\nexec "$KEIYAKU_REAL_GIT" "$@"',
    { KEIYAKU_SELECTION_TRACE: trace },
    async (gitPath) => {
      const traced = Keis.of(await Repo.at(repository.path, { gitPath }));
      writeFileSync(trace, "");
      const settled = await traced.list({ selection: "settled" });
      assert.deepEqual(new Map(settled.rows?.map(row => [row.id, row.phase])), new Map([
        [claimed.id, "claimed"], [abandoned.id, "abandoned"],
      ]));
      assert.doesNotMatch(readFileSync(trace, "utf8"), /status --porcelain|rev-list|worktree list/u);
      const bounded = await traced.list({ selection: "settled", limit: 1 });
      assert.deepEqual(bounded.rows, settled.rows?.slice(0, 1));
      assert.equal(bounded.more, true);
    },
  );
  await assert.rejects(contracts.list({ selection: "closed" } as never), /selection must be active, settled, or all/u);
});

test("Akuma lifecycle selection filters before the bound and intersects caller descendants", async (t) => {
  const root = await World.at(temporaryDirectory(t, "akuma-lifecycle-selection-"));
  const world = Akumas.of(root);
  const caller = { kind: "external", integration: "selection-test", id: "root" } as const;
  const at = "2026-08-09T00:00:00.000Z";
  const lineage = { root, akumaName: "worker", caller };
  const asleep = await bornLineageAkuma({ ...lineage, draw: "00000001", createdAt: "2026-08-10T00:00:00.000Z" });
  const newerAsleep = await bornLineageAkuma({ ...lineage, draw: "00000002", createdAt: "2026-08-11T00:00:00.000Z" });
  const untidy = await bornDirectAkuma({
    ...lineage, draw: "00000003", createdAt: at,
    caller: { kind: "akuma", world: root, akumaId: asleep.id },
  });
  try {
    await untidy.leash.recordBody(untidy.paths, { leashTakenAt: at });
  } finally {
    untidy.leash.release();
  }
  const unborn = await allocatedHeart(root, "worker", "00000004");
  const stillborn = await allocatedHeart(root, "worker", "00000005");
  const seal = (await HeldAkumaLeash.try(stillborn.paths))!;
  try {
    await seal.sealIfUnborn(stillborn.paths, { evidence: "fixture birth failed", at });
  } finally {
    seal.release();
  }

  const running = await bornDirectAkuma({ ...lineage, draw: "00000006", createdAt: at });
  t.after(() => running.leash.release());
  await running.leash.recordBody(running.paths, { leashTakenAt: at });

  const recent = await world.list();
  assert.deepEqual(recent.rows?.slice(0, 3).map(row => [row.id, row.life]), [
    [running.id, "running"], [newerAsleep.id, "asleep"], [asleep.id, "asleep"],
  ]);
  assert.equal(recent.rows?.length, 6);
  const active = await world.list({ selection: "active", limit: 1 });
  assert.deepEqual(active.rows?.map(row => [row.id, row.life]), [[running.id, "running"]]);
  assert.equal(active.more, true, "unborn allocations are also active");
  const mine = await world.list({ caller, selection: "active", limit: 1 });
  assert.deepEqual(mine.rows?.map(row => row.id), [running.id]);
  assert.equal(mine.more, undefined, "settled and faulted descendants are not active");
  const settled = await world.list({ selection: "settled", limit: 2 });
  assert.deepEqual(settled.rows?.map(row => row.id), [newerAsleep.id, asleep.id]);
  assert.equal(settled.more, true, "stillborn is also settled");
  const settledMine = await world.list({ caller, selection: "settled" });
  assert.deepEqual(settledMine.rows?.map(row => row.id), [newerAsleep.id, asleep.id]);
  assert.deepEqual((await world.list({ caller })).rows?.map(row => row.id), [running.id, newerAsleep.id, asleep.id, untidy.id]);
  assert.equal(settledMine.more, undefined);
  assert.deepEqual((await world.list({ selection: "all" })).rows, recent.rows);

  const listed = await cliJson<AkumaList>(["-C", root, "ls", "aku", "--limit", "3"], { environment: {} });
  assert.equal(listed.exit, 0, listed.stderr);
  assert.deepEqual(listed.value.rows, recent.rows?.slice(0, 3));
  assert.equal(listed.value.more, true);
  const activeCli = await cliJson<AkumaList>(["-C", root, "ls", "aku", "--active"], { environment: {} });
  assert.equal(activeCli.exit, 0, activeCli.stderr);
  assert.deepEqual(activeCli.value.rows?.map(row => row.id), [running.id, unborn.id]);

  const facet = Keiyaku.for({ cwd: root, environment: { KEIYAKU_EXTERNAL_CALLER: `${caller.integration}:${caller.id}` } });
  const selected = await facet.ls({ selector: "aku/", mine: true, lifecycle: "settled", limit: 1 });
  assert.ok(selected.kind === "akuma-catalogue");
  assert.deepEqual(selected.rows, settledMine.rows?.slice(0, 1));
  assert.equal(selected.more, true);
  await assert.rejects(world.list({ selection: "closed" } as never), /selection must be active, settled, or all/u);
});
