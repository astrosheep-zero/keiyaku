import assert from "node:assert/strict";
import test from "node:test";
import { contractId } from "../src/core/facts/types.js";
import { Debts, Keis, Keiyaku, World } from "../src/index.js";
import { cachedRepoAt, commitCandidateFiles } from "./support/git.js";
import { accepted, document, present, repositoryWithMain } from "./support/library-verbs.js";

test("forks copy admitted defaults and honor overrides through both native and invocation binds", async () => {
  const repository = repositoryWithMain();
  const contracts = Keis.of(await cachedRepoAt(repository.path));
  const debts = Debts.of(await World.at(repository.path));
  const facet = Keiyaku.for({ cwd: repository.path, environment: {} });
  repository.run(["branch", "release"]);
  const prerequisite = accepted(await contracts.bind({ terms: document(), target: null, gates: [] }));
  const source = accepted(await contracts.bind({
    terms: document(":").replace("# Library verbs", "# Targeted source"),
    target: "release", gates: ["verified"], after: [prerequisite.contractId],
  }));
  const sourceState = present(await source.kei.state());
  repository.run(["checkout", "-B", "caller"]);
  commitCandidateFiles(repository, repository.path, { "caller.txt": "advanced\n" });
  repository.run(["branch", "-f", "release", "caller"]);

  const fork = accepted(await contracts.bind({ forkOf: source.contractId }));
  const defaults = present(await fork.kei.state());
  assert.equal(defaults.coordinates.target, "refs/heads/release");
  assert.equal(defaults.coordinates.start, sourceState.coordinates.start);
  assert.deepEqual(defaults.terms.gates, ["verified"]);
  assert.deepEqual(defaults.terms.after, [prerequisite.contractId]);

  const overrides = { forkOf: source.contractId, target: null, gates: ["reviewed"], after: [source.contractId] };
  const firstDebt = accepted(await debts.add({ title: "Native fork debt" }));
  const secondDebt = accepted(await debts.add({ title: "Facet fork debt" }));
  const native = accepted(await contracts.bind({ ...overrides, debt: firstDebt.id }));
  const viaFacet = accepted(await facet.bind({ ...overrides, debt: secondDebt.id }));
  for (const [bound, debtId] of [[native, firstDebt.id], [viaFacet, secondDebt.id]] as const) {
    const state = present(await bound.kei.state());
    assert.equal(state.coordinates.start, sourceState.coordinates.start);
    assert.equal(state.coordinates.target, undefined);
    assert.deepEqual(state.terms.gates, overrides.gates);
    assert.deepEqual(state.terms.after, overrides.after);
    const status = await facet.status({ selector: bound.contractId });
    assert.ok(status.kind === "contract");
    assert.equal(status.debt, debtId);
  }

  const cleared = accepted(await fork.kei.amend({ reason: "Stop targeting release.", target: null }));
  assert.equal(cleared.target, null);
  assert.equal(present(await fork.kei.state()).coordinates.target, undefined);
  const repeated = accepted(await fork.kei.amend({ reason: "Confirm targetless delivery.", target: null }));
  assert.equal(repeated.target, undefined);
  const history = await fork.kei.history();
  assert.ok(history.kind === "contract");
  const clearEvent = history.events.find((event) => event.kind === "amend");
  assert.equal(clearEvent?.target, null);
});

test("fork bind refuses missing sources and contradictory terms", async () => {
  const repository = repositoryWithMain();
  const contracts = Keis.of(await cachedRepoAt(repository.path));
  const missing = await contracts.bind({ forkOf: contractId("kei/missing") });
  assert.ok(missing.kind === "refused");
  assert.deepEqual(missing.reason, { kind: "fork-source-missing" });
  await assert.rejects(
    () => contracts.bind({ forkOf: "kei/source", terms: document() } as never),
    /Keis.bind input has unknown field: terms/u,
  );
});
