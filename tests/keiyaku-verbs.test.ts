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
      [K in
        | "arc"
        | "spawn"
        | "fork"
        | "tell"
        | "kill"
        | "debt.update"]: {} extends VerbInput<K> ? K : never;
    }["arc" | "spawn" | "fork" | "tell" | "kill" | "debt.update"],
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
    ["kei/", "kei/"],
    ["kei", "kei/"],
    ["kei/*", "kei/"],
    ["debt/", "debt/"],
    ["debt", "debt/"],
    ["aku/", "aku/"],
    ["aku", "aku/"],
    ["aku/*", "aku/*/*"],
    ["aku/*/*", "aku/*/*"],
    ["aku/worker", "aku/worker/*"],
    ["aku/worker/*", "aku/worker/*"],
    ["aku/猫/*", "aku/猫/*"],
  ] as const) {
    const parsed = Keiyaku.verbs.ls.input.safeParse({ selector });
    assert.equal(parsed.success, true, selector);
    if (parsed.success) assert.equal(parsed.data.selector, canonical);
  }
  assert.equal(Keiyaku.verbs.ls.input.safeParse({ mine: true }).success, true);
  for (const selector of ["kei/", "debt/", "aku/*/*"]) assert.equal(Keiyaku.verbs.ls.input.safeParse({ selector, mine: true }).success, true);
  assert.equal(Keiyaku.verbs.ls.input.safeParse({ selector: "aku/", mine: true }).success, false);
  assert.equal(Keiyaku.verbs.ls.input.safeParse({}).success, false);
  for (const selector of ["aku/Bad Name/*", "bad", "kei/foo/bar"]) {
    assert.equal(Keiyaku.verbs.ls.input.safeParse({ selector }).success, false, selector);
  }
  assert.equal(Keiyaku.verbs.tell.input.safeParse({ selector: "@worker", prompt: "hello", wait: true }).success, false);
  assert.equal(Keiyaku.verbs.tell.input.safeParse({ selector: "@worker", prompt: "hello", wait: "30s" }).success, true);
  assert.equal(Keiyaku.verbs.tell.input.safeParse({ akuma: "@worker", prompt: "hello" }).success, false);
  assert.equal(Keiyaku.verbs.amend.input.safeParse({ selector: "@short" }).success, false);
  assert.equal(Keiyaku.verbs.show.input.safeParse({ selector: "@short" }).success, false);
  assert.equal(Keiyaku.verbs.kill.input.safeParse({ selector: "aku/worker/*" }).success, true);
  assert.equal(Keiyaku.verbs.kill.input.safeParse({ selector: "kei/example-12345678" }).success, false);
  assert.equal(Keiyaku.verbs.kill.input.safeParse({ akuma: "@worker" }).success, false);
  assert.equal(
    Keiyaku.verbs["debt.update"].input.safeParse({ debt: "debt/foo-12345678", state: "done" }).success,
    true,
  );
  assert.equal(Keiyaku.verbs["debt.update"].input.safeParse({ id: "debt/foo-12345678", state: "done" }).success, false);

  const facet = Keiyaku.for({ cwd: "/nonexistent-keiyaku-admission", environment: {} });
  for (const [name, input] of [
    ["bind", { forkOf: "@short" }],
    ["bind", { terms: "x", gates: ["invalid gate"] }],
    ["amend", { after: ["bad"] }],
    ["spawn", { akumaName: "Bad Name" }],
    ["spawn", { akumaName: "worker", alias: "Bad Name" }],
    ["fork", { selector: "@worker", at: "turn/0" }],
    ["tell", { selector: "bad", prompt: "hello" }],
    ["kill", { selector: "aku/Bad/**" }],
    ["history", { selector: "bad" }],
    ["reconcile", { selector: "bad" }],
    ["region", { selector: "bad" }],
  ] as const) {
    await assert.rejects(
      facet.run(name, input as never),
      (error: unknown) => isKeiyakuError(error, "usage") && !error.message.includes("invocation cwd"),
      name,
    );
  }
  const withRepo = Keiyaku.for({ cwd: "/nonexistent-keiyaku-admission", repo: "/also-missing", environment: {} });
  await assert.rejects(
    withRepo.run("tell", { selector: "@worker", prompt: "hello" }),
    (error: unknown) => isKeiyakuError(error, "usage") && error.message.includes("repo has no consumer"),
  );
  await assert.rejects(
    withRepo.run("ls", { selector: "debt/" }),
    (error: unknown) => isKeiyakuError(error, "usage") && error.message.includes("repo has no consumer"),
  );
});

test("verb runner preserves native bind, show and review results", async (t) => {
  const home = temporaryDirectory(t, "keiyaku-verbs-home-");
  const repository = repositoryWithMain();
  const facet = Keiyaku.for({ cwd: repository.path, environment: {}, home });
  const bindInput = { terms: document(), target: null, gates: ["reviewed"] };
  assert.equal(Keiyaku.verbs.bind.input.safeParse(bindInput).success, true);
  const bound = accepted(await facet.bind(bindInput));
  assert.equal(classifyVerb("bind", { kind: "returned", value: bound }), "accepted");
  // Serializing the wire form cannot preserve the native handle's methods.
  const wire = JSON.parse(JSON.stringify(bound));
  assert.equal(typeof bound.kei.state, "function");
  assert.equal(wire.kind, "accepted");
  if (wire.kind !== "accepted") throw new Error("expected accepted bind wire value");
  assert.equal(Object.hasOwn(wire, "kei"), false);
  assert.equal(wire.contractId, bound.contractId);
  assert.ok(bound.worktreePath);
  commitCandidate(repository, bound.worktreePath);

  const showInput = { selector: bound.contractId };
  const guidance = await facet.run("show", showInput);
  assert.deepEqual(guidance, await bound.kei.guidance());
  assert.ok(guidance.kind === "present" && guidance.guidance.includes("Library verbs"));
  assert.equal(classifyVerb("show", { kind: "returned", value: guidance }), "accepted");

  const contextual = Keiyaku.for({ cwd: bound.worktreePath, environment: {}, home });
  assert.deepEqual(await contextual.show(showInput), guidance);
  assert.deepEqual(await contextual.show({}), guidance);
  assert.deepEqual(await contextual.run("show", {}), guidance);
  assert.deepEqual(await contextual.show(), guidance);
  const contextualStatus = await contextual.status();
  assert.ok(contextualStatus.kind === "contract" && contextualStatus.id === bound.contractId);
  assert.deepEqual(await contextual.status({}), contextualStatus);
  const contextualHistory = await contextual.history();
  assert.ok(contextualHistory.kind === "contract" && contextualHistory.contractId === bound.contractId);
  await assert.rejects(facet.show(), (error: unknown) => isKeiyakuError(error, "usage"));
  await assert.rejects(facet.status(), (error: unknown) => isKeiyakuError(error, "usage"));
  await assert.rejects(facet.history(), (error: unknown) => isKeiyakuError(error, "usage"));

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

  await assert.rejects(facet.run("show", { selector: "not-a-selector" }), (error: unknown) => {
    assert.ok(isKeiyakuError(error, "usage"));
    assert.equal(error.message, "selector: show requires one Contract ID or one Debt ID");
    return true;
  });
  await assert.rejects(facet.run("ls", { selector: "bad/x" }), (error: unknown) => {
    assert.ok(isKeiyakuError(error, "usage"));
    assert.equal(error.message, "selector: invalid catalogue selector");
    return true;
  });
  await assert.rejects(facet.run("region", { paths: [] as never }), (error: unknown) => {
    assert.ok(isKeiyakuError(error, "usage"));
    assert.doesNotMatch(error.message, /^\s*\[/u);
    assert.match(error.message, /^paths: /u);
    return true;
  });
});
