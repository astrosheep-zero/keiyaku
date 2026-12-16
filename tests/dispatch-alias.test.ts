import { isKeiyakuError } from "../src/errors.js";
import { temporaryDirectory } from "./support/process.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { moveAlias, readAliases } from "../src/alias/index.js";
import { parseAkumaId, type AkumaId } from "../src/akuma/identity.js";
import { acquireSqliteTransactionLock } from "../src/coordination/sqlite-transaction-lock.js";
import { contractId } from "../src/core/facts/types.js";
import { observeDispatchAssociations, observeDispatchesAt, publishDispatch, readDispatch, readDispatches } from "../src/dispatch/index.js";
import { withGitDecodeChannel, withGitReadObservation } from "../src/git/read-observation.js";

import { isolateUserHome } from "./support/user-home.js";
import {
  GIT_FORMAT_BYTES,
  GIT_REF,
  readGitPaths,
  repositoryAt,
  updateGitTree,
  updateRefsAtomically,
  writeBlob,
  writeStateCommit,
} from "../src/git/repository.js";
import type { GitRepository } from "../src/git/process.js";
import { parseAkumaAlias } from "../src/identity/selector.js";
import type { WorldRoot } from "../src/world.js";
import { makeGitRepository, waitForFile } from "./support/git.js";

isolateUserHome();

test("Dispatch publishes one immutable association and preserves its first timestamp", async () => {
  const raw = makeGitRepository();
  const repository = await repositoryAt(raw.path);
  const akuma = parseAkumaId("aku/worker/1234abcd").id;
  const owner = contractId("kei/dispatch-owner");

  assert.equal(await readDispatch(repository, akuma), null);
  const first = await publishDispatch({ repository, akumaId: akuma, contractId: owner });
  assert.ok(first.kind === "dispatched", 'expected first.kind = "dispatched"');
  assert.deepEqual(await readDispatch(repository, akuma), first.dispatch);
  assert.deepEqual(await readDispatches(repository), [first.dispatch]);

  const repeated = await publishDispatch({ repository, akumaId: akuma, contractId: owner });
  assert.deepEqual(repeated, first);
  const conflict = await publishDispatch({
    repository,
    akumaId: akuma,
    contractId: contractId("kei/other-owner"),
  });
  assert.deepEqual(conflict, {
    kind: "failed",
    failure: { kind: "conflict", current: first.dispatch },
  });
});

test("an interrupted real Git CAS confirms the originally published Dispatch", { timeout: 20_000 }, async () => {
  const raw = makeGitRepository();
  const repository = await repositoryAt(raw.path);
  const marker = join(raw.path, "ref-committed");
  const hook = join(repository.commonDirectory, "hooks", "reference-transaction");
  mkdirSync(join(repository.commonDirectory, "hooks"), { recursive: true });
  writeFileSync(hook, `#!/bin/sh\nif [ "$1" = committed ]; then\n  : > ${JSON.stringify(marker.replaceAll("\\", "/"))}\n  sleep 30\nfi\n`, { mode: 0o755 });
  const signal = new AbortController();
  const akumaId = parseAkumaId("aku/worker/1212abcd").id;
  const owner = contractId("kei/cas-read-back");
  const offer = publishDispatch({ repository: { ...repository, signal: signal.signal }, akumaId, contractId: owner, callerWait: true });
  void offer.catch(() => undefined);
  try {
    await Promise.race([waitForFile(marker, 10_000), offer.then(() => assert.fail("CAS settled before the committed hook"))]);
    signal.abort(new Error("caller stopped after the ref transaction committed"));
    // The operation's own read-back confirms its exact original offer; an independent read sees the same durable fact.
    const published = await offer;
    assert.ok(published.kind === "dispatched", 'expected published.kind = "dispatched"');
    const retained = await readDispatch(repository, akumaId);
    assert.deepEqual(retained, published.dispatch);
    assert.equal(retained?.contractId, owner);
    assert.deepEqual(await readDispatches(repository), [retained]);
  } finally {
    if (!signal.signal.aborted) signal.abort(new Error("caller stopped after the ref transaction committed"));
  }
});

test("Alias moves are serialized, canonical, and expose the previous target", async (context) => {
  const world = temporaryDirectory(context, "keiyaku-alias-") as WorldRoot;
  const alpha = parseAkumaAlias("@alpha");
  const beta = parseAkumaAlias("@beta");
  const first = parseAkumaId("aku/worker/11111111").id;
  const second = parseAkumaId("aku/reviewer/22222222").id;
  await Promise.all([
    moveAlias({ world, alias: beta, akumaId: second }),
    moveAlias({ world, alias: alpha, akumaId: first }),
  ]);
  assert.deepEqual(await readAliases(world), [
    { alias: alpha, akumaId: first },
    { alias: beta, akumaId: second },
  ]);
  assert.equal(
    readFileSync(join(world, ".keiyaku", "akuma", "alias.json"), "utf8"),
    '{"version":1,"aliases":{"@alpha":"aku/worker/11111111","@beta":"aku/reviewer/22222222"}}\n',
  );

  assert.deepEqual(await moveAlias({ world, alias: alpha, akumaId: second }), {
    alias: { alias: alpha, akumaId: second },
    previous: first,
  });
  const held = await acquireSqliteTransactionLock({ path: join(world, ".keiyaku", "locks", "akuma-alias.sqlite"), mode: "immediate" });
  try {
    const signal = AbortSignal.timeout(50);
    await assert.rejects(moveAlias({ world, alias: alpha, akumaId: first, signal }), (error: unknown) => error === signal.reason);
    assert.deepEqual(await readAliases(world), [
      { alias: alpha, akumaId: second },
      { alias: beta, akumaId: second },
    ]);
  } finally {
    held.close();
  }
});

test("existing noncanonical alias spelling stays readable but cannot be newly assigned", async (context) => {
  const world = temporaryDirectory(context, "keiyaku-legacy-alias-") as WorldRoot;
  const directory = join(world, ".keiyaku", "akuma");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "alias.json"), '{"version":1,"aliases":{"@old--":"aku/worker/11111111"}}\n');
  assert.deepEqual(await readAliases(world), [{ alias: "@old--", akumaId: parseAkumaId("aku/worker/11111111").id }]);
  await assert.rejects(
    moveAlias({
      world,
      alias: "@old--" as ReturnType<typeof parseAkumaAlias>,
      akumaId: parseAkumaId("aku/worker/22222222").id,
    }),
    /normalized Akuma name/u,
  );
});

test("Alias corruption is visible instead of becoming an empty authority", async (context) => {
  const world = temporaryDirectory(context, "keiyaku-alias-corrupt-") as WorldRoot;
  const directory = join(world, ".keiyaku", "akuma");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "alias.json"), '{"version":1,"aliases":{"@bad":"not-an-aku"}}\n');
  await assert.rejects(readAliases(world), (error: unknown) => isKeiyakuError(error, "authority-corruption"));
});

function dispatchPathFor(akumaId: AkumaId): string {
  return `dispatch/${createHash("sha256").update(akumaId).digest("hex")}.json`;
}

/** Overwrite one durable Dispatch fact with the given bytes, keeping the rest of the state tree. */
async function overwriteDispatchFact(repository: GitRepository, akumaId: AkumaId, bytes: string): Promise<void> {
  const snapshot = await readGitPaths(repository, []);
  const blob = await writeBlob(repository, Buffer.from(bytes));
  const tree = await updateGitTree(repository, snapshot.tree, new Map([[dispatchPathFor(akumaId), { oid: blob }]]));
  const commit = await writeStateCommit({
    repository,
    tree,
    parent: snapshot.commit,
    message: `overwrite ${akumaId}`,
    at: new Date().toISOString(),
  });
  assert.deepEqual(
    await updateRefsAtomically(repository, [{ ref: GIT_REF, newOid: commit, expectedOid: snapshot.commit }]),
    { kind: "published" },
  );
}

const ASSOCIATION_IDS = [
  parseAkumaId("aku/worker/00000001").id,
  parseAkumaId("aku/reviewer/00000002").id,
  parseAkumaId("aku/worker/00000003").id,
] as const;

function completeObservation(repository: GitRepository) {
  return withGitDecodeChannel(repository, (channel) => withGitReadObservation(repository, channel, observeDispatchesAt));
}

test("complete observation retains canonical Dispatches while strict reads and writes refuse bad slots", async () => {
  const raw = makeGitRepository();
  const repository = await repositoryAt(raw.path);
  const owner = contractId("kei/strict-members");
  const [first, obsolete, last] = ASSOCIATION_IDS;
  const missing = parseAkumaId("aku/worker/00000004").id;
  const wrong = parseAkumaId("aku/worker/00000005").id;
  assert.equal((await publishDispatch({ repository, akumaId: last, contractId: owner })).kind, "dispatched");
  await overwriteDispatchFact(
    repository,
    obsolete,
    `${JSON.stringify({ akuId: obsolete, contractId: "kei/unrelated", dispatchedAt: "2026-08-09T00:00:00.000Z" })}\n`,
  );
  assert.equal((await publishDispatch({ repository, akumaId: first, contractId: owner })).kind, "dispatched");
  await overwriteDispatchFact(repository, wrong, "replaced blob\n");
  const wrongOid = raw.run(["rev-parse", `${GIT_REF}:${dispatchPathFor(wrong)}`]).trim();
  const treeOid = raw.run(["mktree"], "").trim();
  const snapshot = await readGitPaths(repository, []);
  const missingOid = raw.run(["hash-object", "--stdin"], "not written\n").trim();
  const leaves = raw.run(["ls-tree", "-z", `${GIT_REF}:dispatch`]);
  const dispatchTree = raw.run(["mktree", "--missing", "-z"],
    `${leaves}100644 blob ${missingOid}\t${dispatchPathFor(missing).slice("dispatch/".length)}\0`,
  ).trim();
  const root = raw.run(["ls-tree", "-z", GIT_REF]).split("\0").filter((entry) => entry && !entry.endsWith("\tdispatch"));
  const tree = raw.run(["mktree", "-z"], [...root, `040000 tree ${dispatchTree}\tdispatch`, ""].join("\0")).trim();
  const commit = await writeStateCommit({ repository, tree, parent: snapshot.commit });
  assert.equal((await updateRefsAtomically(repository, [{ ref: GIT_REF, newOid: commit, expectedOid: snapshot.commit }])).kind, "published");
  raw.run(["replace", "-f", wrongOid, treeOid]);

  const complete = await completeObservation(repository);
  assert.deepEqual(complete.facts.map(({ akumaId }) => akumaId), [first, last]);
  assert.equal(complete.partial?.count, 3);
  assert.equal(complete.partial?.category, "authority-corruption");
  assert.deepEqual(await completeObservation(repository), complete);
  const bad = [
    [obsolete, "invalid fields"],
    [missing, "missing Dispatch Git object"],
    [wrong, "not a blob"],
  ] as const;
  const earliest = [...bad].sort(([left], [right]) => dispatchPathFor(left).localeCompare(dispatchPathFor(right)))[0]!;
  assert.ok(complete.partial?.diagnostic.includes(dispatchPathFor(earliest[0])));
  assert.ok(complete.partial?.diagnostic.includes(earliest[1]));
  const targeted = await observeDispatchAssociations(repository, [first, ...bad.map(([id]) => id), last]);
  for (const [id, reason] of bad) {
    const corrupt = (error: unknown) => isKeiyakuError(error, "authority-corruption") && error.message.includes(reason);
    await assert.rejects(readDispatch(repository, id), corrupt);
    await assert.rejects(publishDispatch({ repository, akumaId: id, contractId: owner }), corrupt);
    const failed = targeted.get(id);
    assert.ok(failed?.kind === "failed" && failed.diagnostic.includes(reason));
  }
  assert.deepEqual(targeted.get(last), { kind: "associated", contractId: owner });
  await assert.rejects(readDispatches(repository), (error: unknown) => isKeiyakuError(error, "authority-corruption"));
});

test("a Dispatch directory occupying a slot counts once, empty or populated", async () => {
  const raw = makeGitRepository();
  const repository = await repositoryAt(raw.path);
  const [emptySlot, absent, populatedSlot] = ASSOCIATION_IDS;
  const owner = contractId("kei/tree-occupied");
  const timestamp = "2026-08-09T00:00:00.000Z";
  const empty = raw.run(["mktree"], "").trim();
  const blob = await writeBlob(repository, "not Dispatch\n");
  const populated = raw.run(["mktree"], `100644 blob ${blob}\tfirst.json\n100644 blob ${blob}\tsecond.json\n`).trim();
  const dispatch = raw.run(["mktree"], [
    `040000 tree ${empty}\t${dispatchPathFor(emptySlot).slice("dispatch/".length)}\n`,
    `040000 tree ${populated}\t${dispatchPathFor(populatedSlot).slice("dispatch/".length)}\n`,
  ].join("")).trim();
  const format = await writeBlob(repository, GIT_FORMAT_BYTES);
  const meta = raw.run(["mktree"], `100644 blob ${format}\tformat.json\n`).trim();
  const tree = raw.run(["mktree"], `040000 tree ${dispatch}\tdispatch\n040000 tree ${meta}\tmeta\n`).trim();
  const commit = await writeStateCommit({ repository, tree, parent: null, at: timestamp });
  assert.equal((await updateRefsAtomically(repository, [{ ref: GIT_REF, newOid: commit, expectedOid: null }])).kind, "published");

  const complete = await completeObservation(repository);
  assert.deepEqual(complete.facts, []);
  assert.equal(complete.partial?.count, 2);
  assert.match(complete.partial!.diagnostic, /Dispatch path is not a blob/u);
  const corrupt = (error: unknown) => isKeiyakuError(error, "authority-corruption") && error.message.includes(dispatchPathFor(emptySlot));
  await assert.rejects(readDispatch(repository, emptySlot), corrupt);
  await assert.rejects(publishDispatch({ repository, akumaId: emptySlot, contractId: owner }), corrupt);
  await assert.rejects(readDispatches(repository), (error: unknown) => isKeiyakuError(error, "authority-corruption"));
  const selected = await observeDispatchAssociations(repository, [emptySlot, absent]);
  assert.equal(selected.get(emptySlot)?.kind, "failed");
  assert.deepEqual(selected.get(absent), { kind: "none" });
});

test("a selected association read answers every requested identity from one targeted observation", async () => {
  const repository = await repositoryAt(makeGitRepository().path);
  const [first, second, third] = ASSOCIATION_IDS;
  const owner = contractId("kei/batch-owner");
  assert.equal((await publishDispatch({ repository, akumaId: second, contractId: owner })).kind, "dispatched");

  const associations = await observeDispatchAssociations(repository, [third, first, second, third]);
  assert.deepEqual(
    [...associations.keys()],
    [third, first, second],
    "the projection keeps the caller's deduplicated identity order",
  );
  assert.deepEqual(associations.get(first), { kind: "none" });
  assert.deepEqual(associations.get(second), { kind: "associated", contractId: owner });
  assert.deepEqual(associations.get(third), { kind: "none" });
  assert.deepEqual(
    [...(await observeDispatchAssociations(undefined, [first, second]))],
    [
      [first, { kind: "none" }],
      [second, { kind: "none" }],
    ],
  );
});

test("one malformed requested Dispatch fact fails only its own association", async () => {
  const repository = await repositoryAt(makeGitRepository().path);
  const [first, second, third] = ASSOCIATION_IDS;
  const owner = contractId("kei/batch-malformed");
  for (const akumaId of [first, second, third]) {
    assert.equal((await publishDispatch({ repository, akumaId, contractId: owner })).kind, "dispatched");
  }
  await overwriteDispatchFact(repository, second, '{"akumaId":"aku/worker/00000002","contractId":"kei/x"}\n');

  await assert.rejects(readDispatches(repository), (error: unknown) => isKeiyakuError(error, "authority-corruption"));
  const associations = await observeDispatchAssociations(repository, [first, second, third]);
  assert.deepEqual(associations.get(first), { kind: "associated", contractId: owner });
  assert.deepEqual(associations.get(third), { kind: "associated", contractId: owner });
  const failed = associations.get(second);
  assert.ok(failed?.kind === "failed", "the malformed fact is the only failed association");
  assert.match(failed.diagnostic, /Dispatch has invalid fields/u);
  assert.deepEqual(
    [...(await observeDispatchAssociations(repository, [first, third]))],
    [
      [first, { kind: "associated", contractId: owner }],
      [third, { kind: "associated", contractId: owner }],
    ],
  );
});
