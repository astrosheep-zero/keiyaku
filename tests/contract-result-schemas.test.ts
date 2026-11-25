import assert from "node:assert/strict";
import test from "node:test";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { z } from "zod";
import { Keis, Keiyaku, Repo } from "../src/index.js";
import { describeModelTools, modelJsonSchema, modelOutputSchemas } from "../src/library/model-tools.js";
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
  const result = validate(JSON.parse(JSON.stringify(value)));
  assert.ok(result.valid, result.errorMessage);
}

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
    priority: { type: "integer", minimum: 0, maximum: 3 },
    title: { type: "string" },
    id: { type: "string" },
    items: { type: "array", items: { type: "string" } },
    map: { type: "object", propertyNames: { type: "string" }, additionalProperties: { type: "boolean" } },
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
  assertPublishedOutput("ls", await facet.ls({ selector: "kei/" }));
  assertPublishedOutput("status", await facet.status({ selector: state.id }));
  assert.equal(Keiyaku.verbs.status.input.safeParse({}).success, false);
});

test("Contract status and catalogue flatten their wire leaves without losing valid values", () => {
  const status = JSON.parse(JSON.stringify(published("status").outputSchema));
  const ls = JSON.parse(JSON.stringify(published("ls").outputSchema));
  const contract = status.anyOf.find((branch: { properties?: { kind?: { const?: string } } }) => branch.properties?.kind?.const === "contract");
  const catalogue = ls.anyOf.find((branch: { properties?: { kind?: { const?: string } } }) => branch.properties?.kind?.const === "contract-catalogue");
  assert.equal(typeof contract, "object");
  assert.equal(typeof catalogue, "object");
  if (typeof contract !== "object" || typeof catalogue !== "object") throw new Error("missing Contract schemas");
  const fields = contract.properties!;
  const current = fields.gateDetails.items.properties.current;
  for (const leaf of [fields.akumas.items, current, current.properties.reason]) {
    assert.equal(leaf.type, "object");
    assert.equal(leaf.anyOf, undefined);
    assert.equal(leaf.oneOf, undefined);
  }
  assert.deepEqual(Object.keys(catalogue.properties!.rows.items.properties).sort(), ["delivered", "id", "phase", "title"]);
  assert.ok(Buffer.byteLength(JSON.stringify(status)) < 9300);
  assert.ok(Buffer.byteLength(JSON.stringify(contract)) < 3500);
  assert.ok(Buffer.byteLength(JSON.stringify(ls)) < 3550);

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
  for (const [name, schema, wire] of [["status", contractNormalStatusSchema, value], ["ls", modelOutputSchemas.ls, list]] as const) {
    assertWireRoundTrip(schema, wire);
    assertPublishedOutput(name, wire);
  }
  for (const worktreeState of ["unavailable", "unappointed"]) {
    const wire = { ...value, worktreeState, targetBehind: "unknown", warnings: ["checkout behind"] };
    assertWireRoundTrip(contractNormalStatusSchema, wire);
    assertPublishedOutput("status", wire);
  }
});
