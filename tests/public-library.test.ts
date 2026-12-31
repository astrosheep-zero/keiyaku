import "./keiyaku-invocation.cases.js";
import "./lifecycle-selection.cases.js";
import "./mixed-wait.cases.js";
import assert from "node:assert/strict";
import test from "node:test";
import { Akumas, Keis, KeiyakuError, isKeiyakuError, Repo, World, type KeiyakuErrorOptions } from "../src/index.js";
import { accepted, document, present, repositoryWithMain } from "./support/library-verbs.js";
import { temporaryDirectory } from "./support/process.js";

test("root SDK error codes are optional, enumerable, and guardable", () => {
  const plain = new KeiyakuError("internal", "plain");
  const coded = new KeiyakuError("internal", "coded", { code: "invalid-world" });
  assert.equal(Object.hasOwn(plain, "code"), false);
  assert.equal(Object.getOwnPropertyDescriptor(coded, "code")?.enumerable, true);
  assert.ok(isKeiyakuError(coded));
  assert.ok(isKeiyakuError(coded, "invalid-world"));
  assert.equal(isKeiyakuError(coded, "settings"), false);
  assert.equal(isKeiyakuError({ code: "invalid-world" }, "invalid-world"), false);
});

test("a root SDK error keeps its exact Tell failure receipt and native cause", async (t) => {
  const world = await World.at(temporaryDirectory(t, "keiyaku-public-errors-"));
  const id = Akumas.of(world).akuma("aku/worker/11111111").id;
  const cause = new TypeError("native cause");
  const options: KeiyakuErrorOptions = {
    cause,
    tell: { kind: "failed", akumaId: id, tellId: "exact-input",
      errors: [cause.message] },
  };
  const error = new KeiyakuError("invalid-input", "caller error", options);
  assert.equal(error.cause, cause);
  assert.equal(error.tell, options.tell);
  assert.ok(Object.isFrozen(error.tell));
  assert.equal(Reflect.set(error, "tell", undefined), false);
});

test("public Keis.bind keeps its native handle outside JSON and uses the Repo worktree branch", async () => {
  const repo = await Repo.at(repositoryWithMain().path);
  const bound = accepted(await Keis.of(repo).bind({ terms: document(), gates: [] }));
  const { kei, contractId, worktreePath } = bound;
  assert.equal(present(await kei.state()).coordinates.target, "refs/heads/main");
  assert.equal(kei.id, contractId);
  assert.deepEqual(kei.toJSON(), { contract: contractId });
  const json = JSON.parse(JSON.stringify(bound));
  assert.equal(Object.hasOwn(json, "kei"), false);
  assert.deepEqual([json.contractId, json.target, json.worktreePath], [contractId, "refs/heads/main", worktreePath]);
});

test("Repo coordinates can only come from Repo.at and stay pinned at runtime", async () => {
  const raw = repositoryWithMain();
  const repo = await Repo.at(raw.path);
  assert.throws(
    () => Reflect.construct(Repo, [{ primaryWorktree: repo.root, invocationWorktree: repo.cwd }]),
    { name: "TypeError", message: "Repo handles are created by Repo.at" },
  );
  assert.equal(Reflect.set(repo, "root", "/other-world"), false);
});

test("Repo.at rejects an absent or relative worktree coordinate before any filesystem work", async () => {
  for (const path of [undefined, {}, "relative/worktree"] as const) {
    await assert.rejects(() => Reflect.apply(Repo.at, Repo, [path]), /repository path must be (?:a nonblank string|absolute)/u);
  }
  await assert.rejects(() => Repo.at("/tmp", { extra: true } as never), /unknown field: extra/u);
  await assert.rejects(() => Repo.at("/tmp", null as never), /Repo\.at options must be an object/u);
});
