import assert from "node:assert/strict";
import test from "node:test";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { z } from "zod";
import { Keis, Keiyaku, Repo } from "../src/index.js";
import { describeModelTools, modelJsonSchema, modelOutputSchemas, modelToolOutput, projectModelOutput, hasOutputSchema } from "../src/library/model-tools.js";
import { contractNormalStatusSchema } from "../src/kanshi/report.js";
import { bindNormalOutcomeSchema, verifyNormalOutcomeSchema } from "../src/library/contract-outcomes.js";
import { contractCatalogueSchema } from "../src/protocol/read/status.js";
import { assertWireRoundTrip } from "./support/schema-parity.js";
import { accepted, document, present, repositoryWithMain } from "./support/library-verbs.js";

function published(name: string) {
  const tool = describeModelTools().find((entry) => entry.name === name);
  assert.ok(tool);
  return tool;
}

function assertPublishedOutput(name: string, value: unknown) {
  const schema = published(name).outputSchema;
  assert.ok(schema);
  const validate = new AjvJsonSchemaValidator().getValidator(JSON.parse(JSON.stringify(schema)));
  const verb = name === "debt_add" ? "debt.add" : name;
  assert.ok(hasOutputSchema(verb));
  const projected = projectModelOutput(verb, value);
  assert.ok(modelOutputSchemas[verb].safeParse(projected).success, name);
  const result = validate(JSON.parse(JSON.stringify(projected)));
  assert.ok(result.valid, result.errorMessage);
}

test("discovery is bounded and runtime admission remains strict", () => {
  const tools = describeModelTools();
  assert.equal(tools.length, 25);
  const ask = tools.find((tool) => tool.name === "ask")!;
  assert.deepEqual(ask.inputSchema.properties?.schema, { type: "object", description: "Answer JSON Schema." });
  assert.equal(ask.outputSchema?.$defs, undefined);
  const wait = tools.find((tool) => tool.name === "wait")!;
  assert.equal(wait.outputSchema?.$defs, undefined);
  const size = (key: "description" | "inputSchema" | "outputSchema") => tools.reduce((sum, tool) => {
    const value = tool[key];
    return sum + (value === undefined ? 0 : Buffer.byteLength(key === "description" ? String(value) : JSON.stringify(value)));
  }, 0);
  assert.equal(tools.filter((tool) => tool.outputSchema !== undefined).length, 8);
  assert.equal(published("ls").outputSchema, undefined);
  assert.ok(size("outputSchema") < 4000);
  assert.ok(size("description") + size("inputSchema") + size("outputSchema") < 16000);
  assert.equal((published("bind").inputSchema.properties?.terms as { description: string }).description, "Contract Markdown (# Title, ## Context, ## Objective, ## Design, ## Region, ## Criteria; optional ## Verification). Exclusive with forkOf.");
  for (const input of [{ showDiff: true }, { dryRun: true, showDiff: true }, { extra: true }]) {
    assert.equal(Keiyaku.verbs.deliver.input.safeParse(input).success, false);
  }
  assert.equal(Keiyaku.verbs.ls.input.safeParse({ selector: "kei" }).success, false);
  assert.equal(Keiyaku.verbs.history.input.safeParse({ selector: "@worker", item: "turn/0" }).success, false);
  assert.equal(Keiyaku.verbs["debt.add"].input.safeParse({ title: " " }).success, false);
});

test("all routing projections validate and retain selected diagnostic facts", () => {
  const id = "aku/worker/feeda111";
  const hash = "a".repeat(40);
  const values = {
    bind: { kind: "accepted", contractId: "kei/example", overlaps: [{ contractId: "kei/other", patterns: [{ mine: "src/**", theirs: "src/a", relation: "theirs-within-mine" }] }], recoverySnapshots: [{ contractId: "kei/other", snapshot: hash }] },
    verify: { kind: "accepted", contractId: "kei/example", snapshot: hash, verdict: "satisfied", checks: [{ index: 1, requirement: "check", admission: "admitted", status: "satisfied" }], placement: { placed: false, reason: "prerequisites-unsatisfied", expected: hash, observed: null, blockedBy: [{ contractId: "kei/other", state: "active" }] }, continuation: { stopped: [{ contractId: "kei/other", reason: "physical-lag", diagnostic: "offline" }] } },
    spawn: { kind: "spawned", akumaId: id, cwd: "/tmp", answerState: "answered", answer: "unused", completedAt: "now" },
    fork: { kind: "forked", childAkumaId: id },
    ask: { kind: "answered", akumaId: id, tellId: "tell", answer: { arbitrary: [null, 3] } },
    wait: { kind: "wait", members: [{ contract: "kei/example", state: "waiting", gates: [{ gate: "reviewed", current: "missing" }] }, { akuma: id, state: "running", events: [{ id: 2, text: "working" }] }, { akuma: "aku/worker/deadbeef", state: "running", events: { reason: "offline" } }] },
    status: { kind: "contract", id: "kei/example", phase: "bound", worktreeState: "clean", gates: [{ gate: "reviewed", current: "missing" }], gateDetails: [{ gate: "reviewed", requirement: "gate:reviewed", current: { kind: "missing" } }], blockedBy: [{ contractId: "kei/other", state: "active" }], akumas: [{ id, aliases: ["@worker"] }] },
    "debt.add": { kind: "accepted", id: "debt/example-12345678" },
  } as const;
  for (const [name, value] of Object.entries(values)) {
    assertPublishedOutput(name.replace(".", "_"), value);
    assert.ok(hasOutputSchema(name));
    const projected = projectModelOutput(name, value);
    assert.deepEqual(modelToolOutput(name, { kind: "returned", value }, "accepted").structuredContent, projected);
  }
  const spawn = projectModelOutput("spawn", values.spawn) as Record<string, unknown>;
  assert.equal(spawn.answer, undefined);
  const wait = modelOutputSchemas.wait.parse(projectModelOutput("wait", values.wait));
  assert.deepEqual(wait.members[0] && "gates" in wait.members[0] && wait.members[0].gates, { reviewed: "missing" });
  assert.deepEqual(wait.members[1] && "details" in wait.members[1] && wait.members[1].details, ["#2: working"]);
  assert.deepEqual(wait.members[2] && "details" in wait.members[2] && wait.members[2].details, ["unavailable: offline"]);
  const verify = modelOutputSchemas.verify.parse(projectModelOutput("verify", values.verify));
  assert.match(verify.details?.join(" ") ?? "", /kei\/other.*active/u);
  assert.match(verify.details?.join(" ") ?? "", /physical-lag.*offline/u);
  assert.deepEqual(verify.checks, ["#1 (check): satisfied (admitted)"]);
  const bind = modelOutputSchemas.bind.parse(projectModelOutput("bind", values.bind));
  assert.deepEqual(bind.overlaps, ["kei/other: src/** <-> src/a (theirs-within-mine)"]);
  assert.deepEqual(bind.recoverySnapshots, [`recovery snapshot kei/other: ${hash}`]);
  for (const line of [...(verify.details ?? []), ...(bind.overlaps ?? []), ...(bind.recoverySnapshots ?? [])]) assert.doesNotMatch(line, /\{"/u);
});

test("compact status and wait preserve readable operational details", () => {
  const hash = "a".repeat(40);
  const contract = {
    kind: "contract", id: "kei/example", phase: "bound", title: "The title", worktreeState: "dirty", worktree: "/work",
    target: "main", targetBehind: 2, targetHead: hash, expectedTargetHead: hash, delivered: hash, integration: hash,
    conflicts: ["src/a.ts"], debt: "debt/example-12345678", abandonNote: "note", warnings: ["warning text"],
    gateDetails: [{ gate: "verified", index: 1, requirement: "check", current: { kind: "stale", priorVerdict: "satisfied", reason: { kind: "snapshot-changed", previousSnapshot: hash, currentSnapshot: hash } } }],
    blockedBy: [{ contractId: "kei/other", state: "active" }], akumas: [{ id: "aku/worker/feeda111", aliases: ["@worker"] }],
  };
  const akuma = {
    kind: "akuma", id: "aku/worker/feeda111", life: "running", cwd: "/tmp", provider: "pi", model: "model",
    pending: [{ id: 7 }], awaiting: { kind: "permission", id: 4, requests: [{ id: "req-1", tool: "bash", action: "exec", resources: ["src/a.ts"] }], clipped: true },
    activity: "building", activityId: 3, lastActivityAt: "now", outcome: { turn: "turn/1", at: "then", state: "done", answer: "done" },
    recent: [{ id: 2, text: "working" }], warnings: ["warn"],
  };
  for (const value of [contract, akuma]) assertPublishedOutput("status", value);
  const c = modelOutputSchemas.status.parse(projectModelOutput("status", contract));
  assert.equal(c.kind, "contract");
  if (c.kind !== "contract") throw new Error("expected contract");
  for (const fact of ["title: The title", "target behind: 2", "target head:", "expected target head:", "integration:", "conflict: src/a.ts", "verified #1 (check): stale", "prior: satisfied", "snapshot-changed", "previous snapshot:", "current snapshot:", "blocked by kei/other: active", "akuma aku/worker/feeda111 (@worker)", "abandon note: note", "warning: warning text"]) assert.ok(c.details?.some((line) => line.includes(fact)), fact);
  const a = modelOutputSchemas.status.parse(projectModelOutput("status", akuma));
  assert.equal(a.kind, "akuma");
  if (a.kind !== "akuma") throw new Error("expected akuma");
  assert.equal(a.answer, "done");
  for (const fact of ["provider: pi", "model: model", "pending: 1", "permission #4 [req-1] bash: exec (src/a.ts) - clipped", "activity: building", "activity id: 3", "outcome turn/1: done at then", "#2: working", "warning: warn"]) assert.ok(a.details?.includes(fact), fact);
  const wait = { kind: "wait", elapsedMs: 10, members: [{ akuma: akuma.id, state: "running", turn: "turn/2", last: akuma.outcome, report: { report: "report/3", text: "working" }, events: [{ id: 5, text: "step" }] }] };
  assertPublishedOutput("wait", wait);
  const projected = modelOutputSchemas.wait.parse(projectModelOutput("wait", wait));
  assert.equal("elapsedMs" in projected, false);
  const member = projected.members[0]!;
  assert.ok("akuma" in member);
  assert.equal(member.report, "report/3: working");
  assert.deepEqual(member.details, ["last turn/1 (done) at then: done", "#5: step"]);
  for (const line of [...(c.details ?? []), ...(a.details ?? []), ...(member.details ?? [])]) assert.doesNotMatch(line, /\{"/u);
});

test("spawn and ask publish compact flat native outputs", () => {
  const spawn = published("spawn").outputSchema;
  const ask = published("ask").outputSchema;
  assert.ok(spawn && ask);
  assert.ok(Buffer.byteLength(JSON.stringify(spawn)) + Buffer.byteLength(JSON.stringify(ask)) < 2700);
  assert.equal(spawn.type, "object");
  assert.equal(ask.type, "object");
  assert.equal(spawn.anyOf, undefined);
  assert.equal(ask.anyOf, undefined);
  assertPublishedOutput("spawn", {
    kind: "failed", akumaId: "aku/worker/feeda111", cwd: "/tmp",
    errors: ["dispatch failed (conflict): kei/example"],
  });
  assertPublishedOutput("ask", { kind: "answered", akumaId: "aku/worker/feeda111", tellId: "tell", answer: { ok: true } });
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
    checks: [{ index: 1, requirement: "check", admission: "admitted", status: "unsatisfied", summary: "failed" }],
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
  const bytes = ["bind", "verify"].reduce((sum, name) => sum + Buffer.byteLength(JSON.stringify(published(name).outputSchema)), 0);
  assert.ok(bytes < 3900, `combined output schemas: ${bytes} bytes`);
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
  assert.equal(Keiyaku.verbs.status.input.safeParse({}).success, false);
});

test("Contract status and catalogue flatten their wire leaves without losing valid values", () => {
  const status = JSON.parse(JSON.stringify(published("status").outputSchema));
  const contract = status.anyOf.find((branch: { properties?: { kind?: { const?: string } } }) => branch.properties?.kind?.const === "contract");
  assert.equal(typeof contract, "object");
  if (typeof contract !== "object") throw new Error("missing Contract schema");
  const fields = contract.properties!;
  assert.equal(fields.details.items.type, "string");
  assert.equal(fields.gates.additionalProperties.type, "string");
  assert.ok(Buffer.byteLength(JSON.stringify(status)) < 9300);
  assert.ok(Buffer.byteLength(JSON.stringify(contract)) < 3500);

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
