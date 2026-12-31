import assert from "node:assert/strict";
import test from "node:test";
import type { AttemptContext } from "../src/core/decide.js";
import { journalEntry } from "../src/core/facts/types.js";
import { gitObjectId } from "../src/git/identity.js";
import { observeContractsAt } from "../src/git/observe.js";
import type { GitRepository } from "../src/git/process.js";
import { withPrivateStatePublicationSeat } from "../src/git/private-state-seat.js";
import { withGitDecodeChannel } from "../src/git/read-observation.js";
import { GIT_REF } from "../src/git/repository.js";
import { admitDecidedOffer, mintAttempt } from "../src/protocol/attempt.js";
import { cachedRepositoryAt, withGitShim } from "./support/git.js";
import { bind, present, repositoryWithMain } from "./support/library-verbs.js";
import { runBoundedAttempts, spentPreparation } from "../src/protocol/run.js";

type Final = Readonly<{ kind: "accepted" }>;
const contexts = (count: number): AttemptContext[] => Array.from({ length: count }, () => mintAttempt());
const prepared = { kind: "prepared", prepared: undefined } as const;
test("each spent premise consumes only its own fresh context", async () => {
  const budget = contexts(3);
  const preparedSeen: AttemptContext[] = [];
  const admittedSeen: AttemptContext[] = [];
  const result = await runBoundedAttempts<undefined, Final, string>(
    budget,
    async (context) => {
      preparedSeen.push(context);
      return context === budget[0] ? spentPreparation : prepared;
    },
    async (_prepared, context) => {
      admittedSeen.push(context);
      return context === budget[1] ? { kind: "spent" } : { kind: "accepted" };
    },
  );
  assert.deepEqual(result, { kind: "accepted" });
  assert.deepEqual(preparedSeen, budget, "every attempt prepares in its own fresh context");
  assert.deepEqual(admittedSeen, budget.slice(1), "a spent preparation never reaches admission");
  assert.ok(
    admittedSeen.every((context, index) => context === budget[index + 1]),
    "admission sees its preparing context",
  );
});

test("spent preparation and identity collision have distinct budget terminals", async () => {
  for (const terminal of ["exhausted", "collision"] as const) {
    const budget = contexts(2);
    const preparedSeen: AttemptContext[] = [];
    const admittedSeen: AttemptContext[] = [];
    const result = await runBoundedAttempts<undefined, Final, never>(budget, async (context) => {
      preparedSeen.push(context);
      return terminal === "exhausted" ? spentPreparation : prepared;
    }, async (_, context) => {
      admittedSeen.push(context);
      return { kind: "collision" };
    });
    assert.deepEqual(result, { kind: terminal });
    assert.deepEqual(preparedSeen, budget);
    assert.deepEqual(admittedSeen, terminal === "collision" ? budget : []);
  }
});

test("a lost companion creation spends the offer, but rejection against stable absence does not", async () => {
  const raw = repositoryWithMain();
  const contractId = present(await (await bind(raw)).state()).id;
  const state = raw.run(["rev-parse", GIT_REF]);
  const ref = "refs/keiyaku/companion";
  const newOid = gitObjectId(raw.run(["rev-parse", "HEAD"]).trim());
  const expectedOid = gitObjectId("0".repeat(newOid.length));
  const publish = (scope: GitRepository, race?: () => void) => withGitDecodeChannel(scope, async (channel) => {
    const { value } = await withPrivateStatePublicationSeat(scope, async (seat) => {
      const observation = await observeContractsAt(scope, channel, [contractId]);
      const attempt = mintAttempt();
      const entry = journalEntry("abandoned", { contractId, at: "2026-08-06T00:00:03Z" }, attempt.entryUlids[0]!, {
        note: "Publish only with the expected companion.",
      });
      return admitDecidedOffer({
        scope, channel, seat, observation, attempt, contractId,
        offer: { facts: [{ contractId, entries: [entry] }] },
        prepareRefCompanion: async () => {
          const update = { ref, newOid, expectedOid };
          race?.();
          return { kind: "companion", update };
        },
      });
    });
    return value;
  });
  const stable = await withGitShim(
    'if [ "$1 $2" = "update-ref --stdin" ]; then echo publication-rejected >&2; exit 1; fi\nexec "$KEIYAKU_REAL_GIT" "$@"',
    {},
    async (gitPath) => publish(await cachedRepositoryAt(raw.path, gitPath)),
  );
  assert.equal(stable.kind, "publication-failed");

  const moved = await publish(await cachedRepositoryAt(raw.path), () => {
    raw.run(["update-ref", ref, newOid, expectedOid]);
  });
  assert.deepEqual(moved, spentPreparation);
  assert.equal(raw.run(["rev-parse", GIT_REF]), state);
});
