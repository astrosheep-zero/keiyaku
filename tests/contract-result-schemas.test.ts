import assert from "node:assert/strict";
import test from "node:test";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { z } from "zod";
import { Keiyaku } from "../src/index.js";
import { compactTimelineItem } from "../src/akuma/timeline-text.js";
import { describeModelTools, modelJsonSchema, modelOutputSchemas, modelToolOutput, projectModelOutput } from "../src/library/model-tools.js";
import type { VerbDisposition } from "../src/library/keiyaku-verbs.js";

const tools = describeModelTools();
const validator = new AjvJsonSchemaValidator();
const id = "aku/worker/feeda111";
const peer = "aku/worker/beef0000";
const contractId = "kei/example";
const snapshot = "a".repeat(40);
const ahead = "b".repeat(40);
const requirement = `verification:sha256:${"c".repeat(64)}`;
const shortRequirement = "verification:ccccccc";
const at = "2026-10-30T00:00:00.000Z";

function advertised(name: string) {
  const tool = tools.find((entry) => entry.name === name.replaceAll(".", "_"));
  assert.ok(tool, name);
  return tool;
}

function roundTrip<K extends keyof typeof modelOutputSchemas>(
  name: K, value: unknown, disposition: VerbDisposition = "accepted", owner?: string,
): z.output<(typeof modelOutputSchemas)[K]> {
  const result = modelToolOutput(name, { kind: "returned", value }, disposition, undefined, owner);
  assert.equal(result.isError, false, name);
  assert.ok("structuredContent" in result, name);
  const advertisedSchema = advertised(name).outputSchema;
  assert.ok(advertisedSchema);
  const wire: unknown = result.structuredContent;
  const validation = validator.getValidator(JSON.parse(JSON.stringify(advertisedSchema)))(wire);
  assert.ok(validation.valid, validation.errorMessage);
  const admitted = modelOutputSchemas[name].parse(wire);
  assert.deepEqual(admitted, wire, name);
  return admitted as z.output<(typeof modelOutputSchemas)[K]>;
}

test("discovery advertises exactly the routing outputs and owner admission stays strict", () => {
  assert.equal(new Set(tools.map(({ name }) => name)).size, tools.length);
  assert.deepEqual(
    tools.filter(({ outputSchema }) => outputSchema !== undefined).map(({ name }) => name).sort(),
    ["bind", "debt_add", "fork", "reconcile", "spawn", "status", "verify", "wait"],
  );
  assert.equal((advertised("bind").inputSchema.properties?.terms as { description: string }).description,
    "Contract Markdown (# Title, ## Intent, ## Design, ## Region; optional ## Context, ## Verification). Exclusive with forkOf.");
  assert.deepEqual(advertised("ls").inputSchema.required, ["selector"]);
  for (const [verb, input] of [
    ["deliver", { dryRun: true, showDiff: true }], ["deliver", { extra: true }],
    ["ls", { selector: "kei/example" }], ["ls", {}],
    ["history", { selector: "@worker", item: "turn/0" }], ["debt.add", { title: " " }],
  ] as const) assert.equal(Keiyaku.verbs[verb].input.safeParse(input).success, false, verb);
});

test("bind and verify keep optional diagnostics and decided continuation without native custody", () => {
  const bind = roundTrip("bind", {
    kind: "accepted", contractId,
    overlaps: [{ contractId: "kei/other", patterns: [{ mine: "src/**", theirs: "src/a", relation: "theirs-within-mine" }] }],
    recoverySnapshots: [{ contractId: "kei/other", snapshot }], warnings: ["worktree hook failed"],
  });
  assert.deepEqual(bind.overlaps, ["kei/other: src/** <-> src/a (theirs-within-mine)"]);
  assert.match(bind.detail ?? "", /recovery snapshot kei\/other: aaaaaaa[\s\S]*warning: worktree hook failed/u);

  const stale = { gate: "verified", requirement, index: 2, state: "stale", priorVerdict: "satisfied", staleReason: "snapshot-changed" };
  const check = { index: 1, requirement, admission: "admitted", status: "unsatisfied", summary: "failed", retainedPath: "/tmp/scratch" };
  const continuation = {
    claimed: ["kei/landed"], undelivered: ["kei/untendered"],
    stopped: [
      { contractId: "kei/gated", reason: "gates-unsatisfied", unmet: [{ gate: "verified", requirement: "check-three", index: 3, state: "unsatisfied" }] },
      { contractId: "kei/blocked", reason: "prerequisites-unsatisfied", blockedBy: [{ contractId: "kei/previous", state: "abandoned" }] },
      { contractId: "kei/lagging", reason: "physical-lag", diagnostic: "offline" },
      { contractId: "kei/conflicted", reason: "integration-conflict", diagnostic: "src/file.ts" },
    ],
  };
  const native = { kind: "accepted", contractId, snapshot, verdict: "unsatisfied", checks: [check], continuation };
  const verify = roundTrip("verify", {
    ...native, placement: { placed: false, reason: "gates-unsatisfied", expected: snapshot, observed: null, unmet: [stale] },
    warnings: ["retention failed"],
  }, "unsatisfied");
  assert.equal("snapshot" in verify, false);
  assert.equal(verify.verdict, "unsatisfied");
  assert.deepEqual(verify.unmet, [{ ...stale, requirement: shortRequirement }]);
  assert.deepEqual(verify.checks, [{ ...check, requirement: shortRequirement }]);
  assert.deepEqual(verify.continuation, continuation);
  assert.match(verify.detail ?? "", /expected: aaaaaaa[\s\S]*observed: null[\s\S]*warning: retention failed/u);

  const blockedBy = [{ contractId: "kei/other", state: "active" }];
  const blocked = roundTrip("verify", { ...native, placement: { placed: false, reason: "prerequisites-unsatisfied", blockedBy, observed: ahead } });
  assert.deepEqual(blocked.blockedBy, blockedBy);
  assert.match(blocked.detail ?? "", /observed: bbbbbbb/u);
  const unlockedDebts = [{ id: "debt/follow-up", priority: 0, title: "Follow-up" }];
  const placed = roundTrip("verify", {
    ...native, continuation: { unlockedDebts },
    placement: { placed: true, target: "refs/heads/main", before: snapshot, after: ahead, diff: "1 file changed" },
  });
  assert.equal(placed.placed, true);
  assert.deepEqual(placed.continuation, { unlockedDebts });
  assert.match(placed.detail ?? "", /target: refs\/heads\/main[\s\S]*diff: 1 file changed/u);

  for (const malformed of [
    { ...verify, verdict: "incomplete" }, { ...verify, checks: [] }, { ...verify, extra: true },
    { ...verify, checks: [{ ...verify.checks[0], status: "stopped" }] },
    { ...placed, continuation: { unlockedDebts: [] } },
    { ...placed, continuation: { unlockedDebts: [{ ...unlockedDebts[0], priority: 4 }] } },
  ]) assert.equal(modelOutputSchemas.verify.safeParse(malformed).success, false);
  for (const reason of ["gates-unsatisfied", "prerequisites-unsatisfied", "failed", "execution-stopped", "retry"]) {
    const malformed = { ...native, continuation: { stopped: [{ contractId: "kei/child", reason }] } };
    assert.equal(modelOutputSchemas.verify.safeParse(projectModelOutput("verify", malformed)).success, false);
  }
});

test("spawn keeps partial birth, and fork, reconcile and Debt retain their owner receipts", () => {
  const errors = ["dispatch failed (conflict): kei/example"];
  const spawn = roundTrip("spawn", {
    kind: "failed", akumaId: id, cwd: "/tmp", errors, tellId: "tell/1", answer: "unused",
    previousAkumaId: peer, warnings: ["alias replaced"],
  }, "failed");
  assert.equal(spawn.kind, "failed");
  assert.deepEqual(spawn.errors, errors);
  assert.ok(!("tellId" in spawn) && !("answer" in spawn));
  assert.match(spawn.detail ?? "", /replaced alias on aku\/worker\/beef0000[\s\S]*warning: alias replaced/u);

  const fork = { kind: "forked", childAkumaId: id, parentAkumaId: peer, alias: "@worker", tellId: "tell/1", turn: "turn/2" };
  assert.deepEqual(roundTrip("fork", fork), fork);
  const repair = { contractId, warnings: ["checkout unavailable"] };
  for (const result of [
    { kind: "world", contracts: [repair], upgradedHearts: 1 },
    {
      kind: "world",
      orphanWorktreesRemoved: ["/repo/.keiyaku/wt/empty"],
      warnings: ["orphan worktree retained: /repo/.keiyaku/wt/local"],
    },
    { kind: "contract", ...repair }, { kind: "akuma", akumaId: id, upgradedHearts: 1 },
  ]) assert.deepEqual(roundTrip("reconcile", result), result);
  const debt = { kind: "accepted", id: "debt/example-12345678", warnings: ["settlement deferred"] };
  assert.deepEqual(roundTrip("debt.add", debt), debt);
});

test("incomplete Wait preserves distinct states, activity and availability", () => {
  const report = { report: "report/3", text: "working" };
  const wait = roundTrip("wait", {
    kind: "wait", elapsedMs: 10,
    members: [
      { contract: contractId, state: "waiting", phase: "claimed", gates: [{ gate: "reviewed", current: "missing" }] },
      { contract: "kei/missing", state: "missing" },
      {
        akuma: id, state: "running", turn: "turn/2", report,
        last: { turn: "turn/1", at: "then", state: "done", answer: "done" },
        events: [{ kind: "gap", count: 2 }, compactTimelineItem({ kind: "said", sequence: 3, turnSequence: 2, at, text: "working" })],
      },
      { akuma: peer, state: "running", quiet: true },
      { akuma: "aku/worker/dead0021", state: "running", events: { reason: "offline" } },
    ],
  }, "incomplete");
  assert.equal("elapsedMs" in wait, false);
  assert.deepEqual(wait.members, [
    { kind: "contract", id: contractId, state: "waiting", phase: "accepted", gates: { reviewed: "missing" } },
    { kind: "contract", id: "kei/missing", state: "missing" },
    {
      kind: "akuma", id, state: "running", turn: "turn/2", report,
      recent: ["\u22ee 2 omitted", "3: \u258e working"], detail: "last turn/1 (done) at then",
    },
    { kind: "akuma", id: peer, state: "running", quiet: true },
    { kind: "akuma", id: "aku/worker/dead0021", state: "running", detail: "unavailable: offline" },
  ]);
});

test("status keeps reverse links, unknown availability and operational evidence compact", () => {
  const requiredBy = ["kei/dependent-one-1234"];
  const akumas = [{ id, aliases: ["@worker"], life: "running" }];
  const ready = {
    kind: "contract", id: contractId, phase: "claimed", worktreeState: "dirty", targetBehind: 2,
    expectedTargetHead: ahead, targetHead: snapshot, delivered: snapshot, conflicts: ["src/a.ts"], requiredBy, akumas,
    gates: [{ gate: "verified", current: "stale" }],
    gateDetails: [{
      gate: "verified", index: 1, requirement,
      current: { kind: "stale", priorVerdict: "satisfied", reason: { kind: "snapshot-changed", previousSnapshot: snapshot, currentSnapshot: ahead } },
    }],
  };
  const contract = roundTrip("status", ready);
  assert.ok(contract.kind === "contract");
  assert.equal(contract.phase, "accepted");
  assert.equal(contract.delivered, "aaaaaaa");
  assert.deepEqual(contract.gates, { verified: "stale" });
  assert.deepEqual(contract.requiredBy, requiredBy);
  assert.deepEqual(contract.akumas, akumas);
  assert.deepEqual(contract.conflicts, ready.conflicts);
  assert.match(contract.detail ?? "", /target head: aaaaaaa[\s\S]*expected target head: bbbbbbb/u);
  assert.match(contract.detail ?? "", /verified #1 \(verification:ccccccc\): stale[\s\S]*snapshot-changed/u);
  const { targetBehind: _behind, ...withoutLag } = ready;
  const noLag = modelOutputSchemas.status.parse(projectModelOutput("status", withoutLag));
  assert.ok(noLag.kind === "contract" && !("behind" in noLag));
  const noDistance = modelOutputSchemas.status.parse(projectModelOutput("status", { ...ready, targetBehind: 0, conflicts: [] }));
  assert.ok(noDistance.kind === "contract" && noDistance.behind === 0);
  assert.match(noDistance.detail ?? "", /conflicts: none \(merge in progress\)/u);
  const unavailable = "Required by unavailable: reverse read failed";
  const unknown = { kind: "contract", id: contractId, phase: "bound", worktreeState: "unavailable", targetBehind: "unknown" };
  const noLinks = roundTrip("status", { ...unknown, requiredBy: [] });
  assert.ok(noLinks.kind === "contract");
  assert.equal(noLinks.behind, "unknown");
  assert.deepEqual(noLinks.requiredBy, []);
  const failed = roundTrip("status", { ...unknown, warnings: [unavailable] });
  assert.ok(failed.kind === "contract");
  assert.equal(failed.requiredBy, undefined);
  assert.ok(failed.detail?.includes(unavailable));

  const akuma = roundTrip("status", {
    kind: "akuma", id, life: "running", cwd: "/tmp", provider: "pi", pending: [{ id: 7 }],
    awaiting: { kind: "permission", id: 4, requests: [{ id: "req-1", tool: "bash", action: "exec", resources: ["src/a.ts"] }], clipped: true },
    activity: "building", activityId: 3,
    outcome: { turn: "turn/1", at: "then", state: "done", answer: "done" },
    recent: [compactTimelineItem({ kind: "said", sequence: 3, turnSequence: 2, at, text: "building" }), { kind: "gap", count: 4 }],
    warnings: ["Contract association unavailable: offline"], surveillants: ["private-owner"],
  }, "accepted", "private-owner");
  assert.ok(akuma.kind === "akuma");
  assert.equal(akuma.answer, "done");
  assert.equal(akuma.pending, 1);
  assert.deepEqual(akuma.awaiting, ["permission 4 [req-1] bash: exec (src/a.ts) - clipped"]);
  assert.deepEqual(akuma.recent, ["3: \u258e building", "\u22ee 4 omitted"]);
  assert.match(akuma.detail ?? "", /surveillance: watching[\s\S]*Contract association unavailable: offline/u);
  assert.doesNotMatch(akuma.detail ?? "", /activity:|activity id:/u);
  assert.doesNotMatch(JSON.stringify(akuma), /private-owner/u);
});

test("structured admission excludes refusals and other non-wire owner values", () => {
  for (const [name, value] of [
    ["bind", { kind: "refused", contractId }], ["spawn", { kind: "spawned", akumaId: id, cwd: "/tmp", errors: [] }],
    ["fork", { kind: "failed", errors: ["x"] }],
    ["wait", { kind: "wait", members: [{ kind: "akuma", id, state: "running", last: {} }] }],
  ] as const) assert.equal(modelOutputSchemas[name].safeParse(value).success, false, name);
});

test("history full is advertised for Akuma pages and exact Contract records", () => {
  const input = Keiyaku.verbs.history.input;
  const validate = validator.getValidator(JSON.parse(JSON.stringify(advertised("history").inputSchema)));
  for (const selection of [{ selector: "@worker", since: 1 }, { selector: "kei/example", item: "2" }, { item: "2" }]) {
    const request = { ...selection, full: true };
    assert.equal(validate(request).valid, true);
    assert.deepEqual(input.parse(request), request);
  }
  for (const selection of [
    {}, { selector: "kei/example" }, { selector: "@worker", item: "2" }, { selector: "@worker", item: "answer" },
  ]) assert.equal(input.safeParse({ ...selection, full: true }).success, false, JSON.stringify(selection));
});

test("schema cleanup preserves authored literals and custom limits", () => {
  const authored = { readOnly: true, $schema: "literal", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
  const count = z.number().int().nonnegative();
  const output = modelJsonSchema(z.strictObject({
    count, priority: z.number().int().min(0).max(3), map: z.record(z.string(), z.boolean()),
    literal: z.unknown().meta({ const: authored }), defaults: z.unknown().meta({ default: authored }),
  }), "output");
  assert.equal(output.additionalProperties, undefined);
  assert.deepEqual(output.properties, {
    count: { type: "integer" }, priority: { type: "integer" }, map: { type: "object", additionalProperties: { type: "boolean" } },
    literal: { const: authored }, defaults: { default: authored },
  });
  assert.equal(count.safeParse(-1).success, false);
  const history = validator.getValidator(JSON.parse(JSON.stringify(advertised("history").inputSchema)));
  assert.equal(history({ selector: "kei/example", limit: 5000 }).valid, true);
  assert.equal(history({ selector: "kei/example", limit: 5001 }).valid, false);
});
