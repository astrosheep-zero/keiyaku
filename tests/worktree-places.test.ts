import { accepted, repositoryWithMain } from "./support/library-verbs.js";
import { contractMarkdown } from "./support/markdown.js";
import { projectSettings } from "../src/settings.js";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import test from "node:test";
import {
  appointManagedWorktrees,
  placeRegisterPath,
  readManagedWorktreeAppointment,
  readPlaceRegister,
  releaseManagedWorktrees,
} from "../src/workspace-place.js";
import { contractId } from "../src/core/facts/types.js";
import { worktreePath } from "../src/git/workspace.js";
import { Keis, Repo } from "../src/index.js";
import type { HookCommand } from "../src/git/hooks.js";
import { repositoryAt } from "../src/git/repository.js";

function contractBody(title: string): string {
  return contractMarkdown(title, {
    Intent: "Keep worktree Places and their hook effects recoverable.",
    Design: "Reconcile the managed worktree at its appointed path.",
    Region: "```\nsrc/**\n```",
  });
}

test("readable Place rotation skips occupied names and preserves legacy appointments", async () => {
  const fixture = repositoryWithMain();
  const git = await repositoryAt(fixture.path);
  const existing = contractId("kei/other");
  const hashName = "w-0c842e11b43cefd6da37c6639bd3cf4004d9a7bfdaaff8c11720f60fca8ee6d7";
  const registerPath = placeRegisterPath(git);
  mkdirSync(join(git.commonDirectory, "keiyaku"), { recursive: true });
  const legacy = `{"version":1,"appointments":{"atlantis":"kei/held","${hashName}":"${existing}"}}\n`;
  writeFileSync(registerPath, legacy);
  await appointManagedWorktrees(git, [existing]);
  assert.equal(readFileSync(registerPath, "utf8"), legacy);

  const registered = worktreePath(git, "hogwarts");
  fixture.run(["worktree", "add", "--quiet", "--detach", registered]);
  rmSync(registered, { recursive: true });
  const file = worktreePath(git, "narnia");
  writeFileSync(file, "foreign\n");

  const first = contractId("kei/first");
  const second = contractId("kei/second");
  const register = await appointManagedWorktrees(git, [first, existing, second]);
  assert.equal(register.get(first), "neverland");
  assert.equal(register.get(second), "mordor");
  assert.equal(register.get(contractId("kei/held")), "atlantis");
  assert.equal(register.get(existing), hashName);
  assert.deepEqual(await readPlaceRegister(git), register);
  assert.equal(readFileSync(file, "utf8"), "foreign\n");
});

test("Place rotation survives empty state and restart, then wraps before numbering", async () => {
  const fixture = repositoryWithMain();
  const git = await repositoryAt(fixture.path);
  const first = contractId("kei/first");
  assert.equal((await appointManagedWorktrees(git, [first])).get(first), "atlantis");
  await releaseManagedWorktrees(git, [first]);
  assert.equal((await readPlaceRegister(git)).size, 0);

  const reopened = await repositoryAt(fixture.path);
  const second = contractId("kei/second");
  assert.equal((await appointManagedWorktrees(reopened, [second])).get(second), "hogwarts");

  const fill = Array.from({ length: 172 }, (_, index) => contractId(`kei/fill-${index}`));
  const full = await appointManagedWorktrees(reopened, fill);
  assert.ok([...full.values()].every((name) => /^[a-z]+$/u.test(name)));
  assert.equal(full.get(fill.at(-2)!), "clawmachine");
  assert.equal(full.get(fill.at(-1)!), "atlantis");
  await releaseManagedWorktrees(reopened, [fill.at(-1)!]);

  const wrapped = contractId("kei/wrapped");
  const overflow = contractId("kei/overflow");
  const register = await appointManagedWorktrees(reopened, [wrapped, overflow]);
  assert.equal(register.get(wrapped), "atlantis");
  assert.equal(register.get(overflow), "hogwarts2");
  assert.equal(new Set(register.values()).size, full.size + 1);
});

function settingsHooks(root: string, hooks: Readonly<Record<string, readonly HookCommand[]>>): void {
  mkdirSync(join(root, ".keiyaku"), { recursive: true });
  writeFileSync(join(root, ".keiyaku", "settings.json"), `${JSON.stringify({ worktree: hooks })}\n`);
}

test("terminal cleanup releases the Place only after hooks and removal succeed", async () => {
  const { path } = repositoryWithMain();
  const ready = join(path, ".git", "destroy-ready");
  const destroy = {
    name: "destroy",
    argv: [process.execPath, "-e", "if (!require('node:fs').existsSync(process.argv[1])) process.exit(9)", ready],
    timeoutMs: 5_000,
  };
  settingsHooks(path, { destroy: [destroy] });
  const contracts = Keis.of(await Repo.at(path), { settings: await projectSettings(path) });
  const { kei, contractId: id, worktreePath } = accepted(await contracts.bind({ terms: contractBody("Release order") }));
  const git = await repositoryAt(path);
  const appointment = await readManagedWorktreeAppointment(git, id);
  assert.equal(appointment.kind, "appointed");
  assert.equal(worktreePath, appointment.path);
  assert.match(basename(appointment.path), /^[a-z]+$/u);
  const failed = accepted(await kei.abandon({}));
  assert.match(failed.errors?.[0] ?? "", /worktree-hook-failed/u);
  assert.equal(existsSync(appointment.path), true);
  assert.deepEqual(await readManagedWorktreeAppointment(git, id), appointment);
  writeFileSync(ready, "ready\n");
  const released = await contracts.reconcile({ contract: id, retryHooks: true });
  assert.equal(released.kind, "contract");
  assert.equal(released.errors, undefined);
  assert.equal(existsSync(appointment.path), false);
  assert.deepEqual(await readManagedWorktreeAppointment(git, id), { kind: "unappointed" });
});

test("terminal cleanup keeps unregistered residual bytes and releases the Place after removing the empty shell", async () => {
  const { path, run } = repositoryWithMain();
  settingsHooks(path, { destroy: [{ name: "stop", argv: [process.execPath, "-e", "process.exit(1)"], timeoutMs: 5_000 }] });
  const contracts = Keis.of(await Repo.at(path), { settings: await projectSettings(path) });
  const { kei, contractId: id, worktreePath: working } = accepted(
    await contracts.bind({ terms: contractBody("Unregistered terminal residue") }),
  );
  assert.ok(working);
  assert.match(accepted(await kei.abandon({})).errors?.[0] ?? "", /worktree-hook-failed/u);
  run(["worktree", "remove", "--force", working]);
  mkdirSync(working);
  const userFile = join(working, "residue");
  writeFileSync(userFile, "foreign bytes\n");

  const git = await repositoryAt(path);
  const retained = await contracts.reconcile({});
  assert.equal(retained.kind, "world");
  assert.equal(retained.warnings, undefined);
  assert.deepEqual(retained.contracts?.find(({ contractId }) => contractId === id)?.warnings, [
    `worktree-retained: ${working}`,
  ]);
  assert.equal(readFileSync(userFile, "utf8"), "foreign bytes\n");
  assert.equal((await readManagedWorktreeAppointment(git, id)).kind, "appointed");

  unlinkSync(userFile);
  const removed = await contracts.reconcile({ contract: id });
  assert.equal(removed.kind, "contract");
  assert.deepEqual(removed.effects?.filter(({ kind }) => kind === "worktree-removed"), [
    { kind: "worktree-removed", path: working },
  ]);
  assert.equal(existsSync(working), false);
  assert.deepEqual(await readManagedWorktreeAppointment(git, id), { kind: "unappointed" });
  assert.deepEqual(await contracts.reconcile({}), { kind: "world" });
});
