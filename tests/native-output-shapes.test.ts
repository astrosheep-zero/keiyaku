import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { describeModelTools, modelOutputSchemas, projectModelOutput } from "../src/library/model-tools.js";
import { assertWireConformance, assertWireRoundTrip } from "./support/schema-parity.js";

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

function objects(schema: Schema, root: Schema): boolean {
  const resolved = resolve(schema, root);
  const alternatives = resolved.oneOf ?? resolved.anyOf;
  if (resolved.type !== undefined && resolved.type !== "object") return false;
  if (!Array.isArray(alternatives)) return resolved.type === "object";
  return alternatives.every((value) => {
    const branch = node(value);
    assert.ok(branch, "owner union branch must be a schema");
    // Constraint fragments annotate an object root; concrete branches must be objects.
    return branch.type === undefined || objects(branch, root);
  });
}

test("Akuma wait, status and catalogue keep compact native wire evidence", () => {
  const tools = describeModelTools();
  const surveil = tools.find(tool => tool.name === "surveil");
  assert.ok(surveil);
  assert.equal("outputSchema" in surveil, false);
  const output = (name: string): Schema => {
    const schema = node(tools.find((tool) => tool.name === name)?.outputSchema);
    assert.ok(schema);
    return schema;
  };
  const wait = output("wait");
  const status = output("status");
  const members = node(node(wait.properties)?.members);
  const items = node(members?.items);
  assert.ok(Array.isArray(items?.anyOf));
  assert.equal(items.anyOf.length, 2);
  const akumaMember = node(items.anyOf[1]);
  assert.ok(akumaMember);
  assert.ok(node(akumaMember.properties)?.detail);
  assert.ok(node(akumaMember.properties)?.recent);
  assert.ok(node(akumaMember.properties)?.report);
  assert.equal(node(akumaMember.properties)?.last, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(wait)) < 2500);
  assert.ok(Array.isArray(status.anyOf));
  const akuma = status.anyOf.map(node).find((branch) => node(node(branch?.properties)?.kind)?.const === "akuma");
  assert.ok(akuma);
  assert.ok(Buffer.byteLength(JSON.stringify(akuma)) <= 3820 - 700);
  assert.equal(node(node(akuma.properties)?.contract)?.type, "string");

  const id = "aku/worker/feeda111";
  const view = projectModelOutput("status", {
    kind: "akuma", id, life: "running", cwd: "/tmp", provider: "pi", surveillants: ["private-owner"],
  }, "private-owner");
  assert.match(String(node(view)?.detail), /^surveillance: watching$/mu);
  assert.doesNotMatch(JSON.stringify(view), /private-owner/u);
  const last = { turn: "turn/1", at: "2026-11-16T00:00:00.000Z", state: "done", answer: "ok" };
  const values = [
    ["wait", { kind: "wait", members: [{ akuma: id, state: "running", turn: "turn/2", last, events: [{ kind: "said", id: 1, text: "working" }] }] }],
    ["wait", { kind: "wait", members: [{ akuma: id, state: "running", events: { reason: "unavailable" } }] }],
    ["status", { kind: "akuma", id, life: "running", cwd: "/tmp", provider: "pi", turn: "turn/2", outcome: last, warnings: ["Contract association unavailable: offline"]  }],
  ] as const;
  for (const [name, value] of values) {
    const projected = projectModelOutput(name, value);
    assertWireRoundTrip(modelOutputSchemas[name], projected);
    assertWireConformance(modelOutputSchemas[name], projected);
    const result = new AjvJsonSchemaValidator().getValidator(output(name))(JSON.parse(JSON.stringify(projected)));
    assert.ok(result.valid, result.errorMessage);
  }
});

for (const [name, schema] of Object.entries(modelOutputSchemas)) {
  test(`${name}: published wire answer root and every root alternative are objects`, () => {
    const json = z.toJSONSchema(schema, { io: "input" });
    assert.equal(objects(json, json), true, `${name} has a non-object root alternative`);
  });
}
