import { isKeiyakuError } from "../src/errors.js";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import fsPromises, { readFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { deferred, temporaryDirectory } from "./support/process.js";
import { debtAuthorityFile, debtDocument, writeDebtAuthority } from "./support/debt.js";
import { acquireSqliteTransactionLock } from "../src/coordination/sqlite-transaction-lock.js";
import { Debts } from "../src/debt/index.js";
import { nukeDebt } from "../src/debt/operations.js";
import { type DebtId } from "../src/debt/identity.js";
import { readBoard } from "../src/debt/store.js";
import { World, type WorldRoot } from "../src/world.js";

const authorityWorld = (t: TestContext) => World.at(temporaryDirectory(t, "keiyaku-v4-debt-store-"));

function debtIds(prefix: string, count: number): DebtId[] {
  return Array.from({ length: count }, (_, index) => `debt/${prefix}-${String(index).padStart(2, "0")}` as DebtId);
}

type AuthorityReads = { started: number; active: number; completed: number; maximum: number };

function mockAuthorityReads(
  t: TestContext,
  root: WorldRoot,
  intercept: (path: string, read: () => Promise<unknown>, reads: AuthorityReads) => Promise<unknown>,
  onComplete?: (reads: AuthorityReads) => void,
) {
  const originalRead = fsPromises.readFile;
  const reads: AuthorityReads = { started: 0, active: 0, completed: 0, maximum: 0 };
  const mock = t.mock.method(fsPromises, "readFile", async (...args: Parameters<typeof readFile>) => {
    const path = String(args[0]);
    if (!path.startsWith(join(root, ".keiyaku", "debts"))) return originalRead(...args);
    reads.started += 1;
    reads.active += 1;
    reads.maximum = Math.max(reads.maximum, reads.active);
    try {
      return await intercept(path, () => originalRead(...args), reads);
    } finally {
      reads.active -= 1;
      reads.completed += 1;
      onComplete?.(reads);
    }
  });
  syncBuiltinESMExports();
  return {
    reads,
    restore() {
      mock.mock.restore();
      syncBuiltinESMExports();
    },
  };
}

async function holdDebtLock(path: string, action: () => Promise<void>): Promise<void> {
  const held = await acquireSqliteTransactionLock({ path, mode: "immediate", timeoutMs: 100 });
  try {
    await action();
  } finally {
    held.close();
  }
}

async function addedDebt(debts: ReturnType<typeof Debts.of>, title: string): Promise<DebtId> {
  const result = await debts.add({ title });
  assert.ok(result.kind === "accepted");
  return result.id;
}

test("active Debt catalogues exclude terminal work before bounding, sort by priority, and judge released prerequisites", async (t) => {
  const root = await authorityWorld(t);
  for (const document of [
    debtDocument({ id: "debt/done", title: "Completed", state: "done", updatedAt: "2026-08-20T00:00:00.000Z" }),
    debtDocument({ id: "debt/drop", title: "Dropped", state: "drop", updatedAt: "2026-08-19T00:00:00.000Z" }),
    debtDocument({
      id: "debt/blocked",
      title: "Blocked",
      priority: 2,
      needs: ["debt/missing"],
      updatedAt: "2026-08-18T00:00:00.000Z",
    }),
    debtDocument({
      id: "debt/ready",
      title: "Ready",
      priority: 0,
      needs: ["debt/done", "debt/drop"],
      createdAt: "2026-08-10T00:00:00.000Z",
      updatedAt: "2026-08-10T00:00:00.000Z",
    }),
  ])
    writeDebtAuthority(root, document);

  assert.deepEqual(await Debts.of(root).list({ limit: 1 }), {
    kind: "debt-catalogue",
    rows: [{ id: "debt/ready", title: "Ready", priority: 0, disposition: "ready" }],
    more: true,
  });
  assert.deepEqual(await Debts.of(root).list(), {
    kind: "debt-catalogue",
    rows: [
      { id: "debt/ready", title: "Ready", priority: 0, disposition: "ready" },
      { id: "debt/blocked", title: "Blocked", priority: 2, disposition: "blocked" },
    ],
  });
});

test("complete Debt reads bound in-flight I/O and retain canonical board and byte order", async (t) => {
  const root = await authorityWorld(t);
  const ids = debtIds("read", 24);
  for (const id of [...ids].reverse()) writeDebtAuthority(root, debtDocument({ id, title: id }));
  const firstWave = deferred();
  const released = deferred();
  const driver = mockAuthorityReads(t, root, async (_path, read, reads) => {
    if (reads.started === 8) firstWave.resolve();
    await released.promise;
    return read();
  });
  const pending = readBoard(root);
  try {
    await firstWave.promise;
    assert.equal(driver.reads.started, 8);
    assert.equal(driver.reads.active, 8);
    released.resolve();
    const snapshot = await pending;
    assert.equal(driver.reads.maximum, 8);
    assert.equal(driver.reads.completed, ids.length);
    assert.equal(driver.reads.active, 0);
    assert.deepEqual([...snapshot.board.debts.keys()], ids);
    assert.deepEqual([...snapshot.bytes.keys()], ids);
    for (const id of ids) assert.deepEqual(snapshot.bytes.get(id), readFileSync(debtAuthorityFile(root, id)));
  } finally {
    released.resolve();
    await pending.catch(() => undefined);
    driver.restore();
  }
});

async function drainFailure(t: TestContext, corrupt: boolean): Promise<void> {
  const root = await authorityWorld(t);
  const ids = debtIds("failure", 16);
  for (const id of ids) writeDebtAuthority(root, debtDocument({ id, title: id }));
  const first = debtAuthorityFile(root, ids[0]!);
  const later = debtAuthorityFile(root, ids[1]!);
  if (corrupt) writeFileSync(first, "not Debt authority\n");
  const earlyError = new Error("earlier read failed");
  const laterError = new Error("later read failed");
  const released = deferred();
  const othersFinished = deferred();
  const driver = mockAuthorityReads(
    t,
    root,
    async (path, read) => {
      if (path === first) {
        await released.promise;
        if (!corrupt) throw earlyError;
      }
      if (path === later) throw laterError;
      return read();
    },
    (reads) => {
      if (reads.completed === ids.length - 1) othersFinished.resolve();
    },
  );
  let settled = false;
  const pending = readBoard(root).then(
    () => {
      settled = true;
      assert.fail("expected authority failure");
    },
    (error: unknown) => {
      settled = true;
      return error;
    },
  );
  try {
    await othersFinished.promise;
    assert.equal(settled, false);
    released.resolve();
    const error = await pending;
    assert.equal(driver.reads.completed, ids.length);
    if (corrupt) {
      assert.ok(isKeiyakuError(error, "debt-authority-corruption"));
      assert.equal(error.message, "debt document must begin with YAML front matter");
    } else assert.equal(error, earlyError);
  } finally {
    released.resolve();
    await pending.catch(() => undefined);
    driver.restore();
  }
}

test("complete Debt reads drain before reporting the first canonical authority failure", async (t) => {
  for (const corrupt of [false, true])
    await t.test(corrupt ? "earlier corrupt Markdown" : "earlier I/O failure", (subtest) =>
      drainFailure(subtest, corrupt),
    );
});

test("Debt reset protects locked files and enumerates only after taking allocation custody", async (t) => {
  const root = await authorityWorld(t);
  const debts = Debts.of(root);
  const lockedId = await addedDebt(debts, "Keep locked");
  const owned = [lockedId, await addedDebt(debts, "Also owned")].map((id) => debtAuthorityFile(root, id));
  const foreign = join(root, ".keiyaku", "debts", "Not-Valid.md");
  writeFileSync(foreign, "invalid coordinate\n");
  const bytes = owned.map((path) => readFileSync(path));
  await holdDebtLock(join(root, ".keiyaku", "locks", "debt", `${lockedId.slice(5)}.sqlite`), async () => {
    await assert.rejects(nukeDebt(root, { timeoutMs: 25 }), /Debt reset lock contention/u);
    assert.deepEqual(owned.map((path) => readFileSync(path)), bytes);
    assert.equal(readFileSync(foreign, "utf8"), "invalid coordinate\n");
  });

  const created = join(root, ".keiyaku", "debts", "created-while-waiting.md");
  const allocation = join(root, ".keiyaku", "locks", "debt-allocation.sqlite");
  const contested = deferred();
  const exec = DatabaseSync.prototype.exec;
  const probe = t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
    try {
      return exec.call(this, sql);
    } catch (error) {
      if (sql === "BEGIN IMMEDIATE" && this.location() === allocation) contested.resolve();
      throw error;
    }
  });
  let reset: Promise<number> | undefined;
  try {
    await holdDebtLock(allocation, async () => {
      reset = nukeDebt(root, { timeoutMs: 5_000 });
      await Promise.race([contested.promise, reset.then(() => assert.fail("reset passed a held allocation lock"))]);
      writeFileSync(created, "not Debt authority\n");
    });
    assert.equal(await reset, owned.length + 1);
  } finally {
    probe.mock.restore();
    await reset?.catch(() => undefined);
  }
  assert.ok([...owned, created].every((path) => !existsSync(path)));
  assert.equal(readFileSync(foreign, "utf8"), "invalid coordinate\n");
});
