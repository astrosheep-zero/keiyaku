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
  const preview = renderKeiyakuCall("deliver", { selector: "kei/feat/1234", dryRun: true }, plainTheme);
  assert.equal(preview.render(80)[0], "keiyaku deliver (dry-run) kei/feat/1234");
  assert.equal(renderKeiyakuCall("region", { shared: true }, plainTheme).render(80)[0], "keiyaku region shared");

  const spawn = renderKeiyakuCall(
    "spawn",
    { akumaName: "coder", alias: "@worker", contract: "kei/feat/1234", prompt: "Implement the parser" },
    plainTheme,
  ).render(100);
  assert.match(spawn[0] ?? "", /keiyaku spawn/u);
  assert.match(spawn[0] ?? "", /@worker \(coder\)/u);
  assert.match(spawn[0] ?? "", /kei\/feat\/1234/u);

  const review = renderKeiyakuCall(
    "review",
    { selector: "kei/feat/1234", verdict: "satisfied", summary: "Diff matches criteria" },
    plainTheme,
  ).render(100);
  assert.match(review[0] ?? "", /keiyaku review/u);
  assert.match(review[0] ?? "", /satisfied/u);

  const wait = renderKeiyakuCall(
    "wait",
    { selectors: ["aku/coder/aaaa", "aku/coder/bbbb", "kei/feat/1234"], completion: "all", duration: "60s" },
    plainTheme,
  ).render(100);
  assert.match(wait[0] ?? "", /aku\/coder\/aaaa, \+2/u);
  assert.match(wait[0] ?? "", /all · 60s/u);

  const debt = renderKeiyakuCall("debt.add", { title: "Fix flaky cleanup" }, plainTheme).render(100);
  assert.match(debt[0] ?? "", /keiyaku debt\.add/u);
  assert.match(debt[0] ?? "", /Fix flaky cleanup/u);

  const amend = renderKeiyakuCall(
    "amend",
    { selector: "kei/feat/1234", edits: [{ old: "a", new: "b" }, { old: "c", new: "d" }], target: "main" },
    plainTheme,
  ).render(100);
  assert.match(amend[0] ?? "", /keiyaku amend/u);
  assert.match(amend[0] ?? "", /2 edits · -> main/u);

  const amendTargetless = renderKeiyakuCall("amend", { selector: "kei/feat/1234", target: null }, plainTheme).render(100);
  assert.match(amendTargetless[0] ?? "", /-> targetless/u);

  const fork = renderKeiyakuCall(
    "fork",
    { selector: "@parent", at: "turn/2", alias: "@branch", prompt: "Try option B" },
    plainTheme,
  ).render(100);
  assert.match(fork[0] ?? "", /@turn\/2 · @branch · "Try option B"/u);

  const debtEdit = renderKeiyakuCall(
    "debt.update",
    { debt: "debt/fix-1", edits: [{ old: "a", new: "b" }] },
    plainTheme,
  ).render(100);
  assert.match(debtEdit[0] ?? "", /1 edit/u);

  const region = renderKeiyakuCall("region", { selector: "kei/feat/1234" }, plainTheme).render(100);
  assert.match(region[0] ?? "", /kei\/feat\/1234/u);

  const historyAnswer = renderKeiyakuCall("history", { selector: "@worker", item: "answer" }, plainTheme).render(100);
  assert.match(historyAnswer[0] ?? "", /@worker · answer/u);

  const bindPreview = renderKeiyakuCall(
    "bind",
    { terms: "# My contract\n## Intent\nok", target: "main", gates: ["reviewed", "verified"] },
    plainTheme,
  ).render(100);
  assert.match(bindPreview[0] ?? "", /My contract · -> main · gates: reviewed, verified/u);

  const amendGates = renderKeiyakuCall(
    "amend",
    { selector: "kei/feat/1234", gates: [], after: ["kei/base/0001"] },
    plainTheme,
  ).render(100);
  assert.match(amendGates[0] ?? "", /gates: none · after kei\/base\/0001/u);
});

test("direct renders share the native wait receipt without upgrading a changed or abandoned Contract to done", () => {
  const a = contractId("kei/changed");
  const b = contractId("kei/abandoned");
  const text = renderVerb("wait", { selectors: [a, b] }, { kind: "returned", value: {
    kind: "wait", members: [{ contract: a, state: "changed" }, { contract: b, state: "abandoned" }],
  } }, { columns: 100, color: false });
  const result = renderKeiyakuResult("wait", { content: [{ type: "text", text }] },
    { expanded: false, isPartial: false }, plainTheme);
  assert.match(result.render(80).join("\n"), /^1 changed · 1 abandoned/u);
});

test("compact receipts keep the diagnostic and expansion reaches the entire wrapped output", () => {
  const text = ["delivered kei/receipt", "  placed -> main", ...Array(50).fill("  path"),
    "  warning", "  checkout retained: " + "長".repeat(40) + " last-file"].join("\n");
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
  assert.match(collapsed, /CONTRACTS  1[^]*AKUMA  1[^]*! work unavailable · Heart is unreadable/u);
  assert.match(collapsed, /expand for full receipt/u);

  const expanded = renderBoard({ board }, true).render(42);
  const checklist = expanded.findIndex((line) => line.includes("[x] deliver (5m ago)"));
  assert.ok(checklist >= 0);
  assert.match(expanded[checklist + 1]!, /^ {5}\S/u);
  assert.match(expanded.slice(checklist).join(" "), /\[!\] verify/u);
  assert.ok(expanded.some((line) => line.includes(row.id)));
});

test("Kanshi paints P0 Debt priority, not a Contract title that begins with P0", () => {
  const row = contractSummary({ title: "P0 · Fix login" });
  const board = kanshiReport({ counts: { ...counts, delivered: 0, undelivered: 1 }, rows: [row] }, {
    akumas: {}, debts: { rows: [{ id: "debt/outage", title: "Outage", disposition: "ready", priority: 0 }] },
  });
  const painted: Array<[string, string]> = [];
  const theme = { fg: (tone: string, text: string) => { painted.push([tone, text]); return text; } } as Theme;
  renderBoard({ board }, true, theme).render(80);
  assert.ok(painted.some(([tone, text]) => tone === "text" && text === row.title));
  assert.deepEqual(painted.filter(([tone]) => tone === "error"), [["error", "P0"]]);

  const fallback = `  ○  ${row.title}`;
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
