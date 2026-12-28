import assert from "node:assert/strict";
import test from "node:test";
import { Debts, Keis, Keiyaku, Repo, World } from "../src/index.js";
import { document, repositoryWithMain, present, accepted } from "./support/library-verbs.js";

test("fork bind preserves source defaults and accepts target, gates, after, and debt overrides", async () => {
  const repository = repositoryWithMain();
  const repo = await Repo.at(repository.path);
  const world = await World.at(repository.path);
  repository.run(["branch", "release"]);
  const prerequisite = accepted(await Keis.of(repo).bind({ terms: document(), target: null, gates: [] }));
  const source = accepted(await Keis.of(repo).bind({
    terms: document().replace("# Library verbs", "# Targeted source"),
    target: "release",
    gates: [],
  }));
  const sourceState = present(await source.kei.state());
  assert.equal(sourceState.coordinates.target, "refs/heads/release");

  repository.run(["checkout", "-B", "caller"]);
  const fork = accepted(await Keis.of(repo).bind({ forkOf: sourceState.id }));
  const forkState = present(await fork.kei.state());
  assert.equal(forkState.coordinates.target, "refs/heads/release");
  assert.equal(forkState.coordinates.start, sourceState.coordinates.start);

  const debt = await Debts.of(world).add({ title: "Fork debt" });
  assert.equal(debt.kind, "accepted");
  const customized = accepted(
    await Keis.of(repo).bind({
      forkOf: sourceState.id,
      target: null,
      gates: ["reviewed"],
      after: [prerequisite.contractId],
      debt: debt.id,
    }),
  );
  const customState = present(await customized.kei.state());
  assert.equal(customState.coordinates.target, undefined);
  assert.deepEqual(customState.terms.gates, ["reviewed"]);
  assert.deepEqual(customState.terms.after, [prerequisite.contractId]);

  const facetDebt = await Debts.of(world).add({ title: "Facet fork debt" });
  assert.equal(facetDebt.kind, "accepted");
  const facet = Keiyaku.for({ cwd: repository.path, environment: {} });
  const viaFacet = accepted(
    await facet.bind({
      forkOf: sourceState.id,
      target: null,
      gates: ["reviewed"],
      after: [prerequisite.contractId],
      debt: facetDebt.id,
    }),
  );
  const viaFacetState = present(await viaFacet.kei.state());
  assert.equal(viaFacetState.coordinates.target, undefined);
  assert.deepEqual(viaFacetState.terms.gates, ["reviewed"]);
  assert.deepEqual(viaFacetState.terms.after, [prerequisite.contractId]);
  const facetStatus = await facet.status({ selector: viaFacet.contractId });
  assert.ok(facetStatus.kind === "contract");
  assert.equal(facetStatus.debt, facetDebt.id);
});

test("amend can clear an active Contract target to targetless", async () => {
  const repository = repositoryWithMain();
  const repo = await Repo.at(repository.path);
  const bound = accepted(await Keis.of(repo).bind({ terms: document(), target: "main", gates: [] }));
  assert.equal(present(await bound.kei.state()).coordinates.target, "refs/heads/main");

  const cleared = accepted(await bound.kei.amend({ target: null }));
  assert.equal(cleared.target, null);
  assert.equal(present(await bound.kei.state()).coordinates.target, undefined);

  const repeated = accepted(await bound.kei.amend({ target: null }));
  assert.equal(repeated.target, undefined);

  const history = await bound.kei.history();
  assert.equal(history.kind, "contract");
  const amendEvent = history.events.find((event) => event.kind === "amend");
  assert.ok(amendEvent && amendEvent.kind === "amend");
  assert.equal(amendEvent.target, null);
});

test("fork bind refuses missing sources and contradictory terms", async () => {
  const repository = repositoryWithMain();
  const repo = await Repo.at(repository.path);
  const missing = await Keis.of(repo).bind({ forkOf: "kei/missing" as never });
  assert.equal(missing.kind, "refused");
  if (missing.kind === "refused") assert.deepEqual(missing.reason, { kind: "fork-source-missing" });
  await assert.rejects(
    () => Keis.of(repo).bind({ forkOf: "kei/source" as never, terms: document() } as never),
    /Keis.bind input has unknown field: terms/u,
  );
});
