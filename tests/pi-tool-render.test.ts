import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { describeModelTools } from "../src/library/model-tools.js";
import { registerKeiyakuTools } from "../src/pi/index.js";
import { renderKeiyakuCall, renderKeiyakuResult } from "../src/pi/presentation.js";
import { renderVerb } from "../src/cli/render/verbs.js";
import { contractId } from "../src/core/facts/types.js";

const plainTheme = {
  fg: (_token: string, text: string) => text,
  bg: (_token: string, text: string) => text,
  bold: (text: string) => text,
  italic: (text: string) => text,
  strikethrough: (text: string) => text,
} as unknown as Theme;

test("every registered Pi Keiyaku tool installs renderCall and renderResult", () => {
  const registered: Array<{
    name: string;
    renderCall?: unknown;
    renderResult?: unknown;
  }> = [];
  const pi = {
    registerTool(tool: { name: string; renderCall?: unknown; renderResult?: unknown }) {
      registered.push(tool);
    },
    on() {},
  } as unknown as ExtensionAPI;

  registerKeiyakuTools(pi);
  const catalogue = describeModelTools();
  assert.equal(registered.length, catalogue.length);
  for (const tool of registered) {
    assert.equal(typeof tool.renderCall, "function", `${tool.name} must provide renderCall`);
    assert.equal(typeof tool.renderResult, "function", `${tool.name} must provide renderResult`);
  }
});

test("call previews separate requested mode from the subject", () => {
  const preview = renderKeiyakuCall("deliver", { selector: "kei/feat/1234", dryRun: true }, plainTheme);
  assert.match(preview.render(80).join(" "), /deliver --dry-run kei\/feat\/1234/u);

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
