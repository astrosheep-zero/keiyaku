import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { describeModelTools } from "../src/library/model-tools.js";
import { registerKeiyakuTools } from "../src/pi/index.js";
import {
  archetypeForVerb,
  buildKeiyakuToolDetails,
  renderKeiyakuCall,
  renderKeiyakuResult,
} from "../src/pi/presentation.js";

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

test("renderKeiyakuCall formats all four archetypes with targets and qualifiers", () => {
  assert.equal(archetypeForVerb("spawn"), "dispatch");
  assert.equal(archetypeForVerb("verify"), "gate");
  assert.equal(archetypeForVerb("wait"), "observe");
  assert.equal(archetypeForVerb("debt.add"), "debt");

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

test("buildKeiyakuToolDetails and renderKeiyakuResult summarize structured outputs, partial, expanded, and legacy details", () => {
  const verifyResult = {
    content: [{ type: "text" as const, text: "✓ verified kei/feat/1234\n#1 passed" }],
    isError: false,
    structuredContent: {
      kind: "accepted",
      contractId: "kei/feat/1234",
      verdict: "passed",
      placed: true,
      checks: ["#1 (verification:1234567): passed (executed)"],
    },
  };
  const verifyDetails = buildKeiyakuToolDetails("verify", { selector: "kei/feat/1234" }, verifyResult, "ok");
  assert.equal(verifyDetails.disposition, "ok");
  assert.equal(verifyDetails.target, "kei/feat/1234");
  assert.ok(verifyDetails.badges?.some((b) => b.label === "landed"));

  const collapsed = renderKeiyakuResult(
    "verify",
    { ...verifyResult, details: verifyDetails },
    { expanded: false, isPartial: false },
    plainTheme,
  ).render(100);
  assert.match(collapsed[0] ?? "", /kei\/feat\/1234/u);
  assert.match(collapsed[0] ?? "", /\[landed\]/u);
  assert.match(collapsed[1] ?? "", /1 check/u);

  const expanded = renderKeiyakuResult(
    "verify",
    { ...verifyResult, details: verifyDetails },
    { expanded: true, isPartial: false },
    plainTheme,
  ).render(100);
  assert.ok(expanded.some((line) => line.includes("#1 passed")));

  const partial = renderKeiyakuResult(
    "verify",
    verifyResult,
    { expanded: false, isPartial: true },
    plainTheme,
  ).render(100);
  assert.match(partial[0] ?? "", /running…/u);

  // Legacy persisted session entry containing only { disposition }.
  const legacy = renderKeiyakuResult(
    "status",
    {
      content: [{ type: "text" as const, text: "kei/legacy/9999 bound\nworktree clean" }],
      details: { disposition: "ok" },
    },
    { expanded: false, isPartial: false },
    plainTheme,
  ).render(100);
  assert.match(legacy[0] ?? "", /status/u);
  assert.ok(!(legacy[0] ?? "").includes("[ok]"));
  assert.match(legacy[1] ?? "", /kei\/legacy\/9999 bound/u);

  // Error result preserves failure badge and summary.
  const errored = renderKeiyakuResult(
    "tell",
    {
      content: [{ type: "text" as const, text: "failed\n× tell failed\n  reason Akuma not found" }],
      isError: true,
      details: buildKeiyakuToolDetails(
        "tell",
        { selector: "@ghost", prompt: "hi" },
        { content: [{ type: "text", text: "failed\n× tell failed\n  reason Akuma not found" }], isError: true },
        "failed",
      ),
    },
    { expanded: false, isPartial: false },
    plainTheme,
  ).render(100);
  assert.match(errored[0] ?? "", /@ghost/u);
  assert.match(errored[0] ?? "", /\[failed\]/u);
  assert.match(errored[1] ?? "", /tell failed/u);
});

test("renderKeiyakuResult projects wait and akuma/contract status views", () => {
  const waitResult = {
    content: [{ type: "text" as const, text: "1 of 2 done" }],
    structuredContent: {
      kind: "waited",
      members: [
        { kind: "akuma", id: "aku/coder/1111", state: "done", answer: "Finished tests" },
        { kind: "contract", id: "kei/feat/2222", state: "waiting", phase: "bound" },
      ],
    },
  };
  const waitDetails = buildKeiyakuToolDetails("wait", { selectors: ["aku/coder/1111", "kei/feat/2222"] }, waitResult, "incomplete");
  const lines = renderKeiyakuResult(
    "wait",
    { ...waitResult, details: waitDetails },
    { expanded: false, isPartial: false },
    plainTheme,
  ).render(100);
  assert.match(lines[0] ?? "", /\[incomplete\]/u);
  assert.match(lines[0] ?? "", /\[1\/2 done\]/u);
  assert.ok(lines.some((line) => line.includes("aku/coder/1111")));
  assert.ok(lines.some((line) => line.includes("kei/feat/2222")));

  const statusDetails = buildKeiyakuToolDetails(
    "status",
    { selector: "kei/feat/2222" },
    {
      content: [{ type: "text" as const, text: "kei/feat/2222 · bound" }],
      structuredContent: {
        kind: "contract",
        id: "kei/feat/2222",
        title: "Behind target",
        phase: "bound",
        worktreeState: "clean",
        target: "refs/heads/main",
        behind: 3,
      },
    },
    "accepted",
  );
  assert.deepEqual(
    statusDetails.badges?.find((badge) => badge.label === "behind 3"),
    { label: "behind 3", tone: "muted" },
  );
});
