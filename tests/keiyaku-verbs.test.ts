import { isKeiyakuError } from "../src/errors.js";
import assert from "node:assert/strict";
import test from "node:test";
import { type VerbName, type VerbInput, type VerbRunFor } from "../src/library/keiyaku-verbs.js";
import { Keiyaku } from "../src/index.js";
import { classifyVerb } from "../src/library/keiyaku-classify.js";
import { repositoryWithMain, accepted, commitCandidate, document } from "./support/library-verbs.js";
import { temporaryDirectory } from "./support/process.js";
import { type Assert, type Exact } from "./support/schema-parity.js";

type TypedMethod<K extends VerbName> = K extends "debt.add"
  ? "debtAdd"
  : K extends "debt.addDocument"
    ? "debtAddDocument"
    : K extends "debt.update"
      ? "debtUpdate"
      : K extends "debt.doctor"
        ? "debtDoctor"
        : K;
type VerbParameters<K extends VerbName> = K extends "bind"
  ? [input: VerbInput<K>, run?: VerbRunFor<K> | undefined]
  : {} extends VerbInput<K>
    ? [input?: VerbInput<K> | undefined, run?: VerbRunFor<K> | undefined]
    : [input: VerbInput<K>, run?: VerbRunFor<K> | undefined];
export type TypedVerbParity = Assert<
  {
    [K in VerbName]: Exact<Parameters<Keiyaku[TypedMethod<K>]>, VerbParameters<K>>;
  }[VerbName]
>;
export type RequiredBusinessInputsStayRequired = Assert<
  Exact<
    {
      [K in "amend" | "spawn" | "fork" | "tell" | "kill" | "ls" | "debt.update"]: {} extends VerbInput<K> ? K : never;
    }["amend" | "spawn" | "fork" | "tell" | "kill" | "ls" | "debt.update"],
    never
  >
>;
export type DebtCancellationIsExecution = Assert<
  Exact<
    Extract<
      "signal",
      keyof VerbInput<"debt.add"> | keyof VerbInput<"debt.addDocument"> | keyof VerbInput<"debt.update">
    >,
    never
  >
>;

test("discovery admits canonical selections and pure owner input", async () => {
  for (const [selector, canonical] of [
    ["kei", "kei/"], ["debt", "debt/"], ["aku", "aku/"],
    ["aku/worker/", "aku/worker"], ["aku/\u732b", "aku/\u732b"], ["names/", "names"],
  ]) {
    assert.deepEqual(Keiyaku.verbs.ls.input.parse({ selector }), { selector: canonical });
  }
  const verbs = Keiyaku.verbs;
  for (const [name, input, valid] of [
    ["ls", { selector: "aku/", mine: true, lifecycle: "active" }, true],
    ["ls", { selector: "names", mine: true }, false],
    ["ls", { selector: "names/", lifecycle: "all" }, false],
    ["tell", { selector: "@worker", prompt: "hello", wait: true }, false],
    ["tell", { selector: "@worker", prompt: "hello", wait: "30s" }, true],
    ["kill", { selector: "aku/worker/*" }, true],
    ["kill", { selector: "kei/example" }, false],
    ["debt.update", { debt: "debt/foo-12345678", state: "done" }, true],
    ["debt.update", { id: "debt/foo-12345678", state: "done" }, false],
  ] as const) assert.equal(verbs[name].input.safeParse(input).success, valid, name);

  const facet = Keiyaku.for({ cwd: "/nonexistent-keiyaku-admission", environment: {} });
  for (const [name, input, expected] of [
    ["bind", { forkOf: "@short" }],
    ["bind", { terms: "x", gates: ["invalid gate"] }],
    ["amend", { reason: "Change prerequisites", after: ["bad"] }, /^after/u],
    ["amend", { target: null }, /^reason/u],
    ["amend", { reason: " \t", target: null }, /amend reason must be nonblank/u],
    ["amend", { reason: "Just checking" }, /at least one of edits, target, gates, or after/u],
    ["abandon", { note: "legacy" }, /Unrecognized key: "note"/u],
    ["abandon", { reason: " \t" }, /^reason: Must not be blank/u],
    ["spawn", { akumaName: "Bad Name" }],
    ["spawn", { akumaName: "worker", alias: "Bad Name" }],
    ["fork", { selector: "@worker", at: "turn/0" }],
    ["tell", { selector: "bad", prompt: "hello" }],
    ["kill", { selector: "aku/Bad/**" }],
    ["history", { selector: "bad" }],
    ["reconcile", { selector: "bad" }],
    ["show", { selector: "not-a-selector" }, "selector: show requires one Contract ID or one Debt ID"],
    ["ls", { mine: true }, "selector: ls requires a selector (kei, debt, aku, aku/<name>, or names)"],
    ...["kei/*", "debt/*", "aku/*", "aku/*/*", "aku/worker/*"].map((selector) =>
      ["ls", { selector }, "selector: invalid catalogue selector"] as const),
    ["region", { paths: [] }, /^paths: /u],
  ] as const) {
    await assert.rejects(facet.run(name, input as never), (error: unknown) => {
      assert.ok(isKeiyakuError(error, "usage"), name);
      if (typeof expected === "string") assert.equal(error.message, expected);
      else if (expected !== undefined) assert.match(error.message, expected);
      else assert.doesNotMatch(error.message, /invocation cwd/u);
      return true;
    });
  }
});

test("verb runner preserves native bind, show and review results", async (t) => {
  const home = temporaryDirectory(t, "keiyaku-verbs-home-");
  const repository = repositoryWithMain();
  const facet = Keiyaku.for({ cwd: repository.path, environment: {}, home });
  const bound = accepted(await facet.bind({ terms: document(), target: null, gates: ["reviewed"] }));
  assert.ok(bound.worktreePath);
  commitCandidate(repository, bound.worktreePath);

  const showInput = { selector: bound.contractId };
  const guidance = await facet.run("show", showInput);
  assert.deepEqual(guidance, await bound.kei.guidance());
  const contextual = Keiyaku.for({ cwd: bound.worktreePath, environment: {}, home });
  assert.deepEqual(await contextual.show(), guidance);
  assert.deepEqual(await contextual.run("show", {}), guidance);
  for (const verb of ["status", "history", "show"] as const) {
    await assert.rejects(facet[verb](), (error: unknown) => isKeiyakuError(error, "usage"));
  }

  const reviewInput = {
    selector: bound.contractId,
    verdict: "satisfied" as const,
    summary: "Reviewed the candidate changes",
  };
  const reviewed = accepted(await facet.run("review", reviewInput));
  assert.equal(classifyVerb("review", { kind: "returned", value: reviewed }), "accepted");
  const history = await bound.kei.history();
  assert.ok(history.kind === "contract");
  assert.ok(history.events.some((event) => event.kind === "attestation"));
});
