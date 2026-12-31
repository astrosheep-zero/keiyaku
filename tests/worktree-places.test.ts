import { accepted, repositoryWithMain } from "./support/library-verbs.js";
import { contractMarkdown } from "./support/markdown.js";
import { projectSettings } from "../src/settings.js";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { appointedWorktreePath } from "./support/git.js";
import { temporaryDirectory } from "./support/process.js";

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

test("readable Place rotation survives release of the last appointment", async () => {
  const fixture = repositoryWithMain();
  const git = await repositoryAt(fixture.path);
  const first = contractId("kei/first");
  assert.equal((await appointManagedWorktrees(git, [first])).get(first), "atlantis");
  await releaseManagedWorktrees(git, [first]);
  assert.equal((await readPlaceRegister(git)).size, 0);

  const reopened = await repositoryAt(fixture.path);
  const second = contractId("kei/second");
  assert.equal((await appointManagedWorktrees(reopened, [second])).get(second), "hogwarts");
});

test("readable Place rotation reuses freed names on wrap and numbers only when full", async () => {
  const git = await repositoryAt(repositoryWithMain().path);
  const fill = Array.from({ length: 173 }, (_, index) => contractId(`kei/fill-${index}`));
  const initial = await appointManagedWorktrees(git, fill);
  assert.ok(fill.every((id) => /^[a-z]+$/u.test(initial.get(id) ?? "")));
  assert.equal(initial.get(fill.at(-1)!), "clawmachine");
  await releaseManagedWorktrees(git, [fill[0]!]);

  const wrapped = contractId("kei/wrapped");
  const overflow = contractId("kei/overflow");
  const register = await appointManagedWorktrees(git, [wrapped, overflow]);
  assert.equal(register.get(wrapped), "atlantis");
  assert.equal(register.get(overflow), "hogwarts2");
  assert.equal(new Set(register.values()).size, fill.length + 1);
});

function settingsHooks(root: string, hooks: Readonly<Record<string, readonly HookCommand[]>>): void {
  mkdirSync(join(root, ".keiyaku"), { recursive: true });
  writeFileSync(join(root, ".keiyaku", "settings.json"), `${JSON.stringify({ worktree: hooks })}\n`);
}

test("terminal cleanup releases the Place only after hooks and removal succeed", async (t) => {
  const repository = repositoryWithMain();
  const directory = temporaryDirectory(t, "keiyaku-place-hook-");
  const attempts = join(directory, "attempts.log");
  const ready = join(directory, "ready");
  const destroy = {
    name: "destroy",
    argv: [
      process.execPath,
      "-e",
      [
        `const fs = require("node:fs");`,
        `fs.appendFileSync(${JSON.stringify(attempts)}, "attempt\\n");`,
        `if (!fs.existsSync(${JSON.stringify(ready)})) process.exit(9);`,
      ].join(" "),
    ],
    timeoutMs: 5_000,
  };
  settingsHooks(repository.path, { create: [], destroy: [destroy] });
  const settings = await projectSettings(repository.path);
  const repo = await Repo.at(repository.path);
  const bound = accepted(
    await Keis.of(repo, { settings }).bind({
      terms: contractBody("Release order"),
    }),
  );
  const git = await repositoryAt(repository.path);
  const appointment = await readManagedWorktreeAppointment(git, bound.contractId);
  assert.ok(appointment.kind === "appointed", 'expected appointment.kind = "appointed"');
  assert.equal(bound.worktreePath, appointment.path);
  assert.match(basename(appointment.path), /^[a-z]+$/u);
  const failed = accepted(await bound.kei.abandon({}));
  assert.ok((failed.errors ?? []).length > 0, JSON.stringify(failed));
  assert.equal(existsSync(appointment.path), true);
  assert.deepEqual(await readManagedWorktreeAppointment(git, bound.contractId), appointment);
  writeFileSync(ready, "ready\n");
  const released = await Keis.of(repo, { settings }).reconcile({
    contract: bound.contractId,
    retryHooks: true,
  });
  assert.ok(released.kind === "contract");
  assert.equal((released.errors ?? []).length, 0, JSON.stringify(released));
  assert.equal(existsSync(appointment.path), false);
  assert.deepEqual(await readManagedWorktreeAppointment(git, bound.contractId), {
    kind: "unappointed",
  });
});

function lines(path: string): readonly string[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter((line) => line.length > 0);
}

test("a managed create phase reports its first failing command and runs no later command", async (t) => {
  const repository = repositoryWithMain();
  const commands = join(temporaryDirectory(t, "keiyaku-hook-failure-"), "commands.log");
  const append = (value: string) =>
    `require("node:fs").appendFileSync(${JSON.stringify(commands)}, ${JSON.stringify(value)})`;
  const prepare = (fails: boolean): HookCommand => ({
    name: "prepare",
    argv: [
      process.execPath,
      "-e",
      `${append("prepare\n")}${fails ? '; process.stderr.write("prepare failed\\n"); process.exit(7)' : ""}`,
    ],
    timeoutMs: 5_000,
  });
  const later: HookCommand = { name: "later", argv: [process.execPath, "-e", append("later\n")], timeoutMs: 5_000 };
  settingsHooks(repository.path, { create: [prepare(true), later], destroy: [] });
  const settings = await projectSettings(repository.path);
  const repo = await Repo.at(repository.path);
  const bound = accepted(
    await Keis.of(repo, { settings }).bind({
      terms: contractBody("Failing create hook"),
    }),
  );
  const id = bound.contractId;
  const worktree = await appointedWorktreePath(await repositoryAt(repository.path), id);
  assert.equal(bound.worktreePath, worktree);

  const lag = bound.errors?.find((diagnostic) => diagnostic.includes("worktree-hook-failed"));
  assert.ok(lag, JSON.stringify(bound));
  for (const evidence of ["create", worktree, "prepare", "exit 7", "prepare failed"]) assert.ok(lag.includes(evidence), lag);
  assert.deepEqual(lines(commands), ["prepare"]);
  assert.equal(existsSync(worktree), true);

  settingsHooks(repository.path, { create: [prepare(false), later], destroy: [] });
  const repaired = await Keis.of(repo, { settings: await projectSettings(repository.path) }).reconcile({
    contract: id,
    retryHooks: true,
  });
  assert.ok(repaired.kind === "contract");
  assert.equal(
    (repaired.errors ?? []).some((diagnostic) => diagnostic.includes("worktree-hook-failed")),
    false,
  );
  assert.deepEqual(lines(commands), ["prepare", "prepare", "later"]);
});
