import { isKeiyakuError } from "../src/errors.js";
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { Keiyaku, World } from "../src/index.js";
import { AkumaOwner } from "../src/akuma/akuma-owner.js";
import { moveAlias } from "../src/alias/index.js";
import { parseAkumaAlias } from "../src/identity/selector.js";
import { classifyVerb } from "../src/library/keiyaku-classify.js";
import { bornLineageAkuma } from "./support/akuma-fixtures.js";
import { temporaryDirectory } from "./support/process.js";

const born = (world: string, draw: string) =>
  bornLineageAkuma({ root: world, akumaName: "worker", draw, createdAt: "2026-08-09T00:00:00.000Z" });

test("named status is read-only, freezes Alias selection, and does not use Alias for exact identities", async (t) => {
  const cwd = temporaryDirectory(t, "status-selector-");
  const facet = Keiyaku.for({ cwd, environment: {} });
  await assert.rejects(facet.status({ selector: "@unknown" }), (error: unknown) => {
    assert.ok(isKeiyakuError(error, "akuma-address"));
    assert.equal(error.refusal?.kind, "akuma-alias-not-found");
    assert.equal(classifyVerb("status", { kind: "threw", error }), "refused");
    return true;
  });
  assert.equal(existsSync(join(cwd, ".keiyaku")), false);
  const world = await World.at(cwd);
  const first = await born(world, "a0000041");
  const second = await born(world, "a0000042");
  const alias = parseAkumaAlias("@status-worker");
  await moveAlias({ world, alias, akumaId: first.id });
  const original = AkumaOwner.prototype.status;
  const observed: string[] = [];
  const probe = t.mock.method(AkumaOwner.prototype, "status", async function (this: AkumaOwner) {
    observed.push(this.id);
    await moveAlias({ world, alias, akumaId: second.id });
    return original.call(this);
  });
  const originalSubject = await facet.status({ selector: alias });
  const movedSubject = await facet.run("status", { selector: alias });
  assert.deepEqual([originalSubject, movedSubject].map(({ kind, id }) => [kind, id]), [["akuma", first.id], ["akuma", second.id]]);
  assert.deepEqual(observed, [first.id, second.id]);
  probe.mock.restore();

  writeFileSync(join(world, ".keiyaku", "akuma", "alias.json"), "broken\n");
  const exact = await facet.status({ selector: first.id });
  assert.equal(exact.kind, "akuma");
  assert.equal(exact.id, first.id);
  await assert.rejects(facet.status({ selector: alias }), (error: unknown) => isKeiyakuError(error, "authority-corruption"));
});
