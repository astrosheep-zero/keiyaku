import assert from "node:assert/strict";
import { harnessOwner } from "@astrosheep/square";
import test from "node:test";
import type { ExtensionAPI, ExtensionToolContext, Theme } from "@earendil-works/pi-coding-agent";
import { describeModelTools } from "../src/library/model-tools.js";
import { registerKeiyakuTools } from "../src/pi/index.js";
import { renderKeiyakuCall, renderKeiyakuResult } from "../src/pi/presentation.js";
import { renderVerb } from "../src/cli/render/verbs.js";
import { contractId, gate, requirementId } from "../src/core/facts/types.js";
import { parseAkumaId } from "../src/akuma/identity.js";
import { World } from "../src/index.js";
import { contractSummary, kanshiReport } from "./support/cli-fixtures.js";
import { temporaryDirectory } from "./support/process.js";

const plainTheme = {
  fg: (_token: string, text: string) => text,
  bg: (_token: string, text: string) => text,
  bold: (text: string) => text,
  italic: (text: string) => text,
  strikethrough: (text: string) => text,
} as unknown as Theme;

type Tool = Parameters<ExtensionAPI["registerTool"]>[0];

function registerTools(): Tool[] {
  const tools: Tool[] = [];
  registerKeiyakuTools({ registerTool(tool: Tool) { tools.push(tool); }, on() {} } as unknown as ExtensionAPI);
  return tools;
}

const callPreview = (verb: Parameters<typeof renderKeiyakuCall>[0], args: Record<string, unknown>, width = 100) =>
  renderKeiyakuCall(verb, args, plainTheme).render(width)[0] ?? "";

test("every registered Pi Keiyaku tool installs renderCall and renderResult", () => {
  const registered = registerTools();
  const catalogue = describeModelTools();
  assert.equal(registered.length, catalogue.length);
  for (const tool of registered) {
    assert.equal(typeof tool.renderCall, "function", `${tool.name} must provide renderCall`);
    assert.equal(typeof tool.renderResult, "function", `${tool.name} must provide renderResult`);
  }
});

test("call previews separate requested mode from the subject", () => {
  assert.equal(callPreview("deliver", { selector: "kei/feat/1234", dryRun: true }, 80),
    "keiyaku deliver (dry-run) kei/feat/1234");
  assert.equal(callPreview("region", { shared: true }, 80), "keiyaku region shared");
  assert.match(callPreview("spawn", { akumaName: "coder", alias: "@worker", contract: "kei/feat/1234", prompt: "Implement the parser" }),
    /keiyaku spawn.*@worker \(coder\).*kei\/feat\/1234/u);
  assert.match(callPreview("review", { selector: "kei/feat/1234", verdict: "satisfied", summary: "Diff matches criteria" }),
    /keiyaku review.*satisfied/u);
  assert.match(callPreview("wait", { selectors: ["aku/coder/aaaa", "aku/coder/bbbb", "kei/feat/1234"], completion: "all", duration: "60s" }),
    /aku\/coder\/aaaa, \+2.*all \u00b7 60s/u);
  assert.match(callPreview("debt.add", { title: "Fix flaky cleanup" }), /keiyaku debt\.add.*Fix flaky cleanup/u);
  assert.match(callPreview("amend", { selector: "kei/feat/1234", reason: "Move to main", edits: [{ oldText: "a", newText: "b" }, { oldText: "c", newText: "d" }], target: "main" }),
    /2 edits \u00b7 -> main \u00b7 "Move to main"/u);
  assert.match(callPreview("amend", { selector: "kei/feat/1234", reason: "Local only", target: null }), /-> targetless/u);
  assert.match(callPreview("abandon", { selector: "kei/feat/1234", reason: "Superseded" }), /"Superseded"/u);
  assert.match(callPreview("fork", { selector: "@parent", at: "turn/2", alias: "@branch", prompt: "Try option B" }),
    /@turn\/2 \u00b7 @branch \u00b7 "Try option B"/u);
  assert.match(callPreview("debt.update", { debt: "debt/fix-1", edits: [{ oldText: "a", newText: "b" }] }), /1 edit/u);
  assert.match(callPreview("region", { selector: "kei/feat/1234" }), /kei\/feat\/1234/u);
  assert.match(callPreview("history", { selector: "@worker", item: "answer" }), /@worker \u00b7 answer/u);
  assert.match(callPreview("bind", { terms: "# My contract\n## Intent\nok", target: "main", gates: ["reviewed", "verified"] }),
    /My contract \u00b7 -> main \u00b7 gates: reviewed, verified/u);
  assert.match(callPreview("amend", { selector: "kei/feat/1234", reason: "Fix placement order", gates: [], after: ["kei/base/0001"] }),
    /gates: none \u00b7 after kei\/base\/0001/u);
});

test("direct renders share the native wait receipt without upgrading a changed or abandoned Contract to done", () => {
  const a = contractId("kei/changed");
  const b = contractId("kei/abandoned");
  const text = renderVerb("wait", { selectors: [a, b] }, { kind: "returned", value: {
    kind: "wait", members: [{ contract: a, state: "changed" }, { contract: b, state: "abandoned" }],
  } }, { columns: 100, color: false });
  const result = renderKeiyakuResult("wait", { content: [{ type: "text", text }] },
    { expanded: false, isPartial: false }, plainTheme);
  assert.match(result.render(80).join("\n"), /^1 changed \u00b7 1 abandoned/u);
});

test("compact receipts keep the diagnostic and expansion reaches the entire wrapped output", () => {
  const text = ["delivered kei/receipt", "  placed -> main", ...Array(50).fill("  path"),
    "  warning", "  checkout retained: " + "x".repeat(40) + " last-file"].join("\n");
  const view = (expanded: boolean) => renderKeiyakuResult("deliver", { content: [{ type: "text", text }] },
    { expanded, isPartial: false }, plainTheme).render(35).join("\n");
  assert.match(view(false), /placed -> main[^]*checkout retained/u);
  assert.match(view(true), /last-file/u);
});

const counts = {
  delivered: 1, undelivered: 0, awaitingReview: 1, awaitingVerification: 1,
  negativeEvidence: 1, blockedOnPrerequisites: 0,
};

const renderBoard = (details: { board?: unknown }, expanded: boolean, theme = plainTheme, text = "Unused CLI text") =>
  renderKeiyakuResult("kanshi", { content: [{ type: "text", text }], details }, { expanded, isPartial: false }, theme);

test("typed kanshi previews retain a later diagnostic and expand with hanging indent", () => {
  const row = {
    ...contractSummary({ id: contractId("kei/browser-d912"), title: "Browser playthrough" }),
    delivered: true as const,
    deliveredAt: "2026-08-11T23:55:00.000Z",
    gates: ["reviewed", "verified"].map((name) => ({
      gate: gate(name), requirementCount: 1,
      unmet: [{ requirement: requirementId(`gate:${name}`), state: "unsatisfied" as const }],
    })),
  };
  const board = kanshiReport({ counts, rows: [row] }, {
    akumas: { rows: [{
      id: parseAkumaId("aku/worker/00000001").id, life: "running",
      work: { kind: "unavailable", diagnostic: "Heart is unreadable" },
    }] },
    debts: {},
  });
  const collapsed = renderBoard({ board }, false).render(80).join("\n");
  assert.match(collapsed, /CONTRACTS  1[^]*AKUMA  1[^]*! work unavailable \u00b7 Heart is unreadable/u);
  assert.match(collapsed, /expand for full receipt/u);

  const expanded = renderBoard({ board }, true).render(42);
  const checklist = expanded.findIndex((line) => line.includes("[x] deliver (5m ago)"));
  assert.ok(checklist >= 0);
  assert.match(expanded[checklist + 1]!, /^ {5}\S/u);
  assert.match(expanded.slice(checklist).join(" "), /\[!\] verify/u);
  assert.ok(expanded.some((line) => line.includes(row.id)));
});

test("Kanshi paints P0 Debt priority, not a Contract title that begins with P0", () => {
  const row = contractSummary({ title: "P0 \u00b7 Fix login" });
  const board = kanshiReport({ counts: { ...counts, delivered: 0, undelivered: 1 }, rows: [row] }, {
    akumas: {}, debts: { rows: [{ id: "debt/outage", title: "Outage", disposition: "ready", priority: 0 }] },
  });
  const painted: Array<[string, string]> = [];
  const theme = { fg: (tone: string, text: string) => { painted.push([tone, text]); return text; } } as Theme;
  renderBoard({ board }, true, theme).render(80);
  assert.ok(painted.some(([tone, text]) => tone === "text" && text === row.title));
  assert.deepEqual(painted.filter(([tone]) => tone === "error"), [["error", "P0"]]);

  const fallback = `  \u25cb  ${row.title}`;
  painted.length = 0;
  assert.deepEqual(renderBoard({}, true, theme, fallback).render(80), [fallback]);
  assert.deepEqual(painted, [["toolOutput", fallback]]);
});

test("registered Kanshi carries the native board and owner only in Pi details", async (t) => {
  const tool = registerTools().find(({ name }) => name === "keiyaku_kanshi");
  assert.ok(tool);
  const cwd = await World.at(temporaryDirectory(t, "pi-kanshi-tool-"));
  const ctx = { cwd, sessionManager: { getSessionId: () => "kanshi-tool" } } as unknown as ExtensionToolContext;
  const result = await tool.execute("kanshi", {}, undefined, undefined, ctx);
  assert.ok(!("value" in result) && !("owner" in result));
  assert.equal(result.structuredContent, undefined);
  const details = result.details as { disposition: string; owner: string; board: { kind: string } };
  assert.equal(details.disposition, "accepted");
  assert.equal(details.owner, harnessOwner({ channel: "pi", session: "kanshi-tool" }));
  assert.equal(details.board.kind, "world");
});
