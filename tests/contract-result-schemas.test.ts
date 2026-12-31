import assert from "node:assert/strict";
import test from "node:test";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { z } from "zod";
import { Keis, Keiyaku, Repo } from "../src/index.js";
import { compactTimelineItem } from "../src/akuma/timeline-text.js";
import { describeModelTools, modelJsonSchema, modelOutputSchemas, modelToolOutput, projectModelOutput, hasOutputSchema } from "../src/library/model-tools.js";
import { contractNormalStatusSchema } from "../src/kanshi/report.js";
import { bindNormalOutcomeSchema, verifyNormalOutcomeSchema } from "../src/library/contract-outcomes.js";
import { contractCatalogueSchema } from "../src/protocol/read/status.js";
import { assertWireConformance, assertWireRoundTrip } from "./support/schema-parity.js";
import { accepted, document, present, repositoryWithMain } from "./support/library-verbs.js";

const tools = describeModelTools();

function published(name: string) {
  const tool = tools.find((entry) => entry.name === name);
  assert.ok(tool);
  return tool;
}

function assertPublishedOutput(name: keyof typeof modelOutputSchemas, value: unknown) {
  const schema = published(name.replaceAll(".", "_")).outputSchema;
  assert.ok(schema);
  const validate = new AjvJsonSchemaValidator().getValidator(JSON.parse(JSON.stringify(schema)));
  const projected = projectModelOutput(name, value);
  assertWireRoundTrip(modelOutputSchemas[name], projected);
  assertWireConformance(modelOutputSchemas[name], projected);
  const result = validate(JSON.parse(JSON.stringify(projected)));
  assert.ok(result.valid, result.errorMessage);
  return projected;
}

type Schema = Readonly<Record<string, unknown>>;
const node = (value: unknown): Schema | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Schema) : undefined;

function resolve(schema: Schema, root: Schema): Schema {
  if (typeof schema.$ref !== "string") return schema;
  assert.ok(schema.$ref.startsWith("#/"), `nonlocal owner schema reference: ${schema.$ref}`);
  let selected: unknown = root;
  for (const part of schema.$ref.slice(2).split("/")) {
    const key = part.replace(/~1/gu, "/").replace(/~0/gu, "~");
    selected = node(selected)?.[key];
  }
  const result = node(selected);
  assert.ok(result, `unresolved owner schema reference: ${schema.$ref}`);
  return resolve(result, root);
}

function objects(schema: Schema, root: Schema, inheritedObject = false): boolean {
  const { type, oneOf, anyOf } = resolve(schema, root);
  if (type !== undefined && type !== "object") return false;
  const object = inheritedObject || type === "object";
  const alternatives = oneOf ?? anyOf;
  if (!Array.isArray(alternatives)) return object;
  return alternatives.every((value) => {
    const branch = node(value);
    assert.ok(branch, "owner union branch must be a schema");
    // Constraint fragments can inherit an object root; concrete branches must be objects.
    return objects(branch, root, object);
  });
}

for (const [name, schema] of Object.entries(modelOutputSchemas)) {
  test(`${name}: published wire answer root and every root alternative are objects`, () => {
    const json = z.toJSONSchema(schema, { io: "input" });
    assert.equal(objects(json, json), true, `${name} has a non-object root alternative`);
  });
}

function statusFields(kind: "akuma" | "contract") {
  const alternatives = published("status").outputSchema?.anyOf;
  assert.ok(Array.isArray(alternatives));
  const fields = alternatives.map((branch) => node(node(branch)?.properties))
    .find((properties) => node(properties?.kind)?.const === kind);
  assert.ok(fields);
  return fields;
}

test("discovery publishes exactly the routing schemas and runtime admission remains strict", () => {
  assert.equal(new Set(tools.map((tool) => tool.name)).size, tools.length);
  assert.deepEqual(
    new Set(tools.filter((tool) => tool.outputSchema !== undefined).map((tool) => tool.name)),
    new Set(["bind", "verify", "spawn", "fork", "wait", "status", "reconcile", "debt_add"]),
  );
  for (const name of ["ls", "surveil"]) assert.equal("outputSchema" in published(name), false);
  assert.equal((published("bind").inputSchema.properties?.terms as { description: string }).description, "Contract Markdown (# Title, ## Intent, ## Design, ## Region; optional ## Verification). Exclusive with forkOf.");
  for (const input of [{ showDiff: true }, { dryRun: true, showDiff: true }, { extra: true }]) {
    assert.equal(Keiyaku.verbs.deliver.input.safeParse(input).success, false);
  }
  assert.deepEqual(Keiyaku.verbs.ls.input.parse({ selector: "kei" }), { selector: "kei/" });
  assert.equal(Keiyaku.verbs.ls.input.safeParse({ selector: "kei/example" }).success, false);
  assert.equal(Keiyaku.verbs.ls.input.safeParse({}).success, false);
  assert.equal(Keiyaku.verbs.history.input.safeParse({ selector: "@worker", item: "turn/0" }).success, false);
  assert.equal(Keiyaku.verbs["debt.add"].input.safeParse({ title: " " }).success, false);
});

test("all routing projections validate and retain selected diagnostic facts", () => {
  const id = "aku/worker/feeda111";
  const hash = "a".repeat(40);
  const requirement = `verification:sha256:${"b".repeat(64)}`;
  const values = {
    bind: { kind: "accepted", contractId: "kei/example", overlaps: [{ contractId: "kei/other", patterns: [{ mine: "src/**", theirs: "src/a", relation: "theirs-within-mine" }] }], recoverySnapshots: [{ contractId: "kei/other", snapshot: hash }], warnings: ["worktree hook failed"] },
    verify: { kind: "accepted", contractId: "kei/example", snapshot: hash, verdict: "satisfied", checks: [{ index: 1, requirement, admission: "admitted", status: "satisfied" }], placement: { placed: false, reason: "prerequisites-unsatisfied", expected: hash, observed: null, blockedBy: [{ contractId: "kei/other", state: "active" }] }, continuation: { stopped: [{ contractId: "kei/other", reason: "physical-lag", diagnostic: "offline" }] } },
    spawn: { kind: "spawned", akumaId: id, cwd: "/tmp", tellId: "tell/1", answerState: "answered", answer: "unused", completedAt: "now", previousAkumaId: "aku/worker/beef0000", warnings: ["alias replaced"] },
    fork: { kind: "forked", childAkumaId: id },
    wait: { kind: "wait", members: [{ contract: "kei/example", state: "waiting", phase: "claimed", gates: [{ gate: "reviewed", current: "missing" }] }, { akuma: id, state: "running", events: [{ kind: "said", id: 2, text: "working" }, { kind: "note", id: 3, text: "" }] }, { akuma: "aku/worker/deadbeef", state: "running", events: { reason: "offline" } }] },
    status: { kind: "contract", id: "kei/example", phase: "claimed", worktreeState: "clean", gates: [{ gate: "reviewed", current: "missing" }], gateDetails: [{ gate: "reviewed", requirement: "gate:reviewed", current: { kind: "missing" } }], blockedBy: [{ contractId: "kei/other", state: "active" }], akumas: [{ id, aliases: ["@worker"] }] },
    reconcile: { kind: "world", contracts: [{ contractId: "kei/example", warnings: ["checkout unavailable"] }] },
    "debt.add": { kind: "accepted", id: "debt/example-12345678" },
  } as const;
  for (const [name, value] of Object.entries(values)) {
    assert.ok(hasOutputSchema(name));
    const projected = assertPublishedOutput(name, value);
    assert.deepEqual(modelToolOutput(name, { kind: "returned", value }, "accepted").structuredContent, projected);
  }
  const spawn = modelOutputSchemas.spawn.parse(projectModelOutput("spawn", values.spawn));
  assert.equal("tellId" in spawn, false);
  assert.equal("answer" in spawn, false);
  assert.match(spawn.detail ?? "", /replaced alias on aku\/worker\/beef0000/u);
  assert.match(spawn.detail ?? "", /warning: alias replaced/u);
  const wait = modelOutputSchemas.wait.parse(projectModelOutput("wait", values.wait));
  const contractMember = wait.members[0]!;
  assert.ok(contractMember.kind === "contract");
  assert.equal(contractMember.phase, "accepted");
  assert.deepEqual(contractMember.gates, { reviewed: "missing" });
  const akumaMember = wait.members[1]!;
  assert.ok(akumaMember.kind === "akuma");
  assert.equal(akumaMember.id, id);
  assert.deepEqual(akumaMember.recent, ["#2: ▎ working"]);
  const unavailable = wait.members[2]!;
  assert.ok(unavailable.kind === "akuma");
  assert.equal(unavailable.detail, "unavailable: offline");
  const verify = modelOutputSchemas.verify.parse(projectModelOutput("verify", values.verify));
  assert.equal("snapshot" in verify, false);
  assert.equal(verify.reason, "prerequisites-unsatisfied");
  assert.deepEqual(verify.blockedBy, values.verify.placement.blockedBy);
  assert.deepEqual(verify.continuation, values.verify.continuation);
  assert.deepEqual(verify.checks, [{ ...values.verify.checks[0], requirement: "verification:bbbbbbb" }]);
  const bind = modelOutputSchemas.bind.parse(projectModelOutput("bind", values.bind));
  assert.deepEqual(bind.overlaps, ["kei/other: src/** <-> src/a (theirs-within-mine)"]);
  assert.match(bind.detail ?? "", /recovery snapshot kei\/other: aaaaaaa/u);
  assert.match(bind.detail ?? "", /warning: worktree hook failed/u);
  for (const line of [...(verify.detail ?? "").split("\n"), ...(bind.overlaps ?? []), ...(bind.detail ?? "").split("\n")]) assert.doesNotMatch(line, /\{"/u);
});

test("Akuma wait and status publish compact wire fields", () => {
  const wait = published("wait").outputSchema;
  assert.ok(wait);
  const items = node(node(wait.properties?.members)?.items);
  assert.ok(Array.isArray(items?.anyOf));
  assert.equal(items.anyOf.length, 2);
  const fields = node(node(items.anyOf[1])?.properties);
  assert.ok(fields?.detail);
  assert.ok(fields.recent);
  const report = node(fields.report);
  assert.ok(report);
  assert.equal(resolve(report, wait).type, "object");
  assert.equal(fields.last, undefined);
  assert.equal(node(statusFields("akuma").contract)?.type, "string");
});

test("compact status and wait preserve readable operational details", () => {
  const hash = "a".repeat(40);
  const otherHash = "b".repeat(40);
  const contract = {
    kind: "contract", id: "kei/example", phase: "bound", title: "The title", worktreeState: "dirty", worktree: "/work",
    target: "main", targetBehind: 2, targetHead: hash, expectedTargetHead: otherHash, delivered: hash, integration: hash,
    conflicts: ["src/a.ts"], debt: "debt/example-12345678", abandonNote: "note", warnings: ["warning text"],
    gates: [{ gate: "verified", current: "stale" }],
    gateDetails: [{ gate: "verified", index: 1, requirement: "check", current: { kind: "stale", priorVerdict: "satisfied", reason: { kind: "snapshot-changed", previousSnapshot: hash, currentSnapshot: otherHash } } }],
    blockedBy: [{ contractId: "kei/other", state: "active" }],
    akumas: [{ id: "aku/worker/feeda111", aliases: ["@worker"], life: "running" }],
  };
  const at = "2026-10-30T00:00:00.000Z";
  const akuma = {
    kind: "akuma", id: "aku/worker/feeda111", life: "running", cwd: "/tmp", provider: "pi", model: "model",
    pending: [{ id: 7 }], awaiting: { kind: "permission", id: 4, requests: [{ id: "req-1", tool: "bash", action: "exec", resources: ["src/a.ts"] }], clipped: true },
    activity: "building", activityId: 3, lastActivityAt: "now", turn: "turn/2", outcome: { turn: "turn/1", at: "then", state: "done", answer: "done" },
    recent: [
      compactTimelineItem({ kind: "tool", sequence: 2, turnSequence: 2, at, toolId: "t1", name: "bash", phase: "started", call: { kind: "run", command: "working" } }),
      compactTimelineItem({ kind: "outcome", sequence: 7, turnSequence: 1, at, outcome: { kind: "answered", answer: "done" } }),
      compactTimelineItem({ kind: "note", sequence: 9, turnSequence: 2, at, text: "" }),
    ],
    warnings: ["warn", "Contract association unavailable: offline"],
  };
  const c = modelOutputSchemas.status.parse(assertPublishedOutput("status", contract));
  assert.equal(c.kind, "contract");
  if (c.kind !== "contract") throw new Error("expected contract");
  assert.equal(c.title, "The title");
  assert.equal(c.behind, 2);
  assert.equal(c.delivered, "aaaaaaa");
  assert.deepEqual(c.conflicts, ["src/a.ts"]);
  assert.deepEqual(c.gates, { verified: "stale" });
  assert.deepEqual(c.blockedBy, contract.blockedBy);
  assert.deepEqual(c.akumas, contract.akumas);
  assert.equal(c.detail?.includes("conflict:"), false);
  for (const fact of ["target head: aaaaaaa", "expected target head: bbbbbbb", "integration: aaaaaaa", "verified #1 (check): stale", "prior: satisfied", "snapshot-changed", "previous snapshot: aaaaaaa", "current snapshot: bbbbbbb", "abandon note: note", "warning: warning text"]) assert.ok(c.detail?.includes(fact), fact);
  const equal = modelOutputSchemas.status.parse(projectModelOutput("status", { ...contract, expectedTargetHead: hash }));
  assert.equal(equal.kind === "contract" && equal.detail?.includes("expected target head"), false);
  const { targetBehind: _targetBehind, ...withoutLag } = contract;
  for (const behind of [0, "unknown", undefined]) {
    const native = behind === undefined ? withoutLag : { ...withoutLag, targetBehind: behind };
    const lag = modelOutputSchemas.status.parse(assertPublishedOutput("status", native));
    assert.ok(lag.kind === "contract");
    assert.equal(lag.behind, behind);
    assert.equal("behind" in lag, behind !== undefined);
  }
  const merging = modelOutputSchemas.status.parse(projectModelOutput("status", { ...contract, conflicts: [] }));
  assert.ok(merging.kind === "contract" && merging.detail?.includes("conflicts: none (merge in progress)"), "empty conflicts keep the merge note");
  const a = modelOutputSchemas.status.parse(assertPublishedOutput("status", akuma));
  assert.equal(a.kind, "akuma");
  if (a.kind !== "akuma") throw new Error("expected akuma");
  assert.equal(a.answer, "done");
  assert.equal(a.pending, 1);
  assert.deepEqual(a.awaiting, ["permission #4 [req-1] bash: exec (src/a.ts) - clipped"]);
  assert.deepEqual(a.recent, ["#2: ? $ working", "turn/1: ✓ done"]);
  for (const fact of ["provider: pi (model)", "activity: building", "activity id: 3", "last activity at: now", "outcome turn/1: done at then", "warning: warn"]) assert.ok(a.detail?.includes(fact), fact);
  const said = compactTimelineItem({ kind: "said", sequence: 3, turnSequence: 2, at, text: "building" });
  const covered = modelOutputSchemas.status.parse(projectModelOutput("status", { ...akuma, recent: [said] }));
  assert.equal(covered.kind === "akuma" && covered.detail?.includes("activity: "), false);
  assert.equal(covered.kind === "akuma" && covered.detail?.includes("activity id:"), false);
  const watched = projectModelOutput("status", { ...akuma, surveillants: ["private-owner"] }, "private-owner");
  assert.match(String(node(watched)?.detail), /^surveillance: watching$/mu);
  assert.doesNotMatch(JSON.stringify(watched), /private-owner/u);

  const running = { akuma: akuma.id, state: "running", turn: akuma.turn, last: akuma.outcome };
  const wait = {
    kind: "wait", elapsedMs: 10,
    members: [{
      ...running,
      report: { report: "report/3", text: "working" },
      events: [
        compactTimelineItem({ kind: "report", sequence: 3, bodySequence: 1, turnSequence: 2, at, text: "working" }),
        compactTimelineItem({ kind: "thought", sequence: 5, turnSequence: 2, at, text: "step" }),
      ],
    }],
  };
  const projected = modelOutputSchemas.wait.parse(assertPublishedOutput("wait", wait));
  for (const value of [
    { ...running, events: [said] },
    { akuma: akuma.id, state: "running", events: { reason: "unavailable" } },
  ]) {
    assertPublishedOutput("wait", { kind: "wait", members: [value] });
  }
  assert.equal("elapsedMs" in projected, false);
  const member = projected.members[0]!;
  assert.ok(member.kind === "akuma");
  assert.equal(member.id, akuma.id);
  assert.deepEqual(member.report, { report: "report/3", text: "working" });
  assert.deepEqual(member.recent, ["report/3: working", "#5: think  step"]);
  assert.equal(member.detail, "last turn/1 (done) at then");
  const quiet = modelOutputSchemas.wait.parse(projectModelOutput("wait", { kind: "wait", members: [{ akuma: "aku/worker/deadbeef", state: "running", events: [compactTimelineItem({ kind: "note", sequence: 1, turnSequence: 1, at, text: "" })] }] }));
  const quietMember = quiet.members[0]!;
  assert.ok(quietMember.kind === "akuma");
  assert.equal("recent" in quietMember, false);
  for (const line of [...(c.detail ?? "").split("\n"), ...(a.detail ?? "").split("\n"), ...(member.detail ?? "").split("\n")]) assert.doesNotMatch(line, /\{"/u);
});

test("spawn publishes a compact flat native receipt", () => {
  const spawn = published("spawn").outputSchema;
  assert.ok(spawn);
  assert.equal(spawn.type, "object");
  assert.equal(spawn.anyOf, undefined);
  assertPublishedOutput("spawn", {
    kind: "failed", akumaId: "aku/worker/feeda111", cwd: "/tmp",
    errors: ["dispatch failed (conflict): kei/example"],
  });
  const projected = modelOutputSchemas.spawn.parse(projectModelOutput("spawn", {
    kind: "failed", akumaId: "aku/worker/feeda111", cwd: "/tmp", errors: ["dispatch failed"],
  }));
  assert.deepEqual(projected.errors, ["dispatch failed"]);
});

test("publication removes output validator noise while keeping domain ranges, maps, and literal data", () => {
  const authored = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
  const count = z.number().int().nonnegative();
  const output = modelJsonSchema(
    z.strictObject({
      count,
      requiredPosition: z.number().int().positive(),
      priority: z.number().int().min(0).max(3),
      title: z.string().min(1),
      id: z.string().regex(/^turn\/-?\d+$/u),
      items: z.array(z.string()).min(1).max(3),
      map: z.record(z.string(), z.boolean()),
      constant: z.unknown().meta({ const: authored }),
      defaults: z.unknown().meta({ default: authored }),
    }),
    "output",
  );
  assert.equal(output.additionalProperties, undefined);
  assert.deepEqual(output.properties, {
    count: { type: "integer" },
    requiredPosition: { type: "integer" },
    priority: { type: "integer" },
    title: { type: "string" },
    id: { type: "string" },
    items: { type: "array", items: { type: "string" } },
    map: { type: "object", additionalProperties: { type: "boolean" } },
    constant: { const: authored },
    defaults: { default: authored },
  });
  assert.equal(count.parse(0), 0);
  assert.equal(count.safeParse(-1).success, false);
  assert.equal(count.safeParse(Number.MAX_SAFE_INTEGER + 1).success, false);
  const { inputSchema } = published("history");
  const input = { selector: "kei/example", limit: 5000 };
  const validate = new AjvJsonSchemaValidator().getValidator(JSON.parse(JSON.stringify(inputSchema)));
  assert.equal(validate(input).valid, true);
  assert.equal(validate({ ...input, limit: 5001 }).valid, false);
  assert.equal(Keiyaku.verbs.history.input.safeParse({ ...input, limit: 5001 }).success, false);
});

test("bind and verify publish compact native normal answers", () => {
  const bind = {
    kind: "accepted", contractId: "kei/example",
    warnings: ["/tmp/scratch: scratch cleanup failed"],
  };
  const verify = {
    kind: "accepted", contractId: "kei/example", snapshot: "a".repeat(40), verdict: "unsatisfied",
    checks: [{ index: 1, requirement: "check", admission: "admitted", status: "unsatisfied", summary: "failed", retainedPath: "/tmp/scratch" }],
    placement: { placed: false, reason: "gates-unsatisfied", unmet: [{ gate: "verified", requirement: "check", state: "stale", staleReason: "snapshot-changed" }] },
    continuation: { stopped: [{ contractId: "kei/dependent", reason: "physical-lag" }] },
  };
  for (const [name, schema, value] of [["bind", bindNormalOutcomeSchema, bind], ["verify", verifyNormalOutcomeSchema, verify]] as const) {
    assertWireRoundTrip(schema, value);
    assertPublishedOutput(name, value);
  }
  const identical = { ...verify, placement: { placed: false, reason: "target-content-identical", target: "refs/heads/main", expected: "a".repeat(40), observed: "b".repeat(40) } };
  assertWireRoundTrip(verifyNormalOutcomeSchema, identical);
  assertPublishedOutput("verify", identical);
  assert.equal(verifyNormalOutcomeSchema.safeParse({ ...verify, verdict: "incomplete" }).success, false);
  assert.equal(verifyNormalOutcomeSchema.safeParse({ ...verify, checks: [] }).success, false);
  assert.equal(verifyNormalOutcomeSchema.safeParse({ ...verify, placement: { placed: true } }).success, false);
  const projected = modelOutputSchemas.verify.parse(projectModelOutput("verify", verify));
  assert.deepEqual(projected.checks, verify.checks);
  assert.deepEqual(projected.unmet, verify.placement.unmet);
  assert.deepEqual(projected.continuation, verify.continuation);
  const indexed = {
    ...verify,
    placement: { placed: false, reason: "gates-unsatisfied", unmet: [
      { gate: "verified", requirement: `verification:sha256:${"c".repeat(64)}`, index: 2, state: "applicability-pending", priorVerdict: "satisfied" },
    ] },
  };
  assertWireRoundTrip(verifyNormalOutcomeSchema, indexed);
  assert.deepEqual(
    modelOutputSchemas.verify.parse(assertPublishedOutput("verify", indexed)).unmet,
    [{ ...indexed.placement.unmet[0], requirement: "verification:ccccccc" }],
  );
});

test("verify publishes typed dependent claims, stops, and undelivered observations", () => {
  const base = {
    kind: "accepted", contractId: "kei/parent", snapshot: "a".repeat(40), verdict: "satisfied",
    checks: [{ index: 1, requirement: "check", admission: "admitted", status: "satisfied" }],
    placement: { placed: true, after: "a".repeat(40) },
  } as const;
  const undelivered = ["kei/untendered"];
  const stopped = [
    { contractId: "kei/gated", reason: "gates-unsatisfied", unmet: [
      { gate: "verified", requirement: "check-three", index: 3, state: "unsatisfied", summary: "check failed" },
    ] },
    { contractId: "kei/blocked", reason: "prerequisites-unsatisfied", diagnostic: "new prerequisites",
      blockedBy: [{ contractId: "kei/previous", state: "abandoned" }] },
  ];
  for (const continuation of [{ undelivered }, { claimed: ["kei/landed"], stopped, undelivered }]) {
    const result = { ...base, continuation };
    assertWireRoundTrip(verifyNormalOutcomeSchema, result);
    assertPublishedOutput("verify", result);
    const projected = modelOutputSchemas.verify.parse(projectModelOutput("verify", result));
    assert.deepEqual(projected.continuation, continuation);
  }
  for (const reason of ["gates-unsatisfied", "prerequisites-unsatisfied", "execution-stopped"]) {
    const result = { ...base, continuation: { stopped: [{ contractId: "kei/child", reason }] } };
    assert.equal(verifyNormalOutcomeSchema.safeParse(result).success, false);
  }
});

test("Contract catalogue and addressed status publish the native gate judgment", async () => {
  const repository = repositoryWithMain();
  const contracts = Keis.of(await Repo.at(repository.path));
  const bound = accepted(await contracts.bind({ terms: document(), target: null, gates: ["reviewed"] }));
  assert.deepEqual(JSON.parse(JSON.stringify(bound)), bound);
  const kei = bound.kei;
  const state = present(await kei.state());
  const catalogue = await contracts.list();
  assertWireRoundTrip(contractCatalogueSchema, catalogue);
  const observation = await contracts.kei(state.id).observe();
  assert.deepEqual(JSON.parse(JSON.stringify(observation)), observation);
  assert.ok(observation.kind === "contract");
  assert.deepEqual(observation.gates, [{ gate: "reviewed", current: "missing" }]);
  assert.deepEqual(observation.gateDetails, [{ gate: "reviewed", requirement: "gate:reviewed", current: { kind: "missing" } }]);
  assert.deepEqual(catalogue.rows?.[0], { id: state.id, title: observation.title, phase: "bound" });
  const facet = Keiyaku.for({ cwd: repository.path, environment: {} });
  assert.deepEqual(await facet.ls({ selector: "kei/" }), catalogue);
  const native = await facet.run("status", { selector: state.id });
  assert.ok(native.kind === "contract");
  assert.deepEqual(native.gates, [{ gate: "reviewed", current: "missing" }]);
  assert.deepEqual(native.gateDetails, observation.gateDetails);
  assertPublishedOutput("status", native);
  assert.equal(Keiyaku.verbs.status.input.safeParse({}).success, true);
});

test("Contract status and catalogue flatten their wire leaves without losing valid values", () => {
  const fields = statusFields("contract");
  assert.equal(node(fields.detail)?.type, "string");
  assert.deepEqual(node(fields.gates)?.additionalProperties, { enum: ["missing", "stale", "satisfied", "unsatisfied", "applicability-pending"] });

  const hash = "a".repeat(40);
  const currents = [
    { kind: "missing" },
    { kind: "attested", verdict: "satisfied", at: "now", summary: "ok" },
    { kind: "applicability-pending", priorVerdict: "unsatisfied" },
    { kind: "stale", priorVerdict: "satisfied", reason: { kind: "candidate-content-changed", target: "main", previousChange: hash, currentChange: hash } },
    { kind: "stale", priorVerdict: "unsatisfied", reason: { kind: "snapshot-changed", previousSnapshot: hash, currentSnapshot: hash } },
  ];
  const value = {
    kind: "contract", id: "kei/example", phase: "bound",
    worktreeState: "dirty", worktree: "/tmp/work", conflicts: ["file"],
    expectedTargetHead: hash, targetHead: hash,
    gates: [{ gate: "verified", current: "stale" }],
    gateDetails: currents.map((current) => ({ gate: "verified", requirement: "check", current })),
    debt: "debt/example", akumas: [{ id: "aku/worker/feeda111", aliases: ["@worker"] }], warnings: ["holder unavailable: offline"],
  };
  const list = { kind: "contract-catalogue", rows: [{ id: "kei/example", phase: "bound" }], skipped: 1 };
  assertWireRoundTrip(contractNormalStatusSchema, value);
  assertPublishedOutput("status", value);
  assertWireRoundTrip(contractCatalogueSchema, list);
  for (const worktreeState of ["unavailable", "unappointed"]) {
    const wire = { ...value, worktreeState, targetBehind: "unknown", warnings: ["checkout behind"] };
    assertWireRoundTrip(contractNormalStatusSchema, wire);
    assertPublishedOutput("status", wire);
  }
});

test("addressed model status preserves full reverse links and distinguishes empty coverage from unavailable", () => {
  const status = { kind: "contract", id: "kei/example", phase: "bound", worktreeState: "clean" };
  const model = (value: Record<string, unknown>) => {
    assertPublishedOutput("status", value);
    const projected = modelOutputSchemas.status.parse(projectModelOutput("status", value));
    assert.equal(projected.kind, "contract");
    return projected;
  };
  const links = ["kei/dependent-one-1234", "kei/dependent-two-5678"];
  assert.deepEqual(model({ ...status, requiredBy: links }).requiredBy, links);
  assert.deepEqual(model({ ...status, requiredBy: [] }).requiredBy, []);
  const unavailable = "Required by unavailable: reverse read failed";
  const failed = model({ ...status, warnings: [unavailable] });
  assert.equal(failed.requiredBy, undefined);
  assert.ok(failed.detail?.includes(unavailable));
});
