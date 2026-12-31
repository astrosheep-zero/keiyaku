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
  GIT_REF,
  publishPrivateState,
  readGitPaths,
  repositoryAt,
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
  const conflict = await publishDispatch({ repository, akumaId: akuma, contractId: contractId("kei/other-owner") });
  assert.deepEqual(conflict, { kind: "failed", failure: { kind: "conflict", current: first.dispatch } });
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

test("Alias moves serialize and stay canonical while legacy spelling and corrupt mappings remain explicit", async (context) => {
  const world = temporaryDirectory(context, "keiyaku-alias-") as WorldRoot;
  const alpha = parseAkumaAlias("@alpha");
  const beta = parseAkumaAlias("@beta");
  const first = parseAkumaId("aku/worker/11111111").id;
  const second = parseAkumaId("aku/reviewer/22222222").id;
  await Promise.all([moveAlias({ world, alias: beta, akumaId: second }), moveAlias({ world, alias: alpha, akumaId: first })]);
  assert.deepEqual(await readAliases(world), [{ alias: alpha, akumaId: first }, { alias: beta, akumaId: second }]);
  assert.equal(readFileSync(join(world, ".keiyaku", "akuma", "alias.json"), "utf8"), '{"version":1,"aliases":{"@alpha":"aku/worker/11111111","@beta":"aku/reviewer/22222222"}}\n');
  assert.deepEqual(await moveAlias({ world, alias: alpha, akumaId: second }), { alias: { alias: alpha, akumaId: second }, previous: first });
  const held = await acquireSqliteTransactionLock({ path: join(world, ".keiyaku", "locks", "akuma-alias.sqlite"), mode: "immediate" });
  try {
    const signal = AbortSignal.timeout(50);
    await assert.rejects(moveAlias({ world, alias: alpha, akumaId: first, signal }), (error: unknown) => error === signal.reason);
    assert.deepEqual(await readAliases(world), [{ alias: alpha, akumaId: second }, { alias: beta, akumaId: second }]);
  } finally {
    held.close();
  }
  const file = join(world, ".keiyaku", "akuma", "alias.json");
  writeFileSync(file, '{"version":1,"aliases":{"@old--":"aku/worker/11111111"}}\n');
  assert.deepEqual(await readAliases(world), [{ alias: "@old--", akumaId: first }]);
  await assert.rejects(moveAlias({ world, alias: "@old--" as ReturnType<typeof parseAkumaAlias>, akumaId: second }), /normalized Akuma name/u);
  writeFileSync(file, '{"version":1,"aliases":{"@bad":"not-an-aku"}}\n');
  await assert.rejects(readAliases(world), (error: unknown) => isKeiyakuError(error, "authority-corruption"));
});

function dispatchPathFor(akumaId: AkumaId): string {
  return `dispatch/${createHash("sha256").update(akumaId).digest("hex")}.json`;
}

/** Overwrite one durable Dispatch fact with the given bytes, keeping the rest of the state tree. */
async function overwriteDispatchFact(repository: GitRepository, akumaId: AkumaId, bytes: string): Promise<void> {
  const snapshot = await readGitPaths(repository, []);
  const blob = await writeBlob(repository, Buffer.from(bytes));
  const published = await publishPrivateState(repository, snapshot, new Map([[dispatchPathFor(akumaId), { oid: blob }]]));
  assert.equal(published.kind, "published");
}

const ASSOCIATION_IDS = [
  parseAkumaId("aku/worker/00000001").id,
  parseAkumaId("aku/reviewer/00000002").id,
  parseAkumaId("aku/worker/00000003").id,
] as const;

function completeObservation(repository: GitRepository) {
  return withGitDecodeChannel(repository, (channel) => withGitReadObservation(repository, channel, observeDispatchesAt));
}

test("complete observation keeps canonical Dispatches while strict reads and writes refuse bad slots and directory occupants", async () => {
  const raw = makeGitRepository();
  const repository = await repositoryAt(raw.path);
  const owner = contractId("kei/strict-members");
  const [first, obsolete, last] = ASSOCIATION_IDS;
  const missing = parseAkumaId("aku/worker/00000004").id;
  const wrong = parseAkumaId("aku/worker/00000005").id;
  const emptySlot = parseAkumaId("aku/worker/00000006").id;
  const populatedSlot = parseAkumaId("aku/worker/00000007").id;
  const absent = parseAkumaId("aku/worker/00000008").id;
  assert.equal((await publishDispatch({ repository, akumaId: last, contractId: owner })).kind, "dispatched");
  await overwriteDispatchFact(
    repository,
    obsolete,
    `${JSON.stringify({ akuId: obsolete, contractId: "kei/unrelated", dispatchedAt: "2026-08-09T00:00:00.000Z" })}\n`,
  );
  assert.equal((await publishDispatch({ repository, akumaId: first, contractId: owner })).kind, "dispatched");
  await overwriteDispatchFact(repository, wrong, "replaced blob\n");
  const wrongOid = raw.run(["rev-parse", `${GIT_REF}:${dispatchPathFor(wrong)}`]).trim();
  const emptyTree = raw.run(["mktree"], "").trim();
  const populatedBlob = await writeBlob(repository, "not Dispatch\n");
  const populatedTree = raw.run(["mktree"], `100644 blob ${populatedBlob}\tfirst.json\n100644 blob ${populatedBlob}\tsecond.json\n`).trim();
  const snapshot = await readGitPaths(repository, []);
  const missingOid = raw.run(["hash-object", "--stdin"], "not written\n").trim();
  const leaves = raw.run(["ls-tree", "-z", `${GIT_REF}:dispatch`]);
  const dispatchTree = raw.run(["mktree", "--missing", "-z"],
    `${leaves}100644 blob ${missingOid}\t${dispatchPathFor(missing).slice("dispatch/".length)}\0` +
    `040000 tree ${emptyTree}\t${dispatchPathFor(emptySlot).slice("dispatch/".length)}\0` +
    `040000 tree ${populatedTree}\t${dispatchPathFor(populatedSlot).slice("dispatch/".length)}\0`,
  ).trim();
  const root = raw.run(["ls-tree", "-z", GIT_REF]).split("\0").filter((entry) => entry && !entry.endsWith("\tdispatch"));
  const tree = raw.run(["mktree", "-z"], [...root, `040000 tree ${dispatchTree}\tdispatch`, ""].join("\0")).trim();
  const commit = await writeStateCommit({ repository, tree, parent: snapshot.commit });
  assert.equal((await updateRefsAtomically(repository, [{ ref: GIT_REF, newOid: commit, expectedOid: snapshot.commit }])).kind, "published");
  raw.run(["replace", "-f", wrongOid, emptyTree]);

  const complete = await completeObservation(repository);
  assert.deepEqual(complete.facts.map(({ akumaId }) => akumaId), [first, last]);
  assert.equal(complete.partial?.count, 5);
  assert.equal(complete.partial?.category, "authority-corruption");
  assert.match(complete.partial!.diagnostic, /Dispatch path is not a blob/u);
  assert.deepEqual(await completeObservation(repository), complete);
  const bad = [
    [obsolete, "invalid fields"],
    [missing, "missing Dispatch Git object"],
    [wrong, "not a blob"],
    [emptySlot, "Dispatch path is not a blob"],
    [populatedSlot, "Dispatch path is not a blob"],
  ] as const;
  const earliest = [...bad].sort(([left], [right]) => dispatchPathFor(left).localeCompare(dispatchPathFor(right)))[0]!;
  assert.ok(complete.partial?.diagnostic.includes(dispatchPathFor(earliest[0])));
  assert.ok(complete.partial?.diagnostic.includes(earliest[1]));
  const targeted = await observeDispatchAssociations(repository, [first, ...bad.map(([id]) => id), last, absent]);
  for (const [id, reason] of bad) {
    const corrupt = (error: unknown) => isKeiyakuError(error, "authority-corruption") && error.message.includes(reason);
    await assert.rejects(readDispatch(repository, id), corrupt);
    await assert.rejects(publishDispatch({ repository, akumaId: id, contractId: owner }), corrupt);
    const failed = targeted.get(id);
    assert.ok(failed?.kind === "failed" && failed.diagnostic.includes(reason));
  }
  assert.deepEqual(targeted.get(last), { kind: "associated", contractId: owner });
  assert.deepEqual(targeted.get(absent), { kind: "none" });
  await assert.rejects(readDispatches(repository), (error: unknown) => isKeiyakuError(error, "authority-corruption"));
});

test("selected association reads keep caller order and isolate one malformed fact", async () => {
  const repository = await repositoryAt(makeGitRepository().path);
  const [first, second, third] = ASSOCIATION_IDS;
  const owner = contractId("kei/batch-malformed");
  assert.equal((await publishDispatch({ repository, akumaId: second, contractId: owner })).kind, "dispatched");
  const baseline = await observeDispatchAssociations(repository, [third, first, second, third]);
  assert.deepEqual([...baseline.keys()], [third, first, second], "the projection keeps the caller's deduplicated identity order");
  assert.deepEqual(baseline.get(first), { kind: "none" });
  assert.deepEqual(baseline.get(second), { kind: "associated", contractId: owner });
  assert.deepEqual(baseline.get(third), { kind: "none" });
  assert.deepEqual([...(await observeDispatchAssociations(undefined, [first, second]))], [[first, { kind: "none" }], [second, { kind: "none" }]]);

  for (const akumaId of [first, third]) {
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
  assert.deepEqual([...(await observeDispatchAssociations(repository, [first, third]))], [[first, { kind: "associated", contractId: owner }], [third, { kind: "associated", contractId: owner }]]);
});
