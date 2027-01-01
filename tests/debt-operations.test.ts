import assert from "node:assert/strict";
import fs, { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Debts, type DebtId } from "../src/debt/index.js";
import { parseDebtDocument, serializeDebtDocument, type DebtDocument } from "../src/debt/document.js";
import { contractId, type ContractId } from "../src/core/facts/types.js";
import { listDebts, type ExternalNeedResolver } from "../src/debt/operations.js";
import { debtAuthorityFile } from "./support/debt.js";
import { World, type WorldRoot } from "../src/world.js";

async function fixture(t: TestContext): Promise<{ root: WorldRoot; debts: ReturnType<typeof Debts.of> }> {
  const root = await World.at(mkdtempSync(join(tmpdir(), "keiyaku-debts-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, debts: Debts.of(root) };
}

async function readDetail(debts: ReturnType<typeof Debts.of>, id: DebtId) {
  const read = await debts.debt(id).read();
  assert.equal(read.kind, "present");
  if (read.kind !== "present") throw new Error("missing Debt detail");
  return read;
}

test("standalone Debt observes existing Contract needs as unknown without borrowing authority", async (t) => {
  const { root, debts } = await fixture(t);
  const need = contractId("kei/predecessor");
  const blocked = await debts.add({ title: "Blocked", priority: 3 });
  assert.equal(blocked.kind, "accepted");
  assert.equal((await debts.add({ title: "Ready", priority: 0 })).kind, "accepted");
  const handle = debts.debt(blocked.id);
  assert.deepEqual((await handle.update({ needs: [need] })).kind, "refused");
  const file = debtAuthorityFile(root, blocked.id);
  const stored = parseDebtDocument(readFileSync(file), blocked.id);
  writeFileSync(file, serializeDebtDocument({ ...stored, needs: [need] }));

  assert.deepEqual((await readDetail(debts, blocked.id)).needs, [{ id: need, state: "unknown" }]);
  assert.equal((await debts.list()).rows.find(({ id }) => id === blocked.id)?.disposition, "blocked");
  assert.deepEqual(await debts.doctor(), { kind: "present" });
  assert.deepEqual(await handle.update({ note: "Unrelated" }), { kind: "accepted", changes: ["note"] });

  const calls: (readonly ContractId[])[] = [];
  const resolve: ExternalNeedResolver = async (ids) => {
    calls.push(ids);
    return new Map([[need, "accepted"]]);
  };
  assert.equal((await listDebts(root, "active", 1, undefined, resolve)).more, true);
  assert.deepEqual(calls, []);
  const observed = await listDebts(root, "active", undefined, undefined, resolve);
  assert.equal(observed.rows.find(({ id }) => id === blocked.id)?.disposition, "ready");
  assert.deepEqual(calls, [[need]]);
});

test("Debt add, update, terminal, and reopen publish atomically and retain native reads", async (t) => {
  const { root, debts } = await fixture(t);
  assert.deepEqual(Object.keys(debts), ["root"]);
  assert.deepEqual(await debts.list(), { kind: "debt-catalogue", rows: [] });

  const added = await debts.add({ title: "Atomic update", body: "line one\nline two\n" });
  assert.ok(added.kind === "accepted");
  const id = added.id;
  const handle = debts.debt(id);
  assert.deepEqual(Object.keys(handle), ["id"]);
  assert.equal((await handle.read()).id, id);
  assert.deepEqual(await debts.debt("debt/missing").read(), { kind: "missing", id: "debt/missing" });
  assert.deepEqual(await debts.debt("debt/missing").update({ note: "missing" }), {
    kind: "refused",
    reason: "debt-missing",
  });

  const dependent = await debts.addDocument({ markdown: `---\ntitle: Dependent\nneeds:\n  - ${id}\n---\n` });
  assert.ok(dependent.kind === "accepted");
  assert.equal((await debts.add({ title: "Blocked by absent debt", needs: ["debt/missing"] })).kind, "refused");
  const disposition = async () => (await debts.list()).rows.find((row) => row.id === dependent.id)?.disposition;
  assert.deepEqual((await debts.list()).rows.map((row) => [row.id, row.disposition]).sort(),
    [[id, "ready"], [dependent.id, "blocked"]].sort());
  assert.deepEqual(await debts.doctor(), { kind: "present" });
  const fresh = Debts.of(await World.at(root));
  assert.equal((await fresh.debt(id).read()).kind, "present");

  assert.deepEqual(await handle.update({ note: "old" }), { kind: "accepted", changes: ["note"] });
  assert.deepEqual(await handle.update({ edits: [{ oldText: "line two", newText: "line two updated" }] }), {
    kind: "accepted",
    changes: ["body"],
  });
  await assert.rejects(() => handle.update({ edits: [{ oldText: "missing", newText: "x" }] }), /did not match/u);
  assert.throws(() => handle.update({ body: "whole", edits: [{ oldText: "one", newText: "1" }] }), /mutually exclusive/u);

  assert.throws(
    () => handle.update({ edits: [{ old: "line one", new: "legacy" }] } as never),
    { name: "KeiyakuError", category: "invalid-input", message: /Unrecognized keys: "old", "new"/u },
  );

  const path = debtAuthorityFile(root, id);
  const before = await readDetail(debts, id);
  // Ordinary manual YAML spelling remains authoritative even on a no-op.
  writeFileSync(path, readFileSync(path, "utf8").replace("title: Atomic update", 'title: "Atomic update"'));
  const published: DebtDocument[] = [];
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, "renameSync", (...args: Parameters<typeof rename>) => {
    if (String(args[1]) === path) published.push(parseDebtDocument(readFileSync(args[0]), id));
    return rename(...args);
  });
  syncBuiltinESMExports();
  try {
    const original = readFileSync(path);
    assert.deepEqual(await handle.update({ state: "open" }), { kind: "accepted" });
    assert.deepEqual(readFileSync(path), original);
    assert.equal(published.length, 0);
    assert.deepEqual(await handle.update({ title: "Finished", note: "complete", state: "done" }), {
      kind: "accepted",
      changes: ["title", "note", "state"],
    });
    const after = await readDetail(debts, id);
    assert.deepEqual(published.map(({ title, note, state }) => [title, note, state]), [["Finished", "complete", "done"]]);
    assert.equal(await disposition(), "ready");
    assert.equal(after.createdAt, before.createdAt);
    assert.ok(after.updatedAt > before.updatedAt);
    const bytes = readFileSync(path, "utf8").replace("title: Finished", 'title: "Finished"');
    writeFileSync(path, bytes);
    assert.deepEqual(await handle.update({ state: "done" }), { kind: "accepted" });
    assert.equal(readFileSync(path, "utf8"), bytes);
    assert.equal(published.length, 1);
    assert.deepEqual(await handle.update({ note: "later testimony", state: "done" }), {
      kind: "accepted",
      changes: ["note"],
    });
    assert.equal((await readDetail(debts, id)).note, "later testimony");
    assert.deepEqual(await handle.update({ title: "Edited after completion" }), {
      kind: "accepted",
      changes: ["title"],
    });
    assert.equal((await readDetail(debts, id)).state, "done");
    for (const state of ["open", "drop", "open", "done", "drop", "open"] as const) {
      assert.deepEqual(await handle.update({ state }), { kind: "accepted", changes: ["state"] });
      assert.equal((await readDetail(debts, id)).state, state);
    }
    assert.equal(await disposition(), "blocked");
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});
