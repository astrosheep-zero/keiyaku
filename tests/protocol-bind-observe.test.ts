import { authorityCorruptionError } from "../src/core/facts/errors.js";
import { isKeiyakuError } from "../src/errors.js";
import { accepted, assertRefused, bindProtocolFixture, repositoryWithMain } from "./support/library-verbs.js";
import { contractMarkdown } from "./support/markdown.js";
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { join } from "node:path";
import { KeiyakuError, Keis, Repo } from "../src/index.js";
import { SqliteTransactionLockError } from "../src/coordination/sqlite-transaction-lock.js";
import { admit } from "../src/git/admission.js";
import { GIT_REF, readGitPaths } from "../src/git/repository.js";
import { contractJournal, observeContractsAt } from "../src/git/observe.js";
import { withGitDecodeChannel } from "../src/git/read-observation.js";
import { privateStatePublicationSeatPath } from "../src/git/private-state-seat.js";
import { contractJournalPath } from "../src/git/identity.js";
import { entryUlid } from "../src/core/facts/types.js";
import { decideAbandon } from "../src/core/verbs/abandon.js";
import {
  cachedRepoAt, cachedRepositoryAt as repositoryAt, observeContract, protocolContractId,
  replacePrivateStateLeaf, withGitShim, withSqliteCloseFailure,
} from "./support/git.js";

function contractBody(): string {
  return contractMarkdown("Targeted observation", {
    Intent: "Observe one contract without decoding unrelated malformed journals.",
    Design: "Use the requested contract primitive.",
    Region: "~~~\nsrc/**\n~~~",
  });
}

test("bind and Region amendments warn on broad declarations without blocking admission", async () => {
  const contracts = Keis.of(await cachedRepoAt(repositoryWithMain().path));
  const narrow = "src/akuma/providers/antigravity/**\ntests/example.test.ts";
  const broad = ["**", "*", "src/**", "./src/", "tests/", "*/**"].join("\n");
  const terms = contractBody().replace("src/**", narrow);
  const exact = accepted(await contracts.bind({ terms }));
  assert.equal(exact.warnings, undefined);

  const amended = accepted(await exact.kei.amend({ reason: "Broaden the observed region.", edits: [{ oldText: narrow, newText: broad }] }));
  const bound = accepted(await contracts.bind({ terms: terms.replace(narrow, broad) }));
  assert.equal(bound.warnings?.length, 1);
  assert.ok(bound.warnings?.[0]?.includes("**, *, src/**, tests/**, */**"));
  assert.match(bound.warnings?.[0] ?? "", /Broad Region.*overlap.*sibling Contracts/u);
  assert.deepEqual(amended.warnings, bound.warnings);

  const otherEdit = accepted(await exact.kei.amend({ reason: "Rename the Contract.", edits: [{ oldText: "# Targeted observation", newText: "# New title" }] }));
  assert.equal(otherEdit.warnings, undefined);
});

test("bind and amend refuse a missing branch even when Git can resolve nearby names", async () => {
  const repository = repositoryWithMain();
  repository.run(["branch", "release/next"]);
  repository.run(["tag", "refs/heads/release"]);
  const contracts = Keis.of(await cachedRepoAt(repository.path));
  const refused = { kind: "target-missing" } as const;
  await assertRefused(() => contracts.bind({ terms: contractBody(), target: "release" }), refused);
  const { kei } = accepted(await contracts.bind({ terms: contractBody(), target: "release/next" }));
  await assertRefused(() => kei.amend({ reason: "Try the release branch.", target: "release" }), refused);
});

test("ordinary protocol bind preserves both admission and SQLite retirement failures", async () => {
  const git = await repositoryAt(repositoryWithMain().path);
  const lock = privateStatePublicationSeatPath(git);
  const primary = authorityCorruptionError("cannot decode bind companion", {
    cause: new SyntaxError("malformed companion bytes"),
  });
  const closeFailure = new Error("independent protocol seat close failure");
  await withSqliteCloseFailure(
    (path) => (path === lock ? closeFailure : undefined),
    () => assert.rejects(
      bindProtocolFixture(git, "Bind seat retirement", { decorateOffer() { throw primary; } }),
      (error: unknown) => {
        assert.ok(error instanceof KeiyakuError && error.category === primary.category);
        assert.equal(error.cause, primary);
        assert.ok("retirement" in error && error.retirement instanceof SqliteTransactionLockError);
        assert.equal(error.retirement.cause, closeFailure);
        return true;
      },
    ),
  );
});

// Each concurrent case owns its repository, fault injector and cleanup.
describe("protocol-bind-observe isolated fixtures", { concurrency: 3 }, () => {
  test("a failed Git CAS publishes neither its journal append nor its companion", async () => {
    const git = await repositoryAt(repositoryWithMain().path);
    const { state: { id } } = accepted(await bindProtocolFixture(git, "CAS loser"));
    const observation = await withGitDecodeChannel(git, (channel) =>
      observeContractsAt(git, channel, [id]),
    );
    const before = contractJournal(observation.journals, id);
    assert.ok(before.state !== null);
    const decision = decideAbandon({
      input: {
        contractId: id,
        at: "2026-08-06T00:00:00Z",
        note: "Lose one CAS without leaving a partial fact.",
      },
      attempt: { entryUlids: [entryUlid("01ARZ3NDEKTSV4RRFFQ69G5FAV")] },
      observation: observation.decision,
    });
    assert.ok(decision.kind === "offer", 'expected decision.kind = "offer"');

    // Publish after observation but before attempting the stale offer.
    await replacePrivateStateLeaf(git, "test/winner.txt", "winner\n");

    const result = await admit(
      git,
      {
        ...decision.offer,
        companions: [{ path: "test/loser.txt", bytes: Buffer.from("loser\n") }],
      },
      observation,
    );

    assert.equal(result.kind, "publication-failed");
    const after = await readGitPaths(git, ["test/winner.txt", "test/loser.txt", contractJournalPath(id)]);
    assert.equal(after.paths.has("test/winner.txt"), true);
    assert.equal(after.paths.has("test/loser.txt"), false);
    assert.equal(after.paths.get(contractJournalPath(id))?.oid, before.oid);
  });

  test("bind's atomic target assertion spends its preparation and the fresh attempt admits the new target", async () => {
    const repository = repositoryWithMain();
    repository.run(["branch", "release"]);
    const git = await repositoryAt(repository.path);
    const predecessor = repository.run(["rev-parse", "refs/heads/release"]).trim();
    const tree = repository.run(["rev-parse", `${predecessor}^{tree}`]).trim();
    const moved = repository.run(["commit-tree", tree, "-p", predecessor, "-m", "move target"]).trim();
    const marker = join(repository.path, "bind-target-observation.marker");
    const title = "Moving target";
    const selection = { targetSelection: { kind: "explicit", target: "refs/heads/release" } } as const;
    const bound = await withGitShim(
      [
        'if [ "$1 $2" = "update-ref --stdin" ] && [ ! -e "$KEIYAKU_BIND_MARKER" ]; then',
        '  : > "$KEIYAKU_BIND_MARKER"',
        '  "$KEIYAKU_REAL_GIT" update-ref refs/heads/release "$KEIYAKU_MOVED_TARGET" "$KEIYAKU_OLD_TARGET" || exit $?',
        "fi",
        'exec "$KEIYAKU_REAL_GIT" "$@"',
      ].join("\n"),
      {
        KEIYAKU_BIND_MARKER: marker,
        KEIYAKU_MOVED_TARGET: moved,
        KEIYAKU_OLD_TARGET: predecessor,
      },
      async (gitPath) => bindProtocolFixture(await repositoryAt(repository.path, gitPath), title, selection),
    );

    const id = protocolContractId(title);
    assert.equal(accepted(bound).state.id, id);
    assert.equal((await observeContract(git, id)).state?.coordinates.start, moved);
    const repeated = await bindProtocolFixture(git, title, selection);
    assert.deepEqual(repeated, { kind: "refused", refusal: { kind: "contract-exists" } });
  });

  test("public reconcile and admission observation retain canonical journal validation", async () => {
    const repository = repositoryWithMain();
    const repo = await Repo.at(repository.path);
    const git = await repositoryAt(repository.path);
    const { state: { id } } = accepted(await bindProtocolFixture(git, "Canonical journal"));
    const path = contractJournalPath(id);
    const journal = repository.run(["show", `${GIT_REF}:${path}`]);
    await replacePrivateStateLeaf(git, path, `${journal.slice(0, -1)} \n`);

    await assert.rejects(
      () => withGitDecodeChannel(git, (channel) => observeContractsAt(git, channel, [id])),
      (error: unknown) =>
        isKeiyakuError(error, "authority-corruption") && /journal entry is not canonical/.test(error.message),
    );
    await assert.rejects(
      () => Keis.of(repo).reconcile({ contract: id }),
      (error: unknown) =>
        error instanceof KeiyakuError &&
        error.category === "authority-corruption" &&
        isKeiyakuError(error.cause, "authority-corruption") &&
        /journal entry is not canonical/.test(error.message),
    );
  });

});
