import assert from "node:assert/strict";
import test from "node:test";
import { singletonRequirement } from "../src/verification/declaration.js";
import { gate } from "../src/core/facts/types.js";
import { decideAbandon } from "../src/core/verbs/abandon.js";
import { decideAttestation } from "../src/core/verbs/attestation.js";
import { withPrivateStatePublicationSeat } from "../src/git/private-state-seat.js";
import { observeContractsAt } from "../src/git/observe.js";
import { InvocationAccumulator } from "../src/library/invocation.js";
import { withGitDecodeChannel } from "../src/git/read-observation.js";
import { admitDecidedOffer, mintAttempt } from "../src/protocol/attempt.js";
import { admitIntent } from "../src/protocol/intent.js";
import { admitPlacement } from "../src/protocol/placement.js";
import { cachedRepositoryAt } from "./support/git.js";
import { accepted, managedCandidate, present, repositoryWithMain, TARGET_PLACEMENT_FILES } from "./support/library-verbs.js";
import { deferred } from "./support/process.js";

test("queued placement decides from the journal after an earlier terminal publication", async () => {
  const repository = repositoryWithMain({ files: TARGET_PLACEMENT_FILES });
  const { contract, id } = await managedCandidate(repository, ["reviewed"]);
  accepted(await contract.deliver());
  const { subject } = accepted(await contract.review({ verdict: "unsatisfied", summary: "Placement review found an issue" }));
  const git = await cachedRepositoryAt(repository.path);
  const input = { contractId: id, at: new Date().toISOString() };
  // Publish the gate evidence without triggering the library's automatic completion.
  const reviewed = gate("reviewed");
  const attestation = await withGitDecodeChannel(git, (channel) => admitIntent(
    channel,
    git,
    {
      ...input,
      preparation: {
        kind: "prepared" as const,
        data: { gate: reviewed, requirement: singletonRequirement(reviewed), subject, verdict: "satisfied" as const },
      },
    },
    decideAttestation<never>,
    { attempt: mintAttempt() },
  ));
  assert.equal(attestation.kind, "accepted");
  const before = repository.run(["rev-parse", "refs/heads/main"]);
  const holding = deferred();
  const contended = deferred();
  const writer = withPrivateStatePublicationSeat(git, async (seat) => {
    holding.resolve();
    await contended.promise;
    return await withGitDecodeChannel(git, async (channel) => {
      const observation = await observeContractsAt(git, channel, [id]);
      const attempt = mintAttempt();
      const decision = decideAbandon({
        input,
        attempt,
        observation: observation.decision,
      });
      assert.equal(decision.kind, "offer");
      return admitDecidedOffer({
        scope: git,
        channel,
        contractId: id,
        seat,
        observation,
        attempt,
        offer: decision.offer,
      });
    });
  });
  await holding.promise;
  const placing = withGitDecodeChannel(git, (channel) => admitPlacement({
    channel,
    repository: { ...git, onPrivateStateSeatContention: contended.resolve },
    progress: new InvocationAccumulator(),
    target: "refs/heads/main",
    placement: input,
  }));
  void placing.finally(contended.resolve).catch(() => undefined);
  const [publication, result] = await Promise.all([writer, placing]);
  assert.equal(publication.value.kind, "accepted");
  assert.deepEqual(result, { kind: "refused", refusal: { kind: "terminal" } });
  assert.equal(present(await contract.state()).terminal?.kind, "abandoned");
  assert.equal(repository.run(["rev-parse", "refs/heads/main"]), before);
});
