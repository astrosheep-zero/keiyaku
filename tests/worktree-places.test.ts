import { accepted, present, repositoryWithMain } from "./support/library-verbs.js";
import { contractMarkdown } from "./support/markdown.js";
import { projectSettings } from "../src/settings.js";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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
import { repositoryAt } from "../src/git/repository.js";

function contractBody(title: string): string {
  return contractMarkdown(title, {
    Context: "Place worktree.",
    Objective: "Keep Place appointments.",
    Design: "Use the appointed Place path.",
    Region: "```\nsrc/**\n```",
    Criteria: "### Result\nThe appointed Place is reused.\n",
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

test("terminal cleanup releases the Place only after hooks and removal succeed", async () => {
  const repository = repositoryWithMain();
  const directory = mkdtempSync(join(tmpdir(), "keiyaku-place-hook-"));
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
  mkdirSync(join(repository.path, ".keiyaku"), { recursive: true });
  writeFileSync(
    join(repository.path, ".keiyaku", "settings.json"),
    `${JSON.stringify({ worktree: { create: [], destroy: [destroy] } })}\n`,
  );
  const settings = await projectSettings(repository.path);
  const repo = await Repo.at({ path: repository.path });
  const bound = accepted(
    await Keis.of(repo, { settings }).bind({
      terms: contractBody("Release order"),
    }),
  );
  const git = await repositoryAt(repository.path);
  const appointment = await readManagedWorktreeAppointment(git, present(await bound.kei.state()).id);
  assert.ok(appointment.kind === "appointed", 'expected appointment.kind = "appointed"');
  assert.equal(bound.worktreePath, appointment.path);
  assert.match(basename(appointment.path), /^[a-z]+$/u);
  const failed = accepted(await bound.kei.abandon({}));
  assert.ok((failed.issues ?? []).length > 0, JSON.stringify(failed));
  assert.equal(existsSync(appointment.path), true);
  assert.deepEqual(await readManagedWorktreeAppointment(git, present(await bound.kei.state()).id), appointment);
  writeFileSync(ready, "ready\n");
  const released = await Keis.of(repo, { settings }).reconcile({
    contract: present(await bound.kei.state()).id,
    retryHooks: true,
  });
  assert.ok(released.kind === "contract");
  assert.equal((released.issues ?? []).length, 0, JSON.stringify(released));
  assert.equal(existsSync(appointment.path), false);
  assert.deepEqual(await readManagedWorktreeAppointment(git, present(await bound.kei.state()).id), {
    kind: "unappointed",
  });
});
