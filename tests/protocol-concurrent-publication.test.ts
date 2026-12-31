import { present, accepted } from "./support/library-verbs.js";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { Keis, Repo } from "../src/index.js";
import { journalEntry, type JournalEntry } from "../src/core/facts/types.js";
import { admit } from "../src/git/admission.js";
import { observeContractsAt } from "../src/git/observe.js";
import { withGitDecodeChannel } from "../src/git/read-observation.js";
import { admitDecidedOffer, mintAttempt } from "../src/protocol/attempt.js";
import { withPrivateStatePublicationSeat } from "../src/git/private-state-seat.js";
import { cachedRepositoryAt, waitForFile, withGitShim } from "./support/git.js";
import { bind, document, repositoryWithMain } from "./support/library-verbs.js";

test("a bind stalled in its seat-external preparation does not hold the publication seat", async () => {
  const repository = repositoryWithMain();
  const stalling = `${repository.path}/external-preparation-stalled`;
  const release = `${repository.path}/external-preparation-release`;
  let stalledBindSettled = false;
  const stalled = withGitShim(
    [
      'if [ "$1 $2 $3 $4 $5" = "show-ref --verify --hash -- refs/heads/main" ]; then',
      '  : > "$KEIYAKU_STALLING"',
      '  i=0; while [ ! -e "$KEIYAKU_RELEASE" ]; do i=$((i + 1)); if [ "$i" -ge 3000 ]; then echo "fixture wait for $KEIYAKU_RELEASE expired after 60s" >&2; exit 1; fi; sleep 0.02; done',
      "fi",
      'exec "$KEIYAKU_REAL_GIT" "$@"',
    ].join("\n"),
    { KEIYAKU_STALLING: stalling, KEIYAKU_RELEASE: release },
    async (gitPath) =>
      await Keis.of(await Repo.at(repository.path, { gitPath })).bind({
        terms: document(),
        gates: ["reviewed"],
        target: "refs/heads/main",
      }),
  );
  void stalled.then(() => {
    stalledBindSettled = true;
  });
  for (let attempt = 0; attempt < 500 && !existsSync(stalling); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(existsSync(stalling), "the bind must stall in its seat-external preparation");
  // Another independent bind must publish while the first still waits outside the seat.
  const concurrent = accepted(
    await Keis.of(await Repo.at(repository.path)).bind({
      terms: document(),
      gates: ["reviewed"],
    }),
  );
  assert.equal(concurrent.kind, "accepted");
  assert.equal(stalledBindSettled, false, "the stalled bind was still outside the seat");
  writeFileSync(release, "release\n");
  const released = await stalled;
  assert.equal(released.kind, "accepted");
});

async function withUncertainAmendPublication(
  installed: boolean,
  whileUncertain: (
    receipt: Readonly<{
      repository: Awaited<ReturnType<typeof cachedRepositoryAt>>;
      planned: Extract<JournalEntry, { kind: "amend" }>;
      observation: Awaited<ReturnType<typeof observeContractsAt>>;
    }>,
  ) => Promise<void>,
) {
  const repository = repositoryWithMain();
  const contract = await bind(repository);
  const { id: contractId, terms } = present(await contract.state());
  const raw = await cachedRepositoryAt(repository.path);
  const attempt = mintAttempt(1);
  const input = { contractId, at: "2026-08-06T00:00:03Z" };
  const planned = journalEntry("amend", input, attempt.entryUlids[0]!, { ...terms, target: "refs/heads/main" });
  const offer = { facts: [{ contractId, entries: [planned] }] };
  const marker = join(repository.path, ".git", "publication-started");
  const release = join(repository.path, ".git", "release-publication");
  return withGitShim(
    [
      'if [ "$1 $2" = "update-ref --stdin" ]; then',
      ...(installed ? ['  "$KEIYAKU_REAL_GIT" "$@" || exit $?'] : []),
      '  printf "publication\\n" >> "$KEIYAKU_STARTED"',
      '  i=0; until [ -e "$KEIYAKU_RELEASE" ]; do i=$((i+1)); [ "$i" -lt 3000 ] || exit 42; sleep 0.02; done',
      "  kill -TERM $$",
      "fi",
      'exec "$KEIYAKU_REAL_GIT" "$@"',
    ].join("\n"),
    { KEIYAKU_STARTED: marker, KEIYAKU_RELEASE: release },
    async (gitPath) => {
      const scope = await cachedRepositoryAt(repository.path, gitPath);
      const publication = withGitDecodeChannel(raw, async (channel) => {
        const { value } = await withPrivateStatePublicationSeat(scope, async (seat) => {
          const observation = await observeContractsAt(scope, channel, [contractId]);
          return await admitDecidedOffer({ scope, channel, contractId, seat, observation, attempt, offer });
        });
        return value;
      });
      try {
        await Promise.race([
          waitForFile(marker),
          publication.then(() => assert.fail("CAS settled before readback window")),
        ]);
        const observation = await withGitDecodeChannel(raw, (channel) =>
          observeContractsAt(raw, channel, [contractId]),
        );
        await whileUncertain({ repository: raw, planned, observation });
      } finally {
        writeFileSync(release, "go");
        await publication.catch(() => undefined);
      }
      assert.equal(readFileSync(marker, "utf8"), "publication\n");
      return await publication;
    },
  );
}

test("unknown publication never confirms an entry whose persisted bytes differ", async () => {
  const result = await withUncertainAmendPublication(false, async ({ repository, planned, observation }) => {
    // A writer outside the cooperating seat publishes the same identity with different bytes.
    const foreign = journalEntry("abandoned", { contractId: planned.contract, at: planned.at }, planned.entry, {});
    assert.equal(
      (await admit(repository, { facts: [{ contractId: planned.contract, entries: [foreign] }] }, observation)).kind,
      "accepted",
    );
  });
  assert.deepEqual(result, { kind: "collision" });
});

test("exact readback returns the offered checkpoint even when the same journal advanced", async () => {
  const expected = await withUncertainAmendPublication(true, async ({ repository, planned, observation }) => {
    const next = journalEntry("abandoned", { contractId: planned.contract, at: planned.at }, mintAttempt().entryUlids[0]!, {});
    const admission = await admit(
      repository,
      { facts: [{ contractId: planned.contract, entries: [next] }] },
      observation,
    );
    assert.equal(admission.kind, "accepted");
  });
  assert.equal(expected.kind, "accepted");
  assert.equal(expected.state.coordinates.target, "refs/heads/main");
  assert.equal(expected.state.terminal, null);
  assert.equal(expected.journal.length, 2);
  assert.deepEqual(expected.facts, expected.journal.slice(1));
});
