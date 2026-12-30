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

test("kanshi previews keep section ownership for faults and wrap expanded rows with hanging indent", () => {
  const board = [
    "CONTRACTS  2",
    "  ⧗  First contract",
    "     [x] deliver (3m ago)  [ ] review",
    "     kei/first-1111",
    "  ✗  Second contract",
    "     [x] deliver (5m ago)  [!] review (rejected)  [!] verify (#2 failed; #1 missing)",
    "     kei/second-2222 · @deliverer · needs hud-b711, engine-a102",
    "",
    "AKUMA  1",
    "  !  @deliverer · stranded · 28d ago · failed turn/489",
    "     aku/elite/56476b82 · kei/remove-a7e4",
  ].join("\n");
  const collapsed = renderKeiyakuResult("kanshi", { content: [{ type: "text", text: board }] },
    { expanded: false, isPartial: false }, plainTheme).render(80);
  assert.ok(collapsed.some((line) => line.startsWith("CONTRACTS  2")));
  assert.ok(collapsed.some((line) => line.startsWith("AKUMA  1")));
  assert.ok(collapsed.some((line) => line.includes("stranded")));

  const expanded = renderKeiyakuResult("kanshi", { content: [{ type: "text", text: board }] },
    { expanded: true, isPartial: false }, plainTheme).render(50);
  const checklist = expanded.findIndex((line) => line.includes("[x] deliver (5m ago)"));
  assert.ok(checklist >= 0 && checklist + 1 < expanded.length);
  assert.ok(expanded[checklist + 1]!.startsWith("     "), "wrapped checklist keeps hanging indent");
  const continuation = expanded.findIndex((line) => line.includes("kei/second-2222"));
  assert.ok(continuation >= 0 && continuation + 1 < expanded.length);
  assert.ok(expanded[continuation + 1]!.startsWith("     "), "wrapped continuation keeps hanging indent");
});
