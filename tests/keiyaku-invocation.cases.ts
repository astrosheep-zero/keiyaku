import { formatZodError, isKeiyakuError } from "../src/errors.js";
import { z } from "zod";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import test from "node:test";
import { Akumas, Debts, Keis, Keiyaku, Repo, World } from "../src/index.js";
import { bornLineageAkuma } from "./support/akuma-fixtures.js";
import { repositoryWithCommit } from "./support/git.js";
import { accepted, document } from "./support/library-verbs.js";
import { temporaryDirectory } from "./support/process.js";

const markdown = document();

test("construction captures explicit inputs synchronously without observing cwd", async (t) => {
  const home = temporaryDirectory(t, "keiyaku-invocation-home-");
  const missing = join(home, "missing");
  const facet = Keiyaku.for({ cwd: missing, environment: {}, home });
  assert.ok(facet instanceof Keiyaku);
  await assert.rejects(facet.ls({ selector: "kei/" }), /invocation cwd is not an existing directory/u);

  assert.throws(
    () => Keiyaku.for({ cwd: "relative", environment: {} }),
    (error: unknown) => isKeiyakuError(error, "usage") && error.category === "invalid-input",
  );

  const environment: Record<string, string> = { PI_SESSION_ID: "captured" };
  const captured = Keiyaku.for({ cwd: home, environment, home });
  environment.PI_SESSION_ID = "changed";
  assert.deepEqual((await captured.whoami({})).self, { kind: "external", id: "pi:captured" });
});

test("facet delegates reads and mutations using selected Repo but invocation World", async (t) => {
  const home = temporaryDirectory(t, "keiyaku-invocation-home-");
  const first = repositoryWithCommit();
  const second = repositoryWithCommit();
  const worldA = await World.at(first.path);
  const worldB = await World.at(second.path);
  writeFileSync(join(worldA, ".keiyaku", "settings.json"), JSON.stringify({ plugins: {} }));
  const debtA = accepted(await Debts.of(worldA).add({ title: "Debt in invocation world" })).id;
  accepted(await Debts.of(worldB).add({ title: "Debt in selected repo world" }));
  const worker = await bornLineageAkuma({
    root: worldA,
    akumaName: "worker",
    draw: "1234abcd",
    createdAt: "2026-08-08T00:00:00.000Z",
  });
  const facet = Keiyaku.for({ cwd: first.path, repo: relative(first.path, second.path), environment: {}, home });
  const bound = accepted(await facet.bind({ terms: markdown, gates: ["reviewed"] }));
  const selectedContracts = await facet.ls({ selector: "kei/" });
  assert.ok(selectedContracts.kind === "contract-catalogue");
  assert.deepEqual(selectedContracts.rows?.map(({ id }) => id), [bound.contractId]);
  assert.ok(bound.worktreePath);
  const appointment = relative(second.path, bound.worktreePath);
  assert.ok(appointment && !isAbsolute(appointment) && !appointment.startsWith(`..${sep}`));

  const selectedDebts = await facet.ls({ selector: "debt/" });
  assert.ok(selectedDebts.kind === "debt-catalogue" && "rows" in selectedDebts);
  assert.deepEqual(selectedDebts.rows.map(({ id }) => id), [debtA]);
  const selectedWorkers = await facet.ls({ selector: "aku/worker", lifecycle: "all" });
  assert.ok(selectedWorkers.kind === "akuma-catalogue");
  assert.deepEqual(selectedWorkers.rows?.map(({ id }) => id), [worker.id]);

  const repo = await Repo.at(second.path);
  const contractWait = (await facet.wait({ selectors: [bound.contractId], duration: "0ms" })).members[0];
  assert.ok(contractWait && "contract" in contractWait);
  const native = (await Keis.of(repo).wait({ contracts: [bound.contractId], timeoutMs: 0 })).contracts[0];
  assert.equal(contractWait.contract, native?.id);
  assert.equal(contractWait.phase, native?.summary?.phase);
  assert.equal(contractWait.state, "waiting");
  const unusedRepo = Keiyaku.for({ cwd: first.path, repo: join(home, "absent"), environment: {}, home });
  assert.deepEqual(
    (await unusedRepo.wait({ selectors: [worker.id], duration: "0ms" })).members,
    (await Akumas.of(worldA).wait({ akuma: [worker.id], timeoutMs: 0 })).results,
  );
});

test("generic empty inputs and execution controls match typed calls", async (t) => {
  const home = temporaryDirectory(t, "keiyaku-empty-input-");
  const facet = Keiyaku.for({ cwd: home, environment: {}, home });
  assert.deepEqual(await facet.run("whoami"), await facet.whoami());
  const reason = new Error("stop before observation");
  const signal = AbortSignal.abort(reason);
  for (const verb of ["deliver", "verify", "abandon", "show", "status", "history", "reconcile", "debt.doctor", "kanshi", "region", "whoami", "settings", "nuke"] as const) {
    await assert.rejects(facet.run(verb, undefined, { signal }), (error) => error === reason);
  }
  await assert.rejects(facet.run("amend", { reason: "Retain patch locally.", target: null }, { signal }),
    (error: unknown) => error === reason);
  await assert.rejects(facet.run("review", undefined as never), (error: unknown) => isKeiyakuError(error, "usage"));
});

test("coordinate shape and contradictory intent are still checked before discovery", async () => {
  const cwd = "/nonexistent-keiyaku-cwd";
  for (const repo of [" ", 42, "broken\0path"]) {
    assert.throws(() => Keiyaku.for({ cwd, repo: repo as string, environment: {} }), /repo must be a nonblank path string/u);
  }
  const facet = Keiyaku.for({ cwd, repo: "/nonexistent-keiyaku-repo", environment: {} });
  await assert.rejects(
    facet.run("kill", { selector: "kei/example" }),
    (error: unknown) => isKeiyakuError(error, "usage") && !error.message.includes("invocation cwd"),
  );
});

test("unknown top-level fields list the keys admitted by the verb", async () => {
  const facet = Keiyaku.for({ cwd: "/nonexistent-keiyaku-cwd", environment: {} });
  await assert.rejects(
    facet.run("history", { selector: "@worker", last: 3 } as never),
    /Unrecognized key: "last" \(valid keys: selector, item, before, since, limit, full\)/u,
  );

  const schema = z.union([
    z.strictObject({ selector: z.string(), item: z.string().optional() }).readonly(),
    z.strictObject({ selector: z.string(), limit: z.number().optional() }).transform((value) => value),
  ]).optional();
  const parsed = schema.safeParse({ selector: "@worker", last: 3 });
  assert.ok(!parsed.success);
  assert.equal(formatZodError(parsed.error, schema), 'Unrecognized key: "last" (valid keys: selector, item, limit)');
});

test("Contract operations read project Settings from the selected Repo rather than the invocation World", async (t) => {
  const home = temporaryDirectory(t, "keiyaku-repo-settings-home-");
  const first = repositoryWithCommit();
  const second = repositoryWithCommit();
  const worldA = await World.at(first.path);
  const worldB = await World.at(second.path);
  const settings = (world: string, value: object) => writeFileSync(join(world, ".keiyaku", "settings.json"), JSON.stringify(value));
  settings(worldA, {
    worktree: { create: [{ name: "wrong-world", argv: [process.execPath, "-e", "process.exit(1)"], timeoutMs: 5_000 }] },
    gates: { "world-a-only": { kind: "bundle", gates: ["reviewed"] } },
  });
  settings(worldB, {
    worktree: { create: [{
      name: "repo-b-hook", argv: [process.execPath, "-e", "require('node:fs').writeFileSync('.repo-b-hook-ran', 'ok')"],
      timeoutMs: 5_000,
    }] },
    gates: { "repo-b-only": { kind: "bundle", gates: ["reviewed"] } },
  });

  const from = (cwd: string) => Keiyaku.for({ cwd, repo: second.path, environment: {}, home });
  const outside = join(temporaryDirectory(t, "keiyaku-outside-world-"), "sub");
  mkdirSync(outside);
  for (const cwd of [first.path, outside]) {
    const bound = accepted(await from(cwd).bind({ terms: markdown, gates: ["repo-b-only"] }));
    assert.ok(bound.worktreePath);
    assert.ok(existsSync(join(bound.worktreePath, ".repo-b-hook-ran")));
  }
  await assert.rejects(from(first.path).bind({ terms: markdown, gates: ["world-a-only"] }), /Unknown gate 'world-a-only'/u);
  const worldSettings = await Keiyaku.for({ cwd: first.path, environment: {}, home }).settings();
  const gates = worldSettings.namespace("gates").entries;
  assert.ok(gates?.["world-a-only"]);
  assert.equal(gates["repo-b-only"], undefined);
});
