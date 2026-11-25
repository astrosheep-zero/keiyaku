import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { selectRegion as selectRegionValue } from "../src/kanshi/select.js";
import { observeKanshi as observeComposite } from "../src/kanshi/read.js";
import {
  Debts as DebtCollection,
  World as WorldValue,
  Settings,
  nuke as nukeWorld,
  Kanshi,
} from "../src/index.js";
import { debtListSchema, debtMutationNormalResultSchema } from "../src/debt/index.js";
import { assertWireRoundTrip } from "./support/schema-parity.js";
import { makeGitRepository } from "./support/git.js";
import { contractMarkdown } from "./support/markdown.js";
import { bornDirectAkuma } from "./support/akuma-fixtures.js";
import { breakBody } from "../src/akuma/heart/index.js";
import { moveAlias } from "../src/alias/index.js";
import { parseAkumaAlias } from "../src/identity/selector.js";
import { Keis, Repo } from "../src/index.js";

test("Debt, Settings, World, region and reset results remain plain runtime values", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ambient-wire-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = join(dir, "project"),
    home = join(dir, "home");
  mkdirSync(project);
  mkdirSync(home);
  const resolution = await WorldValue.resolve(project);
  assert.equal(resolution.root, null);
  const world = await resolution.establish();
  assert.equal(await WorldValue.locate(project), world);
  assert.equal(await WorldValue.prove(world), world);
  assert.equal(await WorldValue.established(world), true);
  const emptySettings = await Settings.load({ cwd: world, home });
  assert.deepEqual(emptySettings.namespace("agents"), { kind: "read" });
  writeFileSync(join(home, "settings.json"), JSON.stringify({ agents: { one: { model: "x" } } }));
  const loaded = await Settings.load({ cwd: world, home });
  assert.deepEqual(loaded.namespace("agents"), {
    kind: "read",
    entries: { one: { value: { model: "x" }, source: "user" } },
  });
  writeFileSync(join(world, ".keiyaku", "settings.json"), "{");
  assert.equal((await Settings.load({ cwd: world, home })).namespace("agents").kind, "failed");
  const emptyCounts = await Kanshi.of({ world: null }).counts();
  assert.equal(emptyCounts.root, null);
  assert.deepEqual(emptyCounts.debts, { kind: "absent" });
  const counts = await Kanshi.of({ world }).counts();
  assert.equal(counts.root, world);
  assert.equal(counts.debts, 0);
  const debts = DebtCollection.of(world);
  const emptyCatalogue = await debts.list();
  assert.deepEqual(emptyCatalogue, { kind: "debt-catalogue", rows: [] });
  assertWireRoundTrip(debtListSchema, emptyCatalogue);
  const first = await debts.add({ title: "First" });
  assert.equal(first.kind, "accepted");
  assertWireRoundTrip(debtMutationNormalResultSchema, first);
  if (first.kind !== "accepted") throw new Error("creation failed");
  const second = await debts.addDocument({ markdown: "---\ntitle: Second\n---\n" });
  assert.equal(second.kind, "accepted");
  assertWireRoundTrip(debtMutationNormalResultSchema, second);
  if (second.kind !== "accepted") throw new Error("document creation failed");
  const refused = await debts.add({ title: "Blocked by absent debt", needs: ["debt/missing"] });
  assert.equal(refused.kind, "refused");
  const dependent = await debts.add({ title: "Dependent", needs: [first.id] });
  assert.equal(dependent.kind, "accepted");
  assertWireRoundTrip(debtMutationNormalResultSchema, dependent);
  const debt = debts.debt(first.id);
  const missing = debts.debt("debt/missing");
  assert.deepEqual((await debt.read()).kind, "present");
  assert.deepEqual(await missing.read(), { kind: "missing", id: "debt/missing" });
  const updated = await debt.update({ note: "updated" });
  assert.deepEqual(updated, { kind: "accepted", changes: ["note"] });
  assert.deepEqual(await missing.update({ note: "missing" }), { kind: "refused", reason: "debt-missing" });
  const rows = (await debts.list()).rows;
  assert.equal(rows.length, 3);
  assert.equal(rows.find((row) => row.id === first.id)?.disposition, "ready");
  if (dependent.kind !== "accepted") throw new Error("dependent creation failed");
  assert.equal(rows.find((row) => row.id === dependent.id)?.disposition, "blocked");
  assert.deepEqual(await debts.doctor(), { kind: "present" });
  await debt.update({ state: "done" });
  await debt.update({ state: "drop" });
  await debt.update({ state: "open" });
  await debts.debt(second.id).update({ state: "drop" });
  assert.deepEqual(selectRegionValue({ declarations: [], selection: { kind: "declarations" } }), {
    kind: "present",
  });
  assert.deepEqual(selectRegionValue({ declarations: [], selection: { kind: "path", patterns: ["src/**"] } }), {
    kind: "present",
  });
  assert.deepEqual(await nukeWorld({ world }), { kind: "refused", world });
  assert.equal((await nukeWorld({ world, confirm: world })).kind, "reset");
});

test("Kanshi observations cover live Contract, Debt, Akuma, Alias, region and absent sections", async (t) => {
  const repository = makeGitRepository();
  t.after(() => rmSync(repository.path, { recursive: true, force: true }));
  repository.run(["commit", "--allow-empty", "--quiet", "-m", "initial"]);
  const repo = await Repo.at(repository.path);
  const world = await WorldValue.at(repository.path);
  const bound = await Keis.of(repo).bind({
    target: "main",
    gates: ["reviewed"],
    terms: contractMarkdown("Wire contract", {
      Context: "context",
      Objective: "observe",
      Design: "wire",
      Region: "src/**",
      Criteria: "### Visible\nVisible.",
    }),
  });
  assert.equal(bound.kind, "accepted");
  if (bound.kind !== "accepted") throw new Error("bind failed");
  const added = await DebtCollection.of(world).add({ title: "Wire debt" });
  assert.equal(added.kind, "accepted");
  const born = await bornDirectAkuma({
    root: world,
    akumaName: "worker",
    draw: "a0000001",
    createdAt: "2026-08-09T00:00:00.000Z",
  });
  const body = await born.leash.recordBody(born.paths, { leashTakenAt: born.soul.createdAt });
  await breakBody(born.paths, { sequence: body.sequence, end: "put-down", at: born.soul.createdAt });
  born.leash.release();
  await moveAlias({ world, alias: parseAkumaAlias("@wire"), akumaId: born.id });
  const empty = await Kanshi.of({ world: null }).board();
  assert.equal(empty.kind, "world");
  assert.deepEqual(empty.contracts, { kind: "absent" });
  assert.deepEqual(empty.debts, { kind: "absent" });
  assert.deepEqual(empty.akumas, { kind: "absent" });
  const emptyObservation = await observeComposite({ world: null });
  assert.equal(emptyObservation.report.kind, "world");
  assert.deepEqual(emptyObservation.aliases, { kind: "absent" });
  const report = await Kanshi.of({ world, repo }).board();
  assert.equal(report.kind, "world");
  assert.ok(!("kind" in report.contracts));
  assert.equal(report.contracts.rows?.[0]?.id, bound.contractId);
  assert.ok(!("kind" in report.debts));
  assert.equal(report.debts.rows?.[0]?.id, added.kind === "accepted" ? added.id : undefined);
  assert.ok(!("kind" in report.akumas));
  assert.equal(report.akumas.rows?.[0]?.id, born.id);
  const selected = await Kanshi.of({ world, repo }).contract(bound.contractId);
  const native = await Keis.of(repo).kei(bound.contractId).observe();
  assert.ok(selected.kind === "contract" && native.kind === "contract");
  assert.ok(native.gates?.length);
  assert.deepEqual(selected.gates, native.gates);
  assert.equal((await observeComposite({ world, repo })).aliases.kind, "present");
  const declarations = [{ id: bound.contractId, patterns: ["src/**"] }];
  const selectedRegion = selectRegionValue({
    declarations,
    selection: { kind: "contract", contract: bound.contractId },
  });
  assert.ok(selectedRegion.kind === "present" && "id" in selectedRegion && selectedRegion.id === bound.contractId);
  const overlapRegion = selectRegionValue({
    declarations,
    selection: { kind: "path", patterns: ["src/file.ts"] },
  });
  assert.ok(overlapRegion.kind === "present" && "overlaps" in overlapRegion);
  assert.equal(overlapRegion.overlaps?.[0]?.contractId, bound.contractId);
});
