import assert from "node:assert/strict";
import test from "node:test";
import {
  commitCandidate,
  accepted,
  document,
  present,
  repositoryWithMain,
} from "./support/library-verbs.js";
import { Keis, Repo } from "../src/index.js";
import { deferred } from "./support/process.js";
import type { ExecutionObservation } from "../src/index.js";

async function verificationCandidate() {
  const repository = repositoryWithMain();
  const bound = accepted(
    await Keis.of(await Repo.at(repository.path)).bind({
      terms:
        document() +
        "\n## Verification\n\n~~~bash timeout=1m\nprintf first\n~~~\n\n~~~bash timeout=1m\nprintf second\n~~~\n",
      target: null,
      gates: ["verified"],
    }),
  );
  assert.ok(bound.worktreePath);
  commitCandidate(repository, bound.worktreePath);
  return bound.kei;
}

test("verify observers retain selected coordinates and cannot interrupt repeated execution or admission reuse", async () => {
  const contract = await verificationCandidate();
  const observed: ExecutionObservation[] = [];
  const first = accepted(
    await contract.verify(
      { index: 2 },
      {
        observe: (event) => {
          observed.push(event);
          throw new TypeError("observer failure");
        },
      },
    ),
  );
  const check = first.checks[0];
  assert.ok((check !== undefined && check.status !== "stopped") && check.admission === "admitted");
  const output = observed.filter((event) => event.kind === "verification" && event.observation.kind === "output");
  assert.ok(
    output.some(
      (event) =>
        event.kind === "verification" &&
        event.observation.kind === "output" &&
        event.observation.text.includes("second"),
    ),
  );
  for (const event of observed) {
    if (event.kind !== "verification") continue;
    assert.equal(event.snapshot, first.snapshot);
    assert.equal(event.observation.snapshot, first.snapshot);
    assert.equal(event.observation.requirement, check.requirement);
    assert.equal(event.observation.index, 2);
  }
  const barrier = deferred<void>();
  let executedAgain = false;
  try {
    const repeated = accepted(
      await contract.verify(
        { index: 2 },
        {
          observe: (event) => {
            if (event.kind === "verification" && event.observation.kind === "output") executedAgain = true;
            return barrier.promise;
          },
        },
      ),
    );
    assert.equal(executedAgain, true);
    const again = repeated.checks[0];
    assert.ok((again !== undefined && again.status !== "stopped"));
    assert.equal(again.status, "satisfied");
    assert.equal(again.admission, "reused");
    assert.equal(present(await contract.state()).delivery, null);
    assert.equal(present(await contract.state()).attestations.length, 1);
  } finally {
    barrier.resolve();
  }
});
